import { GridFSBucket, MongoClient } from 'mongodb'
import { DB_NAME } from './config.js'

if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is missing in the environment variables')
}

// Every serverless copy keeps its own pool, and the free Atlas plan allows 500 connections in total
const client = new MongoClient(process.env.MONGODB_URI, {
    maxPoolSize: 5,
    maxIdleTimeMS: 10000,
    serverSelectionTimeoutMS: 8000,
})
const db = client.db(DB_NAME)

// users, session and jwks are managed by Better Auth in the Next.js app; the server reads and updates users
export const usersCollection = db.collection('users')
export const sessionsCollection = db.collection('session')
export const jwksCollection = db.collection('jwks')

// The six PixelMart collections
export const categoriesCollection = db.collection('categories')
export const productsCollection = db.collection('products')
export const ordersCollection = db.collection('orders')
export const paymentsCollection = db.collection('payments')
export const reviewsCollection = db.collection('reviews')

// Private product files (GridFS keeps them in productFiles.files and productFiles.chunks)
export const productFiles = new GridFSBucket(db, { bucketName: 'productFiles' })
export const productFilesCollection = db.collection('productFiles.files')

export const connectToMongoDB = async () => {
    await client.connect()
    console.log('Connected to MongoDB')
}

// Vercel can freeze and resume an instance with a closed connection; reopen it before each request
export const ensureConnected = (req, res, next) => {
    client.connect().then(() => next(), next)
}

// Indexes for the fields the API filters and sorts on most
export const createIndexes = async () => {
    await Promise.all([
        usersCollection.createIndex({ role: 1, createdAt: -1 }),
        usersCollection.createIndex({ 'sellerApplication.status': 1 }),
        usersCollection.createIndex({ 'verification.status': 1 }, { sparse: true }),
        usersCollection.createIndex({ 'coupons.code': 1 }, { unique: true, partialFilterExpression: { 'coupons.code': { $exists: true } } }),
        categoriesCollection.createIndex({ slug: 1 }, { unique: true }),
        productsCollection.createIndex({ status: 1, createdAt: -1 }),
        productsCollection.createIndex({ status: 1, category: 1, finalPrice: 1 }),
        productsCollection.createIndex({ status: 1, totalSales: -1 }),
        productsCollection.createIndex({ status: 1, avgRating: -1 }),
        productsCollection.createIndex({ sellerId: 1, createdAt: -1 }),
        productsCollection.createIndex({ fileKey: 1 }),
        ordersCollection.createIndex({ buyerId: 1, createdAt: -1 }),
        ordersCollection.createIndex({ 'items.sellerId': 1, paymentStatus: 1 }),
        ordersCollection.createIndex({ paymentStatus: 1, paidAt: -1 }),
        ordersCollection.createIndex({ 'coupon.code': 1, paymentStatus: 1 }, { partialFilterExpression: { 'coupon.code': { $exists: true } } }),
        ordersCollection.createIndex({ stripeSessionId: 1 }, { unique: true, sparse: true }),
        paymentsCollection.createIndex({ transactionId: 1 }, { unique: true }),
        paymentsCollection.createIndex({ status: 1, validatedAt: -1 }),
        reviewsCollection.createIndex({ productId: 1, buyerId: 1 }, { unique: true }),
        reviewsCollection.createIndex({ productId: 1, status: 1, createdAt: -1 }),
        reviewsCollection.createIndex({ sellerId: 1, createdAt: -1 }),
    ])
}

export default client
