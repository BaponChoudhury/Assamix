// Admin authentication: single admin account from env, stateless signed session cookie.
const crypto = require('node:crypto');

const COOKIE = 'amx_admin';
const MAX_AGE_MS = 1000 * 60 * 60 * 12; // 12 hours

function secret() {
  const s = process.env.SESSION_SECRET;
  if (!s) throw new Error('SESSION_SECRET is not set');
  return s;
}

function sign(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', secret()).update(data).digest('base64url');
  return `${data}.${mac}`;
}

function unsign(token) {
  if (!token || !token.includes('.')) return null;
  const [data, mac] = token.split('.');
  const expected = crypto.createHmac('sha256', secret()).update(data).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString());
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function checkCredentials(username, password) {
  const u = process.env.ADMIN_USERNAME || 'admin';
  const p = process.env.ADMIN_PASSWORD;
  if (!p) return false;
  const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
  // Compare both fields in constant time.
  const okUser = crypto.timingSafeEqual(hash(username), hash(u));
  const okPass = crypto.timingSafeEqual(hash(password), hash(p));
  return okUser && okPass;
}

function setSession(res, username) {
  const token = sign({ u: username, exp: Date.now() + MAX_AGE_MS });
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    maxAge: MAX_AGE_MS,
    path: '/',
  });
}

function clearSession(res) {
  res.clearCookie(COOKIE, { path: '/' });
}

function requireAdmin(req, res, next) {
  const session = unsign(readCookie(req, COOKIE));
  if (!session) return res.status(401).json({ error: 'Not signed in' });
  req.admin = session;
  next();
}

// Simple in-memory login throttle: 10 attempts per 15 minutes per IP.
const attempts = new Map();
function loginThrottle(req, res, next) {
  const key = req.ip;
  const now = Date.now();
  const entry = attempts.get(key) || { count: 0, reset: now + 15 * 60 * 1000 };
  if (now > entry.reset) { entry.count = 0; entry.reset = now + 15 * 60 * 1000; }
  entry.count += 1;
  attempts.set(key, entry);
  if (entry.count > 10) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  next();
}

module.exports = { checkCredentials, setSession, clearSession, requireAdmin, loginThrottle, readCookie, unsign, COOKIE };
