import { Router } from 'express'
import { ordersCollection, usersCollection } from '../../db.js'
import { verifyAdmin } from '../../middleware/verifyRole.js'
import verifyToken from '../../middleware/verifyToken.js'
import { asyncHandler, roundMoney } from '../../utils/helpers.js'
import { findCoupon, normalizeCode } from './coupons.service.js'

const router = Router()
router.use(verifyToken, verifyAdmin)

const validateCoupon = (body) => {
    const code = normalizeCode(body.code)
    const value = Number(body.value)
    const minOrder = Number(body.minOrder || 0)
    const usageLimit = body.usageLimit === null || body.usageLimit === undefined || body.usageLimit === '' ? null : Number(body.usageLimit)
    const expiresAt = new Date(body.expiresAt)

    if (!/^[A-Z0-9-]{3,20}$/.test(code)) return { error: 'Code must be 3 to 20 letters, numbers or dashes.' }
    if (!['percent', 'fixed'].includes(body.type)) return { error: 'Choose a percentage or a fixed amount.' }
    if (body.type === 'percent' && (!Number.isInteger(value) || value < 1 || value > 90)) return { error: 'Percentage must be a whole number from 1 to 90.' }
    if (body.type === 'fixed' && (!Number.isFinite(value) || value < 0.5 || value > 1000)) return { error: 'Amount must be between $0.50 and $1000.' }
    if (!Number.isFinite(minOrder) || minOrder < 0 || minOrder > 10000) return { error: 'Minimum order must be between $0 and $10000.' }
    if (usageLimit !== null && (!Number.isInteger(usageLimit) || usageLimit < 1 || usageLimit > 100000)) return { error: 'Usage limit must be a whole number of at least 1.' }
    if (Number.isNaN(expiresAt.getTime()) || expiresAt <= new Date()) return { error: 'Expiry date must be in the future.' }
    return { data: { code, type: body.type, value: roundMoney(value), minOrder: roundMoney(minOrder), usageLimit, expiresAt } }
}

// Every coupon with its real usage, counted from orders
router.get('/', asyncHandler(async (req, res) => {
    const [coupons, usage] = await Promise.all([
        usersCollection.aggregate([
            { $match: { 'coupons.code': { $exists: true } } },
            { $unwind: '$coupons' },
            { $replaceRoot: { newRoot: { $mergeObjects: ['$coupons', { createdBy: '$name' }] } } },
            { $sort: { createdAt: -1 } },
        ]).toArray(),
        ordersCollection.aggregate([
            { $match: { 'coupon.code': { $exists: true }, paymentStatus: 'paid' } },
            { $group: { _id: '$coupon.code', used: { $sum: 1 }, discounted: { $sum: '$coupon.amount' }, revenue: { $sum: '$total' } } },
        ]).toArray(),
    ])
    const byCode = new Map(usage.map((entry) => [entry._id, entry]))
    res.send(coupons.map((coupon) => {
        const entry = byCode.get(coupon.code)
        return { ...coupon, used: entry?.used || 0, discounted: roundMoney(entry?.discounted || 0), revenue: roundMoney(entry?.revenue || 0) }
    }))
}))

router.post('/', asyncHandler(async (req, res) => {
    const { data, error } = validateCoupon(req.body || {})
    if (error) return res.status(400).send({ message: error })

    // Past orders keep their code, so a code that was ever used cannot start again from zero
    const [existing, usedBefore] = await Promise.all([
        findCoupon(data.code),
        ordersCollection.findOne({ 'coupon.code': data.code, paymentStatus: 'paid' }, { projection: { _id: 1 } }),
    ])
    if (existing || usedBefore) return res.status(409).send({ message: `The code ${data.code} is already taken.` })

    try {
        // The filter stops the same admin adding a code twice; the unique index stops two admins doing it
        const { modifiedCount } = await usersCollection.updateOne(
            { _id: req.user.id, 'coupons.code': { $ne: data.code } },
            { $push: { coupons: { ...data, isActive: true, createdAt: new Date() } } },
        )
        if (!modifiedCount) return res.status(409).send({ message: `The code ${data.code} is already taken.` })
    } catch (insertError) {
        if (insertError.code === 11000) return res.status(409).send({ message: `The code ${data.code} is already taken.` })
        throw insertError
    }
    res.status(201).send({ message: `Coupon ${data.code} is ready to use.` })
}))

router.patch('/:code', asyncHandler(async (req, res) => {
    const code = normalizeCode(req.params.code)
    if (typeof req.body?.isActive !== 'boolean') return res.status(400).send({ message: 'isActive must be true or false.' })
    const { matchedCount } = await usersCollection.updateOne({ 'coupons.code': code }, { $set: { 'coupons.$.isActive': req.body.isActive } })
    if (!matchedCount) return res.status(404).send({ message: 'Coupon not found' })
    res.send({ message: req.body.isActive ? `${code} is on again.` : `${code} is turned off.` })
}))

router.delete('/:code', asyncHandler(async (req, res) => {
    const code = normalizeCode(req.params.code)
    const used = await ordersCollection.findOne({ 'coupon.code': code, paymentStatus: { $in: ['paid', 'pending'] } }, { projection: { _id: 1 } })
    if (used) return res.status(409).send({ message: 'This coupon is part of an order, so it can only be turned off.' })
    const { modifiedCount } = await usersCollection.updateOne({ 'coupons.code': code }, { $pull: { coupons: { code } } })
    if (!modifiedCount) return res.status(404).send({ message: 'Coupon not found' })
    res.send({ message: `Coupon ${code} deleted.` })
}))

export default router
