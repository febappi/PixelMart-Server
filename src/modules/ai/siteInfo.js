import { CHECKOUT_MINUTES, COMMISSION_RATE, FILE_TYPES, MAX_PRODUCT_FILE_SIZE } from '../../config.js'
import { categoriesCollection, productsCollection, reviewsCollection, usersCollection } from '../../db.js'
import { LISTED } from '../products/listings.js'

// Everything the assistant may tell visitors about PixelMart. Only facts that are public on the website belong here.
// The contact details match SITE in the client's lib/constants.js; change both together.
export const CONTACT = {
    email: 'febappi@gmail.com',
    phone: '+880 1721 889990',
    address: 'Dhaka, Bangladesh',
}

const commission = Math.round(COMMISSION_RATE * 100)
const maxFileMb = MAX_PRODUCT_FILE_SIZE / 1024 / 1024
const formats = Object.keys(FILE_TYPES).join(', ')

export const SITE_FACTS = [
    'CONTACT',
    `Email: ${CONTACT.email}. Phone: ${CONTACT.phone}. Location: ${CONTACT.address}.`,
    'The Contact page has the same details and a message form, which opens the visitor\'s own email app. No office hours or reply time are published.',
    'Social links in the footer: GitHub https://github.com/febappi, LinkedIn https://www.linkedin.com/in/febappi, Facebook https://www.facebook.com/febappi, X https://x.com/FozleElaheBappi.',

    'ABOUT',
    'PixelMart connects independent designers, developers and writers with people who need digital assets: website templates, UI kits, source code, graphics, fonts, e-books and presentation templates.',
    `What it stands for: inspect before you buy (format, file size, previews, tags and last update are on every listing), sellers and products are checked by people, creators keep ${100 - commission}%, and only paying buyers can review.`,

    'ACCOUNTS',
    'Register with a name, email and password, or continue with Google. A password needs at least 6 characters, one uppercase and one lowercase letter. No email verification is needed.',
    'Every new account is a buyer account. There is no password reset page; someone who cannot log in should contact us.',
    'Name, photo and profile details can be changed in the dashboard. To delete an account or get a copy of the data, contact us; we reply to those requests within 30 days.',
    'Admins may block an account that breaks the terms. A blocked account cannot log in, buy, sell or download.',

    'FINDING PRODUCTS',
    'The Explore page has search, filters for category, file type, price and rating, and sorting by recently added, best selling, price and top rated.',
    'Quick search opens on any page with Ctrl K or the / key. The home page has an AI helper: describe a project and it suggests products.',
    'Compare puts up to 3 products side by side. The wishlist saves products for later and is in the dashboard; it needs an account.',
    'Each seller has a public page with their products and ratings.',

    'BUYING',
    'Steps: log in, add to cart or press Buy Now, enter a coupon if you have one, pay on Stripe\'s secure page. Access opens as soon as the payment is confirmed.',
    `Prices are in US dollars and are set by the sellers. One checkout holds up to 20 products, and the payment page stays open for ${CHECKOUT_MINUTES} minutes.`,
    'A product can be bought once per account, and sellers cannot buy their own products. PixelMart never sees or stores card numbers.',
    'Coupons: one code per order, once per buyer. Some codes need a minimum order or expire. You do not know any codes.',
    'Licence: a personal licence to download and use the product as its description allows. The files may not be resold or shared.',
    'Refunds: sales are final unless the file is broken or does not match its description. Contact us within 14 days and we will look into it.',

    'DOWNLOADS',
    'Files are private and stay in My purchases in the dashboard, to download again at any time. If a seller updates a file, buyers get the new version after an admin has checked it.',

    'REVIEWS',
    'Only buyers with a paid order can review, once per product. They can edit or delete their own review. Sellers cannot review their own work. Admins may remove reviews that are not honest or respectful.',

    'SELLING',
    'Steps: register, apply on the Become a seller page, wait for an admin to approve, upload products, and each product is checked before it goes live.',
    'The application asks for a store name, a store description, what you will sell, a phone number, your experience and an optional portfolio link. If it is rejected you see the reason and can apply again. No review time is published.',
    `PixelMart keeps ${commission}% of each sale and the seller keeps ${100 - commission}%. For example, on a $20 sale the seller earns $${(20 * (1 - COMMISSION_RATE)).toFixed(2)}. There is no other fee.`,
    `Products cost between $1 and $1000, with an optional discount price. Each needs a thumbnail, 1 to 6 preview images and 1 to 10 tags. Files can be up to ${maxFileMb} MB, in these formats: ${formats}.`,
    'The seller dashboard shows products, sales, earnings and reviews. How and when earnings are paid out is not published; contact us about that.',
    'Sellers must own their work or have the right to sell it. Malware, stolen work and illegal content are not allowed.',
    'Verified badge: sellers can apply for it from their Profile page with a link that shows their work. It means an admin checked who the seller is.',

    'PRIVACY',
    'We store the name, email, optional photo and orders. Passwords are hashed. Sellers see the buyer\'s name on their sales and reviews. We do not sell data.',
].join('\n')

// Numbers and names that change, read from the database and kept for a few minutes
const LIVE_FOR = 5 * 60 * 1000
let live = { text: '', expires: 0 }

export const getLiveFacts = async () => {
    if (live.expires > Date.now()) return live.text

    const [categories, products, sellers, reviews] = await Promise.all([
        categoriesCollection.find({ isActive: true }).sort({ order: 1, name: 1 }).toArray(),
        productsCollection.find(LISTED, { projection: { name: 1, category: 1, sellerId: 1, finalPrice: 1, totalSales: 1 } }).toArray(),
        // Public store details only; phone numbers and emails of sellers are never read here
        usersCollection.find(
            { role: 'seller', isBlocked: { $ne: true } },
            { projection: { name: 1, storeName: 1, bio: 1, 'verification.status': 1 } },
        ).limit(20).toArray(),
        // Reviewer names are left out, as the privacy policy says
        reviewsCollection.find({ status: 'active' }, { projection: { productId: 1, rating: 1, comment: 1 } })
            .sort({ createdAt: -1 }).limit(8).toArray(),
    ])

    const prices = products.map((product) => product.finalPrice)
    const nameOf = new Map(products.map((product) => [String(product._id), product.name]))
    const sold = products.reduce((sum, product) => sum + product.totalSales, 0)
    const best = products.filter((product) => product.totalSales > 0).sort((a, b) => b.totalSales - a.totalSales).slice(0, 5)

    const lines = [
        `Listed products: ${products.length}. Sellers: ${sellers.length}. Products sold: ${sold}.`,
        `Categories: ${categories.map((category) => `${category.name} (${products.filter((product) => product.category === category.slug).length})`).join(', ')}.`,
    ]
    if (prices.length) lines.push(`Prices run from $${Math.min(...prices)} to $${Math.max(...prices)}.`)
    if (best.length) lines.push(`Best sellers: ${best.map((product) => `${product.name} (${product.totalSales} sold)`).join(', ')}.`)
    for (const seller of sellers) {
        lines.push(`Seller: ${JSON.stringify({
            name: seller.storeName || seller.name,
            verified: seller.verification?.status === 'approved',
            products: products.filter((product) => product.sellerId.equals(seller._id)).length,
            bio: seller.bio?.slice(0, 200),
        })}`)
    }
    for (const review of reviews) {
        const product = nameOf.get(String(review.productId))
        if (product) lines.push(`Review: ${JSON.stringify({ product, rating: review.rating, text: review.comment?.slice(0, 200) })}`)
    }

    live = { text: lines.join('\n'), expires: Date.now() + LIVE_FOR }
    return live.text
}
