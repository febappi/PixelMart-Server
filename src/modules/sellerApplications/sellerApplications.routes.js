import { Router } from 'express'
import { productsCollection, usersCollection } from '../../db.js'
import verifyToken from '../../middleware/verifyToken.js'
import { verifyAdmin, verifyBuyer } from '../../middleware/verifyRole.js'
import { asyncHandler, buildSearch, cleanText, getPagination, isHttpUrl, pageResult, toObjectId } from '../../utils/helpers.js'

const router = Router()

// The application lives inside the user document (users.sellerApplication), so the collection count stays at six
const validateApplication = (body) => {
    const storeName = cleanText(body.storeName)
    const storeDescription = cleanText(body.storeDescription)
    const specialty = cleanText(body.specialty)
    const portfolioUrl = cleanText(body.portfolioUrl)
    const phone = cleanText(body.phone)
    const experience = cleanText(body.experience)

    if (storeName.length < 2 || storeName.length > 60) return { error: 'Store name must be 2 to 60 characters.' }
    if (storeDescription.length < 30 || storeDescription.length > 600) return { error: 'Store description must be 30 to 600 characters.' }
    if (!specialty) return { error: 'Please choose what you will sell.' }
    if (portfolioUrl && !isHttpUrl(portfolioUrl)) return { error: 'Portfolio must be a valid link.' }
    if (!/^\+?[\d\s()-]{7,20}$/.test(phone)) return { error: 'Please enter a valid phone number.' }
    if (!['new', 'some', 'experienced'].includes(experience)) return { error: 'Please choose your selling experience.' }
    return { data: { storeName, storeDescription, specialty, portfolioUrl: portfolioUrl || null, phone, experience } }
}

router.get('/me', verifyToken, asyncHandler(async (req, res) => {
    const user = await usersCollection.findOne({ _id: req.user.id }, { projection: { sellerApplication: 1, role: 1 } })
    res.send({ role: user.role, application: user.sellerApplication || null })
}))

// Only buyers apply. A pending application blocks a second one; a rejected one can be resubmitted.
router.post('/', verifyToken, verifyBuyer, asyncHandler(async (req, res) => {
    const { data, error } = validateApplication(req.body || {})
    if (error) return res.status(400).send({ message: error })

    const user = await usersCollection.findOne({ _id: req.user.id }, { projection: { sellerApplication: 1 } })
    if (user.sellerApplication?.status === 'pending') {
        return res.status(409).send({ message: 'Your application is already being reviewed.' })
    }

    const application = { ...data, status: 'pending', reason: null, submittedAt: new Date(), reviewedAt: null }
    await usersCollection.updateOne({ _id: req.user.id }, { $set: { sellerApplication: application, updatedAt: new Date() } })
    res.status(201).send({ message: 'Application submitted. We will review it soon.', application })
}))

router.get('/', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const pagination = getPagination(req.query, 10)
    const filter = { sellerApplication: { $exists: true } }
    if (['pending', 'approved', 'rejected'].includes(req.query.status)) filter['sellerApplication.status'] = req.query.status
    const search = buildSearch(req.query.q, ['name', 'email', 'sellerApplication.storeName'])
    if (search) Object.assign(filter, search)

    const [applications, total] = await Promise.all([
        usersCollection.find(filter, { projection: { name: 1, email: 1, image: 1, role: 1, isBlocked: 1, sellerApplication: 1 } })
            .sort({ 'sellerApplication.submittedAt': -1 }).skip(pagination.skip).limit(pagination.limit).toArray(),
        usersCollection.countDocuments(filter),
    ])
    res.send(pageResult('applications', applications, total, pagination))
}))

// Approving turns the buyer into a seller automatically
router.patch('/:userId', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const userId = toObjectId(req.params.userId)
    const action = req.body.action
    if (!['approve', 'reject'].includes(action)) return res.status(400).send({ message: 'Action must be approve or reject.' })

    const user = userId && await usersCollection.findOne({ _id: userId })
    if (!user?.sellerApplication) return res.status(404).send({ message: 'Application not found' })
    if (user.sellerApplication.status !== 'pending') return res.status(409).send({ message: 'This application was already reviewed.' })

    const now = new Date()
    if (action === 'reject') {
        const reason = cleanText(req.body.reason)
        if (reason.length < 5) return res.status(400).send({ message: 'Please give a rejection reason (at least 5 characters).' })
        await usersCollection.updateOne({ _id: userId }, {
            $set: { 'sellerApplication.status': 'rejected', 'sellerApplication.reason': reason, 'sellerApplication.reviewedAt': now },
        })
        return res.send({ message: 'Application rejected.' })
    }

    const update = {
        'sellerApplication.status': 'approved',
        'sellerApplication.reason': null,
        'sellerApplication.reviewedAt': now,
        storeName: user.sellerApplication.storeName,
        updatedAt: now,
    }
    // An admin keeps their role; everyone else becomes a seller
    if (user.role !== 'admin') update.role = 'seller'
    if (!user.phone) update.phone = user.sellerApplication.phone
    await usersCollection.updateOne({ _id: userId }, { $set: update })
    await productsCollection.updateMany({ sellerId: userId }, { $set: { sellerName: user.sellerApplication.storeName } })
    res.send({ message: `${user.name} is now a seller.` })
}))

export default router
