import { Router } from 'express'
import { categoriesCollection, productsCollection } from '../../db.js'
import { asyncHandler } from '../../utils/helpers.js'
import { LISTED } from '../products/listings.js'

const router = Router()

// Active categories with their approved product counts (Add Product dropdown, filters, home)
router.get('/', asyncHandler(async (req, res) => {
    const [categories, counts] = await Promise.all([
        categoriesCollection.find({ isActive: true }).sort({ order: 1, name: 1 }).toArray(),
        productsCollection.aggregate([
            { $match: LISTED },
            { $group: { _id: '$category', count: { $sum: 1 } } },
        ]).toArray(),
    ])
    const countBySlug = Object.fromEntries(counts.map((item) => [item._id, item.count]))
    res.send(categories.map((category) => ({
        _id: category._id,
        name: category.name,
        slug: category.slug,
        description: category.description,
        productCount: countBySlug[category.slug] || 0,
    })))
}))

export default router
