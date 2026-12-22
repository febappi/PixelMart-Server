import { createLocalJWKSet, createRemoteJWKSet, decodeProtectedHeader, errors, jwtVerify } from 'jose'
import { ObjectId } from 'mongodb'
import { CLIENT_URL } from '../config.js'
import { jwksCollection, usersCollection } from '../db.js'

// Better Auth (in the Next.js app) signs a short-lived JWT for the signed-in user. Its public keys sit in the
// shared jwks collection, so the server checks signatures without calling the client app.
// The client's /api/auth/jwks endpoint is only a fallback.
const remoteJWKS = createRemoteJWKSet(new URL(`${CLIENT_URL}/api/auth/jwks`), { timeoutDuration: 10000 })

let localJWKS = null
let knownKids = new Set()
let loadedAt = 0

const loadLocalKeys = async () => {
    const docs = await jwksCollection.find({}, { projection: { publicKey: 1, alg: 1 } }).toArray()
    const keys = docs.map((doc) => ({ ...JSON.parse(doc.publicKey), alg: doc.alg || 'EdDSA', kid: String(doc._id) }))
    localJWKS = keys.length ? createLocalJWKSet({ keys }) : null
    knownKids = new Set(keys.map((key) => key.kid))
    loadedAt = Date.now()
}

// Reload the keys when a token names one we have not seen, at most once every 30 seconds
const getKeySet = async (token) => {
    const { kid } = decodeProtectedHeader(token)
    if (!localJWKS || (kid && !knownKids.has(kid) && Date.now() - loadedAt > 30000)) {
        await loadLocalKeys()
    }
    return localJWKS && (!kid || knownKids.has(kid)) ? localJWKS : remoteJWKS
}

// Returns { payload } for a valid token, { error } for a missing, expired or invalid one
const readToken = async (req) => {
    const authHeader = req.headers.authorization
    if (!authHeader || !authHeader.startsWith('Bearer ')) return { error: 'missing' }
    const token = authHeader.slice(7).trim()
    if (!token) return { error: 'missing' }
    try {
        const { payload } = await jwtVerify(token, await getKeySet(token), { issuer: CLIENT_URL, audience: CLIENT_URL })
        return { payload }
    } catch (error) {
        return { error: error instanceof errors.JWTExpired ? 'expired' : 'invalid' }
    }
}

const messages = {
    missing: 'Please sign in to continue.',
    expired: 'Your session has expired. Please sign in again.',
    invalid: 'Invalid session token. Please sign in again.',
}

// Loads the user from the database. Identity comes from the verified token; role and blocked status
// come from the database, never from the token body or the request.
const loadUser = async (payload) => {
    if (!payload?.sub || !ObjectId.isValid(payload.sub)) return null
    return usersCollection.findOne(
        { _id: new ObjectId(payload.sub) },
        { projection: { name: 1, email: 1, image: 1, role: 1, isBlocked: 1 } },
    )
}

const toRequestUser = (user) => ({
    id: user._id,
    name: user.name,
    email: user.email,
    image: user.image || null,
    role: user.role || 'buyer',
})

const verifyToken = async (req, res, next) => {
    try {
        const { payload, error } = await readToken(req)
        if (error) return res.status(401).send({ message: messages[error], code: `token_${error}` })

        const user = await loadUser(payload)
        if (!user) return res.status(401).send({ message: 'Account not found. Please sign in again.', code: 'token_invalid' })
        if (user.isBlocked) {
            return res.status(403).send({ message: 'Your account has been blocked. Please contact support.', code: 'blocked' })
        }

        req.user = toRequestUser(user)
        next()
    } catch (error) {
        next(error)
    }
}

// For public routes that show more to the owner or an admin. A bad token is treated as a guest.
export const optionalAuth = async (req, res, next) => {
    try {
        const { payload } = await readToken(req)
        const user = payload ? await loadUser(payload) : null
        req.user = user && !user.isBlocked ? toRequestUser(user) : null
        next()
    } catch (error) {
        next(error)
    }
}

export default verifyToken
