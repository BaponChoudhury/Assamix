const express = require('express');
const { query } = require('../db');
const { wrap } = require('../async');

const router = express.Router();
const SITE_URL = (process.env.SITE_URL || 'https://www.assamix.com').replace(/\/+$/, '');

const STATIC_PAGES = [
  ['/', 'daily', '1.0'],
  ['/shop', 'daily', '0.9'],
  ['/contact', 'monthly', '0.4'],
  ['/track', 'monthly', '0.3'],
  ['/shipping', 'yearly', '0.2'],
  ['/refund', 'yearly', '0.2'],
  ['/terms', 'yearly', '0.2'],
  ['/privacy', 'yearly', '0.2'],
];

const xml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const day = (d) => new Date(d).toISOString().slice(0, 10);

function entry(loc, { lastmod, changefreq, priority }) {
  return `  <url>\n    <loc>${xml(SITE_URL + loc)}</loc>\n` +
    (lastmod ? `    <lastmod>${lastmod}</lastmod>\n` : '') +
    `    <changefreq>${changefreq}</changefreq>\n    <priority>${priority}</priority>\n  </url>`;
}

router.get('/sitemap.xml', wrap(async (req, res) => {
  const [products, categories] = await Promise.all([
    query('SELECT slug, updated_at FROM products WHERE is_active = 1 ORDER BY id'),
    query(`SELECT c.slug, MAX(p.updated_at) AS updated_at FROM categories c
      JOIN products p ON p.category_id = c.id AND p.is_active = 1
      GROUP BY c.id, c.slug, c.sort_order ORDER BY c.sort_order, c.id`),
  ]);
  const latest = products.reduce((m, p) => (!m || p.updated_at > m ? p.updated_at : m), null);
  const urls = [
    ...STATIC_PAGES.map(([loc, changefreq, priority]) =>
      entry(loc, { changefreq, priority, lastmod: (loc === '/' || loc === '/shop') && latest ? day(latest) : null })),
    ...categories.map((c) => entry(`/shop?category=${encodeURIComponent(c.slug)}`, { changefreq: 'weekly', priority: '0.7', lastmod: day(c.updated_at) })),
    ...products.map((p) => entry(`/product?slug=${encodeURIComponent(p.slug)}`, { changefreq: 'weekly', priority: '0.8', lastmod: day(p.updated_at) })),
  ];
  res.type('application/xml').set('Cache-Control', 'public, max-age=0, s-maxage=3600');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`);
}));

router.get('/robots.txt', (req, res) => {
  res.type('text/plain').set('Cache-Control', 'public, max-age=0, s-maxage=86400');
  res.send([
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin/',
    'Disallow: /api/',
    'Disallow: /cart',
    'Disallow: /checkout',
    'Disallow: /order',
    '',
    `Sitemap: ${SITE_URL}/sitemap.xml`,
    '',
  ].join('\n'));
});

module.exports = router;
