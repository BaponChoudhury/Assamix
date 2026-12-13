const path = require('node:path');
const fs = require('node:fs');

const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const express = require('express');
const rzp = require('./src/razorpay');
const { markOrderPaid, markOrderFailed } = require('./src/store');
const { wrap } = require('./src/async');

if (!process.env.SESSION_SECRET) {
  console.error('SESSION_SECRET is missing. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

// Razorpay webhook needs the raw body for signature verification, so it is mounted before express.json().
app.post('/api/webhooks/razorpay', express.raw({ type: '*/*', limit: '1mb' }), wrap(async (req, res) => {
  const signature = req.get('X-Razorpay-Signature');
  if (!rzp.verifyWebhookSignature(req.body, signature)) return res.status(400).json({ error: 'Invalid signature' });
  let event;
  try { event = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).end(); }

  const payment = event?.payload?.payment?.entity;
  const order = event?.payload?.order?.entity;
  switch (event.event) {
    case 'payment.captured':
    case 'order.paid': {
      const orderId = payment?.order_id || order?.id;
      if (orderId) await markOrderPaid(orderId, payment?.id || null);
      break;
    }
    case 'payment.failed':
      if (payment?.order_id) await markOrderFailed(payment.order_id);
      break;
    default:
      break;
  }
  res.json({ ok: true });
}));

app.use(express.json({ limit: '200kb' }));
app.use('/api/admin', require('./src/routes/admin'));
app.use('/api', require('./src/routes/api'));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use(require('./src/routes/seo'));

app.use('/uploads', express.static(require('./src/paths').UPLOAD_DIR, { maxAge: '30d' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: '1h' }));
app.use((req, res) => res.status(404).sendFile(path.join(__dirname, 'public', '404.html')));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  if (err?.name === 'MulterError') return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Image must be under 4 MB' : err.message });
  res.status(500).json({ error: 'Something went wrong' });
});

const PORT = Number(process.env.PORT) || 3000;
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Assamix store running at http://localhost:${PORT}`);
    console.log(`Admin panel:            http://localhost:${PORT}/admin`);
    if (!rzp.isConfigured()) console.warn('Razorpay keys not set — checkout is disabled until RAZORPAY_KEY_ID/SECRET are configured.');
  });
}

module.exports = app;
