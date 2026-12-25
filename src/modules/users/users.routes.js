import { Router } from 'express'
import { ROLES } from '../../config.js'
import { productsCollection, reviewsCollection, sessionsCollection, usersCollection } from '../../db.js'
import verifyToken from '../../middleware/verifyToken.js'
import { verifyAdmin } from '../../middleware/verifyRole.js'
import { asyncHandler, buildSearch, cleanText, getPagination, isHttpUrl, pageResult, toObjectId } from '../../utils/helpers.js'
import { LISTED, PRIVATE_FIELDS, syncSellerListings } from '../products/listings.js'

const router = Router()

const PROFILE_PROJECTION = { name: 1, email: 1, image: 1, role: 1, isBlocked: 1, phone: 1, bio: 1, storeName: 1, website: 1, createdAt: 1, sellerApplication: 1 }
const PUBLIC_SELLER_PROJECTION = { name: 1, image: 1, bio: 1, storeName: 1, website: 1, createdAt: 1, 'verification.status': 1 }

router.get('/me', verifyToken, asyncHandler(async (req, res) => {
    const user = await usersCollection.findOne({ _id: req.user.id }, { projection: PROFILE_PROJECTION })
    res.send(user)
}))

// Only these fields can be changed by the user. Role, account status and email are never read from the body.
router.patch('/me', verifyToken, asyncHandler(async (req, res) => {
    const update = {}
    const body = req.body || {}

    if (body.name !== undefined) {
        const name = cleanText(body.name)
        if (name.length < 2 || name.length > 60) return res.status(400).send({ message: 'Name must be 2 to 60 characters.' })
        update.name = name
    }
    if (body.image !== undefined) {
        if (body.image && !isHttpUrl(body.image)) return res.status(400).send({ message: 'Profile image must be a valid link.' })
        update.image = body.image ? body.image.trim() : null
    }
    if (body.phone !== undefined) {
        const phone = cleanText(body.phone)
        if (phone && !/^\+?[\d\s()-]{7,20}$/.test(phone)) return res.status(400).send({ message: 'Please enter a valid phone number.' })
        update.phone = phone || null
    }
    if (body.bio !== undefined) {
        const bio = cleanText(body.bio)
        if (bio.length > 300) return res.status(400).send({ message: 'Bio can be at most 300 characters.' })
        update.bio = bio || null
    }
    if (req.user.role === 'seller') {
        if (body.storeName !== undefined) {
            const storeName = cleanText(body.storeName)
            if (storeName.length < 2 || storeName.length > 60) return res.status(400).send({ message: 'Store name must be 2 to 60 characters.' })
            update.storeName = storeName
        }
        if (body.website !== undefined) {
            if (body.website && !isHttpUrl(body.website)) return res.status(400).send({ message: 'Website must be a valid link.' })
            update.website = body.website ? body.website.trim() : null
        }
    }
    if (!Object.keys(update).length) return res.status(400).send({ message: 'Nothing to update.' })

    update.updatedAt = new Date()
    await usersCollection.updateOne({ _id: req.user.id }, { $set: update })

    // Keep the seller name shown on product cards in step
    if (req.user.role === 'seller') await syncSellerListings(req.user.id)
    // Reviews carry a copy of their writer's name and photo, so a new one reaches them too
    const reviewer = {}
    if ('name' in update) reviewer.buyerName = update.name
    if ('image' in update) reviewer.buyerImage = update.image
    if (Object.keys(reviewer).length) await reviewsCollection.updateMany({ buyerId: req.user.id }, { $set: reviewer })
    res.send({ message: 'Profile updated.' })
}))

// Wishlist (optional feature): product ids embedded in the user document; $addToSet prevents duplicates
router.get('/me/wishlist', verifyToken, asyncHandler(async (req, res) => {
    const user = await usersCollection.findOne({ _id: req.user.id }, { projection: { wishlist: 1 } })
    const ids = user?.wishlist || []
    if (!ids.length) return res.send([])
    const products = await productsCollection.find(
        { _id: { $in: ids }, ...LISTED },
        { projection: PRIVATE_FIELDS },
    ).toArray()
    res.send(ids.map((id) => products.find((product) => product._id.equals(id))).filter(Boolean).reverse())
}))

router.post('/me/wishlist/:productId', verifyToken, asyncHandler(async (req, res) => {
    const productId = toObjectId(req.params.productId)
    const product = productId && await productsCollection.findOne({ _id: productId, ...LISTED }, { projection: { _id: 1 } })
    if (!product) return res.status(404).send({ message: 'Product not found' })
    const result = await usersCollection.updateOne({ _id: req.user.id }, { $addToSet: { wishlist: productId } })
    res.send({ message: result.modifiedCount ? 'Saved to your wishlist.' : 'Already in your wishlist.' })
}))

router.delete('/me/wishlist/:productId', verifyToken, asyncHandler(async (req, res) => {
    const productId = toObjectId(req.params.productId)
    if (!productId) return res.status(404).send({ message: 'Product not found' })
    await usersCollection.updateOne({ _id: req.user.id }, { $pull: { wishlist: productId } })
    res.send({ message: 'Removed from your wishlist.' })
}))

// Featured creators: sellers ranked by approved products, counted with an aggregation
router.get('/creators', asyncHandler(async (req, res) => {
    const creators = await productsCollection.aggregate([
        { $match: LISTED },
        { $group: { _id: '$sellerId', productCount: { $sum: 1 }, totalSales: { $sum: '$totalSales' }, avgRating: { $avg: { $cond: [{ $gt: ['$reviewCount', 0] }, '$avgRating', null] } } } },
        // The id settles ties, so the order stays the same on every visit
        { $sort: { productCount: -1, totalSales: -1, _id: -1 } },
        { $limit: 6 },
        { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'seller' } },
        { $unwind: '$seller' },
        { $project: { _id: 1, productCount: 1, totalSales: 1, avgRating: { $round: [{ $ifNull: ['$avgRating', 0] }, 1] }, name: { $ifNull: ['$seller.storeName', '$seller.name'] }, image: '$seller.image', bio: '$seller.bio', isVerified: { $eq: ['$seller.verification.status', 'approved'] } } },
    ]).toArray()
    res.send(creators)
}))

// Public seller profile with approved products
router.get('/sellers/:id', asyncHandler(async (req, res) => {
    const id = toObjectId(req.params.id)
    const seller = id && await usersCollection.findOne({ _id: id, role: 'seller', isBlocked: { $ne: true } }, { projection: PUBLIC_SELLER_PROJECTION })
    if (!seller) return res.status(404).send({ message: 'Seller not found' })
    const products = await productsCollection.find(
        { sellerId: id, ...LISTED },
        { projection: PRIVATE_FIELDS },
    ).sort({ createdAt: -1 }).toArray()
    const rated = products.filter((product) => product.reviewCount > 0)
    const { verification, ...publicSeller } = seller
    res.send({
        seller: { ...publicSeller, isVerified: verification?.status === 'approved' },
        products,
        stats: {
            productCount: products.length,
            totalSales: products.reduce((sum, product) => sum + product.totalSales, 0),
            avgRating: rated.length ? Math.round((rated.reduce((sum, product) => sum + product.avgRating, 0) / rated.length) * 10) / 10 : 0,
        },
    })
}))

// ---------- Admin ----------

router.get('/', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const pagination = getPagination(req.query, 10)
    const filter = {}
    if (ROLES.includes(req.query.role)) filter.role = req.query.role
    if (req.query.status === 'blocked') filter.isBlocked = true
    if (req.query.status === 'active') filter.isBlocked = { $ne: true }
    const search = buildSearch(req.query.q, ['name', 'email'])
    if (search) Object.assign(filter, search)

    const [users, total] = await Promise.all([
        usersCollection.find(filter, { projection: PROFILE_PROJECTION })
            .sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).toArray(),
        usersCollection.countDocuments(filter),
    ])
    res.send(pageResult('users', users, total, pagination))
}))

router.get('/:id', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const id = toObjectId(req.params.id)
    const user = id && await usersCollection.findOne({ _id: id }, { projection: PROFILE_PROJECTION })
    if (!user) return res.status(404).send({ message: 'User not found' })
    const productCount = user.role === 'seller' ? await productsCollection.countDocuments({ sellerId: id }) : 0
    res.send({ ...user, productCount })
}))

// The only active admin can never be demoted or blocked, so the platform always has one
const isLastActiveAdmin = async (user) => {
    if (user.role !== 'admin' || user.isBlocked) return false
    const otherAdmins = await usersCollection.countDocuments({ role: 'admin', isBlocked: { $ne: true }, _id: { $ne: user._id } })
    return otherAdmins === 0
}

router.patch('/:id/role', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const id = toObjectId(req.params.id)
    const role = req.body.role
    if (!ROLES.includes(role)) return res.status(400).send({ message: 'Role must be buyer, seller or admin.' })

    const user = id && await usersCollection.findOne({ _id: id })
    if (!user) return res.status(404).send({ message: 'User not found' })
    if (user.role === role) return res.send({ message: `${user.name} is already a ${role}.` })
    if (role !== 'admin' && await isLastActiveAdmin(user)) {
        return res.status(409).send({ message: 'This is the only active admin. Make another admin first.' })
    }

    const update = { role, updatedAt: new Date() }
    if (role === 'seller' && !user.storeName) update.storeName = user.sellerApplication?.storeName || user.name
    await usersCollection.updateOne({ _id: id }, { $set: update })
    await syncSellerListings(id)
    res.send({ message: `${user.name} is now a ${role}.` })
}))

router.patch('/:id/block', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const id = toObjectId(req.params.id)
    if (typeof req.body.isBlocked !== 'boolean') return res.status(400).send({ message: 'isBlocked must be true or false.' })
    const isBlocked = req.body.isBlocked

    const user = id && await usersCollection.findOne({ _id: id })
    if (!user) return res.status(404).send({ message: 'User not found' })
    if (isBlocked && user._id.equals(req.user.id)) return res.status(400).send({ message: 'You cannot block your own account.' })
    if (isBlocked && await isLastActiveAdmin(user)) return res.status(409).send({ message: 'The only active admin cannot be blocked.' })

    await usersCollection.updateOne({ _id: id }, { $set: { isBlocked, updatedAt: new Date() } })
    await syncSellerListings(id)
    // Blocking signs the user out everywhere; the API also refuses their tokens from now on
    if (isBlocked) await sessionsCollection.deleteMany({ userId: { $in: [id, String(id)] } })
    res.send({ message: isBlocked ? `${user.name} is blocked.` : `${user.name} is unblocked.` })
}))

export default router
