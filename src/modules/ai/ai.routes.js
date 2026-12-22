import Anthropic from '@anthropic-ai/sdk'
import { jsonSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/json-schema'
import { Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { productsCollection } from '../../db.js'
import { asyncHandler, cleanText, escapeRegex, toObjectId } from '../../utils/helpers.js'

const router = Router()

// The key stays on the server. Without it, recommendations fall back to keyword matching.
const client = process.env.ANTHROPIC_API_KEY
    ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: 30000, maxRetries: 1 })
    : null
const MODEL = process.env.AI_MODEL || 'claude-haiku-5-5'

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'want', 'need', 'some', 'something', 'under', 'over', 'about', 'like', 'looking', 'find', 'best', 'good', 'a', 'an', 'to', 'of', 'in', 'on', 'my', 'me', 'i'])
const PROJECTION = { fileKey: 0, fileName: 0, rejectionReason: 0, description: 0 }

const limiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 8,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { message: 'Too many recommendation requests. Please wait a minute and try again.' },
})

// Narrows the catalogue to likely matches before asking the model, so the prompt stays small
const findCandidates = async (query) => {
    const words = query.toLowerCase().split(/[^a-z0-9.+#-]+/).filter((word) => word.length > 1 && !STOP_WORDS.has(word)).slice(0, 10)
    const fields = ['name', 'shortDescription', 'tags', 'categoryName', 'fileType', 'sellerName']
    const matched = words.length
        ? await productsCollection.find(
            { status: 'approved', $or: words.flatMap((word) => fields.map((field) => ({ [field]: { $regex: escapeRegex(word), $options: 'i' } }))) },
            { projection: PROJECTION },
        ).sort({ avgRating: -1, totalSales: -1 }).limit(30).toArray()
        : []

    // Top up with popular products so the model always has a choice
    const popular = await productsCollection.find(
        { status: 'approved', _id: { $nin: matched.map((product) => product._id) } },
        { projection: PROJECTION },
    ).sort({ totalSales: -1, avgRating: -1 }).limit(40 - matched.length).toArray()

    return { matched, candidates: [...matched, ...popular] }
}

const keywordFallback = (matched, notice) => ({
    source: 'keyword',
    notice,
    summary: matched.length ? 'Closest keyword matches from the catalogue.' : 'No close matches. Try other words, such as a file type or category.',
    recommendations: matched.slice(0, 6).map((product) => ({ product, reason: `Matches your search in ${product.categoryName}.` })),
})

const outputFormat = jsonSchemaOutputFormat({
    type: 'object',
    properties: {
        summary: { type: 'string', description: 'One short sentence about what was found' },
        recommendations: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    productId: { type: 'string' },
                    reason: { type: 'string', description: 'One sentence on why it fits the request' },
                },
                required: ['productId', 'reason'],
                additionalProperties: false,
            },
        },
    },
    required: ['summary', 'recommendations'],
    additionalProperties: false,
})

const SYSTEM_PROMPT = [
    'You help buyers on PixelMart, a marketplace for digital products (templates, UI kits, code, graphics, e-books, presentations).',
    'Recommend up to 6 products from the catalogue the user message lists, best fit first.',
    'Only use productId values from that list. Never invent products, prices or features.',
    'Respect any budget, file type, software or category the buyer mentions; prices are in US dollars.',
    'Each reason is one plain sentence a buyer can scan quickly. If nothing fits, return an empty list and say so in the summary.',
].join(' ')

router.post('/recommend', limiter, asyncHandler(async (req, res) => {
    const query = cleanText(req.body?.query)
    if (query.length < 3 || query.length > 300) {
        return res.status(400).send({ message: 'Describe what you need in 3 to 300 characters.' })
    }

    const { matched, candidates } = await findCandidates(query)
    if (!candidates.length) return res.send({ source: 'keyword', summary: 'The catalogue is empty right now.', recommendations: [] })
    if (!client) return res.send(keywordFallback(matched, 'AI is not configured, so these are keyword matches.'))

    const catalogue = candidates.map((product) => JSON.stringify({
        productId: String(product._id),
        name: product.name,
        category: product.categoryName,
        price: product.finalPrice,
        fileType: product.fileType,
        tags: product.tags,
        rating: product.avgRating,
        sales: product.totalSales,
        summary: product.shortDescription,
    })).join('\n')

    try {
        const message = await client.messages.parse({
            model: MODEL,
            max_tokens: 4000,
            output_config: { effort: 'low', format: outputFormat },
            system: SYSTEM_PROMPT,
            messages: [{ role: 'user', content: `Catalogue, one product per line:\n${catalogue}\n\nBuyer request: ${query}` }],
        })

        if (message.stop_reason === 'refusal' || !message.parsed_output) {
            return res.send(keywordFallback(matched, 'The AI could not answer this request, so these are keyword matches.'))
        }

        // Keep only real, approved products from the candidate list
        const byId = new Map(candidates.map((product) => [String(product._id), product]))
        const seen = new Set()
        const recommendations = message.parsed_output.recommendations
            .filter((item) => byId.has(item.productId) && !seen.has(item.productId) && seen.add(item.productId))
            .slice(0, 6)
            .map((item) => ({ product: byId.get(item.productId), reason: cleanText(item.reason).slice(0, 240) }))

        res.send({ source: 'ai', summary: cleanText(message.parsed_output.summary).slice(0, 240), recommendations })
    } catch (error) {
        if (error instanceof Anthropic.RateLimitError) {
            return res.send(keywordFallback(matched, 'The AI is busy right now, so these are keyword matches.'))
        }
        if (error instanceof Anthropic.AuthenticationError) {
            console.error('AI key rejected')
            return res.send(keywordFallback(matched, 'AI is unavailable right now, so these are keyword matches.'))
        }
        if (error instanceof Anthropic.APIError) {
            console.error(`AI request failed (${error.status}):`, error.message)
            return res.send(keywordFallback(matched, 'AI is unavailable right now, so these are keyword matches.'))
        }
        throw error
    }
}))

// "Similar products" on the details page: same category or shared tags, no AI needed
router.get('/similar/:productId', asyncHandler(async (req, res) => {
    const id = toObjectId(req.params.productId)
    const product = id && await productsCollection.findOne({ _id: id, status: 'approved' }, { projection: { category: 1, tags: 1 } })
    if (!product) return res.send([])
    const similar = await productsCollection.find(
        { _id: { $ne: id }, status: 'approved', $or: [{ category: product.category }, { tags: { $in: product.tags } }] },
        { projection: PROJECTION },
    ).sort({ totalSales: -1, avgRating: -1 }).limit(4).toArray()
    res.send(similar)
}))

export default router
