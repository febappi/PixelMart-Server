<div align="center">

<img src="https://pixelmart-bd.vercel.app/logo.svg" alt="PixelMart logo" width="84" height="84">

# PixelMart Server

**The Express API behind PixelMart, a multi-vendor marketplace for digital products.**

It handles products, private files, orders, Stripe payments, reviews, dashboards and AI recommendations.

[![Live API](https://img.shields.io/badge/Live_API-running_on_Vercel-c0f550?style=for-the-badge&labelColor=0b0f14)](https://pixelmart-bd-server.vercel.app)
[![Live site](https://img.shields.io/badge/Live_site-pixelmart--bd.vercel.app-c0f550?style=for-the-badge&labelColor=0b0f14)](https://pixelmart-bd.vercel.app)
[![Client repository](https://img.shields.io/badge/Client-Next.js_app-c0f550?style=for-the-badge&labelColor=0b0f14)](https://github.com/febappi/PixelMart)

![Node.js](https://img.shields.io/badge/Node.js_20+-0b0f14?logo=nodedotjs&logoColor=5FA04E)
![Express](https://img.shields.io/badge/Express_5-0b0f14?logo=express&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-0b0f14?logo=mongodb&logoColor=47A248)
![Stripe](https://img.shields.io/badge/Stripe-0b0f14?logo=stripe&logoColor=635BFF)
![Google Gemini](https://img.shields.io/badge/Google_Gemini-0b0f14?logo=googlegemini&logoColor=8E75B2)
![JWT](https://img.shields.io/badge/JWT_with_jose-0b0f14?logo=jsonwebtokens&logoColor=white)

[Purpose](#purpose) · [Features](#key-features) · [Authentication](#how-better-auth-is-verified) · [Payments](#how-a-payment-is-confirmed) · [API](#api-endpoints) · [Database](#database-design) · [Run it](#run-it-locally)

</div>

---

## Purpose

PixelMart lets independent creators sell digital files and lets buyers download them safely. This server makes every decision that matters: what a product costs, who may see or download a file, whether an order is really paid, and what each role is allowed to do. Sign-in happens in the [Next.js client](https://github.com/febappi/PixelMart) with Better Auth, and this server verifies the tokens it issues.

## Key features

| | |
|---|---|
| **Search, filter, sort, paginate** | `GET /products` combines `q`, `category`, `minPrice`, `maxPrice`, `rating`, `fileType`, `sort` and `page` in one MongoDB query, and returns the total, page, page size and page count. |
| **Private product files** | Checked for type and size (4 MB), stored in MongoDB GridFS, and streamed only to a paid buyer, the owner or an admin. The product keeps only the file's id. |
| **Stripe payments** | Prices come from the database. An order is paid only after Stripe confirms it. |
| **Role-based access** | Reusable middleware checks the token and the role, and handlers check ownership. |
| **Dashboard statistics** | Aggregation pipelines calculate revenue, earnings, ratings, best sellers, registrations and categories. |
| **10% commission, 90% earnings** | Saved on every order item when it is sold, after any discount. |
| **AI recommendations and chat** | Google Gemini ranks real products from the database and explains why. The chat answers from public site facts (`src/modules/ai/siteInfo.js`) and live catalogue data. Every id it returns is checked, requests are rate limited, and keyword matches take over if the AI is unavailable. |
| **Coupons** | Expiry date, minimum order, usage limit and one use per buyer, checked again at checkout. |
| **Verified reviews** | Only paid buyers, once per product. Ratings are recalculated on every change, and an admin needs a reason to remove one. |
| **Seller verification and notifications** | Admins approve verified badges, and buyers hear about updates to products they own. |

<details>
<summary><b>Safety rules worth knowing</b></summary>

<br>

- The last active admin cannot be demoted or blocked.
- Blocking a user deletes their sessions, and the API refuses their tokens from then on.
- A blocked or demoted seller's products leave the marketplace, while past buyers keep their downloads.
- When a seller replaces a file, past buyers keep the approved one until an admin approves the new one.
- A buyer has one open checkout at a time, so two tabs cannot charge them twice.
- Admins cannot mark an order as paid. They can only ask Stripe again.

</details>

## How Better Auth is verified

```mermaid
flowchart LR
    A[Request with<br>Bearer token] --> B{Signature, issuer,<br>audience, expiry}
    B -- missing, invalid<br>or expired --> X[401]
    B -- valid --> C[(Load user<br>from MongoDB)]
    C -- blocked --> Y[403]
    C -- active --> D{Role allowed?}
    D -- no --> Y
    D -- yes --> E{Owns the<br>resource?}
    E -- no --> Z[403 or 404]
    E -- yes --> F[Handler runs]
```

1. The client signs the user in with Better Auth, which stores users and sessions in the shared MongoDB database.
2. Better Auth's JWT plugin gives the browser a 15-minute token signed with an EdDSA key. The issuer and audience are the client's URL.
3. The client sends it as `Authorization: Bearer <token>`.
4. `src/middleware/verifyToken.js` checks it with `jose`, using Better Auth's public keys from the shared `jwks` collection. The client's `/api/auth/jwks` is the fallback.
5. It finds the user by the token's `sub` and takes the **role and blocked status from the database**, never from the token or the request body.

### Middleware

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

## How a payment is confirmed

```mermaid
sequenceDiagram
    participant B as Buyer
    participant S as Express API
    participant T as Stripe
    B->>S: Check out (product ids, coupon)
    S->>S: Price the order from the database
    S->>T: Create a Checkout session
    T-->>B: Payment page
    B->>T: Pays
    T->>S: Signed webhook
    S->>S: Order, payment and sales count<br>saved in one transaction
    B->>S: Success page asks for the result
    S-->>B: Paid, download unlocked
```

The success page also asks Stripe directly, so an order is confirmed even if the webhook is late. Both paths are safe to run twice. If a buyer pays and closes the tab, opening My purchases repairs the order.

## API endpoints

Click a group to open it.

<details>
<summary><b>Public: catalogue, reviews, creators and AI</b></summary>

<br>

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

</details>

<details>
<summary><b>Signed in: profile, orders, downloads, reviews and notifications</b></summary>

<br>

| Method | Path | Description |
|---|---|---|
| GET, PATCH | `/users/me` | Own profile |
| GET, POST, DELETE | `/users/me/wishlist[/:productId]` | Wishlist |
| POST | `/orders/summary` | Priced order summary before payment, with an optional `couponCode` |
| POST | `/orders/checkout` | Creates the order and the Stripe Checkout session |
| POST | `/orders/:id/cancel` | Closes an unpaid order after Stripe is cancelled |
| GET | `/orders/mine` · `/orders/owned` · `/orders/:id` | Own orders and owned product ids |
| GET | `/payments/verify?session_id=` | Confirms a payment with Stripe |
| GET | `/files/products/:productId/download` | Private download (owner, admin or paid buyer) |
| GET | `/reviews/eligibility/:productId` · `/reviews/mine` · `/reviews/pending` | Review status and lists |
| POST, PATCH, DELETE | `/reviews[/:id]` | Write, edit, delete own review |
| GET, POST | `/seller-applications/me` · `/seller-applications` | Own application (POST: buyers only) |
| GET | `/stats/buyer` | Buyer dashboard |
| GET, POST | `/inbox` · `/inbox/seen` | Notifications and menu counts; mark as read |

</details>

<details>
<summary><b>Sellers: products, files, sales and earnings</b></summary>

<br>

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

</details>

<details>
<summary><b>Admins: users, approvals, orders, payments and coupons</b></summary>

<br>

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

</details>

<details>
<summary><b>Stripe webhook</b></summary>

<br>

| Method | Path | Description |
|---|---|---|
| POST | `/payments/webhook` | Signed Stripe webhook (`checkout.session.completed`, `async_payment_succeeded`, `async_payment_failed`, `expired`) |

</details>

## Database design

```mermaid
erDiagram
    users ||--o{ products : sells
    categories ||--o{ products : groups
    users ||--o{ orders : places
    orders }o--|{ products : contains
    orders ||--o{ payments : "confirmed by"
    users ||--o{ reviews : writes
    products ||--o{ reviews : receives
```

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

<details>
<summary><b>Environment variables</b></summary>

<br>

| Variable | Description |
|---|---|
| `PORT` | Defaults to 5000 |
| `CLIENT_URL` | The client's URL, no trailing slash. Used for CORS and as the expected token issuer and audience |
| `MONGODB_URI`, `DB_NAME` | Same database as the client |
| `STRIPE_SECRET_KEY` | Stripe secret key (test mode: `sk_test_...`) |
| `STRIPE_WEBHOOK_SECRET` | Signing secret of the webhook endpoint |
| `GEMINI_API_KEY` | From [Google AI Studio](https://aistudio.google.com/apikey). Without it, recommendations use keyword matching |
| `AI_MODEL` | Defaults to `gemini-helium`. If it is overloaded or slow, `gemini-3.5-flash-lite` answers instead |

Env files are ignored by Git; only `.env.example` is committed.

</details>

<details>
<summary><b>Project structure</b></summary>

<br>

```
index.js             app setup, CORS, routes and error handling
scripts/             category seed
src/
  config.js          commission, file types and limits
  db.js              collections, GridFS bucket and indexes
  middleware/        verifyToken, verifyRole
  modules/           one folder per feature: products, files, orders, payments,
                     reviews, users, sellerApplications, verifications,
                     coupons, inbox, stats, ai, categories
  utils/             shared helpers and Stripe setup
```

</details>

## Deploying to Vercel

1. Import the repository; `vercel.json` routes every request to `index.js`. Add the variables above, with `CLIENT_URL` set to the live client's `https://` URL.
2. In MongoDB Atlas, allow connections from anywhere (`0.0.0.0/0`), because Vercel's addresses change.
3. In the Stripe Dashboard, add a webhook endpoint at `https://<your-api>/payments/webhook` for the four `checkout.session.*` events above, and copy its signing secret into `STRIPE_WEBHOOK_SECRET`.
4. Product files are limited to 4 MB because Vercel rejects request bodies over 4.5 MB.

---

<div align="center">

Built by [Fozle Elahe Bappi](https://github.com/febappi)

**[Open the live site](https://pixelmart-bd.vercel.app)**

</div>
