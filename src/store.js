// Shared store logic: cart pricing and order state transitions.
const crypto = require('node:crypto');
const { query, one, tx, getSettings } = require('./db');

const MAX_QTY = 50;

class CartError extends Error {}
class CouponError extends Error {}

const PAID_STATUSES = ['paid', 'processing', 'shipped', 'delivered'];
const inr = (paise) => '₹' + (paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const normCode = (c) => String(c ?? '').trim().toUpperCase().slice(0, 30);
const last10 = (phone) => String(phone ?? '').replace(/\D/g, '').slice(-10);

// Look up a coupon and check it can be used on this subtotal. Throws CouponError with a customer-facing message.
async function findCoupon(rawCode, subtotal, phone) {
  const code = normCode(rawCode);
  const c = code && await one('SELECT * FROM coupons WHERE code = $1', [code]);
  if (!c || !c.is_active) throw new CouponError('This coupon code is not valid');
  const now = Date.now();
  if (c.starts_at && new Date(c.starts_at).getTime() > now) throw new CouponError('This coupon is not active yet');
  if (c.ends_at && new Date(c.ends_at).getTime() < now) throw new CouponError('This coupon has expired');
  if (c.usage_limit > 0 && c.used_count >= c.usage_limit) throw new CouponError('This coupon has been fully redeemed');
  if (c.min_order > subtotal) throw new CouponError(`Add ${inr(c.min_order - subtotal)} more to use this coupon (minimum order ${inr(c.min_order)})`);
  if (c.once_per_customer && last10(phone).length === 10) {
    const used = await one(`SELECT 1 FROM orders WHERE coupon_code = $1 AND right(regexp_replace(phone, '\\D', '', 'g'), 10) = $2
      AND status = ANY($3::text[]) LIMIT 1`, [code, last10(phone), PAID_STATUSES]);
    if (used) throw new CouponError('You have already used this coupon');
  }
  return c;
}

// Re-price a cart from the database. Never trust prices sent by the browser.
async function priceCart(rawItems, opts = {}) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw new CartError('Your cart is empty');
  if (rawItems.length > 100) throw new CartError('Too many items in cart');

  const merged = new Map();
  for (const it of rawItems) {
    const id = Number(it?.id);
    const qty = Math.floor(Number(it?.qty));
    if (!Number.isInteger(id) || id <= 0 || id > 2_147_483_647 || !Number.isInteger(qty) || qty <= 0) continue;
    merged.set(id, Math.min(MAX_QTY, (merged.get(id) || 0) + qty));
  }
  if (merged.size === 0) throw new CartError('Your cart is empty');

  const rows = await query(
    'SELECT id, name, slug, unit, price, stock, image FROM products WHERE id = ANY($1::int[]) AND is_active = 1',
    [[...merged.keys()]],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const items = [];
  const problems = [];
  for (const [id, qty] of merged) {
    const p = byId.get(id);
    if (!p) { problems.push({ id, message: 'This product is no longer available' }); continue; }
    if (p.stock < qty) {
      problems.push({ id, message: p.stock > 0 ? `Only ${p.stock} left in stock` : 'Out of stock' });
    }
    items.push({ ...p, qty, line_total: p.price * qty });
  }

  const s = await getSettings();
  const subtotal = items.reduce((sum, i) => sum + i.line_total, 0);
  const freeAbove = Number(s.free_shipping_above) || 0;
  let shipping = subtotal === 0 || (freeAbove > 0 && subtotal >= freeAbove) ? 0 : Number(s.shipping_fee) || 0;

  let discount = 0;
  let coupon = null;
  let coupon_error = null;
  if (normCode(opts.coupon) && subtotal > 0) {
    try {
      const c = await findCoupon(opts.coupon, subtotal, opts.phone);
      if (c.type === 'percent') {
        // Whole rupees only, rounded down, so totals stay tidy.
        discount = Math.floor((subtotal * Math.min(100, Math.max(0, c.value))) / 10000) * 100;
        if (c.max_discount > 0) discount = Math.min(discount, c.max_discount);
      } else if (c.type === 'flat') {
        discount = Math.min(subtotal, Math.max(0, c.value));
      } else if (c.type === 'free_shipping') {
        shipping = 0;
      }
      coupon = { code: c.code, type: c.type, description: c.description };
    } catch (err) {
      if (!(err instanceof CouponError)) throw err;
      coupon_error = err.message;
    }
  }
  return { items, problems, subtotal, discount, shipping, total: subtotal - discount + shipping, coupon, coupon_error };
}

function newOrderNumber() {
  // Date in India time, as customers see it.
  const ymd = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).replace(/-/g, '');
  return `AMX-${ymd}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

async function createPendingOrder(customer, cart) {
  return tx(async (q) => {
    const orderNumber = newOrderNumber();
    const [o] = await q(`INSERT INTO orders
      (order_number, customer_name, email, phone, address_line1, address_line2, city, state, pincode, notes,
       subtotal, shipping, total, coupon_code, discount)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`, [
      orderNumber, customer.name, customer.email, customer.phone, customer.address_line1, customer.address_line2,
      customer.city, customer.state, customer.pincode, customer.notes, cart.subtotal, cart.shipping, cart.total,
      cart.coupon?.code || '', cart.discount || 0,
    ]);
    for (const i of cart.items) {
      await q('INSERT INTO order_items (order_id, product_id, name, unit, price, quantity) VALUES ($1, $2, $3, $4, $5, $6)',
        [o.id, i.id, i.name, i.unit, i.price, i.qty]);
    }
    return { id: o.id, order_number: orderNumber };
  });
}

// Idempotent: called from both the browser verify step and the webhook.
async function markOrderPaid(razorpayOrderId, paymentId) {
  return tx(async (q) => {
    const [order] = await q('SELECT * FROM orders WHERE razorpay_order_id = $1 FOR UPDATE', [razorpayOrderId]);
    if (!order) return null;
    if (order.status !== 'pending_payment' && order.status !== 'failed') return order; // already handled
    const [updated] = await q(`UPDATE orders SET status = 'paid', razorpay_payment_id = COALESCE($1, razorpay_payment_id),
      paid_at = now(), updated_at = now() WHERE id = $2 RETURNING *`, [paymentId, order.id]);
    if (order.coupon_code) await q('UPDATE coupons SET used_count = used_count + 1 WHERE code = $1', [order.coupon_code]);
    const items = await q('SELECT product_id, quantity FROM order_items WHERE order_id = $1', [order.id]);
    for (const i of items) {
      if (i.product_id) await q('UPDATE products SET stock = GREATEST(0, stock - $1) WHERE id = $2', [i.quantity, i.product_id]);
    }
    return updated;
  });
}

async function markOrderFailed(razorpayOrderId) {
  await query(`UPDATE orders SET status = 'failed', updated_at = now()
    WHERE razorpay_order_id = $1 AND status = 'pending_payment'`, [razorpayOrderId]);
}

async function orderWithItems(orderId) {
  const order = await one('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (!order) return null;
  order.items = await query('SELECT * FROM order_items WHERE order_id = $1 ORDER BY id', [orderId]);
  return order;
}

module.exports = { priceCart, CartError, PAID_STATUSES, createPendingOrder, markOrderPaid, markOrderFailed, orderWithItems };
