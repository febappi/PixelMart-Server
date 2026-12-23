import { Router } from 'express'
import { ordersCollection, productsCollection, reviewsCollection, usersCollection } from '../../db.js'
import verifyToken from '../../middleware/verifyToken.js'
import { asyncHandler, roundMoney } from '../../utils/helpers.js'

const router = Router()

const RECENT_DAYS = 30
const MAX_ITEMS = 15
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`
const notice = (kind, id, at, title, text, href) => ({ id: `${kind}:${id}`, kind, at, title, text, href })

// Purchased products that changed, a declined application and reviews removed by a moderator
const customerItems = async (user, account, since) => {
    const base = `/dashboard/${user.role}`
    const [orders, removedReviews] = await Promise.all([
        ordersCollection.find({ buyerId: user.id, paymentStatus: 'paid' }, { projection: { paidAt: 1, 'items.productId': 1 } }).toArray(),
        reviewsCollection.find({ buyerId: user.id, status: 'removed', removedAt: { $gte: since } }).toArray(),
    ])
    const paidAt = new Map(orders.flatMap((order) => order.items.map((item) => [String(item.productId), order.paidAt])))
    const updated = orders.length
        ? await productsCollection.find(
            { _id: { $in: orders.flatMap((order) => order.items.map((item) => item.productId)) }, lastUpdatedAt: { $gte: since } },
            { projection: { name: 1, updateNote: 1, lastUpdatedAt: 1 } },
        ).toArray()
        : []

    const items = [
        ...updated.filter((product) => product.lastUpdatedAt > paidAt.get(String(product._id)))
            .map((product) => notice('update', product._id, product.lastUpdatedAt, `${product.name} was updated`, product.updateNote || 'A new version is ready to download.', `${base}/purchases`)),
        ...removedReviews.map((review) => notice('review', review._id, review.removedAt, `Your review of ${review.productName} was removed`, review.moderationReason, user.role === 'buyer' ? `${base}/reviews` : `/products/${review.productId}`)),
    ]
    const application = account.sellerApplication
    if (user.role === 'buyer' && application?.status === 'rejected' && application.reviewedAt >= since) {
        items.push(notice('application', user.id, application.reviewedAt, 'Your seller application was declined', application.reason, `${base}/become-seller`))
    }
    return items
}

const sellerItems = async (user, account, since) => {
    const base = '/dashboard/seller'
    const [decisions, sales, reviews] = await Promise.all([
        productsCollection.find(
            { sellerId: user.id, status: { $in: ['approved', 'rejected'] }, reviewedAt: { $gte: since } },
            { projection: { name: 1, status: 1, rejectionReason: 1, reviewedAt: 1 } },
        ).sort({ reviewedAt: -1 }).limit(MAX_ITEMS).toArray(),
        ordersCollection.aggregate([
            { $match: { 'items.sellerId': user.id, paymentStatus: 'paid', paidAt: { $gte: since } } },
            { $sort: { paidAt: -1 } },
            { $limit: MAX_ITEMS },
            { $unwind: '$items' },
            { $match: { 'items.sellerId': user.id } },
            { $group: { _id: '$_id', paidAt: { $first: '$paidAt' }, names: { $push: '$items.name' }, net: { $sum: '$items.net' } } },
        ]).toArray(),
        reviewsCollection.find({ sellerId: user.id, status: 'active', createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(MAX_ITEMS).toArray(),
    ])
    const items = [
        ...decisions.map((product) => (product.status === 'approved'
            ? notice('approved', product._id, product.reviewedAt, `${product.name} is live`, 'An admin approved it. Buyers can find it now.', `/products/${product._id}`)
            : notice('rejected', product._id, product.reviewedAt, `${product.name} was not approved`, product.rejectionReason, `${base}/products/${product._id}/edit`))),
        ...sales.map((sale) => notice('sale', sale._id, sale.paidAt, `You earned $${roundMoney(sale.net).toFixed(2)}`, `Sold ${sale.names.join(', ')}`, `${base}/sales`)),
        ...reviews.map((review) => notice('review', review._id, review.createdAt, `${review.buyerName} rated ${review.productName} ${review.rating}/5`, review.comment, `${base}/reviews`)),
    ]
    const { verification, sellerApplication } = account
    if (verification?.reviewedAt >= since && verification.status !== 'pending') {
        const approved = verification.status === 'approved'
        items.push(notice(approved ? 'approved' : 'rejected', `verification-${user.id}`, verification.reviewedAt, approved ? 'You are a verified seller' : 'Your verification was declined', approved ? 'The badge now shows on your profile and products.' : verification.reason, `${base}/profile`))
    }
    if (sellerApplication?.status === 'approved' && sellerApplication.reviewedAt >= since) {
        items.push(notice('approved', `application-${user.id}`, sellerApplication.reviewedAt, 'Welcome, seller', 'Your application was approved. Add your first product.', `${base}/products/add`))
    }
    return items
}

const latestOf = (collection, filter, field) => collection.find(filter, { projection: { [field]: 1 } }).sort({ [field]: -1 }).limit(1).next()

// Admins get their work queues instead of a list of events
const adminQueues = async () => {
    const queues = [
        { kind: 'product', collection: productsCollection, filter: { status: 'pending' }, field: 'updatedAt', word: 'product', href: '/dashboard/admin/products', open: '/dashboard/admin/products?status=pending' },
        { kind: 'application', collection: usersCollection, filter: { 'sellerApplication.status': 'pending' }, field: 'sellerApplication.submittedAt', word: 'seller application', href: '/dashboard/admin/sellers' },
        { kind: 'verification', collection: usersCollection, filter: { 'verification.status': 'pending' }, field: 'verification.submittedAt', word: 'verification request', href: '/dashboard/admin/verifications' },
    ]
    return Promise.all(queues.map(async (queue) => {
        const [count, latest] = await Promise.all([queue.collection.countDocuments(queue.filter), latestOf(queue.collection, queue.filter, queue.field)])
        const at = queue.field.split('.').reduce((value, key) => value?.[key], latest)
        return { ...queue, count, at }
    }))
}

// Nothing is stored for notifications: they are read from the products, orders and reviews they describe,
// so they can never disagree with them. Only the time the user last opened the inbox is saved.
router.get('/', verifyToken, asyncHandler(async (req, res) => {
    const { user } = req
    const since = new Date(Date.now() - RECENT_DAYS * 24 * 60 * 60 * 1000)
    const account = await usersCollection.findOne({ _id: user.id }, { projection: { inboxSeenAt: 1, sellerApplication: 1, verification: 1 } })

    let items = []
    const badges = {}
    if (user.role === 'admin') {
        const queues = (await adminQueues()).filter((queue) => queue.count)
        queues.forEach((queue) => { badges[queue.href] = queue.count })
        items = queues.map((queue) => notice(queue.kind, 'queue', queue.at, `${plural(queue.count, queue.word)} to review`, 'Waiting for your decision.', queue.open || queue.href))
    } else {
        const lists = await Promise.all([customerItems(user, account, since), user.role === 'seller' ? sellerItems(user, account, since) : []])
        items = lists.flat()
    }

    if (user.role === 'seller') {
        const rejected = await productsCollection.countDocuments({ sellerId: user.id, status: 'rejected' })
        if (rejected) badges['/dashboard/seller/products'] = rejected
    }

    const seenAt = account.inboxSeenAt || new Date(0)
    items = items.sort((a, b) => b.at - a.at).slice(0, MAX_ITEMS).map((item) => ({ ...item, unread: item.at > seenAt }))
    res.send({ items, unread: items.filter((item) => item.unread).length, badges })
}))

router.post('/seen', verifyToken, asyncHandler(async (req, res) => {
    await usersCollection.updateOne({ _id: req.user.id }, { $set: { inboxSeenAt: new Date() } })
    res.send({ message: 'Inbox marked as read.' })
}))

export default router
