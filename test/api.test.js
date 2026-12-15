process.env.DB_PATH = ':memory:';
process.env.APP_SECRET = 'test-secret';
process.env.SEED = '1';
process.env.HATID_ACCEPT_ORDERS='1';
process.env.HATID_ACCEPT_SPECIAL_REQUESTS='1';
process.env.PAYMONGO_SECRET_KEY='sk_test_mock';
process.env.PAYMONGO_WEBHOOK_SECRET='test-webhook';
process.env.PUBLIC_URL='https://hatid.example';
const nativeFetch=global.fetch;
const checkouts=new Map();
let paid=true;
global.fetch=async(url,options)=>{
  if(!String(url).startsWith('https://api.paymongo.com/'))return nativeFetch(url,options);
  if(options.method==='POST'){
    const a=JSON.parse(options.body).data.attributes,id='cs_Mock'+(checkouts.size+1);
    const attributes={reference_number:a.reference_number,checkout_url:'https://checkout.paymongo.com/'+id,livemode:false,payments:[]};
    checkouts.set(id,{id,attributes,amount:a.line_items[0].amount});
    return Response.json({data:{id,attributes}});
  }
  const c=checkouts.get(String(url).split('/').pop());
  return Response.json({data:{id:c.id,attributes:{...c.attributes,payments:paid?[{id:'pay_'+c.id,attributes:{status:'paid',amount:c.amount,currency:'PHP',livemode:false}}]:[]}}});
};

const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../server/db');
const { createApp } = require('../server/app');

let server, base;

test.before(async () => {
  const app = createApp(open());
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
test.after(() => { server.closeAllConnections?.(); server.close(); });

async function rawCall(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
async function call(method,path,args={}){
  if(method==='POST'&&path==='/auth/register')args={...args,body:{...args.body,accepted_terms:true}};
  if(method==='POST'&&path==='/orders'){
    const r=await rawCall(method,path,{...args,body:{...args.body,payment_method:'ewallet'}});
    if(r.status!==200)return r;
    const verified=await rawCall('POST','/checkout/'+r.body.reference+'/verify',{token:args.token});
    assert.equal(verified.body.status,'paid',JSON.stringify(verified.body));
    return {status:verified.status,body:verified.body.order};
  }
  if(method==='PATCH'&&path.startsWith('/admin/users/')&&args.body?.status==='active')args={...args,body:{...args.body,verification_reference:'TEST-REVIEW'}};
  return rawCall(method,path,args);
}
const login = async (email) => (await call('POST', '/auth/login', { body: { email, password: 'password123' } })).body.token;

test('login rejects wrong password and wrong app', async () => {
  assert.equal((await call('POST', '/auth/login', { body: { email: 'customer@hatid.app', password: 'nope' } })).status, 401);
  const r = await call('POST', '/auth/login', { body: { email: 'customer@hatid.app', password: 'password123', role: 'rider' } });
  assert.equal(r.status, 403);
});

test('full delivery lifecycle: order → accept → pick up → deliver → rate', async () => {
  const cust = await login('customer@hatid.app');
  const rider = await login('rider@hatid.app');
  const rider2 = await login('rider2@hatid.app');
  const admin = await login('admin@hatid.app');

  const merchants = (await call('GET', '/merchants', { token: cust })).body;
  const m = (await call('GET', `/merchants/${merchants[0].id}`, { token: cust })).body;
  const p = m.products[0];

  // Client-supplied price is ignored.
  const placed = await call('POST', '/orders', {
    token: cust,
    body: { merchant_id: m.id, lat: 14.5580, lng: 121.0210, address: '12 Paseo de Roxas, Makati', payment_method: 'ewallet',
      items: [{ product_id: p.id, qty: 2, price: 1 }] },
  });
  assert.equal(placed.status, 200, JSON.stringify(placed.body));
  const o = placed.body;
  assert.equal(o.subtotal, p.price * 2);
  assert.equal(o.total, o.subtotal + o.delivery_fee);
  assert.equal(o.status, 'placed');

  // Rider must be online to accept.
  assert.equal((await call('POST', `/orders/${o.id}/accept`, { token: rider })).status, 400);
  await call('POST', '/rider/status', { token: rider, body: { online: true } });
  await call('POST', '/rider/status', { token: rider2, body: { online: true } });

  const jobs = (await call('GET', '/rider/jobs', { token: rider })).body;
  assert.ok(jobs.some((j) => j.id === o.id));
  assert.equal(jobs[0].customer_phone, undefined, 'job board hides customer phone');

  // Only one rider can win the job.
  const [a, b] = await Promise.all([
    call('POST', `/orders/${o.id}/accept`, { token: rider }),
    call('POST', `/orders/${o.id}/accept`, { token: rider2 }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const winner = a.status === 200 ? rider : rider2;
  const loser = a.status === 200 ? rider2 : rider;

  // Customer can no longer cancel; loser cannot touch it.
  assert.equal((await call('POST', `/orders/${o.id}/cancel`, { token: cust })).status, 400);
  assert.equal((await call('POST', `/orders/${o.id}/advance`, { token: loser })).status, 404);

  for (const expected of ['picked_up', 'in_transit', 'delivered']) {
    const r = await call('POST', `/orders/${o.id}/advance`, { token: winner });
    assert.equal(r.body.status, expected);
  }
  assert.equal((await call('POST', `/orders/${o.id}/advance`, { token: winner })).status, 400);

  const rated = await call('POST', `/orders/${o.id}/rate`, { token: cust, body: { rating: 5, comment: 'Mabilis!' } });
  assert.equal(rated.body.rating, 5);
  assert.equal((await call('POST', `/orders/${o.id}/rate`, { token: cust, body: { rating: 1 } })).status, 400);

  const earnings = (await call('GET', '/rider/earnings', { token: winner })).body;
  assert.equal(earnings.all_time.trips, 1);
  assert.equal(earnings.all_time.earned, o.rider_earning);

  const stats = (await call('GET', '/admin/stats', { token: admin })).body;
  assert.equal(stats.by_status.delivered, 1);
  assert.equal(stats.avg_rating, 5);
});

test('customer can cancel a placed order; other customers cannot see it', async () => {
  const cust = await login('customer@hatid.app');
  const other = (await call('POST', '/auth/register', {
    body: { name: 'Juan', email: 'juan@example.com', phone: '09170001111', password: 'longpassword' },
  })).body.token;
  const o = (await call('POST', '/orders', {
    token: cust,
    body: { merchant_id: 2, lat: 14.56, lng: 121.02, address: 'Ayala Avenue, Makati', items: [{ product_id: 5, qty: 1 }] },
  })).body;
  assert.equal((await call('GET', `/orders/${o.id}`, { token: other })).status, 404);
  const c = await call('POST', `/orders/${o.id}/cancel`, { token: cust });
  assert.equal(c.body.status, 'cancelled');
});

test('pending riders are blocked until approved by admin', async () => {
  const pending = await login('newrider@hatid.app');
  assert.equal((await call('GET', '/me', { token: pending })).body.status, 'pending');
  assert.equal((await call('GET', '/rider/jobs', { token: pending })).status, 403);
  const admin = await login('admin@hatid.app');
  const users = (await call('GET', '/admin/users?role=rider', { token: admin })).body;
  const ana = users.find((u) => u.email === 'newrider@hatid.app');
  await call('PATCH', `/admin/users/${ana.id}`, { token: admin, body: { status: 'active' } });
  assert.equal((await call('GET', '/rider/jobs', { token: pending })).status, 200);
});

test('admin can assign riders, manage menu and settings; others cannot', async () => {
  const admin = await login('admin@hatid.app');
  const cust = await login('customer@hatid.app');
  assert.equal((await call('GET', '/admin/stats', { token: cust })).status, 403);

  const s = await call('PUT', '/admin/settings', { token: admin, body: { base_fee: 5900 } });
  assert.equal(s.body.base_fee, 5900);
  assert.equal((await call('PUT', '/admin/settings', { token: admin, body: { rider_share_pct: 150 } })).status, 400);

  const m = (await call('POST', '/admin/merchants', {
    token: admin, body: { name: 'Test Bakery', category: 'Bakery', address: 'BGC', lat: 14.55, lng: 121.05 },
  })).body;
  const p = (await call('POST', `/admin/merchants/${m.id}/products`, { token: admin, body: { name: 'Pan de sal', price: 500 } })).body;
  await call('PATCH', `/admin/products/${p.id}`, { token: admin, body: { available: false } });
  const order = await call('POST', '/orders', {
    token: cust, body: { merchant_id: m.id, lat: 14.55, lng: 121.05, address: 'BGC Taguig', items: [{ product_id: p.id, qty: 1 }] },
  });
  assert.equal(order.status, 400, 'sold-out item rejected');

  await call('PATCH', `/admin/products/${p.id}`, { token: admin, body: { available: true } });
  const o = (await call('POST', '/orders', {
    token: cust, body: { merchant_id: m.id, lat: 14.55, lng: 121.05, address: 'BGC Taguig', items: [{ product_id: p.id, qty: 3 }] },
  })).body;
  assert.equal(o.delivery_fee, 5900);

  const riders = (await call('GET', '/admin/users?role=rider', { token: admin })).body;
  const free = riders.find((r) => r.status === 'active' && !r.active_jobs);
  const assigned = await call('POST', `/admin/orders/${o.id}/assign`, { token: admin, body: { rider_id: free.id } });
  assert.equal(assigned.body.status, 'accepted');
  assert.equal(assigned.body.rider_id, free.id);
});

test('orders outside the delivery area are refused', async () => {
  const cust = await login('customer@hatid.app');
  const r = await call('POST', '/orders', {
    token: cust, body: { merchant_id: 1, lat: 16.40, lng: 120.59, address: 'Baguio City', items: [{ product_id: 1, qty: 1 }] },
  });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /outside our delivery area/);
});

test('business owner: sees only their orders, must mark ready before rider pickup', async () => {
  const owner = await login('store@hatid.app');
  const cust = await login('customer@hatid.app');
  const rider = await login('rider2@hatid.app');

  const mine = (await call('GET', '/store', { token: owner })).body;
  assert.match(mine.name, /Lola Nena/);

  const o = (await call('POST', '/orders', {
    token: cust,
    body: { merchant_id: mine.id, lat: 14.557, lng: 121.018, address: 'Rufino St, Makati', items: [{ product_id: mine.products[0].id, qty: 1 }] },
  })).body;
  assert.equal(o.store_status, 'new');

  const queue = (await call('GET', '/orders?status=placed,accepted', { token: owner })).body;
  assert.ok(queue.every((x) => x.merchant_id === mine.id), 'owner sees only their store');
  assert.ok(queue.some((x) => x.id === o.id));
  assert.equal(queue[0].customer_phone, undefined, 'store does not get customer phone');

  // Other stores' orders and admin routes are off limits.
  assert.equal((await call('POST', '/orders/1/store-status', { token: owner })).status, 404);
  assert.equal((await call('GET', '/admin/stats', { token: owner })).status, 403);

  await call('POST', '/rider/status', { token: rider, body: { online: true } });
  assert.equal((await call('POST', `/orders/${o.id}/accept`, { token: rider })).status, 200);
  const early = await call('POST', `/orders/${o.id}/advance`, { token: rider });
  assert.equal(early.status, 400);
  assert.match(early.body.error, /ready/);

  assert.equal((await call('POST', `/orders/${o.id}/store-status`, { token: owner })).body.store_status, 'preparing');
  assert.equal((await call('POST', `/orders/${o.id}/store-status`, { token: owner })).body.store_status, 'ready');
  assert.equal((await call('POST', `/orders/${o.id}/advance`, { token: rider })).body.status, 'picked_up');
  assert.equal((await call('POST', `/orders/${o.id}/reject`, { token: owner })).status, 400, 'cannot reject after pickup');

  // Owner can manage their own menu but not another store's items.
  const item = (await call('POST', '/store/products', { token: owner, body: { name: 'Turon', price: 4500 } })).body;
  assert.equal((await call('PATCH', `/store/products/${item.id}`, { token: owner, body: { available: false } })).body.available, 0);
  const otherItem = (await call('GET', '/merchants/2', { token: cust })).body.products[0];
  assert.equal((await call('PATCH', `/store/products/${otherItem.id}`, { token: owner, body: { price: 1 } })).status, 404);
});

test('business owner can reject a new order; customer sees the reason', async () => {
  const owner = await login('store@hatid.app');
  const cust = await login('customer@hatid.app');
  const mine = (await call('GET', '/store', { token: owner })).body;
  const o = (await call('POST', '/orders', {
    token: cust,
    body: { merchant_id: mine.id, lat: 14.557, lng: 121.018, address: 'Rufino St, Makati', items: [{ product_id: mine.products[1].id, qty: 1 }] },
  })).body;
  await call('POST', `/orders/${o.id}/reject`, { token: owner, body: { reason: 'Out of oxtail today' } });
  const seen = (await call('GET', `/orders/${o.id}`, { token: cust })).body;
  assert.equal(seen.status, 'cancelled');
  assert.match(seen.cancel_reason, /Out of oxtail/);
});

test('new business sign-up stays hidden until an admin approves it', async () => {
  const reg = await call('POST', '/auth/register', {
    body: { role: 'merchant', name: 'Liza Cruz', email: 'liza@example.com', phone: '09170002222', password: 'longpassword',
      store_name: 'Liza’s Lugawan', category: 'Filipino', address: 'Guadalupe, Makati' },
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  assert.equal(reg.body.user.status, 'pending');
  assert.equal((await call('GET', '/store', { token: reg.body.token })).status, 403);

  const cust = await login('customer@hatid.app');
  const before = (await call('GET', '/merchants', { token: cust })).body;
  assert.ok(!before.some((m) => m.name === 'Liza’s Lugawan'));

  const admin = await login('admin@hatid.app');
  const owners = (await call('GET', '/admin/users?role=merchant', { token: admin })).body;
  const liza = owners.find((u) => u.email === 'liza@example.com');
  assert.equal(liza.store_name, 'Liza’s Lugawan');
  await call('PATCH', `/admin/users/${liza.id}`, { token: admin, body: { status: 'active' } });

  const after = (await call('GET', '/merchants', { token: cust })).body;
  assert.ok(after.some((m) => m.name === 'Liza’s Lugawan'));
  assert.equal((await call('GET', '/store', { token: reg.body.token })).status, 200);
});

test('GPS: rider steps are stamped with location; store sets its pin from GPS', async () => {
  const owner = await login('store@hatid.app');
  const cust = await login('customer@hatid.app');
  const rider = await login('rider@hatid.app');
  const mine = (await call('GET', '/store', { token: owner })).body;

  const moved = await call('PATCH', '/store', { token: owner, body: { lat: 14.5561, lng: 121.0171 } });
  assert.equal(moved.body.lat, 14.5561);
  assert.equal((await call('PATCH', '/store', { token: owner, body: { lat: 200, lng: 0 } })).status, 400);

  const o = (await call('POST', '/orders', {
    token: cust,
    body: { merchant_id: mine.id, lat: 14.557, lng: 121.018, address: 'Rufino St, Makati', items: [{ product_id: mine.products[0].id, qty: 1 }] },
  })).body;
  await call('POST', '/rider/status', { token: rider, body: { online: true } });
  await call('POST', `/orders/${o.id}/accept`, { token: rider, body: { lat: 14.5547, lng: 121.0244, accuracy: 12 } });
  await call('POST', `/orders/${o.id}/store-status`, { token: owner });
  await call('POST', `/orders/${o.id}/store-status`, { token: owner });
  // Garbage coordinates are ignored instead of blocking the rider.
  const picked = (await call('POST', `/orders/${o.id}/advance`, { token: rider, body: { lat: 'x', lng: null } })).body;
  assert.equal(picked.status, 'picked_up');
  await call('POST', `/orders/${o.id}/advance`, { token: rider, body: { lat: 14.5565, lng: 121.0178, accuracy: 20 } });
  const done = (await call('POST', `/orders/${o.id}/advance`, { token: rider, body: { lat: 14.5571, lng: 121.0179, accuracy: 9 } })).body;

  const byStatus = Object.fromEntries(done.events.map((e) => [e.status, e]));
  assert.equal(byStatus.accepted.accuracy, 12);
  assert.equal(byStatus.picked_up.lat, null);
  assert.equal(byStatus.delivered.lat, 14.5571);

  const admin = await login('admin@hatid.app');
  const r = (await call('GET', '/admin/users?role=rider', { token: admin })).body.find((u) => u.email === 'rider@hatid.app');
  assert.equal(r.lat, 14.5571);
  assert.equal(r.accuracy, 9);
});

test('suspended accounts are told why, and blocked everywhere else', async () => {
  const admin = await login('admin@hatid.app');
  const reg = (await call('POST', '/auth/register', {
    body: { name: 'Sus Pended', email: 'sus@example.com', phone: '09170009999', password: 'longpassword' },
  })).body;
  await call('PATCH', `/admin/users/${reg.user.id}`, { token: admin, body: { status: 'suspended' } });
  const me = await call('GET', '/me', { token: reg.token });
  assert.equal(me.status, 200);
  assert.equal(me.body.status, 'suspended');
  const blocked = await call('GET', '/merchants', { token: reg.token });
  assert.equal(blocked.status, 403);
  assert.match(blocked.body.error, /suspended/);
  const relog = await call('POST', '/auth/login', { body: { email: 'sus@example.com', password: 'longpassword' } });
  assert.equal(relog.status, 403);
});

test('going online does not count as a GPS fix; missing accuracy stays unknown', async () => {
  const admin = await login('admin@hatid.app');
  const reg = (await call('POST', '/auth/register', {
    body: { role: 'rider', name: 'No Gps', email: 'nogps@example.com', phone: '09170004444', password: 'longpassword' },
  })).body;
  await call('PATCH', `/admin/users/${reg.user.id}`, { token: admin, body: { status: 'active' } });
  await call('POST', '/rider/status', { token: reg.token, body: { online: true } });
  let row = (await call('GET', '/admin/users?role=rider', { token: admin })).body.find((u) => u.id === reg.user.id);
  assert.equal(row.online, 1);
  assert.equal(row.last_seen, null, 'no GPS has been shared yet');
  await call('POST', '/rider/location', { token: reg.token, body: { lat: 14.55, lng: 121.02 } });
  row = (await call('GET', '/admin/users?role=rider', { token: admin })).body.find((u) => u.id === reg.user.id);
  assert.ok(row.last_seen);
  assert.equal(row.accuracy, null);
});

test('COD rejected and unpaid checkout never appears in dispatch; verification is idempotent',async()=>{
  const token=await login('customer@hatid.app');
  const rider=await login('rider@hatid.app');
  const body={merchant_id:1,lat:14.557,lng:121.018,address:'Test address, Makati',items:[{product_id:1,qty:1}]};
  const cod=await rawCall('POST','/orders',{token,body:{...body,payment_method:'cod'}});
  assert.equal(cod.status,400);
  paid=false;
  const c=await rawCall('POST','/orders',{token,body:{...body,payment_method:'ewallet'}});
  assert.equal(c.status,200);
  const pending=await rawCall('POST','/checkout/'+c.body.reference+'/verify',{token});
  assert.equal(pending.body.status,'pending');
  const jobs=(await rawCall('GET','/rider/jobs',{token:rider})).body;
  assert.ok(!jobs.some(o=>o.code===c.body.reference));
  paid=true;
  const first=await rawCall('POST','/checkout/'+c.body.reference+'/verify',{token});
  const second=await rawCall('POST','/checkout/'+c.body.reference+'/verify',{token});
  assert.equal(first.body.status,'paid');
  assert.equal(first.body.order.id,second.body.order.id);
  const listed=(await rawCall('GET','/rider/jobs',{token:rider})).body.find(o=>o.id===first.body.order.id);
  assert.equal(listed.address,undefined);
  assert.equal(listed.lat,undefined);
});

test('guest can browse active catalog but cannot access orders or order without an account',async()=>{
  const stores=await rawCall('GET','/catalog/merchants');
  assert.equal(stores.status,200);assert.ok(stores.body.length);
  assert.ok(!stores.body.some(m=>m.owner_id!==undefined||m.owner_name!==undefined));
  const menu=await rawCall('GET','/catalog/merchants/'+stores.body[0].id);
  assert.equal(menu.status,200);assert.ok(menu.body.products.length);
  assert.equal((await rawCall('GET','/catalog/products?q=rice')).status,200);
  assert.equal((await rawCall('GET','/orders')).status,401);
  assert.equal((await rawCall('POST','/orders',{body:{payment_method:'ewallet'}})).status,401);
  const body={name:'Guest Example',email:'guest-consent@example.com',phone:'09171234567',password:'examplepass'};
  assert.equal((await rawCall('POST','/auth/register',{body})).status,400);
  assert.equal((await rawCall('POST','/auth/register',{body:{...body,accepted_terms:true}})).status,200);
});

test('special request requires account, staff quote, budget and verified payment before dispatch',async()=>{
  const token=await login('customer@hatid.app'),admin=await login('admin@hatid.app'),rider=await login('rider@hatid.app');
  const body={kind:'buy',pickup_name:'Unlisted test store',pickup_address:'Test pickup address',dropoff_address:'Test delivery address',instructions:'Buy two permitted household items',budget:20000,confirm_allowed:true};
  assert.equal((await rawCall('POST','/special-requests',{body})).status,401);
  const r=await rawCall('POST','/special-requests',{token,body});assert.equal(r.status,200);
  const id=r.body.id;
  assert.equal((await rawCall('POST','/special-requests/'+id+'/pay',{token})).status,409);
  const q={pickup_lat:14.558,pickup_lng:121.021,dropoff_lat:14.56,dropoff_lng:121.022,purchase_amount:15000,quote_note:'Confirmed supplier and funding',confirm_review:true};
  assert.equal((await rawCall('POST','/admin/special-requests/'+id+'/quote',{token,body:q})).status,403);
  assert.equal((await rawCall('POST','/admin/special-requests/'+id+'/quote',{token:admin,body:{...q,purchase_amount:30000}})).status,400);
  const quoted=await rawCall('POST','/admin/special-requests/'+id+'/quote',{token:admin,body:q});assert.equal(quoted.status,200);
  paid=false;
  const p=await rawCall('POST','/special-requests/'+id+'/pay',{token});assert.equal(p.status,200);
  assert.equal((await rawCall('POST','/checkout/'+p.body.reference+'/verify',{token})).body.status,'pending');
  assert.ok(!(await rawCall('GET','/rider/jobs',{token:rider})).body.some(o=>o.code===p.body.reference));
  paid=true;
  const result=await rawCall('POST','/checkout/'+p.body.reference+'/verify',{token});assert.equal(result.body.status,'paid');
  assert.equal(result.body.order.special_request,true);
  assert.equal(result.body.order.total,quoted.body.purchase_amount+quoted.body.delivery_fee);
  const repeat=await rawCall('POST','/checkout/'+p.body.reference+'/verify',{token});assert.equal(repeat.body.order.id,result.body.order.id);
  assert.ok(!(await rawCall('GET','/catalog/merchants')).body.some(m=>m.id===result.body.order.merchant_id));
  assert.equal((await rawCall('PATCH','/admin/merchants/'+result.body.order.merchant_id,{token:admin,body:{active:true}})).status,403);
});
