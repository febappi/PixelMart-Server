export const CLIENT_URL = (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/$/, '')
export const DB_NAME = process.env.DB_NAME || 'pixelmart'

// Platform rules from the brief: 10% commission, 90% to the seller
export const COMMISSION_RATE = 0.1

// How long a Stripe checkout page stays open
export const CHECKOUT_MINUTES = 60

export const ROLES = ['buyer', 'seller', 'admin']
export const PRODUCT_STATUSES = ['pending', 'approved', 'rejected', 'archived']

// Product files are stored privately in MongoDB GridFS. Vercel refuses request bodies over 4.5 MB,
// so the upload limit stays just under it.
export const MAX_PRODUCT_FILE_SIZE = 4 * 1024 * 1024

// File types a seller may upload, by extension
export const FILE_TYPES = {
    ZIP: ['.zip'],
    PDF: ['.pdf'],
    EPUB: ['.epub'],
    FIG: ['.fig'],
    PSD: ['.psd'],
    AI: ['.ai'],
    SKETCH: ['.sketch'],
    PPTX: ['.pptx'],
    KEY: ['.key'],
    SVG: ['.svg'],
    PNG: ['.png'],
    TTF: ['.ttf', '.otf'],
}
