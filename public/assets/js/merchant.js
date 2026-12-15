import {
  createSession, createApi, connectEvents, h, mount, money, badge, toast, busy, field, modal, formData,
  isActive, ago, time, authScreen, cap, plural,
} from './core.js';
import { createMap } from './map.js';
import { getPosition, roadKm, formatDistance } from './geo.js';

const session = createSession('merchant');
const api = createApi(session, () => logout());
const root = document.getElementById('app');

const state = {
  me: null,
  tab: 'orders', // orders | menu | store
  store: null,
  orders: new Map(),
  stats: null,
};
let stopEvents = null;

const itemCount = (o) => o.items.reduce((s, i) => s + i.qty, 0);
const inKitchen = (o) => ['placed', 'accepted'].includes(o.status);

// ---------- boot ----------
async function start() {
  if (!session.token) return showAuth();
  try {
    state.me = await api('/me');
    if (state.me.role !== 'merchant') throw new Error('wrong role');
  } catch {
    session.clear();
    return showAuth();
  }
  stopEvents?.();
  stopEvents = connectEvents(session, { order: onOrder, rider_location: onRiderLocation, account: () => start() });
  if (state.me.status !== 'active') return renderPending();
  const [store, orders] = await Promise.all([api('/store'), api('/orders?limit=200')]);
  state.store = store;
  state.orders = new Map(orders.map((o) => [o.id, o]));
  render();
}

function showAuth() {
  const lat = h('input', { type: 'hidden', name: 'lat' });
  const lng = h('input', { type: 'hidden', name: 'lng' });
  const pinNote = h('span.field-hint', 'Optional. Our team confirms your pin before you go live.');
  const useLocation = async (e) => {
    const btn = e.target;
    btn.disabled = true;
    try {
      const fix = await getPosition({ maxAge: 0 });
      lat.value = fix.lat; lng.value = fix.lng;
      btn.textContent = `📍 Pin saved (accurate to about ${formatDistance(fix.accuracy / 1000)})`;
      pinNote.textContent = 'Make sure you’re at the store when you tap this.';
    } catch (err) {
      btn.disabled = false;
      toast(err.message, 'red');
    }
  };
  mount(root, authScreen({
    app: 'merchant', api, session, onReady: start,
    title: 'Hatid for Business',
    tagline: 'Receive orders, prepare them, and hand off to a rider — all from one screen.',
    demo: { email: 'store@hatid.app', password: 'password123' },
    extraRegisterFields: () => [
      h('div.section-title', 'Your business'),
      field('Business name', h('input', { name: 'store_name', required: true })),
      field('Category', h('input', { name: 'category', required: true, placeholder: 'Filipino, Coffee, Bakery, Grocery…' })),
      field('Business address', h('input', { name: 'address', required: true, minlength: 5 })),
      h('div.field', h('button.btn', { type: 'button', onclick: useLocation }, '📍 Use my current location as the pickup pin'), pinNote),
      lat, lng,
      h('p.faint', 'Your store stays hidden from customers until our team reviews and approves it.'),
    ],
  }));
}

function logout() {
  stopEvents?.();
  session.clear();
  showAuth();
}

function renderPending() {
  mount(root, h('div.phone',
    h('header.topbar', h('a.brand', { href: '/' }, h('span.brand-mark', 'h'), 'hatid', h('small', 'business'))),
    h('div.page',
      h('div.empty', h('div.big', state.me.status === 'suspended' ? '⛔' : '⏳'),
        h('h2', state.me.status === 'suspended' ? 'Account suspended' : 'Application received'),
        h('p.muted', { style: { marginTop: '8px' } }, state.me.status === 'suspended'
          ? 'Your business account is on hold and your store is hidden. Please contact the Hatid team.'
          : 'We’re reviewing your business. This page updates on its own once you’re approved and your store goes live.')),
      h('button.btn.block', { onclick: logout }, 'Sign out'))));
}

// ---------- live updates ----------
function chime() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [880, 1175].forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.15, ctx.currentTime + i * 0.18);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.18 + 0.3);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + i * 0.18);
      o.stop(ctx.currentTime + i * 0.18 + 0.3);
    });
  } catch { /* audio not allowed yet */ }
}

// Live rider position while they're heading to the store.
function riderKm(o) {
  if (o.rider_lat == null || !o.rider_id) return null;
  return roadKm(o.rider_lat, o.rider_lng, state.store.lat, state.store.lng);
}
function riderLine(o) {
  if (!o.rider_name) return h('span.faint', { id: `rider-${o.id}` }, '🔎 Finding a rider…');
  const km = o.status === 'accepted' ? riderKm(o) : null;
  let where = 'assigned';
  if (km != null) where = km < 0.15 ? 'is at your store' : `is ${formatDistance(km)} away · ~${Math.max(1, Math.ceil(km * 4))} min`;
  return h('span.faint', { id: `rider-${o.id}` }, `🛵 ${o.rider_name} ${where}`);
}
function onRiderLocation(p) {
  const o = state.orders.get(p.order_id);
  if (!o) return;
  o.rider_lat = p.lat;
  o.rider_lng = p.lng;
  document.getElementById(`rider-${o.id}`)?.replaceWith(riderLine(o));
}

function onOrder(o) {
  const prev = state.orders.get(o.id);
  state.orders.set(o.id, o);
  if (!prev && o.status === 'placed') {
    chime();
    toast(`New order ${o.code} · ${plural(itemCount(o), 'item')}`, 'green');
  } else if (prev && prev.status !== o.status) {
    if (o.status === 'cancelled' && prev.status !== 'cancelled') toast(`Order ${o.code} was cancelled`, 'red');
    if (o.status === 'picked_up') toast(`${o.rider_name} picked up ${o.code}`);
  } else if (prev && !prev.rider_id && o.rider_id) {
    toast(`${o.rider_name} is coming for ${o.code}`);
  }
  if (state.tab === 'orders') render();
  else renderTabbar();
}

// ---------- layout ----------
function render() {
  const views = { orders: viewOrders, menu: viewMenu, store: viewStore };
  const newCount = [...state.orders.values()].filter((o) => inKitchen(o) && o.store_status === 'new').length;
  document.title = newCount ? `(${newCount}) Hatid for Business` : 'Hatid for Business';
  mount(root, h('div.phone', views[state.tab](), tabbar()));
}

function tabbar() {
  const newCount = [...state.orders.values()].filter((o) => inKitchen(o) && o.store_status === 'new').length;
  const tab = (id, ico, label, pip) => h('button', {
    class: state.tab === id ? 'active' : '',
    onclick: async () => {
      state.tab = id;
      if (id === 'store') state.stats = await api('/store/stats').catch(() => null);
      if (id === 'menu') state.store = await api('/store').catch(() => state.store);
      render();
    },
  }, h('span.ico', ico), label, pip && h('span.pip'));
  return h('nav.tabbar', { id: 'tabbar' },
    tab('orders', '🧾', 'Orders', newCount > 0), tab('menu', '📋', 'Menu'), tab('store', '🏪', 'Store'));
}
function renderTabbar() {
  document.getElementById('tabbar')?.replaceWith(tabbar());
}

function topbar() {
  const s = state.store;
  return h('header.topbar',
    h('a.brand', { href: '/' }, h('span.brand-mark', 'h'), 'hatid', h('small', 'business')),
    h('span.row', h('span.dot', { class: s.active ? 'on' : '' }), h('span.faint', s.active ? 'Open' : 'Closed')));
}

// ---------- orders ----------
function viewOrders() {
  const all = [...state.orders.values()].sort((a, b) => a.id - b.id);
  const fresh = all.filter((o) => inKitchen(o) && o.store_status === 'new');
  const cooking = all.filter((o) => inKitchen(o) && o.store_status === 'preparing');
  const ready = all.filter((o) => inKitchen(o) && o.store_status === 'ready');
  const done = all.filter((o) => !inKitchen(o)).reverse().slice(0, 15);

  return [topbar(), h('div.page',
    !state.store.active && h('div.card.row', { style: { borderColor: '#f3c8c3', background: '#fffaf9' } },
      h('div.grow', h('b', 'Your store is closed'), h('p.faint', 'Customers can’t order until you open it.')),
      h('button.btn.primary.small', { onclick: (e) => setOpen(e.target, true) }, 'Open store')),
    h('div.kpis',
      h('div.kpi', h('div.v', fresh.length), h('div.l', 'New')),
      h('div.kpi', h('div.v', cooking.length), h('div.l', 'Preparing')),
      h('div.kpi', h('div.v', ready.length), h('div.l', 'Ready'))),
    group('New orders', fresh, 'Accept them quickly — customers are waiting.'),
    group('Preparing', cooking),
    group('Ready — waiting for rider', ready),
    !fresh.length && !cooking.length && !ready.length && h('div.empty', h('div.big', '🍳'),
      state.store.active ? 'No orders in the kitchen. New orders appear here with a sound.' : 'Open your store to start receiving orders.'),
    done.length > 0 && h('div.section-title', 'Recent'),
    done.length > 0 && h('div.card', h('div.list', done.map((o) => h('div.row.between',
      h('div', h('b', o.code), h('div.faint', `${plural(itemCount(o), 'item')} · ${ago(o.created_at)}`)),
      h('div.right', badge(o.status), h('div.faint.num', money(o.subtotal)))))))),
  ];
}

function group(title, orders, hint) {
  if (!orders.length) return null;
  return [h('div.section-title', `${title} (${orders.length})`), hint && h('p.faint', hint), orders.map(ticket)];
}

function ticket(o) {
  const step = {
    new: { label: 'Accept & start preparing', tone: 'primary' },
    preparing: { label: 'Mark as ready for pickup', tone: 'primary' },
  }[o.store_status];
  return h('div.card.stack', { style: o.store_status === 'new' ? { borderColor: 'var(--green)', boxShadow: '0 0 0 3px var(--green-2)' } : null },
    h('div.row.between',
      h('div', h('h3', o.code), h('div.faint', `${time(o.created_at)} · ${ago(o.created_at)} · for ${o.customer_name.split(' ')[0]}`)),
      h('span.badge', { class: o.store_status === 'ready' ? 'tone-green' : o.store_status === 'preparing' ? 'tone-blue' : 'tone-amber' },
        cap(o.store_status === 'new' ? 'new' : o.store_status))),
    h('div.list', o.items.map((i) => h('div.row', h('b', { style: { minWidth: '34px' } }, `${i.qty}×`), h('span.grow', i.name)))),
    o.notes && h('p', { style: { background: 'var(--amber-2)', padding: '8px 10px', borderRadius: '8px', fontSize: '14px' } }, `📝 ${o.notes}`),
    h('div.row.between',
      riderLine(o),
      h('b.num', money(o.subtotal))),
    step && h('button.btn.block', {
      class: step.tone,
      onclick: async (e) => {
        const r = await busy(e.target, () => api(`/orders/${o.id}/store-status`, { method: 'POST' }));
        if (r) { state.orders.set(r.id, r); render(); }
      },
    }, step.label),
    o.store_status !== 'ready' && h('button.btn.danger.small', {
      onclick: () => rejectOrder(o),
    }, 'Can’t fulfil this order'));
}

function rejectOrder(o) {
  const reasons = ['Item sold out', 'Too busy right now', 'Closing soon', 'Other'];
  const form = h('form.stack', {
    onsubmit: async (e) => {
      e.preventDefault();
      const d = formData(form);
      const reason = d.reason === 'Other' ? d.other : d.reason;
      const r = await busy(form.querySelector('[type=submit]'), () => api(`/orders/${o.id}/reject`, { method: 'POST', body: { reason } }));
      if (r) { state.orders.set(r.id, r); close(); toast(`${o.code} cancelled — the customer has been told why`); render(); }
    },
  },
  h('p.muted', 'The order will be cancelled and the customer will see your reason. If an item is sold out, mark it unavailable in your menu too.'),
  reasons.map((r, i) => h('label.choice', h('input', { type: 'radio', name: 'reason', value: r, checked: i === 0 }), r)),
  field('Details (for “Other”)', h('input', { name: 'other', maxlength: 150 })),
  h('button.btn.danger.block', { type: 'submit' }, 'Cancel this order'));
  const close = modal(`Reject ${o.code}?`, form);
}

// ---------- menu ----------
function viewMenu() {
  const s = state.store;
  return [h('header.topbar', h('h2', 'Menu'), h('button.btn.small.primary', { onclick: () => productForm() }, '+ Add item')),
    h('div.page',
      h('p.faint', 'Untick an item to mark it sold out. It disappears from the customer app straight away.'),
      h('div.card', h('div.list', s.products.map((p) => h('div.product',
        h('input', {
          type: 'checkbox', checked: !!p.available, 'aria-label': `${p.name} available`, style: { width: '20px', height: '20px' },
          onchange: async (e) => {
            const r = await busy(null, () => api(`/store/products/${p.id}`, { method: 'PATCH', body: { available: e.target.checked } }));
            if (r) { Object.assign(p, r); toast(r.available ? `${p.name} is available` : `${p.name} marked sold out`); render(); } else e.target.checked = !e.target.checked;
          },
        }),
        h('div.grow', { style: { opacity: p.available ? 1 : 0.5 } },
          h('h4', p.name), p.description && h('p.faint', p.description), h('p.price', money(p.price)),
          !p.available && h('span.badge.tone-red', 'Sold out')),
        h('button.btn.small', { onclick: () => productForm(p) }, 'Edit'))))),
      !s.products.length && h('div.empty', h('div.big', '📋'), 'Add your first item so customers can order.'))];
}

function productForm(p) {
  const form = h('form.stack', {
    onsubmit: async (e) => {
      e.preventDefault();
      const d = formData(form);
      const body = { name: d.name, description: d.description, price: Math.round(Number(d.price) * 100) };
      const r = await busy(form.querySelector('[type=submit]'), () => p
        ? api(`/store/products/${p.id}`, { method: 'PATCH', body })
        : api('/store/products', { method: 'POST', body }));
      if (r) {
        state.store = await api('/store');
        close();
        toast(p ? 'Item updated' : 'Item added', 'green');
        render();
      }
    },
  },
  field('Item name', h('input', { name: 'name', required: true, value: p?.name })),
  field('Description', h('input', { name: 'description', value: p?.description, placeholder: 'What’s in it, serving size' })),
  field('Price (₱)', h('input', { name: 'price', type: 'number', min: 0, step: '0.01', required: true, value: p ? (p.price / 100).toFixed(2) : '' })),
  h('button.btn.primary.block', { type: 'submit' }, p ? 'Save' : 'Add item'),
  p && h('button.btn.danger.block', {
    type: 'button',
    onclick: async (e) => {
      if (!confirm(`Delete ${p.name} from your menu?`)) return;
      if (await busy(e.target, () => api(`/store/products/${p.id}`, { method: 'DELETE' }))) {
        state.store = await api('/store');
        close();
        render();
      }
    },
  }, 'Delete item'));
  const close = modal(p ? `Edit ${p.name}` : 'New menu item', form);
}

// ---------- store ----------
async function setOpen(btn, open) {
  const r = await busy(btn, () => api('/store', { method: 'PATCH', body: { active: open } }));
  if (r) { state.store = { ...state.store, ...r }; toast(open ? 'Your store is open' : 'Store closed — customers can’t order', open ? 'green' : 'ink'); render(); }
}

// The pickup pin riders navigate to. Owners can fix it with their phone's GPS while standing at the store.
function pinCard() {
  const s = state.store;
  const mapEl = h('div.map', { style: { height: '200px' } });
  const status = h('p.faint', 'Riders navigate to this pin. If it’s off, stand at your store’s entrance and tap the button.');
  let map;
  setTimeout(() => {
    map = createMap(mapEl, { center: [s.lat, s.lng], zoom: 17, locate: false });
    map.setMarker('store', s.lat, s.lng, s.emoji);
  }, 30);
  const setFromGps = async (e) => {
    const btn = e.target;
    btn.disabled = true;
    try {
      const fix = await getPosition({ maxAge: 0 });
      const moved = roadKm(s.lat, s.lng, fix.lat, fix.lng) / 1.3;
      map?.setYou(fix);
      map?.center(fix.lat, fix.lng, 17);
      if (fix.accuracy > 50 && !confirm(`Your GPS is only accurate to about ${formatDistance(fix.accuracy / 1000)} right now. Use it anyway? Going near a door or window usually helps.`)) return;
      if (!confirm(`Move your pickup pin ${formatDistance(moved)} to where you are now?`)) return;
      const r = await api('/store', { method: 'PATCH', body: { lat: fix.lat, lng: fix.lng } });
      state.store = { ...state.store, ...r };
      map?.setMarker('store', r.lat, r.lng, s.emoji);
      status.textContent = `Pin updated (accurate to about ${formatDistance(fix.accuracy / 1000)}). Riders will use the new pin from now on.`;
      toast('Pickup pin updated', 'green');
    } catch (err) {
      toast(err.message, 'red');
    } finally {
      btn.disabled = false;
    }
  };
  return h('div.card.stack',
    h('h4', 'Pickup pin'),
    mapEl,
    status,
    h('button.btn', { onclick: setFromGps }, '📍 Set pin to my current location'));
}

function viewStore() {
  const s = state.store;
  const st = state.stats;
  const prep = h('input', { type: 'number', min: 0, max: 180, value: s.prep_minutes, style: { width: '90px' } });
  return [h('header.topbar', h('h2', s.name)),
    h('div.page',
      h('div.duty', { class: s.active ? 'on' : '' },
        h('div', h('h2', s.active ? 'Open for orders' : 'Closed'),
          h('p', s.active ? 'Customers can see and order from your store' : 'Hidden from customers')),
        h('button.switch-toggle', { class: s.active ? 'on' : '', 'aria-label': s.active ? 'Close store' : 'Open store', onclick: (e) => setOpen(e.target, !s.active) })),
      st && h('div.stack',
        h('div.section-title', 'Today'),
        h('div.kpis',
          h('div.kpi', h('div.v', st.today.orders), h('div.l', 'Orders')),
          h('div.kpi', h('div.v', money(st.today.sales).replace('.00', '')), h('div.l', 'Delivered sales')),
          h('div.kpi', h('div.v', st.today.cancelled), h('div.l', 'Cancelled'))),
        h('p.faint', `Last 7 days: ${money(st.week.sales)} from ${plural(st.week.orders, 'delivered order')}. Sales are item totals; delivery fees go to Hatid and the rider.`),
        st.top_items.length > 0 && h('div.card.stack', h('h4', 'Best sellers today'),
          h('div.list', st.top_items.map((t) => h('div.row.between', h('span', t.name), h('b', `${t.qty} sold`)))))),
      h('div.card.stack',
        h('h4', 'Store details'),
        h('div.row.between', h('span.muted', 'Category'), h('b', s.category)),
        h('div.row.between', h('span.muted', 'Address'), h('span.right', s.address)),
        h('div.row.between', h('span.muted', 'Usual prep time (min)'),
          h('span.row', prep, h('button.btn.small', {
            onclick: async (e) => {
              const r = await busy(e.target, () => api('/store', { method: 'PATCH', body: { prep_minutes: Number(prep.value) } }));
              if (r) { state.store = { ...state.store, ...r }; toast('Prep time saved — used for customer arrival estimates'); }
            },
          }, 'Save'))),
        h('p.faint', 'To change your business name or address, contact the Hatid team.')),
      pinCard(),
      h('div.card.person', h('div.avatar', state.me.name.split(' ').map((x) => x[0]).slice(0, 2).join('')),
        h('div.grow', h('b', state.me.name), h('p.faint', state.me.email), h('p.faint', state.me.phone))),
      h('button.btn.danger.block', { onclick: logout }, 'Sign out'))];
}

start();
