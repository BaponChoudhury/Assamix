# Assamix — online store

E-commerce site for Assamix agri products (Assam tea, brown rice, dry ginger, and more), with **Razorpay** payments and an **admin panel** for adding products such as cold-pressed mustard oil later.

- **Storefront:** home, shop with categories, search and sort, product pages, cart, checkout, order confirmation, and order tracking (order number + phone, no account needed).
- **Payments:** Razorpay Standard Checkout (UPI, cards, netbanking, wallets). Prices are always recalculated on the server, payment signatures are verified, and a webhook confirms payments even if the customer closes the browser.
- **Admin (`/admin`):** dashboard (revenue, orders to ship, low stock), orders (status, tracking info shown to the customer, CSV export), products (add, edit, delete, image upload, stock, MRP/discount, featured), categories, and store settings (shipping fee, free-shipping threshold, contact details, announcement bar).
- **Policy pages that Razorpay requires for activation:** Contact, Terms, Privacy, Refund, and Shipping.

Stack: Node.js 22.13+ and Express with PostgreSQL. Production uses `DATABASE_URL` (e.g. Neon). Locally, with no `DATABASE_URL`, an embedded Postgres (PGlite) is stored in `data/pglite`, so you need no database server. Product images go to Vercel Blob when `BLOB_READ_WRITE_TOKEN` is set, otherwise to `uploads/`. The frontend is plain HTML, CSS and JS with no build step.

## Run it

```bash
npm install
cp .env.example .env     # then edit .env
npm start                # http://localhost:3000, admin at /admin
```

`npm test` runs an end-to-end API test against a mock Razorpay API (set `TEST_DATABASE_URL` to run it against a real Postgres server).

## Razorpay setup

1. Create an account at razorpay.com and complete KYC. Razorpay checks that the policy pages on your site are live, so fill in the `[bracketed]` business details in `public/terms.html`, `privacy.html`, `refund.html`, `shipping.html` and `contact.html` first.
2. Go to **Dashboard → Account & Settings → API Keys**, generate keys, and put them in `.env` as `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`. Start with `rzp_test_…` keys. In test mode you can pay with Razorpay's test cards or UPI ID `success@razorpay`.
3. Go to **Webhooks → Add webhook**. Set the URL to `https://YOUR-DOMAIN/api/webhooks/razorpay`, choose events `payment.captured`, `order.paid` and `payment.failed`, set a secret, and copy that secret into `RAZORPAY_WEBHOOK_SECRET`.
4. When you are ready to go live, swap in your `rzp_live_…` keys and restart. **Admin → Settings** shows whether Razorpay is connected and in which mode.

## Adding products later (e.g. mustard oil)

Go to **Admin → Products → + Add product**. Enter the name, pick a category (an "Oils" category already exists), and fill in pack size, price, MRP, stock and description, then upload an image. Each pack size is its own product, e.g. "Mustard Oil 500 ml" and "Mustard Oil 1 L". A category with no visible products is hidden from the store automatically.

## Deploying

**Vercel (current setup):** in the project's **Storage** tab, connect a **Neon** Postgres database (this sets `DATABASE_URL`) and a **Blob** store (this sets `BLOB_READ_WRITE_TOKEN`), then redeploy. Tables and the starter catalogue are created automatically on first start. **Admin → Settings → Storage** shows whether the database is permanent. Without `DATABASE_URL`, the site on Vercel falls back to temporary storage and loses orders.

**VPS:** set `DATABASE_URL` to any PostgreSQL server, or leave it empty to use the embedded database in `data/pglite` (back up that folder and `uploads/`). Run behind HTTPS and set `TRUST_PROXY=1`.

## Layout

```
server.js              app entry, webhook endpoint
src/db.js              Postgres/PGlite driver, schema, settings and starter catalogue
src/images.js          image storage (Vercel Blob or local uploads/)
src/store.js           cart pricing, order creation, mark paid (idempotent, decrements stock)
src/razorpay.js        Orders API and signature verification
src/auth.js            admin login (env credentials, signed HttpOnly cookie, login throttle)
src/routes/api.js      public API
src/routes/admin.js    admin API
public/                storefront pages, css, js, images
public/admin/          admin panel
test/                  API tests
```
