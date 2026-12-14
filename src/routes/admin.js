// Admin API: products, categories, orders, settings. All routes except login require a session.
const express = require('express');
const multer = require('multer');
const { query, one, tx, getSettings, isPersistent } = require('../db');
const { orderWithItems } = require('../store');
const { IMAGE_TYPES, saveImage, removeImage } = require('../images');
const { wrap } = require('../async');
const auth = require('../auth');

const router = express.Router();

// Vercel caps request bodies at 4.5 MB, so keep uploads under 4 MB.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024 },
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

const SLUG_TABLES = new Set(['products', 'categories']);
async function uniqueSlug(table, base, excludeId = 0) {
  if (!SLUG_TABLES.has(table)) throw new Error('bad table');
  const root = slugify(base);
  let slug = root;
  let n = 1;
  while (await one(`SELECT 1 FROM ${table} WHERE slug = $1 AND id != $2`, [slug, excludeId])) slug = `${root}-${++n}`;
  return slug;
}

const toPaise = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  const n = Math.round(Number(v) * 100);
  return Number.isFinite(n) && n >= 0 && n <= 2_000_000_000 ? n : NaN;
};
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 2_147_483_647 ? n : 0;
};

// ---------- dashboard ----------
router.get('/stats', wrap(async (req, res) => {
  const paid = "status IN ('paid','processing','shipped','delivered')";
  const [totals] = await query(`SELECT
      COALESCE(SUM(total) FILTER (WHERE ${paid}), 0)::bigint AS revenue,
      COALESCE(SUM(total) FILTER (WHERE ${paid} AND created_at >= now() - interval '30 days'), 0)::bigint AS revenue_30d,
      (COUNT(*) FILTER (WHERE ${paid}))::int AS orders_paid,
      (COUNT(*) FILTER (WHERE status IN ('paid','processing')))::int AS to_ship
    FROM orders`);
  res.json({
    revenue: Number(totals.revenue),
    revenue_30d: Number(totals.revenue_30d),
    orders_paid: totals.orders_paid,
    to_ship: totals.to_ship,
    products: (await one('SELECT COUNT(*)::int AS v FROM products WHERE is_active = 1')).v,
    low_stock: await query('SELECT id, name, unit, stock FROM products WHERE is_active = 1 AND stock <= 10 ORDER BY stock, id'),
    recent: await query(`SELECT id, order_number, customer_name, total, status, created_at FROM orders
      WHERE status != 'pending_payment' ORDER BY id DESC LIMIT 8`),
  });
}));

// ---------- categories ----------
router.get('/categories', wrap(async (req, res) => {
  res.json(await query(`SELECT c.*, (SELECT COUNT(*)::int FROM products p WHERE p.category_id = c.id) AS product_count
    FROM categories c ORDER BY sort_order, name`));
}));

router.post('/categories', wrap(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required' });
  const [r] = await query('INSERT INTO categories (name, slug, description, sort_order) VALUES ($1, $2, $3, $4) RETURNING id',
    [name, await uniqueSlug('categories', req.body.slug || name), String(req.body.description || ''), Math.trunc(Number(req.body.sort_order)) || 0]);
  res.json({ id: r.id });
}));

router.put('/categories/:id', wrap(async (req, res) => {
  const id = toId(req.params.id);
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required' });
  await query('UPDATE categories SET name = $1, slug = $2, description = $3, sort_order = $4 WHERE id = $5',
    [name, await uniqueSlug('categories', req.body.slug || name, id), String(req.body.description || ''), Math.trunc(Number(req.body.sort_order)) || 0, id]);
  res.json({ ok: true });
}));

router.delete('/categories/:id', wrap(async (req, res) => {
  await query('DELETE FROM categories WHERE id = $1', [toId(req.params.id)]);
  res.json({ ok: true });
}));

// ---------- coupons ----------
const COUPON_TYPES = ['percent', 'flat', 'free_shipping'];
const istDate = (d) => (d ? new Date(d).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : '');
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(new Date(v).getTime());
const truthy = (v) => v === true || v === 'true' || v === '1' || v === 'on' || v === 1;

function readCoupon(b) {
  const code = String(b.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,30}$/.test(code)) return { error: 'Code must be 3–30 letters, numbers, - or _ (no spaces)' };
  const type = String(b.type || '');
  if (!COUPON_TYPES.includes(type)) return { error: 'Choose a discount type' };
  let value = 0;
  if (type === 'percent') {
    value = Math.trunc(Number(b.value));
    if (!(value >= 1 && value <= 100)) return { error: 'Percent off must be between 1 and 100' };
  } else if (type === 'flat') {
    value = toPaise(b.value);
    if (!(value > 0)) return { error: 'Enter the amount off in ₹' };
  }
  const min_order = toPaise(b.min_order || 0);
  const max_discount = type === 'percent' ? toPaise(b.max_discount || 0) : 0;
  if (Number.isNaN(min_order) || Number.isNaN(max_discount)) return { error: 'Amounts must be numbers' };
  const usage_limit = Math.trunc(Number(b.usage_limit || 0));
  if (!(usage_limit >= 0 && usage_limit <= 1_000_000)) return { error: 'Usage limit must be 0 or more' };
  const starts = String(b.starts_at || '').trim();
  const ends = String(b.ends_at || '').trim();
  if ((starts && !isDate(starts)) || (ends && !isDate(ends))) return { error: 'Dates must be valid' };
  if (starts && ends && ends < starts) return { error: 'End date is before the start date' };
  return {
    f: {
      code, type, value, min_order, max_discount, usage_limit,
      description: String(b.description || '').trim().slice(0, 200),
      starts_at: starts ? `${starts}T00:00:00+05:30` : null,
      ends_at: ends ? `${ends}T23:59:59+05:30` : null,
      once_per_customer: truthy(b.once_per_customer) ? 1 : 0,
      is_active: b.is_active === undefined || truthy(b.is_active) ? 1 : 0,
    },
  };
}

router.get('/coupons', wrap(async (req, res) => {
  const rows = await query(`SELECT c.*,
      (SELECT COALESCE(SUM(o.discount), 0)::bigint FROM orders o
        WHERE o.coupon_code = c.code AND o.status IN ('paid','processing','shipped','delivered')) AS total_discount
    FROM coupons c ORDER BY c.is_active DESC, c.created_at DESC, c.id DESC`);
  res.json(rows.map((c) => ({ ...c, total_discount: Number(c.total_discount), starts_at: istDate(c.starts_at), ends_at: istDate(c.ends_at) })));
}));

const COUPON_COLS = ['code', 'description', 'type', 'value', 'min_order', 'max_discount', 'starts_at', 'ends_at', 'usage_limit', 'once_per_customer', 'is_active'];

router.post('/coupons', wrap(async (req, res) => {
  const { f, error } = readCoupon(req.body || {});
  if (error) return res.status(400).json({ error });
  if (await one('SELECT 1 FROM coupons WHERE code = $1', [f.code])) return res.status(400).json({ error: `Coupon ${f.code} already exists` });
  const [r] = await query(`INSERT INTO coupons (${COUPON_COLS.join(', ')}) VALUES (${COUPON_COLS.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    COUPON_COLS.map((k) => f[k]));
  res.json({ id: r.id });
}));

router.put('/coupons/:id', wrap(async (req, res) => {
  const id = toId(req.params.id);
  const { f, error } = readCoupon(req.body || {});
  if (error) return res.status(400).json({ error });
  if (await one('SELECT 1 FROM coupons WHERE code = $1 AND id != $2', [f.code, id])) return res.status(400).json({ error: `Coupon ${f.code} already exists` });
  const r = await one(`UPDATE coupons SET ${COUPON_COLS.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${COUPON_COLS.length + 1} RETURNING id`,
    [...COUPON_COLS.map((k) => f[k]), id]);
  if (!r) return res.status(404).json({ error: 'Coupon not found' });
  res.json({ ok: true });
}));

router.delete('/coupons/:id', wrap(async (req, res) => {
  await query('DELETE FROM coupons WHERE id = $1', [toId(req.params.id)]);
  res.json({ ok: true });
}));

// ---------- products ----------
router.get('/products', wrap(async (req, res) => {
  res.json(await query(`SELECT p.*, c.name AS category_name FROM products p
    LEFT JOIN categories c ON c.id = p.category_id ORDER BY p.created_at DESC, p.id DESC`));
}));

function readProduct(body) {
  const f = {
    name: String(body.name || '').trim(),
    category_id: toId(body.category_id) || null,
    short_description: String(body.short_description || '').trim(),
    description: String(body.description || '').trim(),
    unit: String(body.unit || '').trim(),
    price: toPaise(body.price),
    mrp: toPaise(body.mrp),
    stock: Math.min(1_000_000, Math.max(0, Math.floor(Number(body.stock) || 0))),
    is_active: body.is_active === 'true' || body.is_active === '1' || body.is_active === true ? 1 : 0,
    is_featured: body.is_featured === 'true' || body.is_featured === '1' || body.is_featured === true ? 1 : 0,
  };
  if (!f.name) return { error: 'Product name is required' };
  if (f.price === null || Number.isNaN(f.price) || f.price < 100) return { error: 'Price must be at least ₹1' };
  if (Number.isNaN(f.mrp)) return { error: 'MRP must be a number' };
  if (f.mrp !== null && f.mrp < f.price) f.mrp = null;
  return { f };
}

router.post('/products', upload.single('image'), wrap(async (req, res) => {
  const { f, error } = readProduct(req.body || {});
  if (error) return res.status(400).json({ error });
  const image = req.file ? await saveImage(req.file) : String(req.body.image_url || '');
  const [r] = await query(`INSERT INTO products (name, slug, category_id, short_description, description, unit, price, mrp,
      stock, image, is_active, is_featured) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    [f.name, await uniqueSlug('products', req.body.slug || `${f.name} ${f.unit}`), f.category_id, f.short_description,
      f.description, f.unit, f.price, f.mrp, f.stock, image, f.is_active, f.is_featured]);
  res.json({ id: r.id });
}));

router.put('/products/:id', upload.single('image'), wrap(async (req, res) => {
  const id = toId(req.params.id);
  const existing = await one('SELECT * FROM products WHERE id = $1', [id]);
  if (!existing) return res.status(404).json({ error: 'Product not found' });
  const { f, error } = readProduct(req.body || {});
  if (error) return res.status(400).json({ error });
  const image = req.file ? await saveImage(req.file) : existing.image;
  await query(`UPDATE products SET name = $1, slug = $2, category_id = $3, short_description = $4, description = $5, unit = $6,
      price = $7, mrp = $8, stock = $9, image = $10, is_active = $11, is_featured = $12, updated_at = now() WHERE id = $13`,
    [f.name, await uniqueSlug('products', req.body.slug || existing.slug, id), f.category_id, f.short_description,
      f.description, f.unit, f.price, f.mrp, f.stock, image, f.is_active, f.is_featured, id]);
  if (req.file) await removeImage(existing.image);
  res.json({ ok: true });
}));

router.delete('/products/:id', wrap(async (req, res) => {
  const id = toId(req.params.id);
  const p = await one('DELETE FROM products WHERE id = $1 RETURNING image', [id]); // order_items keep their own copy
  if (!p) return res.status(404).json({ error: 'Product not found' });
  await removeImage(p.image);
  res.json({ ok: true });
}));

// ---------- orders ----------
const ORDER_STATUSES = ['pending_payment', 'paid', 'processing', 'shipped', 'delivered', 'cancelled', 'failed'];

router.get('/orders', wrap(async (req, res) => {
  const where = [];
  const params = [];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  if (req.query.status && ORDER_STATUSES.includes(req.query.status)) where.push(`status = ${p(req.query.status)}`);
  else if (req.query.status !== 'all') where.push("status NOT IN ('pending_payment','failed')");
  if (req.query.q) {
    const q = p(`%${String(req.query.q).slice(0, 80).replace(/[\\%_]/g, '\\$&')}%`);
    where.push(`(order_number ILIKE ${q} OR customer_name ILIKE ${q} OR phone ILIKE ${q} OR email ILIKE ${q} OR coupon_code ILIKE ${q})`);
  }
  res.json(await query(`SELECT id, order_number, customer_name, phone, city, total, discount, coupon_code, status, created_at,
      (SELECT COALESCE(SUM(quantity), 0)::int FROM order_items WHERE order_id = orders.id) AS item_count
    FROM orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT 500`, params));
}));

router.get('/orders/:id', wrap(async (req, res) => {
  const o = await orderWithItems(toId(req.params.id));
  if (!o) return res.status(404).json({ error: 'Order not found' });
  res.json(o);
}));

router.put('/orders/:id', wrap(async (req, res) => {
  const id = toId(req.params.id);
  const { status, tracking_info } = req.body || {};
  if (status && !ORDER_STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const r = await one(`UPDATE orders SET status = COALESCE($1, status), tracking_info = COALESCE($2, tracking_info),
      updated_at = now() WHERE id = $3 RETURNING id`,
    [status || null, tracking_info !== undefined ? String(tracking_info).slice(0, 500) : null, id]);
  if (!r) return res.status(404).json({ error: 'Order not found' });
  res.json({ ok: true });
}));

// ---------- settings ----------
const EDITABLE_SETTINGS = ['store_name', 'tagline', 'shipping_fee', 'free_shipping_above', 'contact_phone', 'contact_email', 'whatsapp', 'announcement', 'gtm_id', 'ga4_id'];

router.get('/settings', wrap(async (req, res) => {
  const s = await getSettings();
  res.json({
    ...Object.fromEntries(EDITABLE_SETTINGS.map((k) => [k, s[k] ?? ''])),
    shipping_fee: (Number(s.shipping_fee) || 0) / 100,
    free_shipping_above: (Number(s.free_shipping_above) || 0) / 100,
    razorpay_configured: Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
    razorpay_mode: (process.env.RAZORPAY_KEY_ID || '').startsWith('rzp_live_') ? 'live' : 'test',
    webhook_configured: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET),
    database_persistent: isPersistent(),
    image_storage: process.env.BLOB_READ_WRITE_TOKEN ? 'Vercel Blob' : 'Local disk',
  });
}));

router.put('/settings', wrap(async (req, res) => {
  const body = req.body || {};
  const updates = [];
  for (const k of EDITABLE_SETTINGS) {
    if (body[k] === undefined) continue;
    let v = String(body[k]).trim().slice(0, 300);
    if (k === 'shipping_fee' || k === 'free_shipping_above') {
      const p = toPaise(v || 0);
      if (Number.isNaN(p)) return res.status(400).json({ error: `${k.replace(/_/g, ' ')} must be a number` });
      v = String(p);
    }
    if (k === 'gtm_id' || k === 'ga4_id') {
      v = v.toUpperCase();
      const re = k === 'gtm_id' ? /^GTM-[A-Z0-9]{4,12}$/ : /^G-[A-Z0-9]{4,14}$/;
      if (v && !re.test(v)) return res.status(400).json({ error: k === 'gtm_id' ? 'Tag Manager ID looks like GTM-XXXXXXX' : 'Analytics ID looks like G-XXXXXXXXXX' });
    }
    updates.push([k, v]);
  }
  await tx(async (q) => {
    for (const [k, v] of updates) {
      await q('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [k, v]);
    }
  });
  res.json({ ok: true });
}));

module.exports = router;
