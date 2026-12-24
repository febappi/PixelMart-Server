import 'dotenv/config'
import cors from 'cors'
import express from 'express'
import { CLIENT_URL } from './src/config.js'
import { connectToMongoDB, createIndexes, ensureConnected } from './src/db.js'
import aiRouter from './src/modules/ai/ai.routes.js'
import categoriesRouter from './src/modules/categories/categories.routes.js'
import couponsRouter from './src/modules/coupons/coupons.routes.js'
import filesRouter from './src/modules/files/files.routes.js'
import inboxRouter from './src/modules/inbox/inbox.routes.js'
import ordersRouter from './src/modules/orders/orders.routes.js'
import paymentsRouter from './src/modules/payments/payments.routes.js'
import webhookRouter from './src/modules/payments/webhook.routes.js'
import productsRouter from './src/modules/products/products.routes.js'
import reviewsRouter from './src/modules/reviews/reviews.routes.js'
import sellerApplicationsRouter from './src/modules/sellerApplications/sellerApplications.routes.js'
import statsRouter from './src/modules/stats/stats.routes.js'
import usersRouter from './src/modules/users/users.routes.js'
import verificationsRouter from './src/modules/verifications/verifications.routes.js'

const app = express()
const PORT = process.env.PORT || 5000

app.set('trust proxy', 1)
app.disable('x-powered-by')
// Content-Disposition is exposed so the browser can read the download's file name
app.use(cors({ origin: CLIENT_URL, exposedHeaders: ['Content-Disposition'] }))
app.use(ensureConnected)
// Stripe needs the raw body to check its signature, so the webhook goes before express.json()
app.use('/payments/webhook', webhookRouter)
app.use(express.json({ limit: '200kb' }))

app.get('/', (req, res) => {
    res.send({ message: 'PixelMart server is running' })
})

app.use('/categories', categoriesRouter)
app.use('/products', productsRouter)
app.use('/files', filesRouter)
app.use('/users', usersRouter)
app.use('/seller-applications', sellerApplicationsRouter)
app.use('/orders', ordersRouter)
app.use('/payments', paymentsRouter)
app.use('/reviews', reviewsRouter)
app.use('/stats', statsRouter)
app.use('/ai', aiRouter)
app.use('/coupons', couponsRouter)
app.use('/verifications', verificationsRouter)
app.use('/inbox', inboxRouter)

app.use((req, res) => {
    res.status(404).send({ message: 'Route not found' })
})

app.use((error, req, res, next) => {
    if (error.type === 'entity.parse.failed') return res.status(400).send({ message: 'Invalid JSON body' })
    if (error.type === 'entity.too.large') return res.status(413).send({ message: 'Request body is too large' })
    console.error(error)
    res.status(500).send({ message: 'Something went wrong on the server' })
})

try {
    await connectToMongoDB()
} catch (error) {
    console.error('MongoDB connection failed:', error.message)
    if (!process.env.VERCEL) process.exit(1)
    throw error
}

// Indexes are set up when the server runs locally, not on every serverless cold start
if (!process.env.VERCEL) {
    createIndexes().catch((error) => console.error('Index setup failed:', error.message))
    app.listen(PORT, () => console.log(`PixelMart server running on port ${PORT}`))
}

export default app // Vercel runs the exported app as a serverless function
