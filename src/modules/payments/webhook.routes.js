import express, { Router } from 'express'
import { stripe } from '../../utils/stripe.js'
import { closeUnpaidOrder, fulfillOrder } from './fulfillment.js'

const router = Router()

// Stripe signs every event; only verified events can mark an order paid.
// Mounted before express.json() because the signature check needs the raw body.
router.post('/', express.raw({ type: 'application/json' }), async (req, res) => {
    if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
        return res.status(503).send({ message: 'Webhook is not configured' })
    }

    let event
    try {
        event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET)
    } catch (error) {
        return res.status(400).send({ message: `Webhook signature check failed: ${error.message}` })
    }

    try {
        const session = event.data.object
        if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
            await fulfillOrder(session, 'webhook', event.id)
        } else if (event.type === 'checkout.session.async_payment_failed') {
            await closeUnpaidOrder(session, 'failed', 'webhook', event.id)
        } else if (event.type === 'checkout.session.expired') {
            await closeUnpaidOrder(session, 'cancelled')
        }
        res.send({ received: true })
    } catch (error) {
        console.error('Webhook handling failed:', error)
        res.status(500).send({ message: 'Webhook handling failed' }) // Stripe retries
    }
})

export default router
