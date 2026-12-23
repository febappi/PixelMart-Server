import path from 'node:path'
import { Readable } from 'node:stream'
import { Router } from 'express'
import multer from 'multer'
import { FILE_TYPES, MAX_PRODUCT_FILE_SIZE } from '../../config.js'
import { ordersCollection, productFiles, productFilesCollection, productsCollection } from '../../db.js'
import verifyToken from '../../middleware/verifyToken.js'
import { verifySeller } from '../../middleware/verifyRole.js'
import { asyncHandler, toObjectId } from '../../utils/helpers.js'

const router = Router()

const fileTypeOf = (fileName) => {
    const extension = path.extname(fileName || '').toLowerCase()
    return Object.keys(FILE_TYPES).find((type) => FILE_TYPES[type].includes(extension)) || null
}

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_PRODUCT_FILE_SIZE, files: 1 },
    fileFilter: (req, file, callback) => {
        if (!fileTypeOf(file.originalname)) {
            return callback(Object.assign(new Error('This file type is not permitted.'), { status: 400 }))
        }
        callback(null, true)
    },
})

// Runs multer and turns its errors into clear 400 responses
const receiveFile = (req, res, next) => {
    upload.single('file')(req, res, (error) => {
        if (!error) return next()
        if (error.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).send({ message: `The file is larger than ${MAX_PRODUCT_FILE_SIZE / 1024 / 1024} MB.` })
        }
        res.status(error.status || 400).send({ message: error.message || 'Upload failed.' })
    })
}

// A seller uploads the product file before saving the product. The file is private: it has no public URL,
// and only its id (the storage key) is saved on the product.
router.post('/', verifyToken, verifySeller, receiveFile, asyncHandler(async (req, res) => {
    if (!req.file) return res.status(400).send({ message: 'Please choose a file to upload.' })

    const fileName = path.basename(req.file.originalname).slice(0, 120)
    const fileType = fileTypeOf(fileName)
    const stream = productFiles.openUploadStream(fileName, {
        metadata: { ownerId: req.user.id, contentType: req.file.mimetype || 'application/octet-stream', fileType },
    })
    await new Promise((resolve, reject) => {
        Readable.from(req.file.buffer).pipe(stream).on('finish', resolve).on('error', reject)
    })

    res.status(201).send({ fileKey: String(stream.id), fileName, fileSize: req.file.size, fileType })
}))

// Paid buyers, the product's seller and admins can download. Everyone else gets 403.
router.get('/products/:productId/download', verifyToken, asyncHandler(async (req, res) => {
    const productId = toObjectId(req.params.productId)
    if (!productId) return res.status(400).send({ message: 'Invalid product id' })

    const product = await productsCollection.findOne({ _id: productId }, { projection: { fileKey: 1, releasedFileKey: 1, sellerId: 1 } })
    if (!product) return res.status(404).send({ message: 'Product not found' })

    const isOwner = product.sellerId?.equals(req.user.id)
    const isAdmin = req.user.role === 'admin'
    let order = null
    if (!isOwner && !isAdmin) {
        order = await ordersCollection.findOne(
            { buyerId: req.user.id, paymentStatus: 'paid', 'items.productId': productId },
            { projection: { _id: 1 } },
        )
        if (!order) return res.status(403).send({ message: 'Purchase this product to download it.' })
    }

    // Buyers get the last approved file; the seller and admins get the newest one, which may still be in review
    const fileId = toObjectId(order ? product.releasedFileKey || product.fileKey : product.fileKey)
    const file = fileId ? await productFilesCollection.findOne({ _id: fileId }) : null
    if (!file) return res.status(404).send({ message: 'The product file is missing. Please contact support.' })

    if (order) {
        // Remembered for "recently accessed downloads" on the buyer dashboard
        await ordersCollection.updateOne(
            { _id: order._id },
            { $set: { 'items.$[item].lastDownloadedAt': new Date() }, $inc: { 'items.$[item].downloadCount': 1 } },
            { arrayFilters: [{ 'item.productId': productId }] },
        )
    }

    res.set({
        'Content-Type': file.metadata?.contentType || 'application/octet-stream',
        'Content-Length': String(file.length),
        'Content-Disposition': `attachment; filename="${encodeURIComponent(file.filename)}"`,
        'Cache-Control': 'private, no-store',
    })
    productFiles.openDownloadStream(fileId).on('error', () => res.destroy()).pipe(res)
}))

export const deleteProductFile = async (fileKey) => {
    const fileId = toObjectId(String(fileKey || ''))
    if (!fileId) return
    try {
        await productFiles.delete(fileId)
    } catch {
        // already gone
    }
}

export default router
