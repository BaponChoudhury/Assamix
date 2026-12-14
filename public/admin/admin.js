/* Assamix admin panel (vanilla JS single page). */
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const rupees = (p) => '₹' + (Number(p || 0) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const toRs = (p) => (p === null || p === undefined ? '' : String(Number(p) / 100));
  const fmtDate = (s) => (s ? new Date(s).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '');
  const STATUS = { pending_payment: 'Awaiting payment', paid: 'Paid', processing: 'Processing', shipped: 'Shipped', delivered: 'Delivered', cancelled: 'Cancelled', failed: 'Payment failed' };
  const pill = (s) => `<span class="status-pill status-${esc(s)}">${STATUS[s] || esc(s)}</span>`;

  async function api(path, opts = {}) {
    const isForm = opts.body instanceof FormData;
    const res = await fetch('/api/admin' + path, {
      ...opts,
      headers: isForm ? {} : { 'Content-Type': 'application/json' },
      body: opts.body && !isForm ? JSON.stringify(opts.body) : opts.body,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== '/login') { showLogin(); throw new Error('Signed out'); }
    if (!res.ok) throw new Error(data.error || 'Request failed');
    return data;
  }

  let toastTimer;
  function toast(msg) {
    const el = $('.toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }

  const modal = $('#modal');
  function openModal(html) { $('#modal-body').innerHTML = html; modal.showModal(); }
  function closeModal() { modal.close(); }
  modal.addEventListener('click', (e) => { if (e.target === modal || e.target.closest('[data-close]')) closeModal(); });

  // ---------- auth ----------
  function showLogin() { $('#app-view').classList.add('hidden'); $('#login-view').classList.remove('hidden'); $('#lu').focus(); }
  function showApp() { $('#login-view').classList.add('hidden'); $('#app-view').classList.remove('hidden'); route(); }

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#login-error').innerHTML = '';
    try {
      await api('/login', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      e.target.reset();
      showApp();
    } catch (err) {
      $('#login-error').innerHTML = `<div class="alert alert-error">${esc(err.message)}</div>`;
    }
  });
  $('#logout').addEventListener('click', async () => { await api('/logout', { method: 'POST' }).catch(() => {}); showLogin(); });

  // ---------- router ----------
  const views = { dashboard, orders, products, categories, coupons, settings };
  // Each navigation gets a number; a view whose data arrives after the user has moved on does not render.
  let routeSeq = 0;
  function route() {
    const seq = ++routeSeq;
    const live = () => seq === routeSeq;
    const name = (location.hash || '#dashboard').slice(1).split('?')[0];
    const view = views[name] || dashboard;
    document.querySelectorAll('.sidebar nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === (views[name] ? name : 'dashboard')));
    $('#main').innerHTML = '<div class="skeleton" style="height:300px"></div>';
    view(live).catch((err) => { if (live() && err.message !== 'Signed out') $('#main').innerHTML = `<div class="alert alert-error">${esc(err.message)}</div>`; });
  }
  window.addEventListener('hashchange', route);
  $('#main').addEventListener('click', onOrderRowClick);

  // ---------- dashboard ----------
  async function dashboard(live) {
    const s = await api('/stats');
    if (!live()) return;
    $('#main').innerHTML = `
      <div class="main-head"><h1>Dashboard</h1></div>
      <div class="stats">
        <div class="stat"><div class="label">Total revenue</div><div class="value">${rupees(s.revenue)}</div></div>
        <div class="stat"><div class="label">Last 30 days</div><div class="value">${rupees(s.revenue_30d)}</div></div>
        <div class="stat"><div class="label">Paid orders</div><div class="value">${s.orders_paid}</div></div>
        <div class="stat"><div class="label">To ship</div><div class="value">${s.to_ship}</div></div>
        <div class="stat"><div class="label">Live products</div><div class="value">${s.products}</div></div>
      </div>
      <div class="panel-grid">
        <div class="panel"><h3>Recent orders</h3>${s.recent.length ? `<table><tbody>${s.recent.map((o) => `
          <tr class="clickable" data-order="${o.id}"><td><strong>${esc(o.order_number)}</strong><br><span class="muted" style="font-size:.82rem">${esc(o.customer_name)}</span></td>
          <td>${pill(o.status)}</td><td class="num">${rupees(o.total)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No orders yet.</p>'}</div>
        <div class="panel"><h3>Low stock</h3>${s.low_stock.length ? `<table><tbody>${s.low_stock.map((p) => `
          <tr><td>${esc(p.name)} <span class="muted">${esc(p.unit)}</span></td><td class="num ${p.stock === 0 ? 'zero' : 'low'}">${p.stock}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">All products are well stocked.</p>'}</div>
      </div>`;
  }

  function onOrderRowClick(e) {
    const tr = e.target.closest('[data-order]');
    if (tr) orderModal(Number(tr.dataset.order));
  }

  // ---------- orders ----------
  async function orders() {
    $('#main').innerHTML = `
      <div class="main-head"><h1>Orders</h1>
        <div class="toolbar">
          <input type="search" id="oq" placeholder="Search order, name, phone, coupon…">
          <select id="ostatus">
            <option value="">Paid &amp; active</option>
            ${Object.entries(STATUS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}
            <option value="all">All (incl. unpaid)</option>
          </select>
          <button class="btn btn-sm btn-outline" id="oexport">Export CSV</button>
        </div>
      </div>
      <div class="table-wrap" id="otable"></div>`;
    let rows = [];
    const load = async () => {
      const qs = new URLSearchParams({ q: $('#oq').value.trim(), status: $('#ostatus').value });
      rows = await api('/orders?' + qs);
      $('#otable').innerHTML = rows.length ? `<table>
        <thead><tr><th>Order</th><th>Date</th><th>Customer</th><th>Items</th><th>Status</th><th class="num">Total</th></tr></thead>
        <tbody>${rows.map((o) => `<tr class="clickable" data-order="${o.id}">
          <td><strong>${esc(o.order_number)}</strong></td><td>${fmtDate(o.created_at)}</td>
          <td>${esc(o.customer_name)}<br><span class="muted" style="font-size:.82rem">${esc(o.phone)} · ${esc(o.city)}</span></td>
          <td>${o.item_count || 0}</td><td>${pill(o.status)}</td><td class="num">${rupees(o.total)}${o.coupon_code ? `<br><span class="muted" style="font-size:.78rem">🏷️ ${esc(o.coupon_code)}</span>` : ""}</td></tr>`).join('')}</tbody></table>`
        : '<p class="muted" style="padding:1.5rem">No orders found.</p>';
    };
    let t;
    $('#oq').addEventListener('input', () => { clearTimeout(t); t = setTimeout(load, 250); });
    $('#ostatus').addEventListener('change', load);
    $('#oexport').addEventListener('click', () => {
      const cols = ['order_number', 'created_at', 'customer_name', 'phone', 'city', 'item_count', 'status', 'coupon_code', 'discount', 'total'];
      const csv = [cols.join(',')].concat(rows.map((r) => cols.map((c) => {
        const v = c === 'total' || c === 'discount' ? (r[c] / 100).toFixed(2) : r[c] ?? '';
        return `"${String(v).replace(/"/g, '""')}"`;
      }).join(','))).join('\n');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      a.download = `assamix-orders-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
    });
    await load();
  }

  async function orderModal(id) {
    const o = await api('/orders/' + id);
    openModal(`
      <div class="modal-head"><h2>${esc(o.order_number)}</h2><button class="close-x" data-close aria-label="Close">×</button></div>
      <div class="modal-content">
        <p>${pill(o.status)} <span class="muted" style="font-size:.88rem">Placed ${fmtDate(o.created_at)}${o.paid_at ? ` · Paid ${fmtDate(o.paid_at)}` : ''}</span></p>
        <div class="grid-2">
          <div><h3 style="font-size:1rem">Customer</h3><p>${esc(o.customer_name)}<br><a href="tel:${esc(o.phone)}">${esc(o.phone)}</a><br><a href="mailto:${esc(o.email)}">${esc(o.email)}</a></p></div>
          <div><h3 style="font-size:1rem">Ship to</h3><p>${esc(o.address_line1)}${o.address_line2 ? '<br>' + esc(o.address_line2) : ''}<br>${esc(o.city)}, ${esc(o.state)} – ${esc(o.pincode)}</p></div>
        </div>
        ${o.notes ? `<div class="alert alert-info"><strong>Customer note:</strong> ${esc(o.notes)}</div>` : ''}
        <table><thead><tr><th>Item</th><th>Qty</th><th class="num">Price</th><th class="num">Total</th></tr></thead><tbody>
          ${o.items.map((i) => `<tr><td>${esc(i.name)} <span class="muted">${esc(i.unit)}</span></td><td>${i.quantity}</td><td class="num">${rupees(i.price)}</td><td class="num">${rupees(i.price * i.quantity)}</td></tr>`).join('')}
          ${o.discount ? `<tr><td colspan="3">Coupon <strong>${esc(o.coupon_code)}</strong></td><td class="num">−${rupees(o.discount)}</td></tr>` : o.coupon_code ? `<tr><td colspan="3">Coupon <strong>${esc(o.coupon_code)}</strong></td><td class="num">applied</td></tr>` : ""}
          <tr><td colspan="3">Shipping</td><td class="num">${rupees(o.shipping)}</td></tr>
          <tr><td colspan="3"><strong>Total</strong></td><td class="num"><strong>${rupees(o.total)}</strong></td></tr>
        </tbody></table>
        <p class="muted" style="font-size:.82rem;margin-top:.8rem">Razorpay order: ${esc(o.razorpay_order_id || '—')} · Payment: ${esc(o.razorpay_payment_id || '—')}</p>
        <form id="order-form">
          <div class="grid-2">
            <div class="field"><label>Status</label><select name="status">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${k === o.status ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
            <div class="field"><label>Shipping / tracking info <span class="muted">(shown to customer)</span></label><input name="tracking_info" value="${esc(o.tracking_info)}" placeholder="e.g. Shipped via Delhivery, AWB 1234567890"></div>
          </div>
        </form>
      </div>
      <div class="modal-foot"><span></span><div style="display:flex;gap:.6rem"><button class="btn btn-outline" data-close>Close</button><button class="btn" id="save-order">Save changes</button></div></div>`);
    $('#save-order').addEventListener('click', async () => {
      try {
        await api('/orders/' + id, { method: 'PUT', body: Object.fromEntries(new FormData($('#order-form'))) });
        closeModal(); toast('Order updated'); route();
      } catch (err) { toast(err.message); }
    });
  }

  // ---------- products ----------
  let categoryCache = [];
  async function products(live) {
    const [list, cats] = await Promise.all([api('/products'), api('/categories')]);
    if (!live()) return;
    categoryCache = cats;
    $('#main').innerHTML = `
      <div class="main-head"><h1>Products</h1>
        <div class="toolbar"><input type="search" id="pq" placeholder="Search products…"><button class="btn" id="new-product">+ Add product</button></div>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th></th><th>Product</th><th>Category</th><th class="num">Price</th><th class="num">Stock</th><th>Status</th></tr></thead>
        <tbody id="ptbody"></tbody></table></div>`;
    const render = () => {
      const q = $('#pq').value.trim().toLowerCase();
      const rows = list.filter((p) => !q || p.name.toLowerCase().includes(q));
      $('#ptbody').innerHTML = rows.map((p) => `<tr class="clickable" data-product="${p.id}">
        <td><img class="thumb" src="${esc(p.image || '/images/products/placeholder.svg')}" alt=""></td>
        <td><strong>${esc(p.name)}</strong><br><span class="muted" style="font-size:.82rem">${esc(p.unit)}</span></td>
        <td>${esc(p.category_name || '—')}</td>
        <td class="num">${rupees(p.price)}${p.mrp ? `<br><span class="muted" style="text-decoration:line-through;font-size:.8rem">${rupees(p.mrp)}</span>` : ''}</td>
        <td class="num ${p.stock === 0 ? 'zero' : p.stock <= 10 ? 'low' : ''}">${p.stock}</td>
        <td>${p.is_active ? '<span class="tag on">Live</span>' : '<span class="tag">Hidden</span>'} ${p.is_featured ? '<span class="tag feat">Featured</span>' : ''}</td>
      </tr>`).join('') || '<tr><td colspan="6" class="muted">No products yet — add your first one.</td></tr>';
    };
    render();
    $('#pq').addEventListener('input', render);
    $('#new-product').addEventListener('click', () => productModal(null));
    $('#ptbody').addEventListener('click', (e) => {
      const tr = e.target.closest('[data-product]');
      if (tr) productModal(list.find((p) => p.id === Number(tr.dataset.product)));
    });
  }

  function productModal(p) {
    const isNew = !p;
    p = p || { is_active: 1, stock: 0 };
    openModal(`
      <form id="product-form">
        <div class="modal-head"><h2>${isNew ? 'Add product' : 'Edit product'}</h2><button type="button" class="close-x" data-close aria-label="Close">×</button></div>
        <div class="modal-content">
          <div id="pform-error"></div>
          <div class="field"><label>Product name *</label><input name="name" required value="${esc(p.name)}" placeholder="e.g. Cold Pressed Mustard Oil"></div>
          <div class="grid-2">
            <div class="field"><label>Category</label><select name="category_id"><option value="">— None —</option>${categoryCache.map((c) => `<option value="${c.id}" ${c.id === p.category_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
            <div class="field"><label>Pack size / unit</label><input name="unit" value="${esc(p.unit)}" placeholder="e.g. 250 g, 1 kg, 1 L"></div>
          </div>
          <div class="grid-2">
            <div class="field"><label>Selling price (₹) *</label><input name="price" type="number" min="1" step="0.01" required value="${toRs(p.price)}"></div>
            <div class="field"><label>MRP (₹) <span class="muted">— shows a discount</span></label><input name="mrp" type="number" min="0" step="0.01" value="${toRs(p.mrp)}"></div>
          </div>
          <div class="grid-2">
            <div class="field"><label>Stock quantity</label><input name="stock" type="number" min="0" step="1" value="${p.stock}"></div>
            <div class="field"><label>URL slug <span class="muted">(optional)</span></label><input name="slug" value="${esc(p.slug)}" placeholder="auto-generated"></div>
          </div>
          <div class="field"><label>Short description <span class="muted">(cards &amp; top of page)</span></label><input name="short_description" maxlength="200" value="${esc(p.short_description)}"></div>
          <div class="field"><label>Full description</label><textarea name="description" rows="5">${esc(p.description)}</textarea></div>
          <div class="field"><label>Product image <span class="muted">(JPG/PNG/WebP, max 4 MB, square works best)</span></label>
            <div style="display:flex;gap:1rem;align-items:center">
              <img class="img-preview" id="img-preview" src="${esc(p.image || '/images/products/placeholder.svg')}" alt="">
              <input type="file" name="image" accept="image/jpeg,image/png,image/webp" id="img-input">
            </div>
          </div>
          <div style="display:flex;gap:1.5rem">
            <label class="check"><input type="checkbox" name="is_active" ${p.is_active ? 'checked' : ''}> Visible in store</label>
            <label class="check"><input type="checkbox" name="is_featured" ${p.is_featured ? 'checked' : ''}> Featured on home page</label>
          </div>
        </div>
        <div class="modal-foot">
          <div>${isNew ? '' : '<button type="button" class="btn btn-danger" id="del-product">Delete</button>'}</div>
          <div style="display:flex;gap:.6rem"><button type="button" class="btn btn-outline" data-close>Cancel</button><button class="btn" type="submit">${isNew ? 'Add product' : 'Save changes'}</button></div>
        </div>
      </form>`);
    $('#img-input').addEventListener('change', (e) => {
      const f = e.target.files[0];
      if (f) $('#img-preview').src = URL.createObjectURL(f);
    });
    $('#product-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      fd.set('is_active', e.target.is_active.checked ? '1' : '0');
      fd.set('is_featured', e.target.is_featured.checked ? '1' : '0');
      if (!e.target.image.files.length) fd.delete('image');
      try {
        await api(isNew ? '/products' : '/products/' + p.id, { method: isNew ? 'POST' : 'PUT', body: fd });
        closeModal(); toast(isNew ? 'Product added' : 'Product saved'); route();
      } catch (err) {
        $('#pform-error').innerHTML = `<div class="alert alert-error">${esc(err.message)}</div>`;
        $('#modal').scrollTop = 0;
      }
    });
    $('#del-product')?.addEventListener('click', async () => {
      if (!confirm(`Delete "${p.name}"? This cannot be undone. (Tip: untick "Visible in store" to hide it instead.)`)) return;
      try { await api('/products/' + p.id, { method: 'DELETE' }); closeModal(); toast('Product deleted'); route(); } catch (err) { toast(err.message); }
    });
  }

  // ---------- categories ----------
  async function categories(live) {
    const cats = await api('/categories');
    if (!live()) return;
    $('#main').innerHTML = `
      <div class="main-head"><h1>Categories</h1><button class="btn" id="new-cat">+ Add category</button></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Name</th><th>Slug</th><th>Description</th><th class="num">Products</th><th class="num">Order</th></tr></thead>
        <tbody>${cats.map((c) => `<tr class="clickable" data-cat="${c.id}"><td><strong>${esc(c.name)}</strong></td><td class="muted">${esc(c.slug)}</td>
          <td>${esc(c.description)}</td><td class="num">${c.product_count}</td><td class="num">${c.sort_order}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No categories yet.</td></tr>'}</tbody>
      </table></div>
      <p class="muted" style="font-size:.85rem;margin-top:1rem">Categories with no visible products are hidden from the store automatically.</p>`;
    $('#new-cat').addEventListener('click', () => catModal(null));
    $('#main tbody').addEventListener('click', (e) => {
      const tr = e.target.closest('[data-cat]');
      if (tr) catModal(cats.find((c) => c.id === Number(tr.dataset.cat)));
    });
  }

  function catModal(c) {
    const isNew = !c;
    c = c || { sort_order: 0 };
    openModal(`
      <form id="cat-form">
        <div class="modal-head"><h2>${isNew ? 'Add category' : 'Edit category'}</h2><button type="button" class="close-x" data-close>×</button></div>
        <div class="modal-content">
          <div class="field"><label>Name *</label><input name="name" required value="${esc(c.name)}" placeholder="e.g. Oils"></div>
          <div class="grid-2">
            <div class="field"><label>URL slug</label><input name="slug" value="${esc(c.slug)}" placeholder="auto-generated"></div>
            <div class="field"><label>Sort order</label><input name="sort_order" type="number" value="${c.sort_order}"></div>
          </div>
          <div class="field"><label>Description</label><input name="description" value="${esc(c.description)}"></div>
        </div>
        <div class="modal-foot">
          <div>${isNew ? '' : '<button type="button" class="btn btn-danger" id="del-cat">Delete</button>'}</div>
          <div style="display:flex;gap:.6rem"><button type="button" class="btn btn-outline" data-close>Cancel</button><button class="btn" type="submit">Save</button></div>
        </div>
      </form>`);
    $('#cat-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api(isNew ? '/categories' : '/categories/' + c.id, { method: isNew ? 'POST' : 'PUT', body: Object.fromEntries(new FormData(e.target)) });
        closeModal(); toast('Category saved'); route();
      } catch (err) { toast(err.message); }
    });
    $('#del-cat')?.addEventListener('click', async () => {
      if (!confirm(`Delete category "${c.name}"? Its products will become uncategorised.`)) return;
      await api('/categories/' + c.id, { method: 'DELETE' }); closeModal(); toast('Category deleted'); route();
    });
  }

  // ---------- coupons ----------
  const COUPON_TYPES = { percent: '% off', flat: '₹ off', free_shipping: 'Free shipping' };
  const todayIST = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  function couponOffer(c) {
    const off = c.type === 'percent' ? `${c.value}% off${c.max_discount ? ` (up to ${rupees(c.max_discount)})` : ''}`
      : c.type === 'flat' ? `${rupees(c.value)} off` : 'Free shipping';
    return off + (c.min_order ? ` · min ${rupees(c.min_order)}` : '');
  }
  function couponState(c) {
    const today = todayIST();
    if (!c.is_active) return '<span class="tag">Off</span>';
    if (c.ends_at && c.ends_at < today) return '<span class="tag">Expired</span>';
    if (c.starts_at && c.starts_at > today) return '<span class="tag">Scheduled</span>';
    if (c.usage_limit && c.used_count >= c.usage_limit) return '<span class="tag">Used up</span>';
    return '<span class="tag on">Active</span>';
  }

  async function coupons(live) {
    const list = await api('/coupons');
    if (!live()) return;
    $('#main').innerHTML = `
      <div class="main-head"><h1>Coupons</h1><button class="btn" id="new-coupon">+ Add coupon</button></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Code</th><th>Offer</th><th>Valid</th><th class="num">Used</th><th class="num">Discount given</th><th>Status</th></tr></thead>
        <tbody>${list.map((c) => `<tr class="clickable" data-coupon="${c.id}">
          <td><strong>${esc(c.code)}</strong>${c.description ? `<br><span class="muted" style="font-size:.82rem">${esc(c.description)}</span>` : ''}</td>
          <td>${esc(couponOffer(c))}${c.once_per_customer ? '<br><span class="muted" style="font-size:.82rem">Once per customer</span>' : ''}</td>
          <td style="font-size:.88rem">${c.starts_at || c.ends_at ? `${esc(c.starts_at || 'now')} → ${esc(c.ends_at || 'no end')}` : '<span class="muted">Always</span>'}</td>
          <td class="num">${c.used_count}${c.usage_limit ? ` / ${c.usage_limit}` : ''}</td>
          <td class="num">${rupees(c.total_discount)}</td>
          <td>${couponState(c)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No coupons yet. Click “Add coupon” to create one.</td></tr>'}</tbody>
      </table></div>
      <p class="muted" style="font-size:.85rem;margin-top:1rem">Customers enter the code at checkout. “Used” counts paid orders only. Discounts apply to the product subtotal; shipping is worked out on the subtotal before the discount.</p>`;
    $('#new-coupon').addEventListener('click', () => couponModal(null));
    $('#main tbody').addEventListener('click', (e) => {
      const tr = e.target.closest('[data-coupon]');
      if (tr) couponModal(list.find((c) => c.id === Number(tr.dataset.coupon)));
    });
  }

  function couponModal(c) {
    const isNew = !c;
    c = c || { type: 'percent', is_active: 1, used_count: 0 };
    openModal(`
      <form id="coupon-form">
        <div class="modal-head"><h2>${isNew ? 'Add coupon' : 'Edit coupon'}</h2><button type="button" class="close-x" data-close>×</button></div>
        <div class="modal-content">
          <div class="grid-2">
            <div class="field"><label>Code *</label><input name="code" required maxlength="30" value="${esc(c.code)}" placeholder="e.g. WELCOME10" style="text-transform:uppercase"></div>
            <div class="field"><label>Discount type *</label><select name="type">${Object.entries(COUPON_TYPES).map(([k, v]) => `<option value="${k}" ${k === c.type ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
          </div>
          <div class="grid-2">
            <div class="field" id="f-value"><label id="value-label">Percent off *</label><input name="value" type="number" min="0" step="any" value="${c.type === 'flat' ? toRs(c.value) : c.value ?? ''}"></div>
            <div class="field" id="f-max"><label>Maximum discount (₹) <span class="muted">blank = no cap</span></label><input name="max_discount" type="number" min="0" step="0.01" value="${c.max_discount ? toRs(c.max_discount) : ''}"></div>
          </div>
          <div class="grid-2">
            <div class="field"><label>Minimum order (₹) <span class="muted">blank = none</span></label><input name="min_order" type="number" min="0" step="0.01" value="${c.min_order ? toRs(c.min_order) : ''}"></div>
            <div class="field"><label>Total uses allowed <span class="muted">blank = unlimited</span></label><input name="usage_limit" type="number" min="0" step="1" value="${c.usage_limit || ''}"></div>
          </div>
          <div class="grid-2">
            <div class="field"><label>Starts on <span class="muted">(optional)</span></label><input name="starts_at" type="date" value="${esc(c.starts_at)}"></div>
            <div class="field"><label>Ends on <span class="muted">(optional, last valid day)</span></label><input name="ends_at" type="date" value="${esc(c.ends_at)}"></div>
          </div>
          <div class="field"><label>Note <span class="muted">(shown to the customer when applied)</span></label><input name="description" maxlength="200" value="${esc(c.description)}" placeholder="e.g. 10% off your first order"></div>
          <label class="check"><input type="checkbox" name="once_per_customer" ${c.once_per_customer ? 'checked' : ''}> Only once per customer (by mobile number)</label>
          <label class="check"><input type="checkbox" name="is_active" ${c.is_active ? 'checked' : ''}> Active</label>
          ${isNew ? '' : `<p class="muted" style="font-size:.85rem;margin-top:.8rem">Used on ${c.used_count} paid order${c.used_count === 1 ? '' : 's'} · ${rupees(c.total_discount)} discount given.</p>`}
        </div>
        <div class="modal-foot">
          <div>${isNew ? '' : '<button type="button" class="btn btn-danger" id="del-coupon">Delete</button>'}</div>
          <div style="display:flex;gap:.6rem"><button type="button" class="btn btn-outline" data-close>Cancel</button><button class="btn" type="submit">Save</button></div>
        </div>
      </form>`);
    const form = $('#coupon-form');
    const syncType = () => {
      const t = form.type.value;
      $('#f-value').style.display = t === 'free_shipping' ? 'none' : '';
      $('#f-max').style.display = t === 'percent' ? '' : 'none';
      $('#value-label').textContent = t === 'flat' ? 'Amount off (₹) *' : 'Percent off *';
      form.value.step = t === 'flat' ? '0.01' : '1';
      form.value.max = t === 'percent' ? '100' : '';
    };
    form.type.addEventListener('change', syncType);
    syncType();
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      fd.set('once_per_customer', form.once_per_customer.checked ? '1' : '0');
      fd.set('is_active', form.is_active.checked ? '1' : '0');
      try {
        await api(isNew ? '/coupons' : '/coupons/' + c.id, { method: isNew ? 'POST' : 'PUT', body: Object.fromEntries(fd) });
        closeModal(); toast('Coupon saved'); route();
      } catch (err) { toast(err.message); }
    });
    $('#del-coupon')?.addEventListener('click', async () => {
      if (!confirm(`Delete coupon ${c.code}? Past orders keep their discount. (Tip: untick “Active” to pause it instead.)`)) return;
      try { await api('/coupons/' + c.id, { method: 'DELETE' }); closeModal(); toast('Coupon deleted'); route(); } catch (err) { toast(err.message); }
    });
  }

  // ---------- settings ----------
  async function settings(live) {
    const s = await api('/settings');
    if (!live()) return;
    $('#main').innerHTML = `
      <div class="main-head"><h1>Settings</h1></div>
      <div class="panel-grid">
        <form class="panel" id="settings-form">
          <h3>Store</h3>
          <div class="grid-2">
            <div class="field"><label>Store name</label><input name="store_name" value="${esc(s.store_name)}"></div>
            <div class="field"><label>Tagline</label><input name="tagline" value="${esc(s.tagline)}"></div>
          </div>
          <div class="field"><label>Announcement bar <span class="muted">(leave empty to hide)</span></label><input name="announcement" value="${esc(s.announcement)}"></div>
          <h3 style="margin-top:1rem">Shipping</h3>
          <div class="grid-2">
            <div class="field"><label>Shipping fee (₹)</label><input name="shipping_fee" type="number" min="0" step="0.01" value="${s.shipping_fee}"></div>
            <div class="field"><label>Free shipping above (₹) <span class="muted">0 = never</span></label><input name="free_shipping_above" type="number" min="0" step="0.01" value="${s.free_shipping_above}"></div>
          </div>
          <h3 style="margin-top:1rem">Contact</h3>
          <div class="grid-2">
            <div class="field"><label>Phone</label><input name="contact_phone" value="${esc(s.contact_phone)}"></div>
            <div class="field"><label>WhatsApp number</label><input name="whatsapp" value="${esc(s.whatsapp)}" placeholder="+91…"></div>
          </div>
          <div class="field"><label>Email</label><input name="contact_email" type="email" value="${esc(s.contact_email)}"></div>
          <h3 style="margin-top:1rem">Analytics</h3>
          <div class="grid-2">
            <div class="field"><label>Google Tag Manager ID</label><input name="gtm_id" value="${esc(s.gtm_id)}" placeholder="GTM-XXXXXXX"></div>
            <div class="field"><label>Google Analytics 4 ID <span class="muted">(optional)</span></label><input name="ga4_id" value="${esc(s.ga4_id)}" placeholder="G-XXXXXXXXXX"></div>
          </div>
          <p class="muted" style="font-size:.82rem;margin-top:-.4rem">Use <strong>one</strong> way to send data to Google Analytics: either set up the GA4 tag inside Tag Manager, or fill in the GA4 ID here — not both, or visits are counted twice. Shopping events (view_item, add_to_cart, begin_checkout, purchase) are sent either way.</p>
          <button class="btn" type="submit">Save settings</button>
        </form>
        <div class="panel">
          <h3>Storage</h3>
          <p>Database: ${s.database_persistent ? '<span class="pill-ok">● Permanent</span>' : '<span class="pill-bad">● TEMPORARY — orders will be lost. Connect Neon in Vercel → Storage.</span>'}</p>
          <p>Images: <strong>${esc(s.image_storage)}</strong></p>
          <h3 style="margin-top:1.2rem">Razorpay</h3>
          <p>API keys: ${s.razorpay_configured ? `<span class="pill-ok">● Connected (${s.razorpay_mode} mode)</span>` : '<span class="pill-bad">● Not configured</span>'}</p>
          <p>Webhook: ${s.webhook_configured ? '<span class="pill-ok">● Secret set</span>' : '<span class="pill-bad">● Not set</span>'}</p>
          <p class="muted" style="font-size:.88rem">Keys are set in the server's <code>.env</code> file (never in the browser). Webhook URL:<br><code>${esc(location.origin)}/api/webhooks/razorpay</code><br>Events: <code>payment.captured</code>, <code>order.paid</code>, <code>payment.failed</code>.</p>
        </div>
      </div>`;
    $('#settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await api('/settings', { method: 'PUT', body: Object.fromEntries(new FormData(e.target)) }); toast('Settings saved'); } catch (err) { toast(err.message); }
    });
  }

  // ---------- boot ----------
  api('/me').then(showApp).catch(() => showLogin());
})();
