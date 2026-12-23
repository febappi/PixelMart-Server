import { productsCollection, usersCollection } from '../../db.js'

// What the public may see and buy: approved, and not hidden because of its seller
export const LISTED = { status: 'approved', isHidden: { $ne: true } }

// Storage keys and review notes never leave the server on public routes
export const PRIVATE_FIELDS = { fileKey: 0, fileName: 0, releasedFileKey: 0, noticePending: 0, rejectionReason: 0 }

// Products carry a copy of their seller's name, photo and standing, so lists need no join.
// Blocking or demoting a seller hides their products; unblocking brings them back. Past buyers keep their downloads.
export const syncSellerListings = async (sellerId) => {
    const seller = await usersCollection.findOne(
        { _id: sellerId },
        { projection: { name: 1, storeName: 1, image: 1, role: 1, isBlocked: 1, 'verification.status': 1 } },
    )
    if (!seller) return
    await productsCollection.updateMany({ sellerId }, {
        $set: {
            sellerName: seller.storeName || seller.name,
            sellerImage: seller.image || null,
            sellerVerified: seller.verification?.status === 'approved',
            isHidden: seller.role !== 'seller' || seller.isBlocked === true,
        },
    })
}
