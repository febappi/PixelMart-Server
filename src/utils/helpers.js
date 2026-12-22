import { ObjectId } from 'mongodb'
import { COMMISSION_RATE } from '../config.js'

export const isEmptyText = (value) => typeof value !== 'string' || value.trim() === ''
export const cleanText = (value) => (typeof value === 'string' ? value.trim() : '')
export const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export const toObjectId = (id) => (typeof id === 'string' && ObjectId.isValid(id) ? new ObjectId(id) : null)
export const isHttpUrl = (value) => typeof value === 'string' && /^https?:\/\/\S+$/i.test(value.trim())

// Money is kept in dollars with two decimals
export const roundMoney = (value) => Math.round(Number(value) * 100) / 100
export const commissionOf = (amount) => roundMoney(amount * COMMISSION_RATE)
export const netOf = (amount) => roundMoney(amount - commissionOf(amount))

export const getPagination = (query, defaultLimit = 12) => {
    const page = Math.max(Number.parseInt(query.page, 10) || 1, 1)
    const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || defaultLimit, 1), 50)
    return { page, limit, skip: (page - 1) * limit }
}

// The shape every paginated list returns
export const pageResult = (key, items, total, { page, limit }) => ({
    [key]: items,
    total,
    page,
    limit,
    totalPages: Math.max(Math.ceil(total / limit), 1),
})

// Every word must match at least one of the fields (multi-word search narrows results)
export const buildSearch = (text, fields) => {
    const words = cleanText(text).split(/\s+/).filter(Boolean).slice(0, 8)
    if (!words.length) return null
    return {
        $and: words.map((word) => {
            const pattern = new RegExp(escapeRegex(word), 'i')
            return { $or: fields.map((field) => ({ [field]: pattern })) }
        }),
    }
}

// Wraps async route handlers so a thrown error reaches the error middleware
export const asyncHandler = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next)

// Months for chart labels: the last n months including this one, oldest first
export const lastMonths = (count) => {
    const now = new Date()
    return Array.from({ length: count }, (_, index) => {
        const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (count - 1 - index), 1))
        return { key: date.toISOString().slice(0, 7), start: date }
    })
}
