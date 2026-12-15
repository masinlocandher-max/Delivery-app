import {
  createSession, createApi, connectEvents, h, mount, money, badge, toast, busy, field, modal,
  STATUS, STEPS, isActive, time, dateTime, ago, authScreen, cap,
} from './core.js';
import { createMap } from './map.js';

const session = createSession('customer');
const api = createApi(session, () => logout());
const root = document.getElementById('app');

const state = {
  me: null,
  view: 'home',       // home | store | checkout | track | orders | account
  tab: 'home',
  merchants: [],
  category: 'All',
  store: null,        // merchant with products
  orderId: null,
  orders: new Map(),
  cart: loadCart(),   // { merchant_id, merchant_name, items: { [productId]: { id, name, price, qty } } }
  location: loadLocation(),
};
let stopEvents = null;
let trackMap = null;

// ---------- persistence ----------
function loadCart() {
  try { return JSON.parse(localStorage.getItem('hatid.cart')) || null; } catch { return null; }
}
function saveCart() {
  if (state.cart && Object.keys(state.cart.items).length) localStorage.setItem('hatid.cart', JSON.stringify(state.cart));
  else { state.cart = null; localStorage.removeItem('hatid.cart'); }
}
function loadLocation() {
  try { return JSON.parse(localStorage.getItem('hatid.location')) || null; } catch { return null; }
}
const cartCount = () => state.cart ? Object.values(state.cart.items).reduce((s, i) => s + i.qty, 0) : 0;
const cartTotal = () => state.cart ? Object.values(state.cart.items).reduce((s, i) => s + i.qty * i.price, 0) : 0;
const initials = (name = '') => name.split(' ').map((p) => p[0]).slice(0, 2).join('').toUpperCase();

// ---------- boot ----------
async function start() {
  if (!session.token) return showAuth();
  try {
    state.me = await api('/me');
    if (state.me.role !== 'customer') throw new Error('wrong role');
  } catch {
    session.clear();
    return showAuth();
  }
  stopEvents = connectEvents(session, {
    order: (o) => onOrderUpdate(o),
    rider_location: (p) => onRiderLocation(p),
  });
  const [merchants, orders] = await Promise.all([api('/merchants'), api('/orders')]);
  state.merchants = merchants;
  for (const o of orders) state.orders.set(o.id, o);
  const active = orders.find((o) => isActive(o.status));
  if (active) go('track', { orderId: active.id });
  else go('home');
}

function showAuth() {
  mount(root, authScreen({
    app: 'customer', api, session, onReady: start,
    title: 'Hungry? Need something?',
    tagline: 'Sign in to order from stores near you and track every step to your door.',
    demo: { email: 'customer@hatid.app', password: 'password123' },
  }));
}

function logout() {
  stopEvents?.();
  session.clear();
  state.orders.clear();
  showAuth();
}

function go(view, params = {}) {
  Object.assign(state, params, { view });
  if (['home', 'orders', 'account'].includes(view)) state.tab = view;
  trackMap = null;
  render();
  window.scrollTo(0, 0);
}

// ---------- live updates ----------
function onOrderUpdate(o) {
  const prev = state.orders.get(o.id);
  state.orders.set(o.id, o);
  if (prev && prev.status !== o.status) {
    const msg = {
      accepted: `${o.rider_name} accepted your order`,
      picked_up: `${o.rider_name} picked up your order`,
      in_transit: 'Your order is on the way!',
      delivered: 'Delivered. Enjoy! 🎉',
      cancelled: 'Your order was cancelled',
    }[o.status];
    if (msg) toast(msg, o.status === 'cancelled' ? 'red' : 'green');
  }
  if (state.view === 'track' && state.orderId === o.id) updateTrack();
  else if (state.view === 'orders') render();
  else renderTabbar();
}

function onRiderLocation(p) {
  const o = state.orders.get(p.order_id);
  if (!o) return;
  o.rider_lat = p.lat;
  o.rider_lng = p.lng;
  if (state.view === 'track' && state.orderId === o.id) updateTrack({ locationOnly: true });
}

// ---------- layout ----------
function shell(...content) {
  return h('div.phone', ...content, tabbar());
}

function tabbar() {
  const activeCount = [...state.orders.values()].filter((o) => isActive(o.status)).length;
  const tab = (id, ico, label, pip) => h('button', {
    class: state.tab === id ? 'active' : '',
    onclick: () => go(id),
  }, h('span.ico', ico), label, pip && h('span.pip'));
  return h('nav.tabbar', { id: 'tabbar' },
    tab('home', '🏠', 'Home'),
    tab('orders', '🧾', 'Orders', activeCount > 0),
    tab('account', '👤', 'Account'));
}
function renderTabbar() {
  document.getElementById('tabbar')?.replaceWith(tabbar());
}

function cartBar() {
  if (!cartCount() || ['checkout', 'track'].includes(state.view)) return null;
  return h('div.cart-bar',
    h('button.btn.primary', { onclick: () => go('checkout') },
      h('span', `${cartCount()} item${cartCount() > 1 ? 's' : ''} · ${state.cart.merchant_name}`),
      h('span', `View cart · ${money(cartTotal())}`)));
}

function render() {
  const views = { home: viewHome, store: viewStore, checkout: viewCheckout, track: viewTrack, orders: viewOrders, account: viewAccount };
  mount(root, shell(views[state.view](), cartBar()));
  if (state.view === 'track') initTrackMap();
}

// ---------- home ----------
function viewHome() {
  const cats = ['All', ...new Set(state.merchants.map((m) => m.category))];
  const list = state.merchants.filter((m) => state.category === 'All' || m.category === state.category);
  const active = [...state.orders.values()].find((o) => isActive(o.status));
  return [
    h('header.topbar',
      h('a.brand', { href: '/' }, h('span.brand-mark', 'h'), 'hatid'),
      h('span.faint', `Hi, ${state.me.name.split(' ')[0]}`)),
    h('div.page',
      active && h('button.card.row', { style: { cursor: 'pointer', textAlign: 'left', width: '100%' }, onclick: () => go('track', { orderId: active.id }) },
        h('span.dot.live'), h('div.grow', h('b', STATUS[active.status].label), h('div.faint', `${active.merchant_name} · ${active.code}`)), h('span', '→')),
      h('section.hero',
        h('h1', 'What do you need today?'),
        h('p', 'Food, groceries, medicine — from stores near you, tracked live to your door.')),
      h('div.chips', cats.map((c) => h('button.chip', { class: c === state.category ? 'active' : '', onclick: () => { state.category = c; render(); } }, c))),
      h('div.section-title', `${list.length} store${list.length === 1 ? '' : 's'} open now`),
      h('div.stack', list.map((m) => h('button.store', { onclick: () => openStore(m.id) },
        h('div.store-icon', m.emoji),
        h('div.grow',
          h('h3', m.name),
          h('p.faint', `${m.category} · ${m.address}`),
          h('p.faint', `Ready in ~${m.prep_minutes} min`)),
        h('span.faint', '→')))),
      !list.length && h('div.empty', h('div.big', '🏪'), 'No stores in this category yet.')),
  ];
}

async function openStore(id) {
  const m = await busy(null, () => api(`/merchants/${id}`));
  if (m) go('store', { store: m });
}

// ---------- store ----------
function setQty(product, qty) {
  const m = state.store;
  if (state.cart && state.cart.merchant_id !== m.id) {
    if (!confirm(`Your cart has items from ${state.cart.merchant_name}. Start a new cart from ${m.name}?`)) return;
    state.cart = null;
  }
  state.cart ||= { merchant_id: m.id, merchant_name: m.name, items: {} };
  if (qty <= 0) delete state.cart.items[product.id];
  else state.cart.items[product.id] = { id: product.id, name: product.name, price: product.price, qty };
  saveCart();
  render();
}

function viewStore() {
  const m = state.store;
  const inCart = (id) => (state.cart?.merchant_id === m.id && state.cart.items[id]?.qty) || 0;
  return [
    h('header.topbar', h('button.back-btn', { onclick: () => go('home') }, '← Stores')),
    h('div.page',
      h('div.store-head',
        h('div.store-icon', m.emoji),
        h('div', h('h1', m.name), h('p.muted', `${m.category} · ${m.address}`), h('p.faint', `Prepared in about ${m.prep_minutes} min`))),
      h('div.card', h('div.list', m.products.map((p) => {
        const q = inCart(p.id);
        return h('div.product',
          h('div.grow', h('h4', p.name), p.description && h('p.faint', p.description), h('p.price', money(p.price))),
          q
            ? h('div.qty', h('button', { onclick: () => setQty(p, q - 1), 'aria-label': 'Remove one' }, '−'), h('span', q),
              h('button', { onclick: () => setQty(p, q + 1), 'aria-label': 'Add one' }, '+'))
            : h('button.btn.small', { onclick: () => setQty(p, 1) }, 'Add'));
      }))),
      !m.products.length && h('div.empty', 'This store has no items available right now.')),
  ];
}

// ---------- checkout ----------
function viewCheckout() {
  if (!state.cart) return [h('header.topbar', h('button.back-btn', { onclick: () => go('home') }, '← Back')),
    h('div.page', h('div.empty', h('div.big', '🛒'), 'Your cart is empty.'))];

  const loc = state.location || { lat: 14.5580, lng: 121.0210, address: '' };
  let quote = null;
  const mapEl = h('div.map');
  const quoteEl = h('div.stack');
  const addressInput = h('input', { name: 'address', required: true, minlength: 5, placeholder: 'House no., street, building, landmark', value: loc.address || '' });
  const notesInput = h('textarea', { name: 'notes', placeholder: 'e.g. Leave at the guard house, call when outside' });
  const placeBtn = h('button.btn.primary.block.big', { type: 'submit' }, 'Place order');

  const renderQuote = (error) => {
    const sub = cartTotal();
    mount(quoteEl,
      h('div.summary-line', h('span', 'Subtotal'), h('span.num', money(sub))),
      h('div.summary-line', h('span', quote ? `Delivery fee · ${quote.distance_km} km` : 'Delivery fee'), h('span.num', quote ? money(quote.delivery_fee) : '—')),
      h('div.divider'),
      h('div.summary-line.total', h('span', 'Total'), h('span.num', money(sub + (quote?.delivery_fee || 0)))),
      quote && h('p.faint', `Estimated arrival in about ${quote.eta_minutes} minutes`),
      error && h('p', { style: { color: 'var(--red)', fontSize: '14px' } }, error));
    placeBtn.disabled = !quote || !quote.serviceable;
  };
  const refreshQuote = async () => {
    try {
      quote = await api('/quote', { method: 'POST', body: { merchant_id: state.cart.merchant_id, lat: loc.lat, lng: loc.lng } });
      renderQuote(quote.serviceable ? null : `This pin is ${quote.distance_km} km from the store — outside our delivery area.`);
    } catch (e) { renderQuote(e.message); }
  };
  const setLoc = (lat, lng) => {
    loc.lat = lat; loc.lng = lng;
    map.setMarker('home', lat, lng, '🏠', 'home');
    refreshQuote();
  };
  let map;
  setTimeout(() => {
    map = createMap(mapEl, { center: [loc.lat, loc.lng], zoom: 15, onClick: setLoc });
    const store = state.merchants.find((x) => x.id === state.cart.merchant_id);
    if (store) map.setMarker('store', store.lat, store.lng, store.emoji);
    map.setMarker('home', loc.lat, loc.lng, '🏠', 'home');
    map.fit(50);
  });
  refreshQuote();

  const useGps = (e) => {
    if (!navigator.geolocation) return toast('Location is not available on this device', 'red');
    e.target.disabled = true;
    navigator.geolocation.getCurrentPosition(
      (pos) => { e.target.disabled = false; setLoc(pos.coords.latitude, pos.coords.longitude); map?.map?.setView([loc.lat, loc.lng], 16); },
      () => { e.target.disabled = false; toast('Could not get your location. Tap the map instead.', 'red'); },
      { enableHighAccuracy: true, timeout: 8000 });
  };

  const items = Object.values(state.cart.items);
  const form = h('form.page', {
    onsubmit: async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      await busy(placeBtn, async () => {
        const order = await api('/orders', {
          method: 'POST',
          body: {
            merchant_id: state.cart.merchant_id,
            items: items.map((i) => ({ product_id: i.id, qty: i.qty })),
            lat: loc.lat, lng: loc.lng,
            address: fd.get('address'),
            notes: fd.get('notes'),
            payment_method: fd.get('payment'),
          },
        });
        localStorage.setItem('hatid.location', JSON.stringify({ lat: loc.lat, lng: loc.lng, address: fd.get('address') }));
        state.location = { lat: loc.lat, lng: loc.lng, address: fd.get('address') };
        state.cart = null;
        saveCart();
        state.orders.set(order.id, order);
        toast('Order placed! Finding you a rider…', 'green');
        go('track', { orderId: order.id });
      });
    },
  },
  h('h1', 'Checkout'),
  h('div.card.stack',
    h('div.row.between', h('h3', state.cart.merchant_name), h('button.link', { type: 'button', onclick: () => openStore(state.cart.merchant_id) }, 'Edit')),
    h('div.list', items.map((i) => h('div.row.between', h('span', `${i.qty} × ${i.name}`), h('span.num', money(i.qty * i.price)))))),
  h('div.stack',
    h('div.row.between', h('h3', 'Deliver to'), h('button.link', { type: 'button', onclick: useGps }, '📍 Use my location')),
    mapEl,
    h('p.faint', 'Tap the map to move your pin to the exact drop-off point.'),
    field('Address details', addressInput),
    field('Note for rider (optional)', notesInput)),
  h('div.stack',
    h('h3', 'Payment'),
    h('label.choice', h('input', { type: 'radio', name: 'payment', value: 'cod', checked: true }), h('div.grow', h('b', 'Cash on delivery'), h('div.faint', 'Pay the rider when your order arrives'))),
    h('label.choice', h('input', { type: 'radio', name: 'payment', value: 'ewallet' }), h('div.grow', h('b', 'E-wallet'), h('div.faint', 'Marked as prepaid. Connect a payment provider before going live.')))),
  h('div.card', quoteEl),
  placeBtn);

  return [h('header.topbar', h('button.back-btn', { type: 'button', onclick: () => openStore(state.cart.merchant_id) }, '← Back to menu')), form];
}

// ---------- tracking ----------
function viewTrack() {
  return [
    h('header.topbar', h('button.back-btn', { onclick: () => go('orders') }, '← Orders'), h('span.faint', { id: 'track-code' })),
    h('div.page', h('div.map.tall', { id: 'track-map' }), h('div.stack', { id: 'track-info' })),
  ];
}

function initTrackMap() {
  const o = state.orders.get(state.orderId);
  if (!o) return;
  trackMap = createMap(document.getElementById('track-map'), { center: [o.lat, o.lng] });
  updateTrack();
}

function etaText(o) {
  if (o.status === 'in_transit' && o.rider_lat != null) {
    const km = haversine(o.rider_lat, o.rider_lng, o.lat, o.lng) * 1.3;
    const mins = Math.max(1, Math.ceil(km * 4));
    return `${mins} min`;
  }
  return null;
}
function haversine(a, b, c, d) {
  const r = (x) => (x * Math.PI) / 180;
  const s = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(s));
}

function updateTrack({ locationOnly = false } = {}) {
  const o = state.orders.get(state.orderId);
  const info = document.getElementById('track-info');
  if (!o || !info) return;

  if (trackMap) {
    trackMap.setMarker('store', o.merchant_lat, o.merchant_lng, o.merchant_emoji);
    trackMap.setMarker('home', o.lat, o.lng, '🏠', 'home');
    if (o.rider_id && isActive(o.status) && o.rider_lat != null) trackMap.setMarker('rider', o.rider_lat, o.rider_lng, '🛵', 'rider');
    else trackMap.removeMarker('rider');
    const riderPt = o.rider_lat != null && isActive(o.status) ? [o.rider_lat, o.rider_lng] : null;
    const target = ['placed', 'accepted'].includes(o.status) ? [o.merchant_lat, o.merchant_lng] : [o.lat, o.lng];
    trackMap.setRoute(riderPt ? [riderPt, target] : [[o.merchant_lat, o.merchant_lng], [o.lat, o.lng]]);
    if (!locationOnly) trackMap.fit(50);
  }
  if (locationOnly) {
    const eta = etaText(o);
    const el = document.getElementById('eta');
    if (el && eta) el.textContent = eta;
    return;
  }

  document.getElementById('track-code').textContent = o.code;
  const stepIdx = STEPS.indexOf(o.status);
  const eta = etaText(o);
  mount(info,
    h('div.track-head',
      h('div.row', isActive(o.status) && h('span.dot.live'), h('span.faint', isActive(o.status) ? 'Live' : dateTime(o.created_at))),
      h('h1', STATUS[o.status].label),
      o.status === 'in_transit' && eta && h('div', h('span.faint', 'Arriving in about '), h('span.eta', { id: 'eta' }, eta)),
      o.status === 'cancelled' && o.cancel_reason && h('p.muted', o.cancel_reason),
      o.merchant_owner_id && ['placed', 'accepted'].includes(o.status) && h('p.muted',
        { new: `Waiting for ${o.merchant_name} to confirm`, preparing: `${o.merchant_name} is preparing your order`, ready: 'Your order is packed and ready for pickup' }[o.store_status])),
    o.status !== 'cancelled' && h('div.progress', STEPS.slice(1).map((s, i) =>
      h('span', { class: i + 1 <= stepIdx ? 'done' : i === stepIdx ? 'now' : '', title: STATUS[s].short }))),

    o.status === 'placed' && h('div.card.row', h('div.avatar', '🔎'), h('div.grow', h('b', 'Looking for a nearby rider'), h('p.faint', 'This usually takes a minute or two.'))),
    o.rider_id && h('div.card.person',
      h('div.avatar.green', initials(o.rider_name)),
      h('div.grow', h('b', o.rider_name), h('p.faint', [cap(o.rider_vehicle), o.rider_plate].filter(Boolean).join(' · '))),
      isActive(o.status) && o.rider_phone && h('a.btn.small', { href: `tel:${o.rider_phone}` }, '📞 Call')),

    o.status === 'delivered' && rateCard(o),

    h('div.card.stack',
      h('div.row.between', h('h3', `${o.merchant_emoji} ${o.merchant_name}`), badge(o.status)),
      h('div.list', o.items.map((i) => h('div.row.between', h('span', `${i.qty} × ${i.name}`), h('span.num', money(i.qty * i.price))))),
      h('div.summary-line', h('span', 'Subtotal'), h('span.num', money(o.subtotal))),
      h('div.summary-line', h('span', `Delivery · ${o.distance_km} km`), h('span.num', money(o.delivery_fee))),
      h('div.summary-line.total', h('span', o.payment_method === 'cod' ? 'Cash to pay rider' : 'Paid via e-wallet'), h('span.num', money(o.total))),
      h('div.divider'),
      h('p.faint', `📍 ${o.address}`),
      o.notes && h('p.faint', `📝 ${o.notes}`)),

    h('div.stack', h('h3', 'Timeline'),
      h('div.timeline', [...o.events].reverse().map((e) => h('div.ev', { class: e.status === 'cancelled' ? 'cancel' : '' },
        h('i'), h('div', e.note), h('span.faint', time(e.created_at)))))),

    o.status === 'placed' && h('button.btn.danger.block', {
      onclick: async (e) => {
        if (!confirm('Cancel this order?')) return;
        const updated = await busy(e.target, () => api(`/orders/${o.id}/cancel`, { method: 'POST', body: {} }));
        if (updated) { state.orders.set(updated.id, updated); updateTrack(); }
      },
    }, 'Cancel order'),
    o.status === 'delivered' && h('button.btn.block', { onclick: () => reorder(o) }, 'Order again'));
}

function rateCard(o) {
  if (o.rating) {
    return h('div.card.row', h('div.grow', h('b', 'Thanks for your feedback'), o.rating_comment && h('p.faint', `“${o.rating_comment}”`)),
      h('span', '★'.repeat(o.rating)));
  }
  let rating = 0;
  const stars = h('div.stars');
  const drawStars = () => mount(stars, [1, 2, 3, 4, 5].map((n) =>
    h('button', { class: n <= rating ? 'on' : '', 'aria-label': `${n} star`, onclick: () => { rating = n; drawStars(); } }, '★')));
  drawStars();
  const comment = h('input', { placeholder: 'Anything to share? (optional)' });
  return h('div.card.stack',
    h('h3', `How was ${o.rider_name?.split(' ')[0] || 'your rider'}?`),
    stars, comment,
    h('button.btn.primary', {
      onclick: async (e) => {
        if (!rating) return toast('Tap a star to rate');
        const updated = await busy(e.target, () => api(`/orders/${o.id}/rate`, { method: 'POST', body: { rating, comment: comment.value } }));
        if (updated) { state.orders.set(updated.id, updated); toast('Salamat! Thanks for rating.', 'green'); updateTrack(); }
      },
    }, 'Submit rating'));
}

async function reorder(o) {
  const m = await busy(null, () => api(`/merchants/${o.merchant_id}`));
  if (!m) return;
  const items = {};
  for (const i of o.items) {
    const p = m.products.find((x) => x.id === i.product_id);
    if (p) items[p.id] = { id: p.id, name: p.name, price: p.price, qty: i.qty };
  }
  if (!Object.keys(items).length) return toast('Those items are no longer available', 'red');
  state.cart = { merchant_id: m.id, merchant_name: m.name, items };
  saveCart();
  go('checkout');
}

// ---------- orders ----------
function viewOrders() {
  const all = [...state.orders.values()].sort((a, b) => b.id - a.id);
  const active = all.filter((o) => isActive(o.status));
  const past = all.filter((o) => !isActive(o.status));
  const card = (o) => h('button.store', { onclick: () => go('track', { orderId: o.id }) },
    h('div.store-icon', o.merchant_emoji),
    h('div.grow',
      h('div.row.between', h('h4', o.merchant_name), badge(o.status)),
      h('p.faint', `${o.code} · ${o.items.reduce((s, i) => s + i.qty, 0)} items · ${money(o.total)}`),
      h('p.faint', ago(o.created_at))));
  return [
    h('header.topbar', h('h2', 'Your orders')),
    h('div.page',
      active.length > 0 && h('div.section-title', 'In progress'),
      active.map(card),
      past.length > 0 && h('div.section-title', 'Past orders'),
      past.map(card),
      !all.length && h('div.empty', h('div.big', '🧾'), 'No orders yet.', h('br'), h('button.link', { onclick: () => go('home') }, 'Browse stores'))),
  ];
}

// ---------- account ----------
function viewAccount() {
  const me = state.me;
  const delivered = [...state.orders.values()].filter((o) => o.status === 'delivered');
  return [
    h('header.topbar', h('h2', 'Account')),
    h('div.page',
      h('div.card.person', h('div.avatar', initials(me.name)), h('div.grow', h('h3', me.name), h('p.faint', me.email), h('p.faint', me.phone))),
      h('div.kpis',
        h('div.kpi', h('div.v', delivered.length), h('div.l', 'Delivered')),
        h('div.kpi', h('div.v', money(delivered.reduce((s, o) => s + o.total, 0)).replace('.00', '')), h('div.l', 'Spent')),
        h('div.kpi', h('div.v', state.location ? '📍' : '—'), h('div.l', 'Saved address'))),
      state.location && h('div.card', h('p.faint', 'Default drop-off'), h('p', state.location.address)),
      h('button.btn.block', { onclick: () => modal('Help & support', h('p.muted', 'For order problems, open the order and call your rider, or reach our support team. Support contact details go here before launch.')) }, 'Help & support'),
      h('button.btn.danger.block', { onclick: logout }, 'Sign out')),
  ];
}

start();
