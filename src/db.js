// SQLite storage using Node's built-in driver (no native build step needed).
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

// On Vercel only /tmp is writable (and it is wiped between cold starts — preview use only).
const DB_PATH = process.env.DB_PATH || (process.env.VERCEL ? '/tmp/assamix.db' : path.join(__dirname, '..', 'data', 'assamix.db'));
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`PRAGMA journal_mode = ${process.env.VERCEL ? 'DELETE' : 'WAL'}; PRAGMA foreign_keys = ON;`);

db.exec(`
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT DEFAULT '',
  sort_order INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  short_description TEXT DEFAULT '',
  description TEXT DEFAULT '',
  unit TEXT DEFAULT '',              -- e.g. "250 g", "1 kg", "1 L"
  price INTEGER NOT NULL,            -- selling price in paise
  mrp INTEGER,                       -- maximum retail price in paise (optional)
  stock INTEGER NOT NULL DEFAULT 0,
  image TEXT DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1,
  is_featured INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_number TEXT NOT NULL UNIQUE,
  customer_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  address_line1 TEXT NOT NULL,
  address_line2 TEXT DEFAULT '',
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  pincode TEXT NOT NULL,
  notes TEXT DEFAULT '',
  subtotal INTEGER NOT NULL,
  shipping INTEGER NOT NULL,
  total INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_payment',
  -- pending_payment | paid | processing | shipped | delivered | cancelled | failed
  razorpay_order_id TEXT UNIQUE,
  razorpay_payment_id TEXT,
  tracking_info TEXT DEFAULT '',
  paid_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER,
  name TEXT NOT NULL,
  unit TEXT DEFAULT '',
  price INTEGER NOT NULL,
  quantity INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

const DEFAULT_SETTINGS = {
  store_name: 'Assamix',
  tagline: 'The real taste of Assam',
  shipping_fee: '6000',            // paise (₹60)
  free_shipping_above: '49900',    // paise (₹499); 0 disables free shipping
  contact_phone: '',
  contact_email: '',
  whatsapp: '',
  announcement: 'Free shipping on orders above ₹499 · Direct from Assam',
};
const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insertSetting.run(k, v);

function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Seed a starter catalogue the first time the database is created.
function seed() {
  const count = db.prepare('SELECT COUNT(*) AS n FROM categories').get().n;
  if (count > 0) return;

  tx(() => {
    const cat = db.prepare('INSERT INTO categories (name, slug, description, sort_order) VALUES (?, ?, ?, ?)');
    const ids = {};
    [
      ['Assam Tea', 'assam-tea', 'Strong, malty teas straight from the gardens of Assam.', 1],
      ['Rice & Grains', 'rice-grains', 'Indigenous, unpolished rice from the Brahmaputra valley.', 2],
      ['Spices', 'spices', 'Sun-dried spices grown by small farmers of the North-East.', 3],
      ['Oils', 'oils', 'Traditional cold-pressed oils.', 4],
    ].forEach(([n, s, d, o]) => { ids[s] = Number(cat.run(n, s, d, o).lastInsertRowid); });

    const p = db.prepare(`INSERT INTO products
      (name, slug, category_id, short_description, description, unit, price, mrp, stock, image, is_featured)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    p.run('Assamix Fresh Tea — 100% Assam CTC', 'assamix-fresh-tea-250g', ids['assam-tea'],
      'Bold, malty CTC tea for the perfect cup of doodh cha.',
      'Our signature CTC blend is sourced from estates across Upper Assam. It brews a deep amber cup with a rich, malty body that stands up beautifully to milk and sugar.\n\nHow to brew: boil 1 cup water, add 1 tsp tea, simmer 2 minutes, add milk and sugar to taste, strain and enjoy.',
      '250 g', 14900, 18000, 100, '/images/products/assam-tea.jpg', 1);
    p.run('Assamix Fresh Tea — 100% Assam CTC (Family Pack)', 'assamix-fresh-tea-1kg', ids['assam-tea'],
      'Our signature CTC tea in a value pack for the whole family.',
      'The same bold, malty Assam CTC in a 1 kg pack — ideal for families and tea lovers who never run out.',
      '1 kg', 52900, 64000, 50, '/images/products/assam-tea.jpg', 0);
    p.run('Organic Brown Rice', 'organic-brown-rice-1kg', ids['rice-grains'],
      'Unpolished, fibre-rich brown rice from Assam paddy fields.',
      'Hand-harvested and minimally processed to keep the bran layer intact, this nutty, wholesome rice is rich in fibre, minerals and natural goodness.\n\nCooking: soak 30 minutes, cook with 2.5 cups water per cup of rice.',
      '1 kg', 18900, 22000, 80, '/images/products/brown-rice.svg', 1);
    p.run('Sun-Dried Ginger (Sukan Ada)', 'dry-ginger-100g', ids['spices'],
      'Pungent, aromatic dry ginger — great for tea, kadha and cooking.',
      'Ginger from the hills of the North-East, sliced and sun-dried in the traditional way. Add to your morning cha, winter kadha or curries.',
      '100 g', 12900, 15000, 120, '/images/products/dry-ginger.svg', 1);
  });
}
seed();

module.exports = { db, tx, getSettings };
