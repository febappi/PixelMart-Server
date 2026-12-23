import { Router } from 'express'
import { COMMISSION_RATE } from '../../config.js'
import { ordersCollection, paymentsCollection, productsCollection, reviewsCollection, usersCollection } from '../../db.js'
import verifyToken from '../../middleware/verifyToken.js'
import { verifyAdmin, verifySeller } from '../../middleware/verifyRole.js'
import { asyncHandler, lastMonths, roundMoney } from '../../utils/helpers.js'
import { LISTED } from '../products/listings.js'

const router = Router()

// All dashboard numbers come from MongoDB aggregation pipelines, never from loading every document

const monthKey = (field) => ({ $dateToString: { format: '%Y-%m', date: field } })
const fillMonths = (months, rows, fields) => months.map(({ key }) => {
    const row = rows.find((entry) => entry._id === key) || {}
    return { month: key, ...Object.fromEntries(fields.map((field) => [field, roundMoney(row[field] || 0)])) }
})

// Public numbers for the home page (real counts only)
router.get('/home', asyncHandler(async (req, res) => {
    const [products, creators, downloads] = await Promise.all([
        productsCollection.countDocuments(LISTED),
        usersCollection.countDocuments({ role: 'seller', isBlocked: { $ne: true } }),
        productsCollection.aggregate([{ $match: LISTED }, { $group: { _id: null, sales: { $sum: '$totalSales' } } }]).toArray(),
    ])
    res.send({ products, creators, sales: downloads[0]?.sales || 0 })
}))

router.get('/buyer', verifyToken, asyncHandler(async (req, res) => {
    const buyerId = req.user.id
    const [[orderStats], reviewCount, recentOrders, recentDownloads] = await Promise.all([
        ordersCollection.aggregate([
            { $match: { buyerId, paymentStatus: 'paid' } },
            {
                $facet: {
                    totals: [{ $group: { _id: null, purchases: { $sum: 1 }, spent: { $sum: '$total' } } }],
                    products: [{ $unwind: '$items' }, { $group: { _id: '$items.productId' } }, { $count: 'count' }],
                },
            },
        ]).toArray(),
        reviewsCollection.countDocuments({ buyerId, status: 'active' }),
        ordersCollection.find({ buyerId, paymentStatus: 'paid' }).sort({ paidAt: -1 }).limit(5).toArray(),
        ordersCollection.aggregate([
            { $match: { buyerId, paymentStatus: 'paid' } },
            { $unwind: '$items' },
            { $match: { 'items.lastDownloadedAt': { $ne: null } } },
            { $sort: { 'items.lastDownloadedAt': -1 } },
            { $limit: 5 },
            { $project: { _id: 0, productId: '$items.productId', name: '$items.name', thumbnail: '$items.thumbnail', fileType: '$items.fileType', lastDownloadedAt: '$items.lastDownloadedAt', downloadCount: '$items.downloadCount' } },
        ]).toArray(),
    ])
    const totals = orderStats.totals[0] || { purchases: 0, spent: 0 }
    res.send({
        totalPurchases: totals.purchases,
        totalSpent: roundMoney(totals.spent),
        downloadableProducts: orderStats.products[0]?.count || 0,
        totalReviews: reviewCount,
        recentOrders,
        recentDownloads,
    })
}))

router.get('/seller', verifyToken, verifySeller, asyncHandler(async (req, res) => {
    const sellerId = req.user.id
    const months = lastMonths(6)
    const [statusCounts, [sales], [rating], bestSellers] = await Promise.all([
        productsCollection.aggregate([{ $match: { sellerId } }, { $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
        ordersCollection.aggregate([
            { $match: { paymentStatus: 'paid', 'items.sellerId': sellerId } },
            { $unwind: '$items' },
            { $match: { 'items.sellerId': sellerId } },
            {
                $facet: {
                    totals: [{ $group: { _id: null, sales: { $sum: '$items.quantity' }, gross: { $sum: '$items.price' }, net: { $sum: '$items.net' } } }],
                    monthly: [
                        { $match: { paidAt: { $gte: months[0].start } } },
                        { $group: { _id: monthKey('$paidAt'), sales: { $sum: '$items.quantity' }, gross: { $sum: '$items.price' }, net: { $sum: '$items.net' } } },
                    ],
                },
            },
        ]).toArray(),
        reviewsCollection.aggregate([
            { $match: { sellerId, status: 'active' } },
            { $group: { _id: null, avg: { $avg: '$rating' }, count: { $sum: 1 } } },
        ]).toArray(),
        productsCollection.find({ sellerId, status: 'approved' }, { projection: { name: 1, thumbnail: 1, totalSales: 1, avgRating: 1, finalPrice: 1, categoryName: 1 } })
            .sort({ totalSales: -1 }).limit(5).toArray(),
    ])
    const counts = Object.fromEntries(statusCounts.map((entry) => [entry._id, entry.count]))
    const totals = sales.totals[0] || { sales: 0, gross: 0, net: 0 }
    res.send({
        products: {
            total: statusCounts.reduce((sum, entry) => sum + entry.count, 0),
            approved: counts.approved || 0,
            pending: counts.pending || 0,
            rejected: counts.rejected || 0,
            archived: counts.archived || 0,
        },
        totalSales: totals.sales,
        grossSales: roundMoney(totals.gross),
        estimatedEarnings: roundMoney(totals.net),
        averageRating: rating ? Math.round(rating.avg * 10) / 10 : 0,
        reviewCount: rating?.count || 0,
        monthly: fillMonths(months, sales.monthly, ['sales', 'gross', 'net']),
        bestSellers,
    })
}))

router.get('/admin', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const months = lastMonths(6)
    const [roleCounts, productCounts, pendingApplications, totalOrders, [revenue], registrations, categories] = await Promise.all([
        usersCollection.aggregate([{ $group: { _id: '$role', count: { $sum: 1 } } }]).toArray(),
        productsCollection.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
        usersCollection.countDocuments({ 'sellerApplication.status': 'pending' }),
        ordersCollection.countDocuments({}),
        paymentsCollection.aggregate([
            { $match: { status: 'succeeded' } },
            {
                $facet: {
                    totals: [{ $group: { _id: null, revenue: { $sum: '$amount' }, count: { $sum: 1 } } }],
                    monthly: [
                        { $match: { validatedAt: { $gte: months[0].start } } },
                        { $group: { _id: monthKey('$validatedAt'), revenue: { $sum: '$amount' }, orders: { $sum: 1 } } },
                    ],
                },
            },
        ]).toArray(),
        usersCollection.aggregate([
            { $match: { createdAt: { $gte: months[0].start } } },
            { $group: { _id: monthKey('$createdAt'), users: { $sum: 1 } } },
        ]).toArray(),
        productsCollection.aggregate([
            { $match: { status: 'approved' } },
            { $group: { _id: '$categoryName', count: { $sum: 1 }, sales: { $sum: '$totalSales' } } },
            { $sort: { count: -1 } },
        ]).toArray(),
    ])
    const roles = Object.fromEntries(roleCounts.map((entry) => [entry._id, entry.count]))
    const products = Object.fromEntries(productCounts.map((entry) => [entry._id, entry.count]))
    const revenueTotals = revenue.totals[0] || { revenue: 0, count: 0 }
    res.send({
        totalUsers: roleCounts.reduce((sum, entry) => sum + entry.count, 0),
        totalSellers: roles.seller || 0,
        totalBuyers: roles.buyer || 0,
        totalAdmins: roles.admin || 0,
        totalProducts: productCounts.reduce((sum, entry) => sum + entry.count, 0),
        pendingProducts: products.pending || 0,
        pendingApplications,
        totalOrders,
        paidOrders: revenueTotals.count,
        grossRevenue: roundMoney(revenueTotals.revenue),
        platformCommission: roundMoney(revenueTotals.revenue * COMMISSION_RATE),
        monthly: fillMonths(months, revenue.monthly, ['revenue', 'orders']),
        registrations: months.map(({ key }) => ({ month: key, users: registrations.find((entry) => entry._id === key)?.users || 0 })),
        categories: categories.map((entry) => ({ category: entry._id || 'Other', count: entry.count, sales: entry.sales })),
    })
}))

export default router
