import { Router } from 'express'
import { CHECKOUT_MINUTES, FILE_TYPES, PRODUCT_STATUSES } from '../../config.js'
import { categoriesCollection, ordersCollection, productFilesCollection, productsCollection, usersCollection } from '../../db.js'
import verifyToken, { optionalAuth } from '../../middleware/verifyToken.js'
import { verifyAdmin, verifySeller } from '../../middleware/verifyRole.js'
import { asyncHandler, buildSearch, cleanText, getPagination, pageResult, toObjectId } from '../../utils/helpers.js'
import { deleteProductFile } from '../files/files.routes.js'
import { LISTED, PRIVATE_FIELDS } from './listings.js'
import { validateProduct } from './products.validation.js'

const router = Router()

const SEARCH_FIELDS = ['name', 'shortDescription', 'description', 'tags', 'sellerName', 'categoryName', 'fileType']
// Changing any of these sends an approved product back to review
const REVIEWED_FIELDS = ['name', 'category', 'shortDescription', 'description', 'thumbnail', 'previewImages', 'price', 'discountPrice', 'fileKey']

const SORTS = {
    price_asc: { finalPrice: 1, _id: 1 },
    price_desc: { finalPrice: -1, _id: 1 },
    newest: { createdAt: -1, _id: 1 },
    popular: { totalSales: -1, avgRating: -1, _id: 1 },
    rating: { avgRating: -1, reviewCount: -1, _id: 1 },
}

// Builds the explore filter from URL query parameters. Search, filters, sorting and pagination all
// run in one MongoDB query, so they always work together.
const buildExploreQuery = (query) => {
    const filter = { ...LISTED }
    const search = buildSearch(query.q, SEARCH_FIELDS)
    if (search) Object.assign(filter, search)

    const categories = cleanText(query.category).split(',').filter(Boolean)
    if (categories.length) filter.category = { $in: categories }

    const fileTypes = cleanText(query.fileType).toUpperCase().split(',').filter((type) => FILE_TYPES[type])
    if (fileTypes.length) filter.fileType = { $in: fileTypes }

    const min = Number(query.minPrice)
    const max = Number(query.maxPrice)
    if (query.minPrice !== undefined && query.minPrice !== '' && Number.isFinite(min)) filter.finalPrice = { $gte: min }
    if (query.maxPrice !== undefined && query.maxPrice !== '' && Number.isFinite(max)) filter.finalPrice = { ...filter.finalPrice, $lte: max }

    const rating = Number(query.rating)
    if (Number.isFinite(rating) && rating > 0) filter.avgRating = { $gte: Math.min(rating, 5) }

    return filter
}

router.get('/', asyncHandler(async (req, res) => {
    const pagination = getPagination(req.query, 12)
    const filter = buildExploreQuery(req.query)
    const sort = SORTS[req.query.sort] || SORTS.newest

    const [products, total] = await Promise.all([
        productsCollection.find(filter, { projection: PRIVATE_FIELDS })
            .sort(sort).skip(pagination.skip).limit(pagination.limit).toArray(),
        productsCollection.countDocuments(filter),
    ])
    res.send(pageResult('products', products, total, pagination))
}))

// Home page lists, each limited in MongoDB
router.get('/featured', asyncHandler(async (req, res) => {
    const products = await productsCollection.find(LISTED, { projection: PRIVATE_FIELDS })
        .sort({ avgRating: -1, reviewCount: -1, createdAt: -1 }).limit(6).toArray()
    res.send(products)
}))

router.get('/trending', asyncHandler(async (req, res) => {
    const products = await productsCollection.find(LISTED, { projection: PRIVATE_FIELDS })
        .sort({ totalSales: -1, avgRating: -1, createdAt: -1 }).limit(6).toArray()
    res.send(products)
}))

router.get('/recent', asyncHandler(async (req, res) => {
    const products = await productsCollection.find(LISTED, { projection: PRIVATE_FIELDS })
        .sort({ createdAt: -1 }).limit(4).toArray()
    res.send(products)
}))

// Product comparison: up to three approved products
router.get('/compare', asyncHandler(async (req, res) => {
    const ids = cleanText(req.query.ids).split(',').map(toObjectId).filter(Boolean).slice(0, 3)
    if (!ids.length) return res.send([])
    const products = await productsCollection.find({ _id: { $in: ids }, ...LISTED }, { projection: PRIVATE_FIELDS }).toArray()
    res.send(ids.map((id) => products.find((product) => product._id.equals(id))).filter(Boolean))
}))

// The signed-in seller's own products
router.get('/seller/mine', verifyToken, verifySeller, asyncHandler(async (req, res) => {
    const pagination = getPagination(req.query, 10)
    const filter = { sellerId: req.user.id }
    if (PRODUCT_STATUSES.includes(req.query.status)) filter.status = req.query.status
    const search = buildSearch(req.query.q, ['name', 'tags'])
    if (search) Object.assign(filter, search)

    const [products, total] = await Promise.all([
        productsCollection.find(filter).sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).toArray(),
        productsCollection.countDocuments(filter),
    ])
    res.send(pageResult('products', products, total, pagination))
}))

// Every product for admins, any status
router.get('/admin/all', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const pagination = getPagination(req.query, 10)
    const filter = {}
    if (PRODUCT_STATUSES.includes(req.query.status)) filter.status = req.query.status
    const search = buildSearch(req.query.q, ['name', 'sellerName', 'tags'])
    if (search) Object.assign(filter, search)

    const [products, total] = await Promise.all([
        productsCollection.find(filter, { projection: { fileKey: 0 } })
            .sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).toArray(),
        productsCollection.countDocuments(filter),
    ])
    res.send(pageResult('products', products, total, pagination))
}))

// Checks the category and the uploaded file, and adds the fields the server owns
const completeProduct = async (data, seller, existing = null) => {
    if (data.category) {
        const category = await categoriesCollection.findOne({ slug: data.category, isActive: true })
        if (!category) return { error: 'Please choose an active category.' }
        data.categoryName = category.name
    }

    if (data.fileKey && data.fileKey !== existing?.fileKey) {
        const fileId = toObjectId(data.fileKey)
        const file = fileId ? await productFilesCollection.findOne({ _id: fileId }) : null
        if (!file || !file.metadata?.ownerId?.equals(seller._id)) return { error: 'Please upload the product file again.' }
        const usedBy = await productsCollection.findOne({ $or: [{ fileKey: data.fileKey }, { releasedFileKey: data.fileKey }] }, { projection: { _id: 1 } })
        if (usedBy && !usedBy._id.equals(existing?._id)) return { error: 'This file already belongs to another product.' }
        data.fileSize = file.length
        data.fileName = file.filename
        data.fileType = file.metadata.fileType || data.fileType
    }

    const price = data.price ?? existing?.price
    const discountPrice = data.discountPrice !== undefined ? data.discountPrice : existing?.discountPrice ?? null
    if (discountPrice !== null && discountPrice >= price) return { error: 'Discount price must be lower than the regular price.' }
    if (data.price !== undefined || data.discountPrice !== undefined) data.finalPrice = discountPrice ?? price

    return { data }
}

router.post('/', verifyToken, verifySeller, asyncHandler(async (req, res) => {
    const { data, error } = validateProduct(req.body)
    if (error) return res.status(400).send({ message: error })

    const seller = await usersCollection.findOne({ _id: req.user.id })
    const checked = await completeProduct(data, seller)
    if (checked.error) return res.status(400).send({ message: checked.error })

    const now = new Date()
    const product = {
        ...checked.data,
        sellerId: seller._id,
        sellerName: seller.storeName || seller.name,
        sellerImage: seller.image || null,
        sellerVerified: seller.verification?.status === 'approved',
        isHidden: false,
        // New products always wait for an admin; a seller can never approve their own
        status: 'pending',
        rejectionReason: null,
        totalSales: 0,
        avgRating: 0,
        reviewCount: 0,
        updateNote: null,
        lastUpdatedAt: null,
        createdAt: now,
        updatedAt: now,
    }
    const result = await productsCollection.insertOne(product)
    res.status(201).send({ message: 'Product submitted for review.', productId: result.insertedId })
}))

// Approved products are public. Pending, rejected and archived ones only for their seller and admins.
router.get('/:id', optionalAuth, asyncHandler(async (req, res) => {
    const id = toObjectId(req.params.id)
    if (!id) return res.status(404).send({ message: 'Product not found' })

    const product = await productsCollection.findOne({ _id: id })
    if (!product) return res.status(404).send({ message: 'Product not found' })

    const isOwner = req.user && product.sellerId.equals(req.user.id)
    const isAdmin = req.user?.role === 'admin'
    const isListed = product.status === 'approved' && !product.isHidden
    if (!isListed && !isOwner && !isAdmin) return res.status(404).send({ message: 'Product not found' })

    const { fileKey, releasedFileKey, noticePending, ...rest } = product
    if (!isOwner && !isAdmin) {
        delete rest.fileName
        delete rest.rejectionReason
    }
    res.send(rest)
}))

// The file past buyers download: the last approved one, or nothing when the product was never on sale
const releasedFileOf = (product) =>
    product.releasedFileKey || (product.status === 'approved' || product.totalSales > 0 ? product.fileKey : null)

const findOwnProduct = async (req, res) => {
    const id = toObjectId(req.params.id)
    if (!id) {
        res.status(404).send({ message: 'Product not found' })
        return null
    }
    const product = await productsCollection.findOne({ _id: id })
    if (!product) {
        res.status(404).send({ message: 'Product not found' })
        return null
    }
    if (!product.sellerId.equals(req.user.id)) {
        res.status(403).send({ message: 'You can only manage your own products.' })
        return null
    }
    return product
}

router.patch('/:id', verifyToken, verifySeller, asyncHandler(async (req, res) => {
    const product = await findOwnProduct(req, res)
    if (!product) return

    const { data, error } = validateProduct(req.body, { partial: true })
    if (error) return res.status(400).send({ message: error })

    const seller = await usersCollection.findOne({ _id: req.user.id })
    const checked = await completeProduct(data, seller, product)
    if (checked.error) return res.status(400).send({ message: checked.error })

    const update = { ...checked.data, updatedAt: new Date() }
    const changedReviewedField = REVIEWED_FIELDS.some((field) =>
        update[field] !== undefined && JSON.stringify(update[field]) !== JSON.stringify(product[field]))

    if (changedReviewedField && product.status !== 'pending') {
        update.status = product.status === 'archived' ? 'archived' : 'pending'
        update.rejectionReason = null
    }
    // Past buyers keep the last approved file until an admin approves the new one
    const releasedFileKey = releasedFileOf(product)
    const fileChanged = Boolean(update.fileKey) && update.fileKey !== product.fileKey
    if (fileChanged) update.releasedFileKey = releasedFileKey

    // A new file or a new update note tells past buyers the product changed, once the change is live
    const noteChanged = Boolean(update.updateNote) && update.updateNote !== product.updateNote
    if (releasedFileKey && (fileChanged || noteChanged)) {
        if (fileChanged && !noteChanged) update.updateNote = 'A new version of the file was uploaded.'
        if ((update.status ?? product.status) === 'approved') update.lastUpdatedAt = new Date()
        else update.noticePending = true
    }

    await productsCollection.updateOne({ _id: product._id }, { $set: update })
    if (fileChanged && product.fileKey !== releasedFileKey) await deleteProductFile(product.fileKey)

    const backToReview = update.status === 'pending' && product.status !== 'pending'
    res.send({ message: backToReview ? 'Product updated and sent back for review.' : 'Product updated.' })
}))

// Archive hides a product from the marketplace without breaking past buyers' downloads
router.patch('/:id/archive', verifyToken, verifySeller, asyncHandler(async (req, res) => {
    const product = await findOwnProduct(req, res)
    if (!product) return
    const archive = req.body.archived !== false
    if (!archive && product.status !== 'archived') return res.status(400).send({ message: 'This product is not archived.' })

    await productsCollection.updateOne(
        { _id: product._id },
        { $set: { status: archive ? 'archived' : 'pending', updatedAt: new Date() } },
    )
    res.send({ message: archive ? 'Product archived.' : 'Product restored and sent for review.' })
}))

// Products with sales are archived instead, so buyers keep their downloads
router.delete('/:id', verifyToken, asyncHandler(async (req, res) => {
    const id = toObjectId(req.params.id)
    if (!id) return res.status(404).send({ message: 'Product not found' })
    const product = await productsCollection.findOne({ _id: id })
    if (!product) return res.status(404).send({ message: 'Product not found' })

    const isAdmin = req.user.role === 'admin'
    const isOwner = req.user.role === 'seller' && product.sellerId.equals(req.user.id)
    if (!isAdmin && !isOwner) return res.status(403).send({ message: 'You can only delete your own products.' })
    if (product.totalSales > 0) {
        return res.status(409).send({ message: 'This product has buyers, so it can only be archived, not deleted.' })
    }

    // Someone may be paying for it right now
    const beingPaid = await ordersCollection.findOne({
        'items.productId': id, paymentStatus: 'pending', createdAt: { $gte: new Date(Date.now() - CHECKOUT_MINUTES * 60 * 1000) },
    }, { projection: { _id: 1 } })
    if (beingPaid) return res.status(409).send({ message: 'A buyer is paying for this product right now. Archive it, or try again in an hour.' })

    await productsCollection.deleteOne({ _id: id })
    await deleteProductFile(product.fileKey)
    if (product.releasedFileKey && product.releasedFileKey !== product.fileKey) await deleteProductFile(product.releasedFileKey)
    res.send({ message: 'Product deleted.' })
}))

// Admin moderation: approve, reject (with a reason) or archive
router.patch('/:id/status', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const id = toObjectId(req.params.id)
    if (!id) return res.status(404).send({ message: 'Product not found' })
    const status = req.body.status
    if (!['approved', 'rejected', 'archived'].includes(status)) return res.status(400).send({ message: 'Invalid status.' })

    const reason = cleanText(req.body.reason)
    if (status === 'rejected' && reason.length < 5) {
        return res.status(400).send({ message: 'Please give the seller a rejection reason (at least 5 characters).' })
    }

    const product = await productsCollection.findOne({ _id: id })
    if (!product) return res.status(404).send({ message: 'Product not found' })

    const now = new Date()
    const update = { status, rejectionReason: status === 'rejected' ? reason : null, reviewedAt: now, updatedAt: now }
    if (status === 'approved') {
        // This is the moment a new file reaches past buyers
        update.releasedFileKey = product.fileKey
        if (product.noticePending) Object.assign(update, { noticePending: false, lastUpdatedAt: now })
    }
    // The admin decides on the version they looked at. If the seller changed it meanwhile, nothing is saved.
    const reviewed = new Date(req.body.version || product.updatedAt)
    const { matchedCount } = await productsCollection.updateOne({ _id: id, updatedAt: reviewed }, { $set: update })
    if (!matchedCount) return res.status(409).send({ message: 'The seller changed this product while you were reviewing it. Please look at it again.' })

    if (status === 'approved' && product.releasedFileKey && product.releasedFileKey !== product.fileKey) {
        await deleteProductFile(product.releasedFileKey)
    }
    res.send({ message: `Product ${status}.` })
}))

export default router
