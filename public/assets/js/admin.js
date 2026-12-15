import { serviceBrand, poweredBy, createSession, createApi, connectEvents, h, mount, money, badge, toast, busy, field, modal, formData,
  isActive, time, ago, dateTime, authScreen, cap, plural, parseDate,
  setNotice,
} from './core.js';
import { createMap } from './map.js';
import { distanceKm, formatDistance } from './geo.js';

// Where each rider step should physically happen.
const STEP_PLACE = { accepted: null, picked_up: 'store', in_transit: null, delivered: 'drop-off' };

// Compare a GPS-stamped event with where it should have happened.
function geoCheck(o, e) {
  if (e.lat == null) return null;
  const place = STEP_PLACE[e.status];
  if (!place) return { far: false, text: `📍 GPS recorded (±${Math.round(e.accuracy ?? 0)} m)` };
  const [lat, lng] = place === 'store' ? [o.merchant_lat, o.merchant_lng] : [o.lat, o.lng];
  const km = distanceKm(e.lat, e.lng, lat, lng);
  const far = km * 1000 > 300 + (e.accuracy || 0);
  return { far, text: `${far ? '⚠️' : '✓'} ${formatDistance(km)} from ${place} (GPS ±${Math.round(e.accuracy ?? 0)} m)` };
}
const hasGpsWarning = (o) => o.events.some((e) => geoCheck(o, e)?.far);
const noDeliveryGps = (o) => o.status === 'delivered' && !o.events.some((e) => e.status === 'delivered' && e.lat != null);

function freshness(u) {
  if (!u.last_seen) return { stale: true, text: 'Never shared' };
  const sec = (Date.now() - parseDate(u.last_seen).getTime()) / 1000;
  const stale = u.online && sec > 120;
  return { stale, text: `${ago(u.last_seen)}${u.accuracy != null ? ` · ±${Math.round(u.accuracy)} m` : ''}` };
}

const session = createSession('admin');
const api = createApi(session, () => logout());
const root = document.getElementById('app');

const state = {
  me: null,
  section: 'dashboard',
  filter: { status: 'active', q: '' },
  storeId: null,
};
let stopEvents = null;
let liveMap = null;
let refreshTimer = null;

const SECTIONS = [
  ['dashboard', '📊', 'Dashboard'],
  ['orders', '🧾', 'Orders'],
  ['special','📦','Special requests'],
  ['riders', '🛵', 'Riders'],
  ['businesses', '🏪', 'Businesses'],
  ['customers', '👥', 'Customers'],
  ['stores', '🍽️', 'Stores & menus'],
  ['settings', '⚙️', 'Pricing'],
];
const STATUS_FILTERS = {
  active: 'placed,accepted,picked_up,in_transit',
  placed: 'placed',
  delivered: 'delivered',
  cancelled: 'cancelled',
  all: '',
};

async function start() {
  if (!session.token) return showAuth();
  try {
    state.me = await api('/me');
    if (state.me.role !== 'admin') throw new Error('wrong role');
    if (state.me.status === 'suspended') throw Object.assign(new Error('This account is suspended. Please contact Hatid support.'), { show: true });
  } catch (e) {
    if (e.show) setNotice(e.message);
    stopEvents?.();
    session.clear();
    return showAuth();
  }
  stopEvents?.();
  stopEvents = connectEvents(session, {
    order: (o) => {
      if (o.status === 'placed' && o.events.length === 1) toast(`New order ${o.code} from ${o.customer_name}`, 'green');
      scheduleRefresh();
    },
    special_request:()=>{toast('New special request');scheduleRefresh();},
    riders: () => scheduleRefresh(),
    users: (u) => { toast(u.role === 'merchant' ? 'New business application received' : 'New rider application received'); scheduleRefresh(); },
    rider_location: (p) => liveMap?.setMarker(`r${p.rider_id}`, p.lat, p.lng, '🛵', 'rider'),
  });
  render();
}

function showAuth() {
  mount(root, authScreen({
    app: 'admin', api, session, onReady: start, allowRegister: false,
    title: 'Operations console',
    tagline: 'Dispatch, riders, stores and pricing — all in one place.',
  }));
}
function logout() { stopEvents?.(); session.clear(); showAuth(); }

// Live events can arrive in bursts; refresh the visible section at most every 800ms.
function scheduleRefresh() {
  if (document.querySelector('.modal-back')) return; // don't yank data from under an open form
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    if (['dashboard', 'orders', 'riders', 'businesses', 'customers','special'].includes(state.section)) render();
  }, 800);
}

function go(section) {
  state.section = section;
  render();
}

async function render() {
  const main = h('main.main', h('div.empty', 'Loading…'));
  const stats = await api('/admin/stats').catch(() => null);
  mount(root, h('div.admin', sidebar(stats), main));
  liveMap = null;
  try {
    const views = { dashboard: viewDashboard, orders: viewOrders,special:viewSpecialRequests, riders: viewRiders, businesses: viewBusinesses, customers: viewCustomers, stores: viewStores, settings: viewSettings };
    mount(main, await views[state.section](stats));
    if (state.section === 'dashboard') initLiveMap();
  } catch (e) {
    mount(main, h('div.empty', e.message));
  }
}

function sidebar(stats) {
  const counts = { orders: stats?.waiting_for_rider, riders: stats?.riders_pending, businesses: stats?.merchants_pending };
  return h('aside.side',
    serviceBrand("ops"),
    SECTIONS.map(([id, ico, label]) => h('button.nav', { class: state.section === id ? 'active' : '', onclick: () => go(id) },
      h('span', ico), label, counts[id] ? h('span.count', counts[id]) : null)),
    h('div.foot', h('div', state.me.name), h('button.link', { style: { color: '#c9ccd3' }, onclick: logout }, 'Sign out')));
}

const head = (title, sub, ...actions) => h('div.main-head', h('div', h('h1', title), sub && h('p.muted', sub)), h('div.row', ...actions));

// ---------- dashboard ----------
async function viewDashboard(stats) {
  const [active, riders] = await Promise.all([
    api(`/orders?status=${STATUS_FILTERS.active}`),
    api('/admin/users?role=rider'),
  ]);
  const online = riders.filter((r) => r.online && r.status === 'active');
  const maxDay = Math.max(1, ...stats.daily.map((d) => d.orders));
  dashboardData = { active, online };
  return [
    head('Dashboard', `Live view · ${new Date().toLocaleDateString('en-PH', { weekday: 'long', month: 'long', day: 'numeric' })}`),
    h('div.tiles',
      tile('Orders today', stats.orders_today),
      tile('Delivered GMV today', money(stats.gmv_today), `Platform fees: ${money(stats.fees_today)}`),
      tile('Active orders', stats.active_orders, `${stats.waiting_for_rider} waiting for a rider`, stats.waiting_for_rider > 0),
      tile('Riders online', stats.riders_online, stats.riders_pending ? `${stats.riders_pending} pending approval` : 'All applications reviewed', stats.riders_pending > 0),
      tile('Avg. rating', stats.avg_rating ? `${stats.avg_rating}★` : '—', plural(stats.customers, 'customer'))),
    h('div.grid-2',
      h('div.card.stack', h('div.row.between', h('h3', 'Live map'), h('span.row.faint', h('span.dot.live'), `${active.length} active · ${plural(online.length, 'rider')} online`)),
        h('div.map.tall', { id: 'live-map' })),
      h('div.card.stack',
        h('div.row.between', h('h3', 'Needs attention'), h('button.link', { onclick: () => go('orders') }, 'All orders →')),
        active.length ? h('div.list', active.slice(0, 8).map((o) => h('div.row', { style: { cursor: 'pointer' }, onclick: () => openOrder(o.id) },
          h('div.grow', h('b', o.code), h('div.faint', `${o.merchant_name} → ${o.customer_name}`)),
          h('div.right', badge(o.status), h('div.faint', ago(o.created_at))))))
          : h('div.empty', h('div.big', '✅'), 'No active orders.'))),
    h('div.card.stack',
      h('h3', 'Orders, last 7 days'),
      stats.daily.length ? h('div.bars', stats.daily.map((d) => h('div.bar',
        h('b', d.orders),
        h('i', { style: { height: `${(d.orders / maxDay) * 100}%` }, title: `${d.orders} orders · ${money(d.gmv)} delivered` }),
        h('span', new Date(d.day + 'T00:00:00').toLocaleDateString('en-PH', { weekday: 'short' })))))
        : h('p.faint', 'No orders yet this week.')),
  ];
}
let dashboardData = null;

function tile(label, value, sub, alert) {
  return h('div.tile', { class: alert ? 'alert' : '' }, h('span.l', label), h('span.v', value), sub && h('span.s', sub));
}

function initLiveMap() {
  const el = document.getElementById('live-map');
  if (!el || !dashboardData) return;
  liveMap = createMap(el, { zoom: 13 });
  for (const r of dashboardData.online) liveMap.setMarker(`r${r.id}`, r.lat, r.lng, '🛵', 'rider');
  for (const o of dashboardData.active) {
    liveMap.setMarker(`m${o.merchant_id}`, o.merchant_lat, o.merchant_lng, o.merchant_emoji);
    liveMap.setMarker(`o${o.id}`, o.lat, o.lng, '🏠', 'home');
  }
  liveMap.fit(40);
}

// ---------- orders ----------
async function viewOrders() {
  const params = new URLSearchParams();
  if (STATUS_FILTERS[state.filter.status]) params.set('status', STATUS_FILTERS[state.filter.status]);
  if (state.filter.q) params.set('q', state.filter.q);
  const orders = await api(`/orders?${params}`);
  const search = h('input', { type: 'search', placeholder: 'Search code, customer, store', value: state.filter.q });
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { state.filter.q = search.value.trim(); render(); } });
  return [
    head('Orders', 'Click an order to view details, assign a rider or cancel.'),
    h('div.toolbar',
      h('div.chips', Object.keys(STATUS_FILTERS).map((k) => h('button.chip', {
        class: state.filter.status === k ? 'active' : '',
        onclick: () => { state.filter.status = k; render(); },
      }, k === 'placed' ? 'Waiting for rider' : k[0].toUpperCase() + k.slice(1)))),
      search),
    h('div.table-wrap', h('table',
      h('thead', h('tr', ['Order', 'Placed', 'Store', 'Customer', 'Rider', 'Total', 'Status'].map((t) => h('th', t)))),
      h('tbody', orders.map((o) => h('tr.clickable', { onclick: () => openOrder(o.id) },
        h('td', h('b', o.code)),
        h('td', h('div', time(o.created_at)), h('div.faint', ago(o.created_at))),
        h('td', `${o.merchant_emoji} ${o.merchant_name}`),
        h('td', o.customer_name),
        h('td', o.rider_name || h('span.faint', 'Unassigned')),
        h('td.num', money(o.total), h('div.faint', o.payment_method === 'cod' ? 'COD' : 'E-wallet')),
        h('td', badge(o.status), (hasGpsWarning(o) || noDeliveryGps(o)) && h('div.geo-flag.far', { title: 'Check the GPS stamps on this order' }, '⚠️ GPS check'))))))),
    !orders.length && h('div.empty', 'No orders match this filter.'),
  ];
}

async function openOrder(id) {
  const [o, riders] = await Promise.all([api(`/orders/${id}`), api('/admin/users?role=rider')]);
  const available = riders.filter((r) => r.status === 'active' && (!r.active_jobs || r.id === o.rider_id));
  const riderSelect = h('select', h('option', { value: '' }, 'Choose a rider…'),
    available.map((r) => h('option', { value: r.id, selected: r.id === o.rider_id },
      `${r.name} · ${cap(r.vehicle)}${r.online ? ' · online' : ' · offline'}${r.rating ? ` · ${r.rating}★` : ''}`)));
  let close;
  const body = h('div.stack',
    h('div.row.between', h('div', h('h2', `${o.merchant_emoji} ${o.merchant_name}`), h('p.faint', dateTime(o.created_at))), badge(o.status)),
    h('div.form-grid',
      h('div', h('div.faint', 'Customer'), h('b', o.customer_name), h('div', o.customer_phone)),
      h('div', h('div.faint', 'Rider'), h('b', o.rider_name || '—'), h('div', o.rider_phone || '')),
      o.merchant_owner_id && isActive(o.status) && h('div.full', h('div.faint', 'Store'),
        h('span.badge', { class: o.store_status === 'ready' ? 'tone-green' : 'tone-amber' },
          { new: 'Not yet accepted by store', preparing: 'Preparing', ready: 'Ready for pickup' }[o.store_status])),
      h('div.full', h('div.faint', 'Drop-off'), h('div', o.address), o.notes && h('div.faint', `Note: ${o.notes}`))),
    h('div.card.flat.stack',
      o.items.map((i) => h('div.row.between', h('span', `${i.qty} × ${i.name}`), h('span.num', money(i.price * i.qty)))),
      h('div.divider'),
      h('div.summary-line', h('span', 'Subtotal'), h('span.num', money(o.subtotal))),
      h('div.summary-line', h('span', `Delivery fee (${o.distance_km} km)`), h('span.num', money(o.delivery_fee))),
      h('div.summary-line', h('span', 'Rider payout'), h('span.num', money(o.rider_earning))),
      h('div.summary-line.total', h('span', `Total · ${o.payment_method === 'cod' ? 'Cash on delivery' : 'E-wallet'}`), h('span.num', money(o.total)))),
    o.rating && h('p', `${'★'.repeat(o.rating)} ${o.rating_comment ? `“${o.rating_comment}”` : ''}`),
    ['placed', 'accepted'].includes(o.status) && h('div.stack',
      h('h4', o.rider_id ? 'Reassign rider' : 'Assign a rider'),
      h('div.row', riderSelect, h('button.btn.primary', {
        onclick: async (e) => {
          if (!riderSelect.value) return toast('Pick a rider first');
          const r = await busy(e.target, () => api(`/admin/orders/${o.id}/assign`, { method: 'POST', body: { rider_id: Number(riderSelect.value) } }));
          if (r) { toast(`Assigned to ${r.rider_name}`, 'green'); close(); render(); }
        },
      }, 'Assign'))),
    h('div.stack', h('h4', 'Timeline'),
      noDeliveryGps(o) && h('div.notice.warn', '⚠️ No GPS was recorded when this order was marked delivered.'),
      h('div.timeline', o.events.map((e) => {
        const g = geoCheck(o, e);
        return h('div.ev', { class: e.status === 'cancelled' ? 'cancel' : '' },
          h('i'),
          h('div', e.note, g && h('div.geo-flag', { class: g.far ? 'far' : 'ok' },
            e.lat != null ? h('a', { href: `https://www.google.com/maps?q=${e.lat},${e.lng}`, target: '_blank', rel: 'noopener', style: { color: 'inherit' } }, g.text) : g.text)),
          h('span.faint', time(e.created_at)));
      }))),
    isActive(o.status) && h('button.btn.danger', {
      onclick: async (e) => {
        const reason = prompt('Reason for cancelling (shown to the customer):', 'Store unable to fulfil order');
        if (reason === null) return;
        const r = await busy(e.target, () => api(`/orders/${o.id}/cancel`, { method: 'POST', body: { reason } }));
        if (r) { toast('Order cancelled'); close(); render(); }
      },
    }, 'Cancel order'));
  close = modal(`Order ${o.code}`, body);
}

// ---------- riders ----------
async function viewRiders() {
  const riders = await api('/admin/users?role=rider');
  const pending = riders.filter((r) => r.status === 'pending');
  return [
    head('Riders', `${riders.filter((r) => r.online && r.status === 'active').length} online of ${riders.filter((r) => r.status === 'active').length} active riders`),
    pending.length > 0 && h('div.card.stack', { style: { borderColor: '#f3c8c3' } },
      h('h3', `Applications to review (${pending.length})`),
      h('div.list', pending.map((r) => h('div.row',
        h('div.grow', h('b', r.name), h('div.faint', `${r.email} · ${r.phone} · ${r.vehicle}${r.plate ? ` · ${r.plate}` : ''} · applied ${ago(r.created_at)}`)),
        h('button.btn.primary.small', { onclick: (e) => setUserStatus(e.target, r, 'active') }, 'Approve'),
        h('button.btn.danger.small', { onclick: (e) => setUserStatus(e.target, r, 'suspended') }, 'Reject'))))),
    userTable(riders.filter((r) => r.status !== 'pending'), true),
  ];
}

async function viewBusinesses() {
  const owners = await api('/admin/users?role=merchant');
  const pending = owners.filter((u) => u.status === 'pending');
  const rest = owners.filter((u) => u.status !== 'pending');
  return [
    head('Business owners', 'Stores that run their own orders through the business app.'),
    pending.length > 0 && h('div.card.stack', { style: { borderColor: '#f3c8c3' } },
      h('h3', `Applications to review (${pending.length})`),
      h('p.faint', 'Approving opens the store to customers. Check the pickup pin and menu in Stores & menus first.'),
      h('div.list', pending.map((u) => h('div.row',
        h('div.grow', h('b', u.store_name || '(no store)'), h('div.faint', `${u.store_info || ''}`),
          h('div.faint', `${u.name} · ${u.email} · ${u.phone} · applied ${ago(u.created_at)}`)),
        u.store_id && h('button.btn.small', { onclick: () => { state.storeId = u.store_id; go('stores'); } }, 'Check store'),
        h('button.btn.primary.small', { onclick: (e) => setUserStatus(e.target, u, 'active') }, 'Approve'),
        h('button.btn.danger.small', { onclick: (e) => setUserStatus(e.target, u, 'suspended') }, 'Reject'))))),
    h('div.table-wrap', h('table',
      h('thead', h('tr', ['Store', 'Owner', 'Contact', 'Store status', 'Account', ''].map((t) => h('th', t)))),
      h('tbody', rest.map((u) => h('tr',
        h('td', h('b', u.store_name || '—'), h('div.faint', u.store_info || '')),
        h('td', u.name),
        h('td', h('div', u.email), h('div.faint', u.phone)),
        h('td', u.store_active ? h('span.row', h('span.dot.on'), 'Open') : h('span.row', h('span.dot'), 'Closed')),
        h('td', u.status === 'suspended' ? h('span.badge.tone-red', 'Suspended') : h('span.badge.tone-green', 'Active')),
        h('td.right', u.status === 'suspended'
          ? h('button.btn.small', { onclick: (e) => setUserStatus(e.target, u, 'active') }, 'Reactivate')
          : h('button.btn.small.danger', { onclick: (e) => setUserStatus(e.target, u, 'suspended') }, 'Suspend'))))))),
    !owners.length && h('div.empty', 'No business owners yet.'),
  ];
}

async function viewCustomers() {
  const customers = await api('/admin/users?role=customer');
  return [head('Customers', `${customers.length} registered`), userTable(customers, false)];
}

function userTable(users, isRider) {
  return h('div.table-wrap', h('table',
    h('thead', h('tr', (isRider ? ['Rider', 'Contact', 'Vehicle', 'Status', 'Last GPS', 'Trips', 'Rating', ''] : ['Customer', 'Contact', 'Joined', 'Orders', 'Status', '']).map((t) => h('th', t)))),
    h('tbody', users.map((u) => h('tr',
      h('td', h('b', u.name)),
      h('td', h('div', u.email), h('div.faint', u.phone)),
      isRider ? h('td', cap(u.vehicle), u.plate && h('div.faint', u.plate)) : h('td', dateTime(u.created_at)),
      isRider
        ? h('td', u.status === 'suspended' ? h('span.badge.tone-red', 'Suspended')
          : h('span.row', h('span.dot', { class: u.online ? 'on' : '' }), u.active_jobs ? 'On delivery' : u.online ? 'Online' : 'Offline'))
        : h('td.num', u.order_count),
      isRider && (() => {
        const f = freshness(u);
        return h('td', h('div', { class: f.stale ? 'geo-flag far' : '' }, f.stale && u.online ? `⚠️ ${f.text}` : f.text),
          u.last_seen && u.lat != null && h('a.faint', { href: `https://www.google.com/maps?q=${u.lat},${u.lng}`, target: '_blank', rel: 'noopener' }, 'View on map'));
      })(),
      isRider ? h('td.num', u.order_count) : h('td', u.status === 'suspended' ? h('span.badge.tone-red', 'Suspended') : h('span.badge.tone-green', 'Active')),
      isRider && h('td', u.rating ? `${u.rating}★` : '—'),
      h('td.right', u.status === 'suspended'
        ? h('button.btn.small', { onclick: (e) => setUserStatus(e.target, u, 'active') }, 'Reactivate')
        : h('button.btn.small.danger', { onclick: (e) => setUserStatus(e.target, u, 'suspended') }, 'Suspend')))))));
}

async function setUserStatus(btn, u, status) {
  if (status === 'suspended' && !confirm(u.role === 'merchant' ? `Suspend ${u.name}? Their store will be closed to customers.` : `Suspend ${u.name}? They will be signed out of the app.`)) return;
  const verification_reference=status==='active'&&['rider','merchant'].includes(u.role)?prompt('Enter the reference of the completed offline identity, eligibility and document verification. Do not enter ID numbers.'):undefined;
  if(status==='active'&&['rider','merchant'].includes(u.role)&&!verification_reference)return;
  const r = await busy(btn, () => api(`/admin/users/${u.id}`, { method: 'PATCH', body: { status,verification_reference } }));
  if (r) { toast(status === 'active' ? `${u.name} is active` : `${u.name} suspended`); render(); }
}

// ---------- stores ----------
async function viewStores() {
  const merchants = await api('/merchants?all=1');
  state.storeId ||= merchants[0]?.id;
  const m = state.storeId ? await api(`/merchants/${state.storeId}`).catch(() => null) : null;
  return [
    head('Stores & menus', 'Add stores, edit menus and mark items as sold out.',
      h('button.btn.primary', { onclick: () => storeForm() }, '+ New store')),
    h('div.split',
      h('div.pick', merchants.map((x) => h('button', { class: x.id === state.storeId ? 'active' : '', onclick: () => { state.storeId = x.id; render(); } },
        h('span', { style: { fontSize: '22px' } }, x.emoji),
        h('div.grow', h('b', x.name), h('div.faint', `${x.category} · ${x.product_count} items`),
          h('div.faint', x.owner_name ? `Run by ${x.owner_name}` : 'Managed by Hatid')),
        !x.active && h('span.badge.tone-red', 'Closed')))),
      m ? h('div.stack',
        h('div.card.row',
          h('div.store-icon', m.emoji),
          h('div.grow', h('h2', m.name), h('p.faint', `${m.category} · ${m.address} · prep ${m.prep_minutes} min`)),
          h('button.btn.small', { onclick: () => storeForm(m) }, 'Edit'),
          h('button.btn.small', {
            class: m.active ? 'danger' : '',
            onclick: async (e) => {
              const r = await busy(e.target, () => api(`/admin/merchants/${m.id}`, { method: 'PATCH', body: { active: !m.active } }));
              if (r) { toast(r.active ? 'Store is open' : 'Store closed — hidden from customers'); render(); }
            },
          }, m.active ? 'Close store' : 'Open store')),
        h('div.row.between', h('h3', 'Menu'), h('button.btn.small', { onclick: () => productForm(m) }, '+ Add item')),
        h('div.table-wrap', h('table',
          h('thead', h('tr', ['Item', 'Price', 'Available', ''].map((t) => h('th', t)))),
          h('tbody', m.products.map((p) => h('tr',
            h('td', h('b', p.name), p.description && h('div.faint', p.description)),
            h('td.num', money(p.price)),
            h('td', h('input', {
              type: 'checkbox', checked: !!p.available, 'aria-label': 'Available',
              onchange: async (e) => {
                const r = await busy(null, () => api(`/admin/products/${p.id}`, { method: 'PATCH', body: { available: e.target.checked } }));
                if (r) toast(r.available ? `${p.name} is back` : `${p.name} marked sold out`); else e.target.checked = !e.target.checked;
              },
            })),
            h('td.right',
              h('button.btn.small', { onclick: () => productForm(m, p) }, 'Edit'), ' ',
              h('button.btn.small.danger', {
                onclick: async (e) => {
                  if (!confirm(`Delete ${p.name}?`)) return;
                  if (await busy(e.target, () => api(`/admin/products/${p.id}`, { method: 'DELETE' }))) render();
                },
              }, 'Delete'))))))),
        !m.products.length && h('div.empty', 'No items yet.'))
        : h('div.empty', 'Add your first store to get started.')),
  ];
}

function storeForm(m) {
  let pinMap;
  const lat = h('input', { name: 'lat', required: true, value: m?.lat ?? 14.5580, inputmode: 'decimal' });
  const lng = h('input', { name: 'lng', required: true, value: m?.lng ?? 121.0244, inputmode: 'decimal' });
  const mapEl = h('div.map', { style: { height: '200px' } });
  const form = h('form.form-grid', {
    onsubmit: async (e) => {
      e.preventDefault();
      const d = formData(form);
      const r = await busy(form.querySelector('[type=submit]'), () => m
        ? api(`/admin/merchants/${m.id}`, { method: 'PATCH', body: d })
        : api('/admin/merchants', { method: 'POST', body: d }));
      if (r) { state.storeId = r.id; close(); toast(m ? 'Store updated' : 'Store created', 'green'); render(); }
    },
  },
  h('div.full', field('Store name', h('input', { name: 'name', required: true, value: m?.name }))),
  field('Category', h('input', { name: 'category', required: true, value: m?.category, placeholder: 'Filipino, Coffee, Grocery…' })),
  field('Icon (emoji)', h('input', { name: 'emoji', value: m?.emoji || '🍽️', maxlength: 8 })),
  h('div.full', field('Address', h('input', { name: 'address', required: true, value: m?.address }))),
  h('div.full', mapEl, h('p.faint', 'Click the map to set the pickup point.')),
  field('Latitude', lat), field('Longitude', lng),
  field('Prep time (minutes)', h('input', { name: 'prep_minutes', type: 'number', min: 0, max: 180, value: m?.prep_minutes ?? 15 })),
  h('div.full', h('button.btn.primary.block', { type: 'submit' }, m ? 'Save changes' : 'Create store')));
  const close = modal(m ? `Edit ${m.name}` : 'New store', form);
  setTimeout(() => {
    pinMap = createMap(mapEl, {
      center: [Number(lat.value), Number(lng.value)], zoom: 15,
      onClick: (a, b) => { lat.value = a.toFixed(6); lng.value = b.toFixed(6); pinMap.setMarker('p', a, b, m?.emoji || '🏪'); },
    });
    pinMap.setMarker('p', Number(lat.value), Number(lng.value), m?.emoji || '🏪');
  }, 30);
}

function productForm(m, p) {
  const form = h('form.stack', {
    onsubmit: async (e) => {
      e.preventDefault();
      const d = formData(form);
      const body = { name: d.name, description: d.description, price: Math.round(Number(d.price) * 100) };
      const r = await busy(form.querySelector('[type=submit]'), () => p
        ? api(`/admin/products/${p.id}`, { method: 'PATCH', body })
        : api(`/admin/merchants/${m.id}/products`, { method: 'POST', body }));
      if (r) { close(); toast(p ? 'Item updated' : 'Item added', 'green'); render(); }
    },
  },
  field('Item name', h('input', { name: 'name', required: true, value: p?.name })),
  field('Description', h('input', { name: 'description', value: p?.description })),
  field('Price (₱)', h('input', { name: 'price', type: 'number', min: 0, step: '0.01', required: true, value: p ? (p.price / 100).toFixed(2) : '' })),
  h('button.btn.primary.block', { type: 'submit' }, p ? 'Save item' : 'Add item'));
  const close = modal(p ? `Edit ${p.name}` : `Add item to ${m.name}`, form);
}

// ---------- settings ----------
async function viewSettings() {
  const s = await api('/admin/settings');
  const preview = h('div.stack');
  const form = h('form.form-grid', {
    oninput: () => drawPreview(),
    onsubmit: async (e) => {
      e.preventDefault();
      const r = await busy(form.querySelector('[type=submit]'), () => api('/admin/settings', { method: 'PUT', body: read() }));
      if (r) toast('Pricing saved. Applies to new orders.', 'green');
    },
  },
  field('Base delivery fee (₱)', h('input', { name: 'base_fee', type: 'number', min: 0, step: '0.01', value: (s.base_fee / 100).toFixed(2) })),
  field('Included distance (km)', h('input', { name: 'free_km', type: 'number', min: 0, step: '0.5', value: s.free_km })),
  field('Fee per extra km (₱)', h('input', { name: 'per_km_fee', type: 'number', min: 0, step: '0.01', value: (s.per_km_fee / 100).toFixed(2) })),
  field('Rider share of delivery fee (%)', h('input', { name: 'rider_share_pct', type: 'number', min: 0, max: 100, value: s.rider_share_pct })),
  field('Max delivery distance (km)', h('input', { name: 'max_distance_km', type: 'number', min: 1, max: 100, step: '0.5', value: s.max_distance_km })),
  h('div.full', h('button.btn.primary', { type: 'submit' }, 'Save pricing')));

  function read() {
    const d = formData(form);
    return {
      base_fee: Math.round(Number(d.base_fee) * 100),
      per_km_fee: Math.round(Number(d.per_km_fee) * 100),
      free_km: Number(d.free_km),
      rider_share_pct: Number(d.rider_share_pct),
      max_distance_km: Number(d.max_distance_km),
    };
  }
  function drawPreview() {
    const v = read();
    mount(preview, h('h3', 'What customers and riders see'),
      h('table', h('thead', h('tr', ['Trip', 'Customer pays', 'Rider earns', 'Platform keeps'].map((t) => h('th', t)))),
        h('tbody', [1, 3, 5, 8].map((km) => {
          const fee = v.base_fee + Math.max(0, Math.ceil(km - v.free_km)) * v.per_km_fee;
          const rider = Math.round((fee * v.rider_share_pct) / 100);
          return h('tr', h('td', `${km} km`), h('td.num', money(fee)), h('td.num', money(rider)), h('td.num', money(fee - rider)));
        }))),
      h('p.faint', 'Distance is estimated as straight-line distance × 1.3 to approximate city roads.'));
  }
  drawPreview();
  return [head('Pricing', 'Delivery fee and rider payout rules. Changes apply to new orders only.'),
    h('div.grid-2', h('div.card.pad-lg', form), h('div.card.pad-lg', preview))];
}

start();

async function viewSpecialRequests(){
  const requests=await api('/admin/special-requests');
  return [head('Special requests','Review off-marketplace purchases and pickups. Quotes expire after 30 minutes.',h('button.btn',{onclick:render},'Refresh')),
    ...requests.map(s=>h('article.card.stack',h('div.row.between',h('h3','#'+s.id+' · '+s.pickup_name),h('span.badge.tone-blue',s.state)),
      h('p.faint',s.customer_name+' · '+s.kind+' · '+ago(s.created_at)),
      h('p', 'Pickup: '+s.pickup_address),h('p','Drop-off: '+s.dropoff_address),h('p','Instructions: '+s.instructions),
      s.kind==='buy'&&h('p','Maximum item budget: '+money(s.budget)),
      s.purchase_amount!=null&&h('p','Quoted total: '+money(s.purchase_amount+s.delivery_fee)),
      s.quote_note&&h('p.faint',s.quote_note),
      ['requested','quoted'].includes(s.state)&&h('div.row.wrap',h('button.btn.primary',{onclick:()=>quoteSpecial(s)},s.state==='quoted'?'Refresh quote':'Review and quote'),h('button.btn.danger',{onclick:e=>busy(e.currentTarget,async()=>{const reason=prompt('Reason for declining');if(reason){await api('/admin/special-requests/'+s.id+'/decline',{method:'POST',body:{reason}});render();}})},'Decline')),
      s.order_id&&h('button.link',{onclick:()=>openOrder(s.order_id)},'Open paid order'))),
    !requests.length&&h('div.empty','No special requests yet.')];
}
function quoteSpecial(s){
  let close;const coord=(name,value)=>h('input',{name,type:'number',step:'any',required:true,value:value??''});
  const form=h('form.stack',{onsubmit:async e=>{e.preventDefault();await busy(form.querySelector('button[type=submit]'),async()=>{
    const b=formData(form);await api('/admin/special-requests/'+s.id+'/quote',{method:'POST',body:{...b,purchase_amount:s.kind==='buy'?Math.round(Number(b.purchase_amount)*100):0,confirm_review:b.confirm_review==='on'}});close();render();
  });}},
  h('p.muted','Verify the pickup and drop-off addresses and exact map pins. Delivery fee is calculated by the existing pricing engine. For purchases, confirm the supplier can be paid without a rider cash advance.'),
  h('div.form-grid',field('Pickup latitude',coord('pickup_lat',s.pickup_lat)),field('Pickup longitude',coord('pickup_lng',s.pickup_lng)),field('Drop-off latitude',coord('dropoff_lat',s.dropoff_lat)),field('Drop-off longitude',coord('dropoff_lng',s.dropoff_lng))),
  s.kind==='buy'&&field('Confirmed purchase price (₱)',h('input',{name:'purchase_amount',type:'number',min:1,max:s.budget/100,step:'0.01',required:true,value:s.purchase_amount!=null?s.purchase_amount/100:''})),
  field('Quote details / confirmed availability',h('textarea',{name:'quote_note',required:true,minlength:5,maxlength:500},s.quote_note||'')),
  h('label.choice',h('input',{name:'confirm_review',type:'checkbox',required:true}),h('span','I verified permitted goods, supplier availability, both pickup/drop-off pins and cashless supplier funding.')),
  h('button.btn.primary.block',{type:'submit'},'Send quote'));
  close=modal('Quote special request #'+s.id,form);
}
