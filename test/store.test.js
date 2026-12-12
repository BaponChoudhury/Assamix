// End-to-end API test against a temporary database and a mock Razorpay API.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'assamix-test-'));
let mock, server, base;
const SECRET = 'test_secret';

before(async () => {
  mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const b = JSON.parse(body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: 'order_' + crypto.randomBytes(6).toString('hex'), amount: b.amount, currency: 'INR', status: 'created' }));
    });
  });
  await new Promise((r) => mock.listen(0, r));
  delete process.env.POSTGRES_URL; delete process.env.BLOB_READ_WRITE_TOKEN;
  // TEST_DATABASE_URL runs the suite against a real Postgres server; otherwise embedded PGlite.
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL; else delete process.env.DATABASE_URL;
  Object.assign(process.env, {
    PGLITE_DIR: 'memory://', UPLOAD_DIR: path.join(tmp, 'uploads'), SESSION_SECRET: 'x'.repeat(32), ADMIN_PASSWORD: 'pw',
    RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: SECRET, RAZORPAY_WEBHOOK_SECRET: 'whsec',
    RAZORPAY_API_BASE: `http://127.0.0.1:${mock.address().port}`,
  });
  const app = require('../server');
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server?.close(); mock?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const customer = { name: 'Test User', email: 't@example.com', phone: '9876543210', address_line1: '12 Tea Garden Road', city: 'Jorhat', state: 'Assam', pincode: '785001' };

test('catalogue, checkout, payment verification and tracking', async () => {
  const products = await (await fetch(base + '/api/products')).json();
  assert.ok(products.length >= 4);
  const tea = products.find((p) => p.slug === 'assamix-fresh-tea-250g');

  // Server ignores client-sent prices.
  const quote = await (await post('/api/cart/quote', { items: [{ id: tea.id, qty: 2, price: 1 }] })).json();
  assert.strictEqual(quote.subtotal, tea.price * 2);
  assert.strictEqual(quote.shipping, 6000 * (tea.price * 2 >= 49900 ? 0 : 1));

  const bad = await post('/api/checkout', { customer: { ...customer, phone: '123' }, items: [{ id: tea.id, qty: 1 }] });
  assert.strictEqual(bad.status, 400);
  assert.ok((await bad.json()).fields.phone);

  const res = await post('/api/checkout', { customer, items: [{ id: tea.id, qty: 2 }] });
  assert.strictEqual(res.status, 200);
  const order = await res.json();
  assert.strictEqual(order.amount, quote.total);

  const forged = await post('/api/payment/verify', { razorpay_order_id: order.razorpay_order_id, razorpay_payment_id: 'pay_1', razorpay_signature: 'nope' });
  assert.strictEqual(forged.status, 400);

  const sig = crypto.createHmac('sha256', SECRET).update(`${order.razorpay_order_id}|pay_1`).digest('hex');
  const ok = await post('/api/payment/verify', { razorpay_order_id: order.razorpay_order_id, razorpay_payment_id: 'pay_1', razorpay_signature: sig });
  assert.strictEqual(ok.status, 200);
  // Idempotent: verifying again and a webhook don't double-decrement stock.
  await post('/api/payment/verify', { razorpay_order_id: order.razorpay_order_id, razorpay_payment_id: 'pay_1', razorpay_signature: sig });
  const wh = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', order_id: order.razorpay_order_id } } } });
  const whRes = await fetch(base + '/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': crypto.createHmac('sha256', 'whsec').update(wh).digest('hex') }, body: wh });
  assert.strictEqual(whRes.status, 200);
  const after = await (await fetch(base + '/api/products/' + tea.slug)).json();
  assert.strictEqual(after.stock, tea.stock - 2);

  const tracked = await (await fetch(`${base}/api/orders/track?order=${order.order_number}&phone=9876543210`)).json();
  assert.strictEqual(tracked.status, 'paid');
  assert.strictEqual((await fetch(`${base}/api/orders/track?order=${order.order_number}&phone=9999999999`)).status, 404);
});

test('webhook rejects bad signatures', async () => {
  const r = await fetch(base + '/api/webhooks/razorpay', { method: 'POST', headers: { 'X-Razorpay-Signature': 'bad' }, body: '{}' });
  assert.strictEqual(r.status, 400);
});

test('admin requires login and can add a product', async () => {
  assert.strictEqual((await fetch(base + '/api/admin/products')).status, 401);
  assert.strictEqual((await post('/api/admin/login', { username: 'admin', password: 'wrong' })).status, 401);
  const login = await post('/api/admin/login', { username: 'admin', password: 'pw' });
  assert.strictEqual(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const fd = new FormData();
  Object.entries({ name: 'Cold Pressed Mustard Oil', unit: '1 L', price: '299', mrp: '349', stock: '40', is_active: '1', category_id: '4' })
    .forEach(([k, v]) => fd.append(k, v));
  fd.append('image', new Blob([Buffer.from('ffd8ffe0', 'hex')], { type: 'image/jpeg' }), 'oil.jpg');
  const created = await fetch(base + '/api/admin/products', { method: 'POST', headers: { cookie }, body: fd });
  assert.strictEqual(created.status, 200);
  const list = await (await fetch(base + '/api/products?category=oils')).json();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].price, 29900);
  assert.match(list[0].image, /^\/uploads\/.+\.jpg$/);
  assert.strictEqual((await fetch(base + list[0].image)).status, 200);

  const orders = await (await fetch(base + '/api/admin/orders', { headers: { cookie } })).json();
  assert.strictEqual(orders.length, 1);
  const upd = await fetch(base + '/api/admin/orders/' + orders[0].id, { method: 'PUT', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'shipped', tracking_info: 'AWB 123' }) });
  assert.strictEqual(upd.status, 200);
});
