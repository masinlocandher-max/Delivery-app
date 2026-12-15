import {
  createSession, createApi, connectEvents, h, mount, money, badge, toast, busy, field,
  STATUS, isActive, ago, dateTime, authScreen, cap,
} from './core.js';
import { createMap } from './map.js';
import { getPosition, watchPosition, distanceKm, formatDistance } from './geo.js';

const session = createSession('rider');
const api = createApi(session, () => logout());
const root = document.getElementById('app');

const state = {
  me: null,
  tab: 'jobs',     // jobs | earnings | account
  jobs: [],
  active: null,    // my current order
  history: [],
  earnings: null,
  pos: null,       // { lat, lng, accuracy, at }  latest fix
  gpsError: null,
  simulate: false,
};
let stopEvents = null;
let jobMap = null;
let stopWatch = null;
let simTimer = null;
let lastSent = 0;

const NEXT_ACTION = {
  accepted: { label: 'I’ve picked up the order', hint: 'Confirm once the store hands you the items.' },
  picked_up: { label: 'Start delivery', hint: 'Head to the customer’s pin.' },
  in_transit: { label: 'Mark as delivered', hint: 'Hand over the order and collect payment if COD.' },
};

// ---------- boot ----------
async function start() {
  if (!session.token) return showAuth();
  try {
    state.me = await api('/me');
    if (state.me.role !== 'rider') throw new Error('wrong role');
  } catch {
    session.clear();
    return showAuth();
  }
  stopEvents?.();
  stopEvents = connectEvents(session, {
    order: onOrder,
    jobs: () => { if (state.me.rider?.online && !state.active) refreshJobs(); },
    account: () => start(),
  });
  if (state.me.status !== 'active') return renderPending();
  if (state.me.rider.lat != null) state.pos = { lat: state.me.rider.lat, lng: state.me.rider.lng, accuracy: state.me.rider.accuracy, at: 0 };
  await refreshMine();
  if (state.me.rider.online) { startTracking(); await refreshJobs(); }
  render();
}

function showAuth() {
  const vehicle = h('select', { name: 'vehicle' },
    h('option', { value: 'motorcycle' }, 'Motorcycle'), h('option', { value: 'bicycle' }, 'Bicycle'), h('option', { value: 'car' }, 'Car'));
  mount(root, authScreen({
    app: 'rider', api, session, onReady: start,
    title: 'Ride with Hatid',
    tagline: 'Choose your hours, see the pay before you accept, and get paid for every trip.',
    demo: { email: 'rider@hatid.app', password: 'password123' },
    extraRegisterFields: () => [
      field('Vehicle', vehicle),
      field('Plate number', h('input', { name: 'plate', placeholder: 'Leave blank for bicycle' })),
      h('p.faint', 'New rider accounts are reviewed by our team before you can accept jobs.'),
    ],
  }));
}

function logout() {
  stopTracking();
  stopEvents?.();
  session.clear();
  showAuth();
}

function renderPending() {
  mount(root, h('div.phone',
    h('header.topbar', h('a.brand', { href: '/' }, h('span.brand-mark', 'h'), 'hatid', h('small', 'rider'))),
    h('div.page',
      h('div.empty', h('div.big', '⏳'),
        h('h2', state.me.status === 'suspended' ? 'Account suspended' : 'Almost there'),
        h('p.muted', { style: { marginTop: '8px' } }, state.me.status === 'suspended'
          ? 'Your rider account is on hold. Please contact the ops team.'
          : 'Our team is reviewing your application. This page updates on its own once you’re approved.')),
      h('button.btn.block', { onclick: logout }, 'Sign out'))));
}

// ---------- data ----------
async function refreshMine() {
  const mine = await api('/orders');
  state.active = mine.find((o) => isActive(o.status)) || null;
  state.history = mine.filter((o) => !isActive(o.status));
}
async function refreshJobs() {
  try { state.jobs = await api('/rider/jobs'); } catch { state.jobs = []; }
  if (state.tab === 'jobs' && !state.active) render();
}

function onOrder(o) {
  if (o.rider_id === state.me.id && isActive(o.status)) {
    const wasNew = !state.active || state.active.id !== o.id;
    state.active = o;
    if (wasNew) { toast(`New job assigned: ${o.code}`, 'green'); state.tab = 'jobs'; render(); } else updateJob();
  } else if (state.active && state.active.id === o.id) {
    // Cancelled or reassigned away from me.
    state.active = null;
    toast(o.status === 'cancelled' ? `Order ${o.code} was cancelled` : `Order ${o.code} was reassigned`, 'red');
    refreshMine().then(refreshJobs).then(render);
  }
}

// ---------- location ----------
function sendLocation(force) {
  // Only real, current fixes are sent: never the position remembered from a previous session.
  if (!state.pos?.at || !state.me.rider?.online) return;
  const now = Date.now();
  if (!force && now - lastSent < 4000) return;
  lastSent = now;
  const { lat, lng, accuracy } = state.pos;
  api('/rider/location', { method: 'POST', body: { lat, lng, accuracy } }).catch(() => {});
}

// The fix sent with accept / pick-up / delivered taps, so ops can see where each step happened.
const stamp = () => (state.pos && Date.now() - state.pos.at < 120000
  ? { lat: state.pos.lat, lng: state.pos.lng, accuracy: state.pos.accuracy }
  : {});

function setPos(lat, lng, accuracy = 10) {
  state.pos = { lat, lng, accuracy: Math.round(accuracy), at: Date.now() };
  state.gpsError = null;
  jobMap?.setMarker('me', lat, lng, '🛵', 'rider');
  sendLocation();
  updateGps();
}

function startTracking() {
  if (state.simulate || stopWatch) return;
  stopWatch = watchPosition(
    (fix) => setPos(fix.lat, fix.lng, fix.accuracy),
    (err) => { state.gpsError = err.message; updateGps(); });
}
function stopTracking() {
  stopWatch?.();
  stopWatch = null;
  clearInterval(simTimer);
  simTimer = null;
}

// ---------- GPS status ----------
function gpsQuality() {
  if (state.simulate) return { cls: 'weak', text: 'Simulated GPS (demo)' };
  if (state.gpsError && (!state.pos || Date.now() - state.pos.at > 60000)) return { cls: 'off', text: 'GPS off' };
  if (!state.pos || !state.pos.at) return { cls: '', text: 'Finding GPS…' };
  const age = Math.round((Date.now() - state.pos.at) / 1000);
  const acc = state.pos.accuracy;
  const when = age < 5 ? 'live' : `${age}s ago`;
  if (age > 60 || acc > 100) return { cls: 'weak', text: `Weak GPS · ±${acc} m · ${when}` };
  return { cls: 'good', text: `GPS ±${acc} m · ${when}` };
}
function gpsPill() {
  const q = gpsQuality();
  return h('span.gps', { id: 'gps-pill', class: q.cls }, h('span.dot', { class: q.cls === 'good' ? 'on' : '' }), q.text);
}
// Stays on screen (unlike a toast) until GPS works or the rider picks another option.
function gpsNotice() {
  if (state.simulate || !state.gpsError) return null;
  const online = !!state.me.rider?.online;
  return h('div.notice.bad', { id: 'gps-notice' }, h('span', '⚠️'),
    h('div.grow', h('b', 'We can’t see your location'), h('div', state.gpsError),
      h('div', { style: { marginTop: '6px', fontSize: '13px' } }, online
        ? 'Customers and the store can’t track you, and new jobs may go to other riders.'
        : 'Turn location on for the best jobs. You can still go online without it — ops will see that your location is missing.'),
      h('div.row.wrap', { style: { marginTop: '8px' } },
        h('button.btn.small', { onclick: retryGps }, 'Try again'),
        !online && h('button.btn.small', { onclick: (e) => goOnline(e.target, { skipGps: true }) }, 'Go online without GPS'),
        h('button.btn.small', { onclick: startDemoGps }, 'Demo: simulate GPS'))));
}
async function retryGps(e) {
  const btn = e?.target;
  if (btn) btn.disabled = true;
  try {
    const fix = await getPosition({ maxAge: 0 });
    setPos(fix.lat, fix.lng, fix.accuracy);
    stopTracking();
    if (state.me.rider.online) startTracking();
    toast('Location found', 'green');
  } catch (err) {
    state.gpsError = err.message;
    toast(err.message, 'red');
  }
  render();
}
async function startDemoGps(e) {
  if (!state.simulate) toggleSimulate();
  if (!state.me.rider.online) await goOnline(e?.target, { skipGps: true });
}

async function goOnline(btn, { skipGps = false } = {}) {
  // Riders should share location before taking jobs: it's how customers and stores track them.
  if (!skipGps && !state.simulate) {
    if (btn) btn.disabled = true;
    try {
      const fix = await getPosition({ maxAge: 0 });
      setPos(fix.lat, fix.lng, fix.accuracy);
    } catch (err) {
      state.gpsError = err.message;
      if (btn) btn.disabled = false;
      return render(); // shows the notice with options instead of a disappearing toast
    }
  }
  const r = await busy(btn, () => api('/rider/status', { method: 'POST', body: { online: true } }));
  if (!r) return;
  state.me.rider = r;
  startTracking();
  sendLocation(true);
  await refreshJobs();
  render();
}
// Refresh the pill and live distance in place, without redrawing the map.
function updateGps() {
  const pill = document.getElementById('gps-pill');
  if (pill) pill.replaceWith(gpsPill());
  const notice = document.getElementById('gps-notice');
  if (notice && !state.gpsError) notice.remove();
  const dist = document.getElementById('stop-dist');
  if (dist && state.active) dist.replaceWith(stopDistance(state.active));
}
setInterval(updateGps, 5000);

function nextStop(o) {
  return o.status === 'accepted' ? [o.merchant_lat, o.merchant_lng] : [o.lat, o.lng];
}
function kmToStop(o) {
  if (!state.pos) return null;
  const [lat, lng] = nextStop(o);
  return distanceKm(state.pos.lat, state.pos.lng, lat, lng);
}
function stopDistance(o) {
  const km = kmToStop(o);
  if (km == null) return h('span.faint', { id: 'stop-dist' }, 'Distance unknown — no GPS');
  const arrived = km * 1000 <= 150 + (state.pos.accuracy || 0);
  return h('span', { id: 'stop-dist', class: arrived ? 'badge tone-green' : 'faint' },
    arrived ? '📍 You’ve arrived' : `${formatDistance(km)} away (straight line)`);
}

// Demo mode: glide toward the current target so the customer map moves.
function toggleSimulate() {
  state.simulate = !state.simulate;
  stopTracking();
  if (state.simulate) {
    state.gpsError = null;
    setPos(state.pos?.lat ?? 14.5547, state.pos?.lng ?? 121.0244, 8);
    simTimer = setInterval(() => {
      const o = state.active;
      if (!o || !state.pos) return;
      const target = nextStop(o);
      const dLat = target[0] - state.pos.lat;
      const dLng = target[1] - state.pos.lng;
      const dist = Math.hypot(dLat, dLng);
      const step = 0.0006; // ~65 m per tick
      if (dist < step) setPos(target[0], target[1], 8);
      else setPos(state.pos.lat + (dLat / dist) * step, state.pos.lng + (dLng / dist) * step, 8);
    }, 1500);
    toast('Simulated GPS on — you’ll move toward the next stop');
  } else {
    startTracking();
    toast('Using device GPS');
  }
  render();
}

// ---------- layout ----------
function render() {
  if (!state.me || state.me.status !== 'active') return;
  jobMap = null;
  const views = { jobs: viewJobs, earnings: viewEarnings, account: viewAccount };
  mount(root, h('div.phone', views[state.tab](), tabbar()));
  if (state.tab === 'jobs' && state.active) initJobMap();
}

function tabbar() {
  const tab = (id, ico, label) => h('button', {
    class: state.tab === id ? 'active' : '',
    onclick: async () => {
      state.tab = id;
      if (id === 'earnings') state.earnings = await api('/rider/earnings').catch(() => null);
      if (id === 'earnings' || id === 'account') await refreshMine();
      render();
    },
  }, h('span.ico', ico), label);
  return h('nav.tabbar', tab('jobs', '🛵', 'Jobs'), tab('earnings', '💰', 'Earnings'), tab('account', '👤', 'Account'));
}

function dutyCard() {
  const on = !!state.me.rider.online;
  return h('div.duty', { class: on ? 'on' : '' },
    h('div.stack', { style: { gap: '6px' } }, h('h2', on ? 'You’re online' : 'You’re offline'),
      h('p', on ? (state.active ? 'On a delivery' : 'Waiting for jobs nearby') : 'Go online to start receiving jobs'),
      on && h('div', gpsPill())),
    h('button.switch-toggle', {
      class: on ? 'on' : '',
      'aria-label': on ? 'Go offline' : 'Go online',
      onclick: async (e) => {
        if (on && state.active) return toast('Finish your current delivery before going offline', 'red');
        if (!on) return goOnline(e.target);
        const r = await busy(e.target, () => api('/rider/status', { method: 'POST', body: { online: false } }));
        if (!r) return;
        state.me.rider = r;
        stopTracking();
        state.simulate = false;
        render();
      },
    }));
}

// ---------- jobs ----------
function viewJobs() {
  const head = h('header.topbar',
    h('a.brand', { href: '/' }, h('span.brand-mark', 'h'), 'hatid', h('small', 'rider')),
    h('span.faint', state.me.name.split(' ')[0]));
  if (state.active) return [head, h('div.page', dutyCard(), h('div.map.tall', { id: 'job-map' }), h('div.stack', { id: 'job-info' }))];

  const online = !!state.me.rider.online;
  return [head, h('div.page',
    dutyCard(),
    gpsNotice(),
    online && h('div.row.between', h('div.section-title', `${state.jobs.length} job${state.jobs.length === 1 ? '' : 's'} available`),
      h('button.link', { onclick: () => refreshJobs() }, 'Refresh')),
    online && state.jobs.map(jobCard),
    online && !state.jobs.length && h('div.empty', h('div.big', '📭'), 'No open jobs right now.', h('br'), 'New ones appear here automatically.'),
    !online && h('div.empty', h('div.big', '😴'), 'You’re off duty. Flip the switch when you’re ready to ride.'))];
}

function distanceFromMe(lat, lng) {
  if (!state.pos) return null;
  const r = (x) => (x * Math.PI) / 180;
  const s = Math.sin(r(lat - state.pos.lat) / 2) ** 2 + Math.cos(r(state.pos.lat)) * Math.cos(r(lat)) * Math.sin(r(lng - state.pos.lng) / 2) ** 2;
  return Math.round(12742 * Math.asin(Math.sqrt(s)) * 1.3 * 10) / 10;
}

function jobCard(o) {
  const toStore = distanceFromMe(o.merchant_lat, o.merchant_lng);
  return h('div.card.job',
    h('div.row.between',
      h('div', h('div.pay', money(o.rider_earning)), h('div.faint', `${o.distance_km} km trip${toStore != null ? ` · ${toStore} km to store` : ''}`)),
      h('span.faint', ago(o.created_at))),
    h('div.route',
      h('span.ic.a'), h('div', h('b', o.merchant_name), h('div.faint', o.merchant_address),
        o.merchant_owner_id && o.store_status !== 'new' && h('div.faint', o.store_status === 'ready' ? '✅ Ready for pickup' : '🍳 Being prepared')),
      h('span.line'), h('span'),
      h('span.ic.b'), h('div', h('b', 'Drop-off'), h('div.faint', o.address))),
    h('div.row.between',
      h('span.faint', `${o.items.reduce((s, i) => s + i.qty, 0)} items · ${o.payment_method === 'cod' ? `Collect ${money(o.total)} cash` : 'Prepaid'}`),
      h('button.btn.primary', {
        onclick: async (e) => {
          const r = await busy(e.target, () => api(`/orders/${o.id}/accept`, { method: 'POST', body: stamp() }));
          if (r) { state.active = r; toast('Job accepted. Head to the store.', 'green'); render(); } else refreshJobs();
        },
      }, 'Accept job')));
}

function initJobMap() {
  const el = document.getElementById('job-map');
  if (!el || !state.active) return;
  jobMap = createMap(el, {
    center: [state.active.merchant_lat, state.active.merchant_lng],
    onLocate: (fix) => { if (!state.simulate) setPos(fix.lat, fix.lng, fix.accuracy); jobMap.center(fix.lat, fix.lng); },
  });
  updateJob(true);
}

function mapsLink(lat, lng) {
  return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`;
}

function updateJob(fit = false) {
  const o = state.active;
  const info = document.getElementById('job-info');
  if (!o || !info) return render();
  const toStore = o.status === 'accepted';
  if (jobMap) {
    jobMap.setMarker('store', o.merchant_lat, o.merchant_lng, o.merchant_emoji);
    jobMap.setMarker('home', o.lat, o.lng, '🏠', 'home');
    if (state.pos) jobMap.setMarker('me', state.pos.lat, state.pos.lng, '🛵', 'rider');
    jobMap.setRoute([state.pos ? [state.pos.lat, state.pos.lng] : null, toStore ? [o.merchant_lat, o.merchant_lng] : [o.lat, o.lng]]);
    if (fit) jobMap.fit(50);
  }
  const next = NEXT_ACTION[o.status];
  // Stores using the business app must mark the order ready before pickup.
  const waitingForStore = o.status === 'accepted' && o.merchant_owner_id && o.store_status !== 'ready';
  const kitchen = { new: 'Store hasn’t accepted yet', preparing: 'Store is preparing the order', ready: 'Ready for pickup' }[o.store_status];
  const stop = toStore
    ? { title: 'Pick up at', name: `${o.merchant_emoji} ${o.merchant_name}`, addr: o.merchant_address, lat: o.merchant_lat, lng: o.merchant_lng }
    : { title: 'Deliver to', name: o.customer_name, addr: o.address, lat: o.lat, lng: o.lng };

  mount(info,
    h('div.row.between', h('div', h('div.faint', `${o.code} · ${STATUS[o.status].short}`), h('h2', stop.title)), badge(o.status)),
    h('div.card.stack',
      h('h3', stop.name),
      h('p.muted', stop.addr),
      stopDistance(o),
      toStore && o.merchant_owner_id && h('span.badge', { class: o.store_status === 'ready' ? 'tone-green' : 'tone-amber' }, kitchen),
      !toStore && o.notes && h('p', { style: { background: 'var(--amber-2)', padding: '8px 10px', borderRadius: '8px', fontSize: '14px' } }, `📝 ${o.notes}`),
      h('div.row.wrap',
        h('a.btn.small', { href: mapsLink(stop.lat, stop.lng), target: '_blank', rel: 'noopener' }, '🧭 Navigate'),
        !toStore && o.customer_phone && h('a.btn.small', { href: `tel:${o.customer_phone}` }, '📞 Call customer'),
        h('button.btn.small', { onclick: toggleSimulate }, state.simulate ? '■ Stop simulated GPS' : '▶ Simulate GPS'))),
    next && h('div.stack',
      h('button.btn.primary.block.big', {
        disabled: waitingForStore,
        onclick: async (e) => {
          // Warn (but don't block) when GPS says the rider is far from where this step should happen.
          if (o.status !== 'picked_up' && !state.simulate) {
            const km = kmToStop(o);
            const place = o.status === 'accepted' ? 'the store' : 'the drop-off pin';
            if (km != null && km * 1000 > 500 + (state.pos.accuracy || 0)
              && !confirm(`Your GPS shows you ${formatDistance(km)} from ${place}. Continue anyway? This will be noted on the order.`)) return;
          }
          if (o.status === 'in_transit' && !confirm(o.payment_method === 'cod' ? `Confirm you collected ${money(o.total)} and handed over the order?` : 'Confirm the order was handed over?')) return;
          const r = await busy(e.target, () => api(`/orders/${o.id}/advance`, { method: 'POST', body: stamp() }));
          if (!r) return;
          if (r.status === 'delivered') {
            toast(`Delivered! +${money(r.rider_earning)}`, 'green');
            state.active = null;
            if (state.simulate) toggleSimulate();
            await refreshMine();
            await refreshJobs();
            render();
          } else {
            state.active = r;
            updateJob(true);
          }
        },
      }, waitingForStore ? 'Waiting for the store…' : next.label),
      h('p.faint', { style: { textAlign: 'center' } }, waitingForStore ? 'This unlocks as soon as the store marks the order ready.' : next.hint)),
    h('div.card.stack',
      h('div.row.between', h('h4', 'Order items'), h('span.faint', `${o.items.reduce((s, i) => s + i.qty, 0)} items`)),
      h('div.list', o.items.map((i) => h('div.row.between', h('span', `${i.qty} × ${i.name}`)))),
      h('div.divider'),
      h('div.summary-line.total',
        h('span', o.payment_method === 'cod' ? 'Collect cash' : 'Prepaid — collect nothing'),
        h('span.num', o.payment_method === 'cod' ? money(o.total) : '₱0.00')),
      h('div.summary-line', h('span', 'Your earning'), h('span.num', money(o.rider_earning)))));
}

// ---------- earnings ----------
function viewEarnings() {
  const e = state.earnings;
  const block = (title, s) => h('div.card.stack',
    h('div.row.between', h('h3', title), h('span.faint', `${s.trips} trip${s.trips === 1 ? '' : 's'}`)),
    h('div.eta', money(s.earned)),
    s.cod_collected > 0 && h('p.faint', `Cash collected from customers: ${money(s.cod_collected)} — remit per your payout agreement.`));
  return [
    h('header.topbar', h('h2', 'Earnings')),
    h('div.page',
      !e ? h('div.empty', 'Loading…') : [
        block('Today', e.today),
        h('div.kpis',
          h('div.kpi', h('div.v', money(e.week.earned).replace('.00', '')), h('div.l', 'Last 7 days')),
          h('div.kpi', h('div.v', e.all_time.trips), h('div.l', 'All trips')),
          h('div.kpi', h('div.v', e.rating.avg ? `${e.rating.avg}★` : '—'), h('div.l', `${e.rating.count} ratings`))),
        h('div.section-title', 'Recent trips'),
        h('div.card', h('div.list', state.history.slice(0, 20).map((o) => h('div.row.between',
          h('div', h('b', o.merchant_name), h('div.faint', `${o.code} · ${dateTime(o.created_at)}`)),
          h('div.right', o.status === 'delivered' ? h('b.num', `+${money(o.rider_earning)}`) : badge(o.status),
            o.rating && h('div.faint', '★'.repeat(o.rating)))))),
        !state.history.length && h('div.empty', 'No trips yet.')),
      ]),
  ];
}

// ---------- account ----------
function viewAccount() {
  const me = state.me;
  return [
    h('header.topbar', h('h2', 'Account')),
    h('div.page',
      h('div.card.person', h('div.avatar.green', me.name.split(' ').map((p) => p[0]).slice(0, 2).join('')),
        h('div.grow', h('h3', me.name), h('p.faint', me.email), h('p.faint', me.phone))),
      h('div.card.stack',
        h('div.row.between', h('span.muted', 'Vehicle'), h('b', cap(me.rider.vehicle))),
        h('div.row.between', h('span.muted', 'Plate'), h('b', me.rider.plate || '—')),
        h('div.row.between', h('span.muted', 'Location sharing'), h('b', state.simulate ? 'Simulated' : stopWatch ? 'Device GPS' : 'Off')),
        h('div.row.between', h('span.muted', 'Last position'), h('span.faint', state.pos ? `${state.pos.lat.toFixed(5)}, ${state.pos.lng.toFixed(5)} (±${state.pos.accuracy ?? '?'} m)` : '—')),
        h('div.row.between', h('span.muted', 'GPS'), gpsPill())),
      h('button.btn.danger.block', {
        onclick: async () => {
          if (state.active) return toast('Finish your delivery before signing out', 'red');
          if (me.rider.online) await api('/rider/status', { method: 'POST', body: { online: false } }).catch(() => {});
          logout();
        },
      }, 'Sign out')),
  ];
}

start();
