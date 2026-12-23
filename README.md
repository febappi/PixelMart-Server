# PixelMart (server)

The Express API for PixelMart, a multi-vendor marketplace for digital products. It handles products, private file storage, orders, Stripe payments, reviews, seller applications, dashboards and AI recommendations. Sign-in itself happens in the Next.js client with Better Auth; this server verifies the tokens Better Auth issues.

- **Live API:** https://pixelmart-bd-server.vercel.app
- **Live site:** https://pixelmart-bd.vercel.app
- **Client repository:** https://github.com/febappi/PixelMart · **Server repository:** https://github.com/febappi/PixelMart-Server

## Contents

- [Features](#features)
- [How Better Auth is verified](#how-better-auth-is-verified)
- [Middleware](#middleware)
- [API endpoints](#api-endpoints)
- [Database design](#database-design)
- [npm packages](#npm-packages)
- [Run it locally](#run-it-locally)
- [Environment variables](#environment-variables)
- [Deploying to Vercel](#deploying-to-vercel)

## Features

- **Server-side search, filters, sorting and pagination.** `GET /products` takes `q`, `category`, `minPrice`, `maxPrice`, `rating`, `fileType`, `sort` and `page`, all read from the URL and applied in MongoDB.
- **Private product files.** Sellers upload the product file to `POST /files`. It is checked for type and size (4 MB) and stored in MongoDB GridFS; only its id is saved on the product. `GET /files/products/:id/download` streams it only to the seller who owns it, an admin, or a buyer with a paid order.
- **Stripe Checkout.** Prices come from the database, never from the browser. An order is marked paid only after Stripe confirms it, through the signed webhook or the success-page check. Both paths are safe to run twice, and the order, payment and sales counts change in one transaction. A buyer has one open checkout at a time, so two tabs cannot charge twice. If a buyer pays and closes the tab, opening My purchases asks Stripe and repairs the order.
- **Coupons.** Percentage or fixed, with an expiry date, minimum order, usage limit and one use per buyer. The rules are checked again at checkout, usage is counted from orders, and the discount is shared across the items so the 10% and 90% follow what the buyer really paid.
- **Reviewed files only.** When a seller replaces a file, past buyers keep the last approved one until an admin approves the new one. An approval is refused if the seller changed the product while the admin was looking at it.
- **Seller verification.** Sellers send a link that proves who they are; admins approve it, decline it with a reason, or take the badge back.
- **Notifications.** `GET /inbox` reads them from the orders, products and reviews they describe, so nothing extra is stored except when the user last looked.
- **Commission.** Each order item stores the price, the 10% platform commission and the seller's 90%.
- **Reviews.** Only buyers with a paid order can review, once per product. Product ratings are recalculated on every change, and admins can remove reviews with a reason.
- **Seller applications.** Buyers apply; admins approve (the user becomes a seller) or reject with a reason.
- **Dashboards.** Aggregation pipelines build the buyer, seller and admin statistics: monthly revenue and earnings, best sellers, registrations and products by category.
- **AI recommendations.** `POST /ai/recommend` picks candidates from MongoDB, asks Google Gemini to rank them and explain why, and checks every id it returns. Without an API key it falls back to keyword matches. It is rate limited.
- **AI assistant.** `POST /ai/chat` answers the chat bubble. The model gets the recent messages, matching products and the site's own rules, may only return products and pages from those lists, and falls back to set answers and keyword matches.
- **Safety.** The last active admin cannot be demoted or blocked. Blocking a user deletes their sessions, and their tokens are refused from then on. A blocked or demoted seller's products leave the marketplace, while past buyers keep their downloads.

## How Better Auth is verified

1. The client signs the user in with Better Auth, which stores users and sessions in the shared MongoDB database.
2. Better Auth's JWT plugin gives the browser a 15-minute token signed with an EdDSA key. The issuer and audience are the client's URL.
3. The client sends it as `Authorization: Bearer <token>`.
4. `verifyToken` (`src/middleware/verifyToken.js`) checks the signature with `jose`, using Better Auth's public keys from the shared `jwks` collection. If a key is new, it reloads them; the client's `/api/auth/jwks` is the fallback. It also checks the issuer, audience and expiry.
5. It loads the user by the token's `sub` and takes the **role and blocked status from the database**, not from the token. Missing or invalid tokens get `401`; blocked users get `403`.
6. Role middleware and ownership checks run after it.

## Middleware

| Middleware | Purpose |
|---|---|
| `verifyToken` | Verifies the Better Auth JWT and loads the user from MongoDB (`401` if missing, expired or invalid; `403` if blocked) |
| `optionalAuth` | Same check, but lets guests through (used on product details so owners and admins can preview unapproved products) |
| `verifyAdmin` | Admins only |
| `verifySeller` | Sellers only |
| `verifyBuyer` | Buyers only (e.g. applying to sell) |
| `verifyCustomer` | Buyers and sellers, for buying |
| `requireStripe` | Returns `503` with a clear message when Stripe is not configured |
| `ensureConnected` | Waits for the database connection on serverless cold starts |
| Rate limiter | Limits the AI endpoints |

Ownership is checked inside handlers: sellers can only edit, archive or delete their own products, buyers can only see their own orders and edit their own reviews, and a seller cannot buy or review their own product.

## API endpoints

**Public**

| Method | Path | Description |
|---|---|---|
| GET | `/` | Health check |
| GET | `/categories` | Categories with approved product counts |
| GET | `/products` | Search, filter, sort, paginate approved products |
| GET | `/products/featured` · `/trending` · `/recent` | Home page lists |
| GET | `/products/compare?ids=` | Up to 3 products for comparison |
| GET | `/products/:id` | Product details |
| GET | `/reviews/latest` · `/reviews/product/:productId` | Reviews |
| GET | `/users/creators` · `/users/sellers/:id` | Creators index and public seller page |
| GET | `/stats/home` | Home page figures |
| POST | `/ai/recommend` | AI product recommendations |
| POST | `/ai/chat` | AI assistant: `{ messages: [{ role, content }] }` returns a reply, up to 3 products and a page to visit |
| GET | `/ai/similar/:productId` | Similar products |

**Signed in**

| Method | Path | Description |
|---|---|---|
| GET, PATCH | `/users/me` | Own profile |
| GET, POST, DELETE | `/users/me/wishlist[/:productId]` | Wishlist |
| POST | `/orders/summary` | Priced order summary before payment, with an optional `couponCode` |
| POST | `/orders/checkout` | Creates the order and the Stripe Checkout session |
| POST | `/orders/:id/cancel` | Closes an unpaid order after Stripe is cancelled |
| GET | `/orders/mine` · `/orders/owned` · `/orders/:id` | Own orders and owned product ids |
| GET | `/payments/verify?session_id=` | Confirms a payment with Stripe |
| GET | `/files/products/:id/download` | Private download (owner, admin or paid buyer) |
| GET | `/reviews/eligibility/:productId` · `/reviews/mine` · `/reviews/pending` | Review status and lists |
| POST, PATCH, DELETE | `/reviews[/:id]` | Write, edit, delete own review |
| GET, POST | `/seller-applications/me` · `/seller-applications` | Own application (POST: buyers only) |
| GET | `/stats/buyer` | Buyer dashboard |
| GET, POST | `/inbox` · `/inbox/seen` | Notifications and menu counts; mark as read |

**Sellers**

| Method | Path | Description |
|---|---|---|
| POST | `/files` | Upload a private product file |
| GET | `/products/seller/mine` | Own products |
| POST | `/products` | Add a product (saved as pending) |
| PATCH | `/products/:id` · `/products/:id/archive` | Edit or archive own product |
| DELETE | `/products/:id` | Delete own product (only if it has no buyers) |
| GET | `/orders/seller/sales` · `/orders/seller/earnings` | Sales and earnings |
| GET | `/reviews/seller` · `/stats/seller` | Reviews and dashboard |
| GET, POST | `/verifications/me` · `/verifications` | Own verification request |

**Admins**

| Method | Path | Description |
|---|---|---|
| GET | `/users` · `/users/:id` | Users with search and filters |
| PATCH | `/users/:id/role` · `/users/:id/block` | Change role, block or unblock |
| GET, PATCH | `/seller-applications` · `/seller-applications/:userId` | Review applications |
| GET | `/products/admin/all` | All products |
| PATCH | `/products/:id/status` | Approve, reject (with reason) or archive |
| GET | `/orders/admin` · `/payments/admin` · `/reviews/admin` | Orders, payments, reviews |
| PATCH | `/reviews/:id/remove` | Remove a review with a reason |
| POST | `/orders/:id/recheck` | Asks Stripe about an unpaid order |
| GET, POST | `/coupons` | Coupons with their real usage; create one |
| PATCH, DELETE | `/coupons/:code` | Turn on or off; delete if never used |
| GET, PATCH | `/verifications` · `/verifications/:userId` | Review verification requests |
| GET | `/stats/admin` | Admin dashboard |

**Stripe**

| Method | Path | Description |
|---|---|---|
| POST | `/payments/webhook` | Signed Stripe webhook (`checkout.session.completed`, `async_payment_succeeded`, `async_payment_failed`, `expired`) |

## Database design

The six application collections:

| Collection | Holds |
|---|---|
| `users` | Better Auth users plus `role`, `isBlocked`, profile fields, store details, the embedded seller application, verification request and wishlist. Coupons are embedded in the admin who made them |
| `categories` | Marketplace categories |
| `products` | Listings with seller, prices, file id, status, sales and rating |
| `orders` | Order items with price, commission and seller earning; the coupon used; payment and order status |
| `payments` | One record per confirmed or failed Stripe payment (transaction id, amount, how it was validated). No card data |
| `reviews` | Verified-purchase reviews with moderation fields |

Better Auth also keeps its own `account`, `session`, `verification` and `jwks` collections, and GridFS keeps product files in `productFiles.files` and `productFiles.chunks`.

Indexes are created on start-up (`createIndexes` in `src/db.js`): product status with category, price, sales and rating for Explore; seller and buyer lookups for dashboards; unique indexes on category slug, coupon code, Stripe session id, transaction id, and one review per buyer per product.

## npm packages

| Package | Used for |
|---|---|
| `express` 5 | API server |
| `mongodb` | Database driver and GridFS |
| `jose` | Verifying Better Auth JWTs |
| `stripe` | Checkout sessions and webhook signatures |
| `multer` | Receiving product file uploads |
| `@google/genai` | AI recommendations and assistant |
| `express-rate-limit` | Rate limiting the AI endpoints |
| `cors`, `dotenv` | CORS and environment variables |
| `nodemon` (dev) | Restarts on changes |

## Run it locally

```bash
npm install
cp .env.example .env           # then fill in the values
npm run seed:categories        # adds the 8 categories (run once)
npm run dev                    # http://localhost:5000
```

For payments locally, forward Stripe's webhook with the Stripe CLI and put the `whsec_...` secret it prints in `STRIPE_WEBHOOK_SECRET`:

```bash
stripe listen --forward-to localhost:5000/payments/webhook
```

## Environment variables

| Variable | Description |
|---|---|
| `PORT` | Defaults to 5000 |
| `CLIENT_URL` | The client's URL, no trailing slash. Used for CORS and as the expected token issuer and audience |
| `MONGODB_URI`, `DB_NAME` | Same database as the client |
| `STRIPE_SECRET_KEY` | Stripe secret key (test mode: `sk_test_...`) |
| `STRIPE_WEBHOOK_SECRET` | Signing secret of the webhook endpoint |
| `GEMINI_API_KEY` | From [Google AI Studio](https://aistudio.google.com/apikey). Without it, recommendations use keyword matching |
| `AI_MODEL` | Defaults to `gemini-helium`. If it is overloaded or slow, `gemini-3.5-flash-lite` answers instead |

## Deploying to Vercel

1. Import the repository; `vercel.json` routes every request to `index.js`. Add the variables above, with `CLIENT_URL` set to the live client's `https://` URL.
2. In MongoDB Atlas, allow connections from anywhere (`0.0.0.0/0`), because Vercel's addresses change.
3. In the Stripe Dashboard, add a webhook endpoint at `https://<your-api>/payments/webhook` for the four `checkout.session.*` events above, and copy its signing secret into `STRIPE_WEBHOOK_SECRET`.
4. Product files are limited to 4 MB because Vercel rejects request bodies over 4.5 MB.
