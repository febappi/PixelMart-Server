import Stripe from 'stripe'
import { CLIENT_URL } from '../config.js'

// Payments stay off (503) until STRIPE_SECRET_KEY is set, instead of crashing the server
export const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null

export const requireStripe = (req, res, next) => {
    if (!stripe) return res.status(503).send({ message: 'Payments are not configured on the server yet.' })
    next()
}

// Shown on Stripe's payment page. The Stripe account is shared with another project,
// so each checkout carries PixelMart's own name, icon and colours.
export const CHECKOUT_BRANDING = {
    display_name: 'PixelMart',
    background_color: '#0b0f14',
    button_color: '#c0f550',
    border_style: 'rounded',
    // Stripe can only load the icon from a public address
    ...(CLIENT_URL.startsWith('https://') && { icon: { type: 'url', url: `${CLIENT_URL}/apple-icon.png` } }),
}
