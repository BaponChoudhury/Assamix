// Shared store logic: cart pricing and order state transitions.
const crypto = require('node:crypto');
const { db, tx, getSettings } = require('./db');

const MAX_QTY = 50;

class CartError extends Error {}

// Re-price a cart from the database. Never trust prices sent by the browser.
function priceCart(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw new CartError('Your cart is empty');
  if (rawItems.length > 100) throw new CartError('Too many items in cart');

  const merged = new Map();
  for (const it of rawItems) {
    const id = Number(it?.id);
    const qty = Math.floor(Number(it?.qty));
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(qty) || qty <= 0) continue;
    merged.set(id, Math.min(MAX_QTY, (merged.get(id) || 0) + qty));
  }
  if (merged.size === 0) throw new CartError('Your cart is empty');

  const get = db.prepare('SELECT id, name, slug, unit, price, stock, image FROM products WHERE id = ? AND is_active = 1');
  const items = [];
  const problems = [];
  for (const [id, qty] of merged) {
    const p = get.get(id);
    if (!p) { problems.push({ id, message: 'This product is no longer available' }); continue; }
    if (p.stock < qty) {
      problems.push({ id, message: p.stock > 0 ? `Only ${p.stock} left in stock` : 'Out of stock' });
    }
    items.push({ ...p, qty, line_total: p.price * qty });
  }

  const s = getSettings();
  const subtotal = items.reduce((sum, i) => sum + i.line_total, 0);
  const freeAbove = Number(s.free_shipping_above) || 0;
  const shipping = subtotal === 0 || (freeAbove > 0 && subtotal >= freeAbove) ? 0 : Number(s.shipping_fee) || 0;
  return { items, problems, subtotal, shipping, total: subtotal + shipping };
}

function newOrderNumber() {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `AMX-${ymd}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function createPendingOrder(customer, cart) {
  return tx(() => {
    const orderNumber = newOrderNumber();
    const r = db.prepare(`INSERT INTO orders
      (order_number, customer_name, email, phone, address_line1, address_line2, city, state, pincode, notes,
       subtotal, shipping, total)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      orderNumber, customer.name, customer.email, customer.phone, customer.address_line1, customer.address_line2,
      customer.city, customer.state, customer.pincode, customer.notes, cart.subtotal, cart.shipping, cart.total,
    );
    const orderId = Number(r.lastInsertRowid);
    const ins = db.prepare('INSERT INTO order_items (order_id, product_id, name, unit, price, quantity) VALUES (?, ?, ?, ?, ?, ?)');
    for (const i of cart.items) ins.run(orderId, i.id, i.name, i.unit, i.price, i.qty);
    return { id: orderId, order_number: orderNumber };
  });
}

// Idempotent: called from both the browser verify step and the webhook.
function markOrderPaid(razorpayOrderId, paymentId) {
  return tx(() => {
    const order = db.prepare('SELECT * FROM orders WHERE razorpay_order_id = ?').get(razorpayOrderId);
    if (!order) return null;
    if (order.status !== 'pending_payment' && order.status !== 'failed') return order; // already handled
    db.prepare(`UPDATE orders SET status = 'paid', razorpay_payment_id = ?, paid_at = datetime('now'),
      updated_at = datetime('now') WHERE id = ?`).run(paymentId, order.id);
    const items = db.prepare('SELECT product_id, quantity FROM order_items WHERE order_id = ?').all(order.id);
    const dec = db.prepare('UPDATE products SET stock = MAX(0, stock - ?) WHERE id = ?');
    for (const i of items) if (i.product_id) dec.run(i.quantity, i.product_id);
    return db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
  });
}

function markOrderFailed(razorpayOrderId) {
  db.prepare(`UPDATE orders SET status = 'failed', updated_at = datetime('now')
    WHERE razorpay_order_id = ? AND status = 'pending_payment'`).run(razorpayOrderId);
}

function orderWithItems(orderId) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (!order) return null;
  order.items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId);
  return order;
}

module.exports = { priceCart, CartError, createPendingOrder, markOrderPaid, markOrderFailed, orderWithItems };
