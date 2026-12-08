// Admin API: products, categories, orders, settings. All routes except login require a session.
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const multer = require('multer');
const { db, getSettings } = require('../db');
const { orderWithItems } = require('../store');
const auth = require('../auth');

const router = express.Router();
const UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${IMAGE_TYPES[file.mimetype]}`),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, Boolean(IMAGE_TYPES[file.mimetype])),
});

// ---------- session ----------
router.post('/login', auth.loginThrottle, (req, res) => {
  const { username = '', password = '' } = req.body || {};
  if (!auth.checkCredentials(username, password)) return res.status(401).json({ error: 'Invalid username or password' });
  auth.setSession(res, username);
  res.json({ ok: true, username });
});

router.post('/logout', (req, res) => {
  auth.clearSession(res);
  res.json({ ok: true });
});

router.use(auth.requireAdmin);

router.get('/me', (req, res) => res.json({ username: req.admin.u }));

// ---------- helpers ----------
const slugify = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '')
  .trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 80) || `item-${Date.now()}`;

function uniqueSlug(table, base, excludeId = 0) {
  let slug = slugify(base);
  let n = 1;
  while (db.prepare(`SELECT 1 FROM ${table} WHERE slug = ? AND id != ?`).get(slug, excludeId)) slug = `${slugify(base)}-${++n}`;
  return slug;
}

const toPaise = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  const n = Math.round(Number(v) * 100);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
};

function removeUpload(image) {
  if (image && image.startsWith('/uploads/')) {
    fs.rm(path.join(UPLOAD_DIR, path.basename(image)), { force: true }, () => {});
  }
}

// ---------- dashboard ----------
router.get('/stats', (req, res) => {
  const paid = "status IN ('paid','processing','shipped','delivered')";
  res.json({
    revenue: db.prepare(`SELECT COALESCE(SUM(total),0) AS v FROM orders WHERE ${paid}`).get().v,
    revenue_30d: db.prepare(`SELECT COALESCE(SUM(total),0) AS v FROM orders WHERE ${paid} AND created_at >= datetime('now','-30 days')`).get().v,
    orders_paid: db.prepare(`SELECT COUNT(*) AS v FROM orders WHERE ${paid}`).get().v,
    to_ship: db.prepare("SELECT COUNT(*) AS v FROM orders WHERE status IN ('paid','processing')").get().v,
    products: db.prepare('SELECT COUNT(*) AS v FROM products WHERE is_active = 1').get().v,
    low_stock: db.prepare('SELECT id, name, unit, stock FROM products WHERE is_active = 1 AND stock <= 10 ORDER BY stock').all(),
    recent: db.prepare(`SELECT id, order_number, customer_name, total, status, created_at FROM orders
      WHERE status != 'pending_payment' ORDER BY id DESC LIMIT 8`).all(),
  });
});

// ---------- categories ----------
router.get('/categories', (req, res) => {
  res.json(db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) AS product_count
    FROM categories c ORDER BY sort_order, name`).all());
});

router.post('/categories', (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required' });
  const r = db.prepare('INSERT INTO categories (name, slug, description, sort_order) VALUES (?, ?, ?, ?)')
    .run(name, uniqueSlug('categories', req.body.slug || name), String(req.body.description || ''), Number(req.body.sort_order) || 0);
  res.json({ id: Number(r.lastInsertRowid) });
});

router.put('/categories/:id', (req, res) => {
  const id = Number(req.params.id);
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required' });
  db.prepare('UPDATE categories SET name = ?, slug = ?, description = ?, sort_order = ? WHERE id = ?')
    .run(name, uniqueSlug('categories', req.body.slug || name, id), String(req.body.description || ''), Number(req.body.sort_order) || 0, id);
  res.json({ ok: true });
});

router.delete('/categories/:id', (req, res) => {
  db.prepare('DELETE FROM categories WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ---------- products ----------
router.get('/products', (req, res) => {
  res.json(db.prepare(`SELECT p.*, c.name AS category_name FROM products p
    LEFT JOIN categories c ON c.id = p.category_id ORDER BY p.created_at DESC, p.id DESC`).all());
});

function readProduct(body) {
  const f = {
    name: String(body.name || '').trim(),
    category_id: body.category_id ? Number(body.category_id) : null,
    short_description: String(body.short_description || '').trim(),
    description: String(body.description || '').trim(),
    unit: String(body.unit || '').trim(),
    price: toPaise(body.price),
    mrp: toPaise(body.mrp),
    stock: Math.max(0, Math.floor(Number(body.stock) || 0)),
    is_active: body.is_active === 'true' || body.is_active === '1' || body.is_active === true ? 1 : 0,
    is_featured: body.is_featured === 'true' || body.is_featured === '1' || body.is_featured === true ? 1 : 0,
  };
  if (!f.name) return { error: 'Product name is required' };
  if (f.price === null || Number.isNaN(f.price) || f.price < 100) return { error: 'Price must be at least ₹1' };
  if (Number.isNaN(f.mrp)) return { error: 'MRP must be a number' };
  if (f.mrp !== null && f.mrp < f.price) f.mrp = null;
  return { f };
}

router.post('/products', upload.single('image'), (req, res) => {
  const { f, error } = readProduct(req.body || {});
  if (error) { if (req.file) removeUpload(`/uploads/${req.file.filename}`); return res.status(400).json({ error }); }
  const image = req.file ? `/uploads/${req.file.filename}` : String(req.body.image_url || '');
  const r = db.prepare(`INSERT INTO products (name, slug, category_id, short_description, description, unit, price, mrp,
      stock, image, is_active, is_featured) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(f.name, uniqueSlug('products', req.body.slug || `${f.name} ${f.unit}`), f.category_id, f.short_description,
      f.description, f.unit, f.price, f.mrp, f.stock, image, f.is_active, f.is_featured);
  res.json({ id: Number(r.lastInsertRowid) });
});

router.put('/products/:id', upload.single('image'), (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Product not found' });
  const { f, error } = readProduct(req.body || {});
  if (error) { if (req.file) removeUpload(`/uploads/${req.file.filename}`); return res.status(400).json({ error }); }
  let image = existing.image;
  if (req.file) { removeUpload(existing.image); image = `/uploads/${req.file.filename}`; }
  db.prepare(`UPDATE products SET name = ?, slug = ?, category_id = ?, short_description = ?, description = ?, unit = ?,
      price = ?, mrp = ?, stock = ?, image = ?, is_active = ?, is_featured = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(f.name, uniqueSlug('products', req.body.slug || existing.slug, id), f.category_id, f.short_description,
      f.description, f.unit, f.price, f.mrp, f.stock, image, f.is_active, f.is_featured, id);
  res.json({ ok: true });
});

router.delete('/products/:id', (req, res) => {
  const id = Number(req.params.id);
  const p = db.prepare('SELECT image FROM products WHERE id = ?').get(id);
  if (!p) return res.status(404).json({ error: 'Product not found' });
  db.prepare('DELETE FROM products WHERE id = ?').run(id); // order_items keep their own name/price copy
  removeUpload(p.image);
  res.json({ ok: true });
});

// ---------- orders ----------
const ORDER_STATUSES = ['pending_payment', 'paid', 'processing', 'shipped', 'delivered', 'cancelled', 'failed'];

router.get('/orders', (req, res) => {
  const where = [];
  const params = [];
  if (req.query.status && ORDER_STATUSES.includes(req.query.status)) { where.push('status = ?'); params.push(req.query.status); }
  else if (req.query.status !== 'all') where.push("status NOT IN ('pending_payment','failed')");
  if (req.query.q) {
    where.push('(order_number LIKE ? OR customer_name LIKE ? OR phone LIKE ? OR email LIKE ?)');
    const q = `%${String(req.query.q).slice(0, 80)}%`;
    params.push(q, q, q, q);
  }
  const rows = db.prepare(`SELECT id, order_number, customer_name, phone, city, total, status, created_at,
      (SELECT SUM(quantity) FROM order_items WHERE order_id = orders.id) AS item_count
    FROM orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT 500`).all(...params);
  res.json(rows);
});

router.get('/orders/:id', (req, res) => {
  const o = orderWithItems(Number(req.params.id));
  if (!o) return res.status(404).json({ error: 'Order not found' });
  res.json(o);
});

router.put('/orders/:id', (req, res) => {
  const id = Number(req.params.id);
  const { status, tracking_info } = req.body || {};
  if (status && !ORDER_STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  db.prepare("UPDATE orders SET status = ?, tracking_info = ?, updated_at = datetime('now') WHERE id = ?")
    .run(status || o.status, tracking_info !== undefined ? String(tracking_info).slice(0, 500) : o.tracking_info, id);
  res.json({ ok: true });
});

// ---------- settings ----------
const EDITABLE_SETTINGS = ['store_name', 'tagline', 'shipping_fee', 'free_shipping_above', 'contact_phone', 'contact_email', 'whatsapp', 'announcement'];

router.get('/settings', (req, res) => {
  const s = getSettings();
  res.json({
    ...Object.fromEntries(EDITABLE_SETTINGS.map((k) => [k, s[k] ?? ''])),
    shipping_fee: (Number(s.shipping_fee) || 0) / 100,
    free_shipping_above: (Number(s.free_shipping_above) || 0) / 100,
    razorpay_configured: Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
    razorpay_mode: (process.env.RAZORPAY_KEY_ID || '').startsWith('rzp_live_') ? 'live' : 'test',
    webhook_configured: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET),
  });
});

router.put('/settings', (req, res) => {
  const body = req.body || {};
  const set = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const k of EDITABLE_SETTINGS) {
    if (body[k] === undefined) continue;
    let v = String(body[k]).trim().slice(0, 300);
    if (k === 'shipping_fee' || k === 'free_shipping_above') {
      const p = toPaise(v || 0);
      if (Number.isNaN(p)) return res.status(400).json({ error: `${k.replace(/_/g, ' ')} must be a number` });
      v = String(p);
    }
    set.run(k, v);
  }
  res.json({ ok: true });
});

module.exports = router;
