import client, { ordersCollection, paymentsCollection, productsCollection } from '../../db.js'
import { roundMoney, toObjectId } from '../../utils/helpers.js'
import { stripe } from '../../utils/stripe.js'

const transactionIdOf = (session) => (typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id) || session.id

const findOrderOf = (session) => {
    const orderId = toObjectId(session.metadata?.orderId)
    return orderId ? ordersCollection.findOne({ _id: orderId, stripeSessionId: session.id }) : null
}

// Support and audit details only. No card numbers or other sensitive data are stored.
const paymentRecord = (session, order, { status, method, eventId, now }) => ({
    orderId: order._id,
    buyerId: order.buyerId,
    buyerName: order.buyerName,
    buyerEmail: order.buyerEmail,
    gateway: 'stripe',
    amount: order.total,
    currency: session.currency || 'usd',
    status,
    validatedAt: now,
    validation: {
        method,
        eventId,
        checkoutSessionId: session.id,
        sessionStatus: session.status,
        paymentStatus: session.payment_status,
        amountTotal: session.amount_total,
        livemode: Boolean(session.livemode),
    },
})

// Marks an order paid from a Stripe Checkout Session that Stripe itself reported as paid.
// The order, the payment and the sales counts change in one transaction, so a crash can never leave half of them.
// Safe to run twice (webhook, success page, recheck): only the first call changes anything.
export const fulfillOrder = async (session, method, eventId = null) => {
    if (session.payment_status !== 'paid') return null
    const order = await findOrderOf(session)
    if (!order) return null
    if (roundMoney((session.amount_total || 0) / 100) !== order.total) {
        console.error(`Amount mismatch for order ${order._id}`)
        return null
    }

    const transactionId = transactionIdOf(session)
    await client.withSession((dbSession) => dbSession.withTransaction(async () => {
        const now = new Date()
        const options = { session: dbSession }
        const { modifiedCount } = await ordersCollection.updateOne(
            { _id: order._id, paymentStatus: { $ne: 'paid' } },
            { $set: { paymentStatus: 'paid', orderStatus: 'completed', transactionId, paidAt: now, updatedAt: now } },
            options,
        )
        if (!modifiedCount) return // already fulfilled

        await paymentsCollection.updateOne(
            { transactionId },
            { $set: paymentRecord(session, order, { status: 'succeeded', method, eventId, now }), $setOnInsert: { createdAt: now } },
            { ...options, upsert: true },
        )
        await productsCollection.updateMany(
            { _id: { $in: order.items.map((item) => item.productId) } },
            { $inc: { totalSales: 1 } },
            options,
        )
    }))
    return ordersCollection.findOne({ _id: order._id })
}

// Stripe says the session ended without payment. A failed payment is also logged for support.
export const closeUnpaidOrder = async (session, paymentStatus, method = 'webhook', eventId = null) => {
    const order = await findOrderOf(session)
    if (!order) return
    const now = new Date()
    const { modifiedCount } = await ordersCollection.updateOne(
        { _id: order._id, paymentStatus: 'pending' },
        { $set: { paymentStatus, orderStatus: 'cancelled', updatedAt: now } },
    )
    if (modifiedCount && paymentStatus === 'failed') {
        await paymentsCollection.updateOne(
            { transactionId: transactionIdOf(session) },
            { $setOnInsert: { ...paymentRecord(session, order, { status: 'failed', method, eventId, now }), createdAt: now } },
            { upsert: true },
        )
    }
}

// Asks Stripe what really happened to an unpaid order and brings the order in line with it. This repairs orders
// whose buyer paid and closed the tab before the webhook or the success page could confirm them.
// expireOpen also ends a checkout page that is still open, so it can no longer be paid.
export const syncWithStripe = async (order, method, { expireOpen = false } = {}) => {
    if (order.paymentStatus === 'paid') return order
    if (!stripe) return order

    const close = () => ordersCollection.updateOne(
        { _id: order._id, paymentStatus: 'pending' },
        { $set: { paymentStatus: 'cancelled', orderStatus: 'cancelled', updatedAt: new Date() } },
    )

    if (!order.stripeSessionId) {
        await close()
    } else {
        try {
            let session = await stripe.checkout.sessions.retrieve(order.stripeSessionId)
            if (session.status === 'open' && expireOpen) {
                // Expiring fails if the buyer paid a moment ago; the fresh session then says so
                session = await stripe.checkout.sessions.expire(order.stripeSessionId)
                    .catch(() => stripe.checkout.sessions.retrieve(order.stripeSessionId))
            }
            if (session.payment_status === 'paid') await fulfillOrder(session, method)
            else if (session.status === 'expired') await close()
        } catch (error) {
            // The session belongs to an old or different Stripe account, so nobody can pay it here
            if (error.code !== 'resource_missing') throw error
            await close()
        }
    }
    return ordersCollection.findOne({ _id: order._id })
}
