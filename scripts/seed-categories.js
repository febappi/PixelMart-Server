// Adds the marketplace categories (run once: npm run seed:categories). Existing ones are left as they are.
import 'dotenv/config'
import { MongoClient } from 'mongodb'

const categories = [
    { name: 'Website Templates', slug: 'website-templates', description: 'Landing pages, portfolios and full site templates' },
    { name: 'UI Kits', slug: 'ui-kits', description: 'Design systems and component kits for Figma and code' },
    { name: 'Source Code', slug: 'source-code', description: 'Apps, scripts, plugins and starter projects' },
    { name: 'Graphics', slug: 'graphics', description: 'Icons, mockups, textures and vector packs' },
    { name: 'Illustrations', slug: 'illustrations', description: 'Characters, scenes and spot illustrations' },
    { name: 'E-books', slug: 'e-books', description: 'Guides, handbooks and courses in PDF or EPUB' },
    { name: 'Presentation Templates', slug: 'presentation-templates', description: 'Slide decks for PowerPoint, Keynote and Google Slides' },
    { name: 'Fonts', slug: 'fonts', description: 'Typefaces and lettering' },
]

const client = new MongoClient(process.env.MONGODB_URI)
try {
    await client.connect()
    const collection = client.db(process.env.DB_NAME || 'pixelmart').collection('categories')
    let added = 0
    for (const [order, category] of categories.entries()) {
        const result = await collection.updateOne(
            { slug: category.slug },
            { $setOnInsert: { ...category, order, isActive: true, createdAt: new Date() } },
            { upsert: true },
        )
        added += result.upsertedCount
    }
    console.log(`Categories ready (${added} added).`)
} catch (error) {
    console.error('Could not seed categories:', error.message)
    process.exitCode = 1
} finally {
    await client.close()
}
