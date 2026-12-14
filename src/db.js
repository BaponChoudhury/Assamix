// PostgreSQL storage.
// - Production (Vercel / any host): set DATABASE_URL (e.g. Neon) and the `pg` driver is used.
// - Local development & tests: no DATABASE_URL → an embedded Postgres (PGlite) stored in ./data/pglite.
const path = require('node:path');

let driver; // { query(sql, params) -> rows, transaction(fn(q)) }

async function makeDriver() {
  if (process.env.DATABASE_URL || process.env.POSTGRES_URL) {
    const { Pool } = require('pg');
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL || process.env.POSTGRES_URL,
      max: Number(process.env.PG_POOL_MAX) || 3,
      idleTimeoutMillis: 10_000,
    });
    return {
      query: async (sql, params) => (await pool.query(sql, params)).rows,
      transaction: async (fn) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await fn(async (sql, params) => (await client.query(sql, params)).rows);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
    };
  }
  const { PGlite } = require('@electric-sql/pglite');
  // On Vercel without DATABASE_URL only /tmp is writable: data is temporary there (connect a database!).
  const dir = process.env.PGLITE_DIR || (process.env.VERCEL ? '/tmp/pglite' : path.join(__dirname, '..', 'data', 'pglite'));
  if (process.env.VERCEL) console.warn('DATABASE_URL is not set: using TEMPORARY storage. Orders will be lost.');
  // PGlite loads these at runtime; naming them here makes Vercel's file tracer bundle them.
  void [
    path.join(__dirname, '../node_modules/@electric-sql/pglite/dist/pglite.data'),
    path.join(__dirname, '../node_modules/@electric-sql/pglite/dist/pglite.wasm'),
    path.join(__dirname, '../node_modules/@electric-sql/pglite/dist/initdb.wasm'),
  ];
  const pg = await (dir === 'memory://' ? PGlite.create() : PGlite.create(dir));
  return {
    query: async (sql, params) => (await pg.query(sql, params)).rows,
    transaction: (fn) => pg.transaction((tx) => fn(async (sql, params) => (await tx.query(sql, params)).rows)),
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS categories (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  short_description TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT '',
  price INTEGER NOT NULL,             -- paise
  mrp INTEGER,                        -- paise
  stock INTEGER NOT NULL DEFAULT 0,
  image TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1,
  is_featured INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  order_number TEXT NOT NULL UNIQUE,
  customer_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  address_line1 TEXT NOT NULL,
  address_line2 TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  pincode TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  subtotal INTEGER NOT NULL,
  shipping INTEGER NOT NULL,
  total INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_payment',
  razorpay_order_id TEXT UNIQUE,
  razorpay_payment_id TEXT,
  tracking_info TEXT NOT NULL DEFAULT '',
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_status_idx ON orders(status);
CREATE TABLE IF NOT EXISTS order_items (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER,
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  price INTEGER NOT NULL,
  quantity INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS order_items_order_idx ON order_items(order_id);
CREATE TABLE IF NOT EXISTS coupons (
  id SERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'percent',  -- percent | flat | free_shipping
  value INTEGER NOT NULL DEFAULT 0,      -- percent (1-100) or paise for flat
  min_order INTEGER NOT NULL DEFAULT 0,  -- paise, checked against the subtotal
  max_discount INTEGER NOT NULL DEFAULT 0, -- paise cap for percent coupons, 0 = no cap
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  usage_limit INTEGER NOT NULL DEFAULT 0, -- total paid orders allowed, 0 = unlimited
  once_per_customer INTEGER NOT NULL DEFAULT 0,
  used_count INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_code TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const DEFAULT_SETTINGS = {
  store_name: 'Assamix',
  tagline: 'The real taste of Assam',
  shipping_fee: '6000',            // paise (₹60)
  free_shipping_above: '49900',    // paise (₹499); 0 disables free shipping
  contact_phone: '',
  contact_email: '',
  whatsapp: '',
  announcement: 'Free shipping on orders above ₹499 · Direct from Assam',
  gtm_id: 'GTM-NHVQCCDB',          // Google Tag Manager container
  ga4_id: '',                      // optional: Google Analytics 4 directly (use this OR GA4 inside GTM)
};

async function seed(q) {
  const [{ n }] = await q('SELECT COUNT(*)::int AS n FROM categories');
  if (n > 0) return;
  const ids = {};
  for (const [name, slug, desc, order] of [
    ['Assam Tea', 'assam-tea', 'Strong, malty teas straight from the gardens of Assam.', 1],
    ['Rice & Grains', 'rice-grains', 'Indigenous, unpolished rice from the Brahmaputra valley.', 2],
    ['Spices', 'spices', 'Sun-dried spices grown by small farmers of the North-East.', 3],
    ['Oils', 'oils', 'Traditional cold-pressed oils.', 4],
  ]) {
    const [r] = await q('INSERT INTO categories (name, slug, description, sort_order) VALUES ($1, $2, $3, $4) RETURNING id', [name, slug, desc, order]);
    ids[slug] = r.id;
  }
  const products = [
    ['Assamix Fresh Tea — 100% Assam CTC', 'assamix-fresh-tea-250g', ids['assam-tea'],
      'Bold, malty CTC tea for the perfect cup of doodh cha.',
      'Our signature CTC blend is sourced from estates across Upper Assam. It brews a deep amber cup with a rich, malty body that stands up beautifully to milk and sugar.\n\nHow to brew: boil 1 cup water, add 1 tsp tea, simmer 2 minutes, add milk and sugar to taste, strain and enjoy.',
      '250 g', 14900, 18000, 100, '/images/products/assam-tea.jpg', 1],
    ['Assamix Fresh Tea — 100% Assam CTC (Family Pack)', 'assamix-fresh-tea-1kg', ids['assam-tea'],
      'Our signature CTC tea in a value pack for the whole family.',
      'The same bold, malty Assam CTC in a 1 kg pack — ideal for families and tea lovers who never run out.',
      '1 kg', 52900, 64000, 50, '/images/products/assam-tea.jpg', 0],
    ['Organic Brown Rice', 'organic-brown-rice-1kg', ids['rice-grains'],
      'Unpolished, fibre-rich brown rice from Assam paddy fields.',
      'Hand-harvested and minimally processed to keep the bran layer intact, this nutty, wholesome rice is rich in fibre, minerals and natural goodness.\n\nCooking: soak 30 minutes, cook with 2.5 cups water per cup of rice.',
      '1 kg', 18900, 22000, 80, '/images/products/brown-rice.svg', 1],
    ['Sun-Dried Ginger (Sukan Ada)', 'dry-ginger-100g', ids['spices'],
      'Pungent, aromatic dry ginger — great for tea, kadha and cooking.',
      'Ginger from the hills of the North-East, sliced and sun-dried in the traditional way. Add to your morning cha, winter kadha or curries.',
      '100 g', 12900, 15000, 120, '/images/products/dry-ginger.svg', 1],
  ];
  for (const p of products) {
    await q(`INSERT INTO products (name, slug, category_id, short_description, description, unit, price, mrp, stock, image, is_featured)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, p);
  }
}

let readyPromise;
function ready() {
  if (!readyPromise) {
    readyPromise = (async () => {
      driver = await makeDriver();
      await driver.transaction(async (q) => {
        // Serialise first-run setup across concurrent cold starts.
        await q('SELECT pg_advisory_xact_lock(724411)');
        for (const stmt of SCHEMA.split(';').map((s) => s.trim()).filter(Boolean)) await q(stmt);
        for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
          await q('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [k, v]);
        }
        await seed(q);
      });
    })().catch((err) => { readyPromise = null; throw err; });
  }
  return readyPromise;
}

async function query(sql, params = []) {
  await ready();
  return driver.query(sql, params);
}
async function one(sql, params = []) {
  return (await query(sql, params))[0];
}
async function tx(fn) {
  await ready();
  return driver.transaction(fn);
}

async function getSettings() {
  const rows = await query('SELECT key, value FROM settings');
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

const isPersistent = () => Boolean(process.env.DATABASE_URL || process.env.POSTGRES_URL) || !process.env.VERCEL;

module.exports = { query, one, tx, ready, getSettings, isPersistent };
