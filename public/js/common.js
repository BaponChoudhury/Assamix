/* Shared storefront helpers: header/footer, cart storage, API, formatting. */
(function () {
  const CART_KEY = 'assamix_cart_v1';

  // Shareable links like /shop?coupon=WELCOME10 pre-fill the coupon at checkout.
  try {
    const c = new URLSearchParams(location.search).get('coupon');
    if (c) sessionStorage.setItem('assamix_coupon', c.trim().toUpperCase().slice(0, 30));
  } catch {}

  const icons = {
    leaf: '<svg viewBox="0 0 24 24" fill="none" stroke="#c9a14a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z"/><path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12"/></svg>',
    cart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"/></svg>',
    menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 6h18M3 12h18M3 18h18"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>',
    lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  };

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const rupees = (paise) => '₹' + (Number(paise || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

  async function api(path, opts = {}) {
    const res = await fetch('/api' + path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(data.error || 'Request failed'); e.data = data; e.status = res.status; throw e; }
    return data;
  }

  // ---------- analytics (Google Tag Manager and/or GA4, configured in Admin → Settings) ----------
  window.dataLayer = window.dataLayer || [];
  function gtag() { window.dataLayer.push(arguments); }
  const productCache = new Map(); // id -> product, filled by cards and product pages for add_to_cart
  let analyticsReady;

  function loadScript(src) {
    const s = document.createElement('script');
    s.async = true;
    s.src = src;
    document.head.appendChild(s);
  }
  function initAnalytics(cfg) {
    if (/^GTM-[A-Z0-9]+$/.test(cfg.gtm_id || '')) {
      window.dataLayer.push({ 'gtm.start': Date.now(), event: 'gtm.js' });
      loadScript('https://www.googletagmanager.com/gtm.js?id=' + cfg.gtm_id);
    }
    if (/^G-[A-Z0-9]+$/.test(cfg.ga4_id || '')) {
      loadScript('https://www.googletagmanager.com/gtag/js?id=' + cfg.ga4_id);
      gtag('js', new Date());
      gtag('config', cfg.ga4_id);
    }
    return cfg;
  }
  const toItem = (p, qty) => ({
    item_id: String(p.id ?? p.product_id ?? ''),
    item_name: p.name,
    item_category: p.category_name || undefined,
    item_variant: p.unit || undefined,
    price: Number(p.price || 0) / 100,
    quantity: qty ?? p.qty ?? 1,
  });
  // Sends a GA4 ecommerce event to Tag Manager's dataLayer (and to GA4 directly if a G- ID is set).
  async function track(event, items, extra = {}) {
    const cfg = await analyticsReady;
    if (!cfg || (!cfg.gtm_id && !cfg.ga4_id)) return;
    const list = items.map((i) => (i.item_id ? i : toItem(i)));
    const ecommerce = {
      currency: 'INR',
      value: Math.round(list.reduce((v, i) => v + i.price * i.quantity, 0) * 100) / 100,
      items: list,
      ...extra,
    };
    if (cfg.gtm_id) {
      window.dataLayer.push({ ecommerce: null }); // clear the previous event's ecommerce data
      window.dataLayer.push({ event, ecommerce });
    }
    if (cfg.ga4_id) gtag('event', event, ecommerce);
  }

  // ---------- cart (stored as [{id, qty}] — prices always come from the server) ----------
  const cart = {
    get() {
      try { const v = JSON.parse(localStorage.getItem(CART_KEY)); return Array.isArray(v) ? v : []; } catch { return []; }
    },
    save(items) { localStorage.setItem(CART_KEY, JSON.stringify(items)); updateCount(); },
    add(id, qty = 1) {
      const items = cart.get();
      const found = items.find((i) => i.id === id);
      if (found) found.qty = Math.min(50, found.qty + qty); else items.push({ id, qty: Math.min(50, qty) });
      cart.save(items);
      const p = productCache.get(id);
      if (p) track('add_to_cart', [toItem(p, qty)]);
    },
    set(id, qty) {
      let items = cart.get();
      if (qty <= 0) items = items.filter((i) => i.id !== id);
      else { const f = items.find((i) => i.id === id); if (f) f.qty = Math.min(50, qty); }
      cart.save(items);
    },
    remove(id) { cart.save(cart.get().filter((i) => i.id !== id)); },
    clear() { cart.save([]); },
    count() { return cart.get().reduce((n, i) => n + i.qty, 0); },
  };

  function updateCount() {
    const el = document.querySelector('.cart-count');
    if (!el) return;
    const n = cart.count();
    el.textContent = n;
    el.classList.toggle('hidden', n === 0);
  }

  let toastTimer;
  function toast(html) {
    let el = document.querySelector('.toast');
    if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
    el.innerHTML = html;
    requestAnimationFrame(() => el.classList.add('show'));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  function productCard(p) {
    productCache.set(p.id, p);
    const out = p.stock <= 0;
    const off = p.mrp && p.mrp > p.price ? Math.round((1 - p.price / p.mrp) * 100) : 0;
    return `<article class="product-card">
      <a class="pc-img" href="/product?slug=${encodeURIComponent(p.slug)}">
        <img src="${esc(p.image || '/images/products/placeholder.svg')}" alt="${esc(p.name)}" loading="lazy">
        ${out ? '<span class="badge out">Sold out</span>' : off ? `<span class="badge">${off}% off</span>` : ''}
      </a>
      <div class="pc-body">
        ${p.category_name ? `<span class="pc-cat">${esc(p.category_name)}</span>` : ''}
        <a class="pc-name" href="/product?slug=${encodeURIComponent(p.slug)}">${esc(p.name)}</a>
        ${p.unit ? `<span class="pc-unit">${esc(p.unit)}</span>` : ''}
        <div class="pc-foot">
          <span class="price">${rupees(p.price)}${off ? `<span class="mrp">${rupees(p.mrp)}</span>` : ''}</span>
          <button class="btn btn-sm" data-add="${p.id}" ${out ? 'disabled' : ''}>${out ? 'Sold out' : 'Add'}</button>
        </div>
      </div>
    </article>`;
  }

  // Delegate "Add" buttons anywhere on the page.
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-add]');
    if (!btn) return;
    e.preventDefault();
    cart.add(Number(btn.dataset.add), 1);
    toast('Added to your cart <a href="/cart">View cart →</a>');
  });

  function renderChrome(config) {
    const page = document.body.dataset.page || '';
    const name = esc(config.store_name || 'Assamix');
    const header = document.getElementById('site-header');
    if (header) {
      header.outerHTML = `
        ${config.announcement ? `<div class="announce">${esc(config.announcement)}</div>` : ''}
        <header class="site-header">
          <div class="container nav">
            <a class="brand" href="/"><span class="brand-mark">${icons.leaf}</span><span>${name}<small>FROM ASSAM</small></span></a>
            <nav class="nav-links" id="nav-links">
              <a href="/" class="${page === 'home' ? 'active' : ''}">Home</a>
              <a href="/shop" class="${page === 'shop' ? 'active' : ''}">Shop</a>
              <a href="/shop?category=assam-tea">Assam Tea</a>
              <a href="/#story">Our Story</a>
              <a href="/track" class="${page === 'track' ? 'active' : ''}">Track Order</a>
              <a href="/contact" class="${page === 'contact' ? 'active' : ''}">Contact</a>
            </nav>
            <div class="nav-actions">
              <a class="icon-btn" href="/shop" aria-label="Search products">${icons.search}</a>
              <a class="icon-btn" href="/cart" aria-label="Cart">${icons.cart}<span class="cart-count hidden">0</span></a>
              <button class="icon-btn menu-toggle" aria-label="Menu" id="menu-toggle">${icons.menu}</button>
            </div>
          </div>
        </header>`;
      document.getElementById('menu-toggle').addEventListener('click', () => document.getElementById('nav-links').classList.toggle('open'));
    }
    const footer = document.getElementById('site-footer');
    if (footer) {
      const contact = [
        config.contact_phone && `<a href="tel:${esc(config.contact_phone)}">📞 ${esc(config.contact_phone)}</a>`,
        config.whatsapp && `<a href="https://wa.me/${esc(String(config.whatsapp).replace(/\D/g, ''))}" target="_blank" rel="noopener">💬 WhatsApp us</a>`,
        config.contact_email && `<a href="mailto:${esc(config.contact_email)}">✉️ ${esc(config.contact_email)}</a>`,
      ].filter(Boolean).join('') || '<a href="/contact">Get in touch</a>';
      footer.outerHTML = `
        <div class="gamosa"></div>
        <footer class="site-footer">
          <div class="container footer-grid">
            <div>
              <a class="brand" href="/"><span class="brand-mark">${icons.leaf}</span><span>${name}<small>FROM ASSAM</small></span></a>
              <p style="font-size:.92rem;max-width:300px">${esc(config.tagline || '')}. Honest agri produce from the farms and gardens of Assam, delivered across India.</p>
            </div>
            <div><h4>Shop</h4><a href="/shop">All products</a><a href="/shop?category=assam-tea">Assam Tea</a><a href="/shop?category=rice-grains">Rice &amp; Grains</a><a href="/shop?category=spices">Spices</a></div>
            <div><h4>Help</h4><a href="/track">Track your order</a><a href="/shipping">Shipping policy</a><a href="/refund">Returns &amp; refunds</a><a href="/terms">Terms &amp; conditions</a><a href="/privacy">Privacy policy</a></div>
            <div><h4>Contact</h4>${contact}</div>
          </div>
          <div class="container footer-bottom">
            <span>© ${new Date().getFullYear()} ${name}. All rights reserved.</span>
            <span class="pay-badges">Secure payments by Razorpay <span>UPI</span><span>CARDS</span><span>NETBANKING</span></span>
          </div>
        </footer>`;
    }
    updateCount();
  }

  const configPromise = api('/config').catch(() => ({ store_name: 'Assamix', tagline: 'The real taste of Assam' }));
  analyticsReady = configPromise.then(initAnalytics).catch(() => null);
  configPromise.then((c) => {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => renderChrome(c));
    else renderChrome(c);
  });

  const remember = (p) => productCache.set(p.id, p);
  window.Assamix = { api, cart, rupees, esc, toast, productCard, icons, config: configPromise, track, remember };
})();
