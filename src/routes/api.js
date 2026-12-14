// Public storefront API.
const express = require('express');
const { query, one, getSettings } = require('../db');
const { wrap } = require('../async');
const rzp = require('../razorpay');
const { priceCart, CartError, createPendingOrder, markOrderPaid, markOrderFailed, orderWithItems } = require('../store');

const router = express.Router();

const PUBLIC_SETTINGS = ['store_name', 'tagline', 'shipping_fee', 'free_shipping_above', 'contact_phone', 'contact_email', 'whatsapp', 'announcement', 'gtm_id', 'ga4_id'];

router.get('/config', wrap(async (req, res) => {
  const s = await getSettings();
  const out = Object.fromEntries(PUBLIC_SETTINGS.map((k) => [k, s[k] ?? '']));
  out.shipping_fee = Number(out.shipping_fee) || 0;
  out.free_shipping_above = Number(out.free_shipping_above) || 0;
  out.payments_enabled = rzp.isConfigured();
  res.json(out);
}));

router.get('/categories', wrap(async (req, res) => {
  const rows = await query(`SELECT c.id, c.name, c.slug, c.description,
      (SELECT COUNT(*)::int FROM products p WHERE p.category_id = c.id AND p.is_active = 1) AS product_count
    FROM categories c ORDER BY c.sort_order, c.name`);
  res.json(rows);
}));

const PRODUCT_COLS = `p.id, p.name, p.slug, p.short_description, p.unit, p.price, p.mrp, p.stock, p.image,
  p.is_featured, c.name AS category_name, c.slug AS category_slug`;

router.get('/products', wrap(async (req, res) => {
  const where = ['p.is_active = 1'];
  const params = [];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  if (req.query.category) where.push(`c.slug = ${p(String(req.query.category))}`);
  if (req.query.featured === '1') where.push('p.is_featured = 1');
  if (req.query.q) {
    const q = p(`%${String(req.query.q).slice(0, 80).replace(/[\\%_]/g, '\\$&')}%`);
    where.push(`(p.name ILIKE ${q} OR p.short_description ILIKE ${q})`);
  }
  const order = { price_asc: 'p.price ASC', price_desc: 'p.price DESC', newest: 'p.created_at DESC' }[req.query.sort]
    || 'p.is_featured DESC, c.sort_order, p.name';
  const rows = await query(`SELECT ${PRODUCT_COLS} FROM products p LEFT JOIN categories c ON c.id = p.category_id
    WHERE ${where.join(' AND ')} ORDER BY ${order}, p.id`, params);
  res.json(rows);
}));

router.get('/products/:slug', wrap(async (req, res) => {
  const p = await one(`SELECT ${PRODUCT_COLS}, p.description, p.category_id FROM products p
    LEFT JOIN categories c ON c.id = p.category_id WHERE p.slug = $1 AND p.is_active = 1`, [req.params.slug]);
  if (!p) return res.status(404).json({ error: 'Product not found' });
  p.related = await query(`SELECT ${PRODUCT_COLS} FROM products p LEFT JOIN categories c ON c.id = p.category_id
    WHERE p.is_active = 1 AND p.id != $1 ORDER BY (p.category_id IS NOT DISTINCT FROM $2) DESC, p.is_featured DESC, p.id LIMIT 4`,
    [p.id, p.category_id]);
  delete p.category_id;
  res.json(p);
}));

// Price a cart (used by the cart and checkout pages).
router.post('/cart/quote', wrap(async (req, res) => {
  try {
    res.json(await priceCart(req.body?.items, { coupon: req.body?.coupon, phone: req.body?.phone }));
  } catch (err) {
    if (err instanceof CartError) return res.json({ items: [], problems: [], subtotal: 0, discount: 0, shipping: 0, total: 0, coupon: null, coupon_error: null });
    throw err;
  }
}));

function cleanCustomer(body) {
  const s = (v, max = 200) => String(v ?? '').trim().slice(0, max);
  const c = {
    name: s(body.name, 100),
    email: s(body.email, 150).toLowerCase(),
    phone: s(body.phone, 20).replace(/[\s-]/g, ''),
    address_line1: s(body.address_line1),
    address_line2: s(body.address_line2),
    city: s(body.city, 80),
    state: s(body.state, 80),
    pincode: s(body.pincode, 10),
    notes: s(body.notes, 500),
  };
  const errors = {};
  if (c.name.length < 2) errors.name = 'Please enter your full name';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email)) errors.email = 'Please enter a valid email';
  if (!/^(\+91)?[6-9]\d{9}$/.test(c.phone)) errors.phone = 'Please enter a valid 10-digit Indian mobile number';
  if (c.address_line1.length < 5) errors.address_line1 = 'Please enter your address';
  if (!c.city) errors.city = 'Please enter your city';
  if (!c.state) errors.state = 'Please select your state';
  if (!/^[1-9]\d{5}$/.test(c.pincode)) errors.pincode = 'Please enter a valid 6-digit PIN code';
  return { customer: c, errors };
}

router.post('/checkout', wrap(async (req, res) => {
  if (!rzp.isConfigured()) {
    return res.status(503).json({ error: 'Online payments are not set up yet. Please contact us to order.' });
  }
  const { customer, errors } = cleanCustomer(req.body?.customer || {});
  if (Object.keys(errors).length) return res.status(400).json({ error: 'Please check your details', fields: errors });

  let cart;
  try {
    cart = await priceCart(req.body?.items, { coupon: req.body?.coupon, phone: customer.phone });
  } catch (err) {
    if (err instanceof CartError) return res.status(400).json({ error: err.message });
    throw err;
  }
  if (cart.problems.length) return res.status(409).json({ error: 'Some items in your cart need attention', problems: cart.problems });
  if (cart.coupon_error) return res.status(400).json({ error: cart.coupon_error, coupon_error: cart.coupon_error });
  if (cart.total < 100) return res.status(400).json({ error: 'Order total is too low' });

  const order = await createPendingOrder(customer, cart);
  try {
    const rzpOrder = await rzp.createOrder({
      amount: cart.total,
      receipt: order.order_number,
      notes: { order_number: order.order_number, ...(cart.coupon ? { coupon: cart.coupon.code } : {}) },
    });
    await query('UPDATE orders SET razorpay_order_id = $1 WHERE id = $2', [rzpOrder.id, order.id]);
    res.json({
      order_number: order.order_number,
      razorpay_order_id: rzpOrder.id,
      amount: cart.total,
      currency: 'INR',
      key_id: rzp.keyId(),
      store_name: (await getSettings()).store_name,
      prefill: { name: customer.name, email: customer.email, contact: customer.phone },
    });
  } catch (err) {
    console.error('Razorpay order creation failed:', err.message);
    await query("UPDATE orders SET status = 'failed' WHERE id = $1", [order.id]);
    res.status(502).json({ error: 'Could not start payment. Please try again in a moment.' });
  }
}));

router.post('/payment/verify', wrap(async (req, res) => {
  const { razorpay_order_id: oid, razorpay_payment_id: pid, razorpay_signature: sig } = req.body || {};
  if (!oid || !pid || !sig) return res.status(400).json({ error: 'Missing payment details' });
  if (!rzp.verifyPaymentSignature(oid, pid, sig)) {
    return res.status(400).json({ error: 'Payment could not be verified' });
  }
  const order = await markOrderPaid(String(oid), String(pid));
  if (!order) return res.status(404).json({ error: 'Order not found' });
  res.json({ ok: true, order_number: order.order_number });
}));

router.post('/payment/failed', wrap(async (req, res) => {
  const oid = req.body?.razorpay_order_id;
  if (oid) await markOrderFailed(String(oid));
  res.json({ ok: true });
}));

// Look up an order by order number + phone (no customer accounts needed).
router.get('/orders/track', wrap(async (req, res) => {
  const number = String(req.query.order || '').trim().toUpperCase();
  const phone = String(req.query.phone || '').replace(/[\s-]/g, '').replace(/^\+91/, '');
  const row = await one('SELECT id, phone FROM orders WHERE order_number = $1', [number]);
  if (!row || row.phone.replace(/^\+91/, '') !== phone) return res.status(404).json({ error: 'No order found with those details' });
  const o = await orderWithItems(row.id);
  res.json({
    order_number: o.order_number, status: o.status, created_at: o.created_at, paid_at: o.paid_at,
    customer_name: o.customer_name, city: o.city, state: o.state, pincode: o.pincode,
    subtotal: o.subtotal, discount: o.discount, coupon_code: o.coupon_code, shipping: o.shipping, total: o.total, tracking_info: o.tracking_info,
    items: o.items.map((i) => ({ product_id: i.product_id, name: i.name, unit: i.unit, price: i.price, quantity: i.quantity })),
  });
}));

module.exports = router;
