import { Router } from 'express'
import { usersCollection } from '../../db.js'
import { verifyAdmin, verifySeller } from '../../middleware/verifyRole.js'
import verifyToken from '../../middleware/verifyToken.js'
import { asyncHandler, buildSearch, cleanText, getPagination, isHttpUrl, pageResult, toObjectId } from '../../utils/helpers.js'
import { syncSellerListings } from '../products/listings.js'

const router = Router()

// The request lives inside the seller's user document. It asks for public proof of work only, never for ID documents.
const validateRequest = (body) => {
    const legalName = cleanText(body.legalName)
    const country = cleanText(body.country)
    const proofUrl = cleanText(body.proofUrl)
    const statement = cleanText(body.statement)
    if (legalName.length < 3 || legalName.length > 80) return { error: 'Full name must be 3 to 80 characters.' }
    if (country.length < 2 || country.length > 60) return { error: 'Please enter your country.' }
    if (!isHttpUrl(proofUrl) || proofUrl.length > 300) return { error: 'Add a link that shows your work, starting with https://.' }
    if (statement.length < 20 || statement.length > 400) return { error: 'Tell us how the link proves it is you, in 20 to 400 characters.' }
    return { data: { legalName, country, proofUrl, statement } }
}

router.get('/me', verifyToken, verifySeller, asyncHandler(async (req, res) => {
    const user = await usersCollection.findOne({ _id: req.user.id }, { projection: { verification: 1 } })
    res.send({ verification: user.verification || null })
}))

router.post('/', verifyToken, verifySeller, asyncHandler(async (req, res) => {
    const { data, error } = validateRequest(req.body || {})
    if (error) return res.status(400).send({ message: error })
    const { modifiedCount } = await usersCollection.updateOne(
        { _id: req.user.id, 'verification.status': { $nin: ['pending', 'approved'] } },
        { $set: { verification: { ...data, status: 'pending', reason: null, submittedAt: new Date(), reviewedAt: null } } },
    )
    if (!modifiedCount) return res.status(409).send({ message: 'Your verification is already approved or being reviewed.' })
    res.status(201).send({ message: 'Verification request sent.' })
}))

router.get('/', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const pagination = getPagination(req.query, 10)
    const filter = { verification: { $exists: true } }
    if (['pending', 'approved', 'rejected'].includes(req.query.status)) filter['verification.status'] = req.query.status
    const search = buildSearch(req.query.q, ['name', 'email', 'storeName', 'verification.legalName'])
    if (search) Object.assign(filter, search)

    const [sellers, total] = await Promise.all([
        usersCollection.find(filter, { projection: { name: 1, email: 1, image: 1, storeName: 1, role: 1, verification: 1 } })
            .sort({ 'verification.submittedAt': -1 }).skip(pagination.skip).limit(pagination.limit).toArray(),
        usersCollection.countDocuments(filter),
    ])
    res.send(pageResult('verifications', sellers, total, pagination))
}))

// Approving shows the verified badge. Rejecting also takes back a badge that was given before.
router.patch('/:userId', verifyToken, verifyAdmin, asyncHandler(async (req, res) => {
    const userId = toObjectId(req.params.userId)
    const action = req.body?.action
    if (!['approve', 'reject'].includes(action)) return res.status(400).send({ message: 'Action must be approve or reject.' })
    const reason = cleanText(req.body.reason)
    if (action === 'reject' && reason.length < 5) return res.status(400).send({ message: 'Please give a reason (at least 5 characters).' })

    const allowed = action === 'approve' ? ['pending'] : ['pending', 'approved']
    const result = userId && await usersCollection.updateOne(
        { _id: userId, 'verification.status': { $in: allowed } },
        { $set: { 'verification.status': action === 'approve' ? 'approved' : 'rejected', 'verification.reason': action === 'reject' ? reason : null, 'verification.reviewedAt': new Date() } },
    )
    if (!result?.modifiedCount) return res.status(409).send({ message: 'This request is not waiting for a decision.' })
    await syncSellerListings(userId)
    res.send({ message: action === 'approve' ? 'Seller verified. The badge is live.' : 'Verification declined.' })
}))

export default router
