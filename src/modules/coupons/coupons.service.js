import { CHECKOUT_MINUTES } from '../../config.js'
import { ordersCollection, usersCollection } from '../../db.js'
import { cleanText, commissionOf, netOf, roundMoney } from '../../utils/helpers.js'

// Stripe refuses card payments below 50 cents
const STRIPE_MINIMUM_CENTS = 50
const toCents = (amount) => Math.round(amount * 100)

export const normalizeCode = (value) => cleanText(value).toUpperCase()

// Coupons are embedded in the document of the admin who made them, so the database keeps its six collections
export const findCoupon = async (code) => {
    const owner = await usersCollection.findOne({ 'coupons.code': code }, { projection: { coupons: { $elemMatch: { code } } } })
    return owner?.coupons?.[0] || null
}

// Usage is counted from orders, the one record that cannot drift. A checkout that is still open holds a place.
const countUses = (code, buyerId) => ordersCollection.countDocuments({
    'coupon.code': code,
    $or: [
        { paymentStatus: 'paid' },
        { paymentStatus: 'pending', buyerId: { $ne: buyerId }, createdAt: { $gte: new Date(Date.now() - CHECKOUT_MINUTES * 60 * 1000) } },
    ],
})

const checkCoupon = async (coupon, cart, buyerId) => {
    if (!coupon || !coupon.isActive) return 'This coupon code is not valid.'
    if (coupon.expiresAt < new Date()) return 'This coupon has expired.'
    if (cart.total < coupon.minOrder) return `This coupon needs an order of at least $${coupon.minOrder}.`
    if (cart.total * 100 <= STRIPE_MINIMUM_CENTS) return 'This order is too small for a coupon.'
    const used = await ordersCollection.findOne({ buyerId, 'coupon.code': coupon.code, paymentStatus: 'paid' }, { projection: { _id: 1 } })
    if (used) return 'You have already used this coupon.'
    if (coupon.usageLimit && await countUses(coupon.code, buyerId) >= coupon.usageLimit) return 'This coupon has reached its usage limit.'
    return null
}

// Takes the coupon off the order total and shares it across the items by price, in whole cents.
// Commission and seller earnings follow what the buyer really pays, so 10% and 90% always add up.
export const applyCoupon = async (cart, rawCode, buyerId) => {
    const code = normalizeCode(rawCode)
    const coupon = code ? await findCoupon(code) : null
    const error = await checkCoupon(coupon, cart, buyerId)
    if (error) return { error }

    const totalCents = toCents(cart.total)
    const wanted = coupon.type === 'percent' ? Math.round((totalCents * coupon.value) / 100) : toCents(coupon.value)
    const discountCents = Math.min(wanted, totalCents - STRIPE_MINIMUM_CENTS)

    const shares = cart.items.map((item) => Math.floor((toCents(item.price) * discountCents) / totalCents))
    let left = discountCents - shares.reduce((sum, share) => sum + share, 0)
    for (let index = 0; left > 0; index = (index + 1) % shares.length) {
        if (shares[index] < toCents(cart.items[index].price)) {
            shares[index] += 1
            left -= 1
        }
    }

    const items = cart.items.map((item, index) => {
        const price = roundMoney((toCents(item.price) - shares[index]) / 100)
        return { ...item, price, couponDiscount: shares[index] / 100, commission: commissionOf(price), net: netOf(price) }
    })
    return {
        cart: {
            ...cart,
            items,
            coupon: { code: coupon.code, type: coupon.type, value: coupon.value, amount: discountCents / 100 },
            total: (totalCents - discountCents) / 100,
        },
    }
}
