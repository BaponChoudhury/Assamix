// Minimal Razorpay client: Orders API + signature verification.
// Docs: https://razorpay.com/docs/payments/server-integration/nodejs/
const crypto = require('node:crypto');

const API_BASE = process.env.RAZORPAY_API_BASE || 'https://api.razorpay.com/v1';
const keyId = () => process.env.RAZORPAY_KEY_ID || '';
const keySecret = () => process.env.RAZORPAY_KEY_SECRET || '';

function isConfigured() {
  return Boolean(keyId() && keySecret());
}

async function createOrder({ amount, receipt, notes }) {
  const auth = Buffer.from(`${keyId()}:${keySecret()}`).toString('base64');
  const res = await fetch(`${API_BASE}/orders`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount, currency: 'INR', receipt, notes }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.description || `Razorpay responded with ${res.status}`;
    throw new Error(msg);
  }
  return body; // { id: 'order_xxx', amount, currency, status, ... }
}

function safeEqualHex(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// Signature returned to the browser by Checkout after a successful payment.
function verifyPaymentSignature(orderId, paymentId, signature) {
  const expected = crypto.createHmac('sha256', keySecret()).update(`${orderId}|${paymentId}`).digest('hex');
  return safeEqualHex(expected, signature);
}

// Signature on webhook deliveries (X-Razorpay-Signature over the raw body).
function verifyWebhookSignature(rawBody, signature) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return safeEqualHex(expected, signature);
}

module.exports = { isConfigured, createOrder, verifyPaymentSignature, verifyWebhookSignature, keyId };
