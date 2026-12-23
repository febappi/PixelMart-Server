import { Router } from 'express'
import { ordersCollection, paymentsCollection } from '../../db.js'
import verifyToken from '../../middleware/verifyToken.js'
import { verifyAdmin } from '../../middleware/verifyRole.js'
import { asyncHandler, cleanText, escapeRegex, getPagination, pageResult } from '../../utils/helpers.js'
import { requireStripe, stripe } from '../../utils/stripe.js'
import { closeUnpaidOrder, fulfillOrder } from './fulfillment.js'

const router = Router()

// The success page asks the server to confirm with Stripe; the browser's word is never trusted
router.get('/verify', verifyToken, requireStripe, asyncHandler(async (req, res) => {
    const sessionId = cleanText(req.query.session_id)
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return res.status(400).send({ message: 'Invalid payment session.' })

    const order = await ordersCollection.findOne({ stripeSessionId: sessionId })
    if (!order) return res.status(404).send({ message: 'Order not found.' })
    if (!order.buyerId.equals(req.user.id)) return res.status(403).send({ message: 'This order belongs to another account.' })
    if (order.paymentStatus === 'paid') return res.send({ status: 'paid', order })

    const session = await stripe.checkout.sessions.retrieve(sessionId)
    if (session.payment_status === 'paid') {
        const paidOrder = await fulfillOrder(session, 'success_page')
        // No order back means the amounts differ: nothing unlocks and support has to look at it
        return res.send(paidOrder ? { status: 'paid', order: paidOrder } : { status: 'pending', order })
    }
    if (session.status === 'expired') {
        await closeUnpaidOrder(session, 'failed', 'success_page')
        return res.send({ status: 'failed', order: { ...order, paymentStatus: 'failed' } })
    }
    res.send({ status: 'pending', order })
}))

// Admin payment log: search by transaction id, filter by status
router.get('/admin', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const pagination = getPagination(req.query, 10)
    const filter = {}
    if (['succeeded', 'failed'].includes(req.query.status)) filter.status = req.query.status
    const q = cleanText(req.query.q)
    if (q) filter.transactionId = { $regex: escapeRegex(q), $options: 'i' }

    const [payments, total] = await Promise.all([
        paymentsCollection.find(filter).sort({ validatedAt: -1 }).skip(pagination.skip).limit(pagination.limit).toArray(),
        paymentsCollection.countDocuments(filter),
    ])
    res.send(pageResult('payments', payments, total, pagination))
}))

export default router
