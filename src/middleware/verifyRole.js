// Use after verifyToken: verifyRole('admin') or verifyRole('buyer', 'seller')
const verifyRole = (...roles) => {
    return (req, res, next) => {
        if (!req.user || !roles.includes(req.user.role)) {
            return res.status(403).send({ message: 'Forbidden. You do not have access to this action.' })
        }
        next()
    }
}

export const verifyAdmin = verifyRole('admin')
export const verifySeller = verifyRole('seller')
export const verifyBuyer = verifyRole('buyer')
// Anyone who can buy: buyers, and sellers buying another creator's product
export const verifyCustomer = verifyRole('buyer', 'seller')

export default verifyRole
