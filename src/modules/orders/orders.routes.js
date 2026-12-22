import { Router } from 'express'
import { ObjectId } from 'mongodb'
import { CLIENT_URL } from '../../config.js'
import { ordersCollection, paymentsCollection, productsCollection, usersCollection } from '../../db.js'
import verifyToken from '../../middleware/verifyToken.js'
import { verifyAdmin, verifyCustomer, verifySeller } from '../../middleware/verifyRole.js'
import {
    asyncHandler, cleanText, commissionOf, escapeRegex, getPagination, lastMonths, netOf, pageResult, roundMoney, toObjectId,
} from '../../utils/helpers.js'
import { requireStripe, stripe } from '../../utils/stripe.js'

const router = Router()
const ORDER_STATUSES = ['pending', 'completed', 'cancelled']
const PAYMENT_STATUSES = ['pending', 'paid', 'failed', 'cancelled']

const orderNumberOf = (id) => `PM-${String(id).slice(-8).toUpperCase()}`

// Prices always come from the database, never from the browser
const buildCart = async (productIds, user) => {
    const ids = [...new Set((Array.isArray(productIds) ? productIds : []).map(String))].map(toObjectId).filter(Boolean)
    if (!ids.length) return { error: 'Your cart is empty.' }
    if (ids.length > 20) return { error: 'You can check out up to 20 products at a time.' }

    const products = await productsCollection.find({ _id: { $in: ids }, status: 'approved' }).toArray()
    if (products.length !== ids.length) return { error: 'Some products in your cart are no longer available. Please refresh your cart.', status: 409 }

    const own = products.find((product) => product.sellerId.equals(user.id))
    if (own) return { error: `"${own.name}" is your own product.`, status: 409 }

    const owned = await ordersCollection.findOne(
        { buyerId: user.id, paymentStatus: 'paid', 'items.productId': { $in: ids } },
        { projection: { items: 1 } },
    )
    if (owned) {
        const item = owned.items.find((entry) => ids.some((id) => id.equals(entry.productId)))
        return { error: `You already own "${item.name}". Find it in My Purchases.`, status: 409 }
    }

    const items = ids.map((id) => {
        const product = products.find((entry) => entry._id.equals(id))
        const price = product.discountPrice ?? product.price
        return {
            productId: product._id,
            name: product.name,
            thumbnail: product.thumbnail,
            category: product.categoryName,
            fileType: product.fileType,
            sellerId: product.sellerId,
            sellerName: product.sellerName,
            regularPrice: product.price,
            price,
            quantity: 1,
            commission: commissionOf(price),
            net: netOf(price),
            downloadCount: 0,
            lastDownloadedAt: null,
        }
    })
    const subtotal = roundMoney(items.reduce((sum, item) => sum + item.regularPrice, 0))
    const total = roundMoney(items.reduce((sum, item) => sum + item.price, 0))
    return { items, subtotal, discount: roundMoney(subtotal - total), total }
}

// Order summary shown before payment (subtotal, discount, final amount)
router.post('/summary', verifyToken, verifyCustomer, asyncHandler(async (req, res) => {
    const cart = await buildCart(req.body?.productIds, req.user)
    if (cart.error) return res.status(cart.status || 400).send({ message: cart.error })
    res.send(cart)
}))

// Creates a pending order and a Stripe Checkout Session. The order turns paid only after Stripe confirms.
router.post('/checkout', verifyToken, verifyCustomer, requireStripe, asyncHandler(async (req, res) => {
    const cart = await buildCart(req.body?.productIds, req.user)
    if (cart.error) return res.status(cart.status || 400).send({ message: cart.error })

    const now = new Date()
    const orderId = new ObjectId()
    const order = {
        _id: orderId,
        orderNumber: orderNumberOf(orderId),
        buyerId: req.user.id,
        buyerName: req.user.name,
        buyerEmail: req.user.email,
        items: cart.items,
        subtotal: cart.subtotal,
        discount: cart.discount,
        total: cart.total,
        currency: 'usd',
        paymentStatus: 'pending',
        orderStatus: 'pending',
        createdAt: now,
        updatedAt: now,
    }

    const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        customer_email: req.user.email,
        client_reference_id: String(orderId),
        metadata: { orderId: String(orderId), buyerId: String(req.user.id) },
        line_items: cart.items.map((item) => ({
            quantity: 1,
            price_data: {
                currency: 'usd',
                unit_amount: Math.round(item.price * 100),
                product_data: { name: item.name, description: `${item.category} · ${item.fileType} · by ${item.sellerName}`.slice(0, 300) },
            },
        })),
        success_url: `${CLIENT_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${CLIENT_URL}/payment/cancelled?order=${orderId}`,
        expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
    })

    await ordersCollection.insertOne({ ...order, stripeSessionId: session.id })
    res.status(201).send({ url: session.url, orderId })
}))

// Called by the Cancelled page: closes the pending order and its Stripe session
router.post('/:id/cancel', verifyToken, asyncHandler(async (req, res) => {
    const id = toObjectId(req.params.id)
    const order = id && await ordersCollection.findOne({ _id: id })
    if (!order) return res.status(404).send({ message: 'Order not found' })
    if (!order.buyerId.equals(req.user.id)) return res.status(403).send({ message: 'This order belongs to another account.' })
    if (order.paymentStatus !== 'pending') return res.send({ message: 'Order already closed.', order })

    if (stripe && order.stripeSessionId) {
        try {
            const session = await stripe.checkout.sessions.retrieve(order.stripeSessionId)
            if (session.status === 'open') await stripe.checkout.sessions.expire(order.stripeSessionId)
        } catch (error) {
            console.error('Could not expire the Stripe session:', error.message)
        }
    }
    await ordersCollection.updateOne(
        { _id: id, paymentStatus: 'pending' },
        { $set: { paymentStatus: 'cancelled', orderStatus: 'cancelled', updatedAt: new Date() } },
    )
    res.send({ message: 'Payment cancelled. Nothing was charged.', order: { ...order, paymentStatus: 'cancelled', orderStatus: 'cancelled' } })
}))

// The signed-in user's orders
router.get('/mine', verifyToken, asyncHandler(async (req, res) => {
    const pagination = getPagination(req.query, 10)
    const filter = { buyerId: req.user.id }
    if (PAYMENT_STATUSES.includes(req.query.paymentStatus)) filter.paymentStatus = req.query.paymentStatus

    const [orders, total] = await Promise.all([
        ordersCollection.find(filter).sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).toArray(),
        ordersCollection.countDocuments(filter),
    ])

    // Product update notices: a purchased product changed after it was bought
    const productIds = orders.flatMap((order) => order.items.map((item) => item.productId))
    const products = productIds.length
        ? await productsCollection.find({ _id: { $in: productIds } }, { projection: { lastUpdatedAt: 1, updateNote: 1, status: 1 } }).toArray()
        : []
    const withUpdates = orders.map((order) => ({
        ...order,
        items: order.items.map((item) => {
            const product = products.find((entry) => entry._id.equals(item.productId))
            const updatedAfterPurchase = order.paidAt && product?.lastUpdatedAt && product.lastUpdatedAt > order.paidAt
            return { ...item, update: updatedAfterPurchase ? { at: product.lastUpdatedAt, note: product.updateNote } : null }
        }),
    }))
    res.send(pageResult('orders', withUpdates, total, pagination))
}))

// Product ids the user has paid for (buy buttons, review eligibility)
router.get('/owned', verifyToken, asyncHandler(async (req, res) => {
    const ids = await ordersCollection.distinct('items.productId', { buyerId: req.user.id, paymentStatus: 'paid' })
    res.send(ids.map(String))
}))

// ---------- Seller ----------

const sellerItemsPipeline = (sellerId) => [
    { $match: { paymentStatus: 'paid', 'items.sellerId': sellerId } },
    { $unwind: '$items' },
    { $match: { 'items.sellerId': sellerId } },
]

router.get('/seller/sales', verifyToken, verifySeller, asyncHandler(async (req, res) => {
    const pagination = getPagination(req.query, 10)
    const match = sellerItemsPipeline(req.user.id)
    const productId = toObjectId(req.query.productId)
    if (productId) match.push({ $match: { 'items.productId': productId } })

    const [result] = await ordersCollection.aggregate([
        ...match,
        { $sort: { paidAt: -1 } },
        {
            $facet: {
                sales: [
                    { $skip: pagination.skip },
                    { $limit: pagination.limit },
                    {
                        $project: {
                            _id: 0, orderId: '$_id', orderNumber: 1, purchasedAt: '$paidAt', buyerName: 1,
                            productId: '$items.productId', product: '$items.name', thumbnail: '$items.thumbnail',
                            quantity: '$items.quantity', gross: '$items.price', commission: '$items.commission', net: '$items.net',
                        },
                    },
                ],
                total: [{ $count: 'count' }],
            },
        },
    ]).toArray()
    res.send(pageResult('sales', result.sales, result.total[0]?.count || 0, pagination))
}))

router.get('/seller/earnings', verifyToken, verifySeller, asyncHandler(async (req, res) => {
    const months = lastMonths(12)
    const [result] = await ordersCollection.aggregate([
        ...sellerItemsPipeline(req.user.id),
        {
            $facet: {
                totals: [{ $group: { _id: null, gross: { $sum: '$items.price' }, commission: { $sum: '$items.commission' }, net: { $sum: '$items.net' }, sales: { $sum: '$items.quantity' } } }],
                monthly: [
                    { $match: { paidAt: { $gte: months[0].start } } },
                    { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$paidAt' } }, gross: { $sum: '$items.price' }, commission: { $sum: '$items.commission' }, net: { $sum: '$items.net' }, sales: { $sum: '$items.quantity' } } },
                ],
                history: [
                    { $sort: { paidAt: -1 } },
                    { $limit: 50 },
                    { $project: { _id: 0, orderNumber: 1, paidAt: 1, product: '$items.name', gross: '$items.price', commission: '$items.commission', net: '$items.net' } },
                ],
            },
        },
    ]).toArray()

    const totals = result.totals[0] || { gross: 0, commission: 0, net: 0, sales: 0 }
    res.send({
        totals: { gross: roundMoney(totals.gross), commission: roundMoney(totals.commission), net: roundMoney(totals.net), sales: totals.sales },
        monthly: months.map(({ key }) => {
            const month = result.monthly.find((entry) => entry._id === key)
            return { month: key, gross: roundMoney(month?.gross || 0), commission: roundMoney(month?.commission || 0), net: roundMoney(month?.net || 0), sales: month?.sales || 0 }
        }),
        history: result.history,
    })
}))

// ---------- Admin ----------

router.get('/admin', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const pagination = getPagination(req.query, 10)
    const filter = {}
    if (ORDER_STATUSES.includes(req.query.status)) filter.orderStatus = req.query.status
    if (PAYMENT_STATUSES.includes(req.query.paymentStatus)) filter.paymentStatus = req.query.paymentStatus

    const q = cleanText(req.query.q)
    if (q) {
        const pattern = { $regex: escapeRegex(q), $options: 'i' }
        const or = [{ orderNumber: pattern }, { buyerEmail: pattern }]
        if (toObjectId(q)) or.push({ _id: toObjectId(q) })
        filter.$or = or
    }

    const [orders, total] = await Promise.all([
        ordersCollection.find(filter).sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).toArray(),
        ordersCollection.countDocuments(filter),
    ])
    res.send(pageResult('orders', orders, total, pagination))
}))

// One order with its payment: the buyer who placed it, or an admin. Admins can view but never mark paid.
router.get('/:id', verifyToken, asyncHandler(async (req, res) => {
    const id = toObjectId(req.params.id)
    const order = id && await ordersCollection.findOne({ _id: id })
    if (!order) return res.status(404).send({ message: 'Order not found' })
    if (!order.buyerId.equals(req.user.id) && req.user.role !== 'admin') {
        return res.status(403).send({ message: 'You can only view your own orders.' })
    }
    const [payment, buyer] = await Promise.all([
        paymentsCollection.findOne({ orderId: id }),
        req.user.role === 'admin' ? usersCollection.findOne({ _id: order.buyerId }, { projection: { name: 1, email: 1, image: 1 } }) : null,
    ])
    res.send({ ...order, payment, buyer })
}))

export default router
