import Stripe from 'stripe'

// Payments stay off (503) until STRIPE_SECRET_KEY is set, instead of crashing the server
export const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null

export const requireStripe = (req, res, next) => {
    if (!stripe) return res.status(503).send({ message: 'Payments are not configured on the server yet.' })
    next()
}
