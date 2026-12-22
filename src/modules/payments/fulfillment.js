import { ordersCollection, paymentsCollection, productsCollection } from '../../db.js'
import { roundMoney } from '../../utils/helpers.js'

// Marks an order paid from a Stripe Checkout Session that Stripe itself reported as paid.
// Safe to run twice (webhook and success page): only the first call changes anything.
export const fulfillOrder = async (session, method, eventId = null) => {
    const orderId = session.metadata?.orderId
    if (!orderId || session.payment_status !== 'paid') return null

    const order = await ordersCollection.findOne({ stripeSessionId: session.id })
    if (!order) return null
    if (roundMoney((session.amount_total || 0) / 100) !== order.total) {
        console.error(`Amount mismatch for order ${order._id}`)
        return null
    }

    const now = new Date()
    const transactionId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id || session.id
    const updated = await ordersCollection.findOneAndUpdate(
        { _id: order._id, paymentStatus: { $ne: 'paid' } },
        { $set: { paymentStatus: 'paid', orderStatus: 'completed', transactionId, paidAt: now, updatedAt: now } },
        { returnDocument: 'after' },
    )
    if (!updated) return order // already fulfilled

    try {
        await paymentsCollection.insertOne({
            transactionId,
            orderId: order._id,
            buyerId: order.buyerId,
            buyerName: order.buyerName,
            buyerEmail: order.buyerEmail,
            gateway: 'stripe',
            amount: order.total,
            currency: session.currency || 'usd',
            status: 'succeeded',
            validatedAt: now,
            // Support and audit details only. No card numbers or other sensitive data are stored.
            validation: {
                method,
                eventId,
                checkoutSessionId: session.id,
                sessionStatus: session.status,
                paymentStatus: session.payment_status,
                amountTotal: session.amount_total,
                livemode: Boolean(session.livemode),
            },
            createdAt: now,
        })
    } catch (error) {
        if (error.code !== 11000) throw error // 11000: the payment was recorded already
    }

    await productsCollection.bulkWrite(order.items.map((item) => ({
        updateOne: { filter: { _id: item.productId }, update: { $inc: { totalSales: item.quantity || 1 } } },
    })))
    return updated
}

// Stripe says the session ended without payment
export const closeUnpaidOrder = async (session, paymentStatus) => {
    const now = new Date()
    await ordersCollection.updateOne(
        { stripeSessionId: session.id, paymentStatus: 'pending' },
        { $set: { paymentStatus, orderStatus: 'cancelled', updatedAt: now } },
    )
}
