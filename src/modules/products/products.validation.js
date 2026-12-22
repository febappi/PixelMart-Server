import { FILE_TYPES } from '../../config.js'
import { cleanText, isHttpUrl, roundMoney } from '../../utils/helpers.js'

const MAX_PRICE = 1000

// Checks a product body and returns { error } or { data } with only the allowed fields.
// partial = true for updates, where missing fields are left unchanged.
export const validateProduct = (body, { partial = false } = {}) => {
    const data = {}
    const has = (key) => body[key] !== undefined

    if (!partial || has('name')) {
        const name = cleanText(body.name)
        if (name.length < 3 || name.length > 100) return { error: 'Product name must be 3 to 100 characters.' }
        data.name = name
    }
    if (!partial || has('category')) {
        const category = cleanText(body.category)
        if (!category) return { error: 'Please choose a category.' }
        data.category = category
    }
    if (!partial || has('shortDescription')) {
        const text = cleanText(body.shortDescription)
        if (text.length < 10 || text.length > 160) return { error: 'Short description must be 10 to 160 characters.' }
        data.shortDescription = text
    }
    if (!partial || has('description')) {
        const text = cleanText(body.description)
        if (text.length < 30 || text.length > 5000) return { error: 'Full description must be 30 to 5000 characters.' }
        data.description = text
    }
    if (!partial || has('thumbnail')) {
        if (!isHttpUrl(body.thumbnail)) return { error: 'Please add a thumbnail image.' }
        data.thumbnail = body.thumbnail.trim()
    }
    if (!partial || has('previewImages')) {
        const images = Array.isArray(body.previewImages) ? body.previewImages.filter(isHttpUrl).map((url) => url.trim()) : []
        if (images.length < 1 || images.length > 6) return { error: 'Add between 1 and 6 preview images.' }
        data.previewImages = images
    }
    if (!partial || has('price')) {
        const price = Number(body.price)
        if (!Number.isFinite(price) || price < 1 || price > MAX_PRICE) return { error: `Price must be between $1 and $${MAX_PRICE}.` }
        data.price = roundMoney(price)
    }
    if (has('discountPrice') || !partial) {
        const raw = body.discountPrice
        if (raw === null || raw === undefined || raw === '') {
            data.discountPrice = null
        } else {
            const discount = Number(raw)
            if (!Number.isFinite(discount) || discount <= 0) return { error: 'Discount price must be a positive number.' }
            data.discountPrice = roundMoney(discount)
        }
    }
    if (!partial || has('tags')) {
        const tags = Array.isArray(body.tags)
            ? [...new Set(body.tags.map((tag) => cleanText(String(tag)).toLowerCase()).filter(Boolean))]
            : []
        if (tags.length < 1 || tags.length > 10) return { error: 'Add between 1 and 10 tags.' }
        if (tags.some((tag) => tag.length > 24)) return { error: 'Each tag can be at most 24 characters.' }
        data.tags = tags
    }
    if (!partial || has('fileType')) {
        const fileType = cleanText(body.fileType).toUpperCase()
        if (!FILE_TYPES[fileType]) return { error: 'Please choose a permitted file type.' }
        data.fileType = fileType
    }
    if (!partial || has('fileKey')) {
        if (!cleanText(body.fileKey)) return { error: 'Please upload the product file.' }
        data.fileKey = cleanText(body.fileKey)
    }
    if (has('updateNote')) {
        const note = cleanText(body.updateNote)
        if (note.length > 200) return { error: 'Update note can be at most 200 characters.' }
        data.updateNote = note || null
    }
    return { data }
}
