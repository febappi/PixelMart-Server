import { GoogleGenAI } from '@google/genai'
import { Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { productsCollection } from '../../db.js'
import { asyncHandler, cleanText, escapeRegex, toObjectId } from '../../utils/helpers.js'

const router = Router()

// The key stays on the server. Without it, recommendations fall back to keyword matching.
const client = process.env.GEMINI_API_KEY
    ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
    : null
const MODEL = process.env.AI_MODEL || 'gemini-helium'
const BACKUP_MODEL = 'gemini-3.5-flash-lite'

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

// The model must answer in this JSON shape
const OUTPUT_SCHEMA = {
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
}

// Reads the model's JSON and returns null when it is not the shape we asked for
const parseAnswer = (text) => {
    try {
        const answer = JSON.parse(text)
        return Array.isArray(answer?.recommendations) ? answer : null
    } catch {
        return null
    }
}

// When the main model is overloaded, rate limited or too slow, a lighter one answers instead.
// Other errors, such as a rejected key, would fail there too.
const askModel = async (input) => {
    const send = (model, timeout) => client.interactions.create({
        model,
        system_instruction: SYSTEM_PROMPT,
        input,
        response_format: { type: 'text', mime_type: 'application/json', schema: OUTPUT_SCHEMA },
        generation_config: { thinking_level: 'low' }, // quick answers; the buyer is waiting
        store: false,
    }, { timeout_ms: timeout, retries: { strategy: 'none' } })

    try {
        return await send(MODEL, 8000)
    } catch (error) {
        if (error.status && error.status < 500 && error.status !== 429) throw error
        console.warn(`${MODEL} did not answer (${error.status || error.name}), trying ${BACKUP_MODEL}`)
        return send(BACKUP_MODEL, 10000)
    }
}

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
        const interaction = await askModel(`Catalogue, one product per line:\n${catalogue}\n\nBuyer request: ${query}`)
        const answer = parseAnswer(interaction.output_text)
        if (!answer) return res.send(keywordFallback(matched, 'The AI could not answer this request, so these are keyword matches.'))

        // Keep only real, approved products from the candidate list
        const byId = new Map(candidates.map((product) => [String(product._id), product]))
        const seen = new Set()
        const recommendations = answer.recommendations
            .filter((item) => byId.has(item.productId) && !seen.has(item.productId) && seen.add(item.productId))
            .slice(0, 6)
            .map((item) => ({ product: byId.get(item.productId), reason: cleanText(item.reason).slice(0, 240) }))

        res.send({ source: 'ai', summary: cleanText(answer.summary).slice(0, 240), recommendations })
    } catch (error) {
        // Rate limits, a rejected key, timeouts and outages all end in keyword matches instead of an error page
        console.error(`AI request failed (${error.status || error.name}):`, error.message)
        const notice = error.status === 429
            ? 'The AI is busy right now, so these are keyword matches.'
            : 'AI is unavailable right now, so these are keyword matches.'
        res.send(keywordFallback(matched, notice))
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
