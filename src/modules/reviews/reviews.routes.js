import { Router } from 'express'
import { ordersCollection, productsCollection, reviewsCollection, usersCollection } from '../../db.js'
import verifyToken from '../../middleware/verifyToken.js'
import { verifyAdmin, verifySeller } from '../../middleware/verifyRole.js'
import { asyncHandler, buildSearch, cleanText, getPagination, pageResult, toObjectId } from '../../utils/helpers.js'

const router = Router()

// Recalculates a product's rating from its active reviews with an aggregation
export const refreshProductRating = async (productId) => {
    const [stats] = await reviewsCollection.aggregate([
        { $match: { productId, status: 'active' } },
        { $group: { _id: null, avgRating: { $avg: '$rating' }, reviewCount: { $sum: 1 } } },
    ]).toArray()
    await productsCollection.updateOne({ _id: productId }, {
        $set: { avgRating: stats ? Math.round(stats.avgRating * 10) / 10 : 0, reviewCount: stats?.reviewCount || 0 },
    })
}

const validateReview = (body) => {
    const rating = Number(body.rating)
    const comment = cleanText(body.comment)
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return { error: 'Rating must be a whole number from 1 to 5.' }
    if (comment.length < 10 || comment.length > 600) return { error: 'Review must be 10 to 600 characters.' }
    return { data: { rating, comment } }
}

const hasPaidFor = (userId, productId) => ordersCollection.findOne(
    { buyerId: userId, paymentStatus: 'paid', 'items.productId': productId },
    { projection: { _id: 1 } },
)

// Latest genuine reviews for the home page
router.get('/latest', asyncHandler(async (req, res) => {
    const reviews = await reviewsCollection.find({ status: 'active' })
        .sort({ rating: -1, createdAt: -1 }).limit(6).toArray()
    res.send(reviews)
}))

router.get('/product/:productId', asyncHandler(async (req, res) => {
    const productId = toObjectId(req.params.productId)
    if (!productId) return res.status(404).send({ message: 'Product not found' })
    const reviews = await reviewsCollection.find({ productId, status: 'active' }).sort({ createdAt: -1 }).limit(50).toArray()
    res.send(reviews)
}))

// Whether the signed-in user may review this product, and their existing review
router.get('/eligibility/:productId', verifyToken, asyncHandler(async (req, res) => {
    const productId = toObjectId(req.params.productId)
    const product = productId && await productsCollection.findOne({ _id: productId }, { projection: { sellerId: 1 } })
    if (!product) return res.status(404).send({ message: 'Product not found' })

    const [purchased, review] = await Promise.all([
        hasPaidFor(req.user.id, productId),
        reviewsCollection.findOne({ productId, buyerId: req.user.id }),
    ])
    const isSeller = product.sellerId.equals(req.user.id)
    res.send({
        purchased: Boolean(purchased),
        review,
        canReview: Boolean(purchased) && !isSeller && !review,
        reason: isSeller ? 'own_product' : !purchased ? 'not_purchased' : review ? 'already_reviewed' : null,
    })
}))

// One review per purchased product; sellers can never review their own products
router.post('/', verifyToken, asyncHandler(async (req, res) => {
    const productId = toObjectId(req.body?.productId)
    const product = productId && await productsCollection.findOne({ _id: productId })
    if (!product) return res.status(404).send({ message: 'Product not found' })
    if (product.sellerId.equals(req.user.id)) return res.status(403).send({ message: 'You cannot review your own product.' })
    if (!await hasPaidFor(req.user.id, productId)) return res.status(403).send({ message: 'Only verified buyers can review this product.' })

    const { data, error } = validateReview(req.body)
    if (error) return res.status(400).send({ message: error })

    const now = new Date()
    try {
        await reviewsCollection.insertOne({
            ...data,
            productId,
            productName: product.name,
            productThumbnail: product.thumbnail,
            sellerId: product.sellerId,
            buyerId: req.user.id,
            buyerName: req.user.name,
            buyerImage: req.user.image,
            verifiedPurchase: true,
            status: 'active',
            moderationReason: null,
            createdAt: now,
            updatedAt: now,
        })
    } catch (insertError) {
        if (insertError.code === 11000) return res.status(409).send({ message: 'You already reviewed this product.' })
        throw insertError
    }
    await refreshProductRating(productId)
    res.status(201).send({ message: 'Thanks for your review.' })
}))

const findOwnReview = async (req, res) => {
    const id = toObjectId(req.params.id)
    const review = id && await reviewsCollection.findOne({ _id: id })
    if (!review) {
        res.status(404).send({ message: 'Review not found' })
        return null
    }
    if (!review.buyerId.equals(req.user.id)) {
        res.status(403).send({ message: 'You can only change your own reviews.' })
        return null
    }
    if (review.status === 'removed') {
        res.status(403).send({ message: 'This review was removed by a moderator.' })
        return null
    }
    return review
}

router.patch('/:id', verifyToken, asyncHandler(async (req, res) => {
    const review = await findOwnReview(req, res)
    if (!review) return
    const { data, error } = validateReview(req.body)
    if (error) return res.status(400).send({ message: error })
    await reviewsCollection.updateOne({ _id: review._id }, { $set: { ...data, updatedAt: new Date() } })
    await refreshProductRating(review.productId)
    res.send({ message: 'Review updated.' })
}))

router.delete('/:id', verifyToken, asyncHandler(async (req, res) => {
    const review = await findOwnReview(req, res)
    if (!review) return
    await reviewsCollection.deleteOne({ _id: review._id })
    await refreshProductRating(review.productId)
    res.send({ message: 'Review deleted.' })
}))

router.get('/mine', verifyToken, asyncHandler(async (req, res) => {
    const reviews = await reviewsCollection.find({ buyerId: req.user.id }).sort({ createdAt: -1 }).toArray()
    res.send(reviews)
}))

// Purchased products the user has not reviewed yet (My Reviews "write a review" list)
router.get('/pending', verifyToken, asyncHandler(async (req, res) => {
    const [orders, reviewed] = await Promise.all([
        ordersCollection.find({ buyerId: req.user.id, paymentStatus: 'paid' }, { projection: { items: 1, paidAt: 1 } }).toArray(),
        reviewsCollection.distinct('productId', { buyerId: req.user.id }),
    ])
    const reviewedIds = new Set(reviewed.map(String))
    const seen = new Set()
    const items = orders.flatMap((order) => order.items.map((item) => ({ ...item, paidAt: order.paidAt })))
        .filter((item) => !reviewedIds.has(String(item.productId)) && !item.sellerId.equals(req.user.id))
        .filter((item) => (seen.has(String(item.productId)) ? false : seen.add(String(item.productId))))
        .map(({ productId, name, thumbnail, category, paidAt }) => ({ productId, name, thumbnail, category, paidAt }))
    res.send(items)
}))

// Reviews of the seller's own products, filterable by product and rating. Sellers cannot edit them.
router.get('/seller', verifyToken, verifySeller, asyncHandler(async (req, res) => {
    const pagination = getPagination(req.query, 10)
    const filter = { sellerId: req.user.id, status: 'active' }
    const productId = toObjectId(req.query.productId)
    if (productId) filter.productId = productId
    const rating = Number(req.query.rating)
    if (Number.isInteger(rating) && rating >= 1 && rating <= 5) filter.rating = rating

    const [reviews, total] = await Promise.all([
        reviewsCollection.find(filter).sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).toArray(),
        reviewsCollection.countDocuments(filter),
    ])
    res.send(pageResult('reviews', reviews, total, pagination))
}))

router.get('/admin', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const pagination = getPagination(req.query, 10)
    const filter = {}
    if (['active', 'removed'].includes(req.query.status)) filter.status = req.query.status
    const rating = Number(req.query.rating)
    if (Number.isInteger(rating) && rating >= 1 && rating <= 5) filter.rating = rating
    const search = buildSearch(req.query.q, ['productName', 'buyerName', 'comment'])
    if (search) Object.assign(filter, search)

    const [reviews, total] = await Promise.all([
        reviewsCollection.find(filter).sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).toArray(),
        reviewsCollection.countDocuments(filter),
    ])
    res.send(pageResult('reviews', reviews, total, pagination))
}))

// Moderation keeps the review on record with the reason, hidden from the product page
router.patch('/:id/remove', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const id = toObjectId(req.params.id)
    const reason = cleanText(req.body?.reason)
    if (reason.length < 5) return res.status(400).send({ message: 'Please give a moderation reason (at least 5 characters).' })

    const review = id && await reviewsCollection.findOne({ _id: id })
    if (!review) return res.status(404).send({ message: 'Review not found' })
    if (review.status === 'removed') return res.status(409).send({ message: 'This review was already removed.' })

    const moderator = await usersCollection.findOne({ _id: req.user.id }, { projection: { name: 1 } })
    await reviewsCollection.updateOne({ _id: id }, {
        $set: { status: 'removed', moderationReason: reason, removedAt: new Date(), removedBy: moderator?.name || 'Admin' },
    })
    await refreshProductRating(review.productId)
    res.send({ message: 'Review removed.' })
}))

export default router
