const express = require('express');
const path = require('node:path');
const crypto = require('node:crypto');
const { hashPassword, verifyPassword, issueToken, readToken } = require('./auth');
const { quote } = require('./pricing');
const events = require('./events');
const payments = require('./payments');

const ACTIVE_STATUSES = ['accepted', 'picked_up', 'in_transit'];
const RIDER_NEXT = { accepted: 'picked_up', picked_up: 'in_transit', in_transit: 'delivered' };
const STATUS_LABEL = {
  placed: 'Order placed',
  accepted: 'Rider assigned',
  picked_up: 'Picked up from store',
  in_transit: 'On the way',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => { throw new HttpError(status, message); };

function createApp(db) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb', verify:(req,res,buf)=>{if(req.path==='/webhooks/paymongo')req.rawBody=Buffer.from(buf);} }));
  app.use((req,res,next)=>{
    res.set('X-Content-Type-Options','nosniff');res.set('X-Frame-Options','DENY');res.set('Referrer-Policy','no-referrer');
    if(req.path.startsWith('/api/'))res.set('Cache-Control','no-store');
    next();
  });
  const attempts=new Map();
  const tickets=new Map();
  function limitAuth(req,res,next){
    const now=Date.now();
    for(const [k,v] of attempts)if(v.until<=now)attempts.delete(k);
    const key=req.ip,a=attempts.get(key)||{count:0,until:now+600000};
    if(attempts.size>=10000&&!attempts.has(key))return next(new HttpError(429,'Try again later'));
    a.count++;attempts.set(key,a);
    if(a.count>60){res.set('Retry-After','600');return next(new HttpError(429,'Too many attempts'));}
    next();
  }

  // ---------- helpers ----------
  const getSettings = () => {
    const out = {};
    for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = Number(r.value);
    return out;
  };

  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  const publicUser = (u) => u && ({
    id: u.id, role: u.role, name: u.name, email: u.email, phone: u.phone, status: u.status, created_at: u.created_at,
  });

  const str = (v, field, { min = 1, max = 200, optional = false } = {}) => {
    if (v === undefined || v === null || v === '') {
      if (optional) return '';
      fail(400, `${field} is required`);
    }
    if (typeof v !== 'string') fail(400, `${field} must be text`);
    const s = v.trim();
    if (s.length < min || s.length > max) fail(400, `${field} must be ${min}-${max} characters`);
    return s;
  };
  const num = (v, field, { min = -Infinity, max = Infinity, int = false } = {}) => {
    const n = Number(v);
    if (v === '' || v === null || v === undefined || !Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
      fail(400, `${field} is invalid`);
    }
    return n;
  };
  const coords = (lat, lng) => [num(lat, 'Latitude', { min: -90, max: 90 }), num(lng, 'Longitude', { min: -180, max: 180 })];

  function loadOrder(id) {
    const o = db.prepare(`
      SELECT o.*,
        m.name AS merchant_name, m.emoji AS merchant_emoji, m.address AS merchant_address,
        m.lat AS merchant_lat, m.lng AS merchant_lng, m.owner_id AS merchant_owner_id,
        c.name AS customer_name, c.phone AS customer_phone,
        r.name AS rider_name, r.phone AS rider_phone,
        rd.vehicle AS rider_vehicle, rd.plate AS rider_plate, rd.lat AS rider_lat, rd.lng AS rider_lng
      FROM orders o
      JOIN merchants m ON m.id = o.merchant_id
      JOIN users c ON c.id = o.customer_id
      LEFT JOIN users r ON r.id = o.rider_id
      LEFT JOIN riders rd ON rd.user_id = o.rider_id
      WHERE o.id = ?`).get(id);
    if (!o) return null;
    o.special_request=Boolean(db.prepare('SELECT 1 FROM special_requests WHERE order_id=?').get(id));
    o.items = db.prepare('SELECT product_id, name, price, qty FROM order_items WHERE order_id = ?').all(id);
    o.events = db.prepare('SELECT status, note, lat, lng, accuracy, created_at FROM order_events WHERE order_id = ? ORDER BY id').all(id);
    return { ...o };
  }

  // What each role is allowed to see of an order.
  function viewFor(user, o) {
    if (user.role === 'rider' && o.rider_id !== user.id) {
      const {customer_phone,customer_name,customer_id,address,lat,lng,notes,events,rating_comment,...rest}=o;
      return rest;
    }
    if (user.role === 'merchant') {
      // Riders browsing the open job board don't get the customer's phone number.
      const { customer_phone, ...rest } = o;
      return rest;
    }
    return o;
  }

  function canSee(user, o) {
    if (user.role === 'admin') return true;
    if (user.role === 'customer') return o.customer_id === user.id;
    if (user.role === 'rider') return o.rider_id === user.id || (o.status === 'placed' && !o.rider_id);
    if (user.role === 'merchant') return o.merchant_owner_id === user.id;
    return false;
  }

  function addEvent(orderId, status, note, actorId, fix) {
    db.prepare('INSERT INTO order_events (order_id, status, note, actor_id, lat, lng, accuracy) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(orderId, status, note || STATUS_LABEL[status] || status, actorId ?? null, fix?.lat ?? null, fix?.lng ?? null, fix?.accuracy ?? null);
  }

  // Optional GPS fix sent with a rider action. Bad or missing values are ignored rather than blocking the rider.
  function readFix(b) {
    const lat = Number(b?.lat);
    const lng = Number(b?.lng);
    if (b?.lat == null || b?.lng == null || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    const acc = b.accuracy == null || b.accuracy === '' ? NaN : Number(b.accuracy);
    return { lat, lng, accuracy: Number.isFinite(acc) && acc >= 0 ? Math.min(acc, 100000) : null };
  }
  function saveRiderFix(riderId, fix) {
    if (fix) db.prepare(`UPDATE riders SET lat = ?, lng = ?, accuracy = ?, last_seen = datetime('now') WHERE user_id = ?`)
      .run(fix.lat, fix.lng, fix.accuracy, riderId);
  }

  function broadcastOrder(id, { previousRiderId } = {}) {
    const o = loadOrder(id);
    if (!o) return;
    events.toUsers([o.customer_id], 'order', o);
    events.toUsers([o.rider_id], 'order', o);
    if(previousRiderId && previousRiderId!==o.rider_id)events.toUsers([previousRiderId],'order',{id:o.id,code:o.code,status:o.status,rider_id:o.rider_id});
    events.toRole('admin', 'order', o);
    if (o.merchant_owner_id) {
      const { customer_phone, ...forStore } = o;
      events.toUsers([o.merchant_owner_id], 'order', forStore);
    }
    // Every rider's job board needs to know when a job opens up or is taken.
    events.toRole('rider', 'jobs', { id: o.id, status: o.status, rider_id: o.rider_id });
  }

  // ---------- auth middleware ----------
  function authenticate(req, _res, next) {
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    const data = readToken(token);
    if (data) {
      const u = db.prepare('SELECT * FROM users WHERE id = ?').get(data.uid);
      if (u) req.user = u;
    }
    next();
  }
  const requireRole = (...roles) => (req, _res, next) => {
    if (!req.user) return next(new HttpError(401, 'Please sign in'));
    // Suspended accounts may only ask "who am I?", so the app can explain instead of failing silently.
    if (req.user.status === 'suspended' && !req.allowSuspended) {
      return next(new HttpError(403, 'This account is suspended. Please contact Hatid support.'));
    }
    if (roles.length && !roles.includes(req.user.role)) return next(new HttpError(403, 'Not allowed for your account'));
    if (['rider', 'merchant'].includes(req.user.role) && req.user.status !== 'active' && !req.allowPending) {
      return next(new HttpError(403, `Your ${req.user.role === 'rider' ? 'rider' : 'business'} account is waiting for admin approval`));
    }
    next();
  };
  const h = (fn) => (req, res, next) => {
    try {
      const out = fn(req, res);
      if (out !== undefined) res.json(out);
    } catch (e) {
      next(e);
    }
  };

  const api = express.Router();
  api.use(authenticate);

  // ---------- auth ----------
  api.post('/auth/register', limitAuth, h((req) => {
    const b = req.body || {};
    const role = ['rider', 'merchant'].includes(b.role) ? b.role : 'customer';
    if(role==='customer' && b.accepted_terms!==true)fail(400,'Accept the terms and privacy notice to register');
    const name = str(b.name, 'Name', { max: 80 });
    const email = str(b.email, 'Email', { max: 120 }).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Email looks invalid');
    const phone = str(b.phone, 'Phone', { min: 7, max: 20 });
    const password = str(b.password, 'Password', { min: 8, max: 100 });
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) fail(409, 'That email is already registered');
    let store;
    if (role === 'merchant') {
      store = {
        name: str(b.store_name, 'Business name', { max: 80 }),
        category: str(b.category, 'Category', { max: 40 }),
        address: str(b.address, 'Business address', { min: 5, max: 200 }),
        // The pin is confirmed by an admin during approval; default to Makati CBD if not shared.
        lat: b.lat ? num(b.lat, 'Latitude', { min: -90, max: 90 }) : 14.5580,
        lng: b.lng ? num(b.lng, 'Longitude', { min: -180, max: 180 }) : 121.0244,
      };
    }

    const user = tx(() => {
      const status = role === 'customer' ? 'active' : 'pending';
      const r = db.prepare('INSERT INTO users (role, name, email, phone, password_hash, status) VALUES (?, ?, ?, ?, ?, ?)')
        .run(role, name, email, phone, hashPassword(password), status);
      if(role==='customer')db.prepare("INSERT INTO customer_consents(user_id,policy_version) VALUES(?,'2026-12-16-draft')").run(r.lastInsertRowid);
      if (role === 'rider') {
        const vehicle = ['motorcycle', 'bicycle', 'car'].includes(b.vehicle) ? b.vehicle : 'motorcycle';
        db.prepare('INSERT INTO riders (user_id, vehicle, plate) VALUES (?, ?, ?)')
          .run(r.lastInsertRowid, vehicle, str(b.plate, 'Plate', { optional: true, max: 20 }) || null);
      }
      if (role === 'merchant') {
        // New stores stay closed (hidden from customers) until the owner is approved.
        db.prepare('INSERT INTO merchants (name, category, emoji, address, lat, lng, active, owner_id) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
          .run(store.name, store.category, '🏪', store.address, store.lat, store.lng, r.lastInsertRowid);
      }
      return db.prepare('SELECT * FROM users WHERE id = ?').get(r.lastInsertRowid);
    });
    if (role !== 'customer') events.toRole('admin', 'users', { id: user.id, role });
    return { token: issueToken(user), user: publicUser(user) };
  }));

  api.post('/auth/login', limitAuth, h((req) => {
    const b = req.body || {};
    const email = str(b.email, 'Email').toLowerCase();
    const password = str(b.password, 'Password', { max: 100 });
    const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!u || !verifyPassword(password, u.password_hash)) fail(401, 'Wrong email or password');
    if (u.status === 'suspended') fail(403, 'This account is suspended. Contact support.');
    if (b.role && b.role !== u.role) fail(403, `This is a ${u.role} account. Use the ${u.role} app instead.`);
    return { token: issueToken(u), user: publicUser(u) };
  }));

  api.get('/me', (req, _res, next) => { req.allowPending = true; req.allowSuspended = true; next(); }, requireRole(), h((req) => {
    const out = publicUser(req.user);
    if (req.user.role === 'rider') out.rider = db.prepare('SELECT * FROM riders WHERE user_id = ?').get(req.user.id);
    return out;
  }));

  api.post('/events/ticket',(req,_res,next)=>{req.allowPending=true;next();},requireRole(),h(req=>{
    const now=Date.now();
    for(const [k,v] of tickets)if(v.until<=now)tickets.delete(k);
    if(tickets.size>=10000)fail(503,'Live updates busy');
    const ticket=crypto.randomBytes(32).toString('hex');
    tickets.set(ticket,{id:req.user.id,until:now+30000});
    return {ticket};
  }));
  api.get('/events',(req,res,next)=>{
    const ticket=typeof req.query.ticket==='string'?req.query.ticket:'';
    const t=tickets.get(ticket);
    tickets.delete(ticket);
    if(!t||t.until<=Date.now())return next(new HttpError(401,'Live update ticket expired'));
    const user=db.prepare('SELECT * FROM users WHERE id=?').get(t.id);
    if(!user||user.status==='suspended')return next(new HttpError(403,'Account unavailable'));
    events.subscribe(req,res,user);
  });

  // ---------- public catalog: no accounts, order information or owner identifiers ----------
  api.get('/catalog/merchants',h(()=>{
    return db.prepare(`SELECT m.id,m.name,m.category,m.emoji,m.address,m.lat,m.lng,m.prep_minutes,
      (SELECT COUNT(*) FROM products p WHERE p.merchant_id=m.id AND p.available=1) AS product_count
      FROM merchants m WHERE m.active=1 ORDER BY m.name LIMIT 500`).all();
  }));
  api.get('/catalog/merchants/:id',h(req=>{
    const m=db.prepare('SELECT id,name,category,emoji,address,lat,lng,prep_minutes FROM merchants WHERE active=1 AND id=?').get(req.params.id);
    if(!m)fail(404,'Store not available');
    m.products=db.prepare('SELECT id,name,description,price FROM products WHERE merchant_id=? AND available=1 ORDER BY id LIMIT 1000').all(m.id);
    return m;
  }));
  api.get('/catalog/products',h(req=>{
    const q=typeof req.query.q==='string'?req.query.q.trim().slice(0,100):'';
    const like='%'+q+'%';
    return db.prepare(`SELECT p.id,p.name,p.description,p.price,m.id AS merchant_id,m.name AS merchant_name,m.category
      FROM products p JOIN merchants m ON m.id=p.merchant_id
      WHERE p.available=1 AND m.active=1 AND (p.name LIKE ? OR m.name LIKE ? OR p.description LIKE ? OR m.category LIKE ?)
      ORDER BY p.id LIMIT 100`).all(like,like,like,like);
  }));

  // ---------- catalog ----------
  api.get('/merchants', requireRole(), h((req) => {
    const all = req.user.role === 'admin' && req.query.all === '1';
    return db.prepare(`SELECT m.*, (SELECT COUNT(*) FROM products p WHERE p.merchant_id = m.id) AS product_count
      ${all ? ', (SELECT name FROM users u WHERE u.id = m.owner_id) AS owner_name' : ''}
      FROM merchants m ${all ? '' : 'WHERE active = 1'} ORDER BY name`).all();
  }));

  api.get('/merchants/:id', requireRole(), h((req) => {
    const m = db.prepare('SELECT * FROM merchants WHERE id = ?').get(req.params.id);
    if (!m || (!m.active && req.user.role !== 'admin')) fail(404, 'Store not found');
    const onlyAvailable = req.user.role !== 'admin';
    m.products = db.prepare(`SELECT * FROM products WHERE merchant_id = ? ${onlyAvailable ? 'AND available = 1' : ''} ORDER BY id`).all(m.id);
    return m;
  }));

  // ---------- customer ----------
  api.post('/quote', requireRole('customer'), h((req) => {
    const m = db.prepare('SELECT * FROM merchants WHERE id = ? AND active = 1').get(req.body?.merchant_id);
    if (!m) fail(404, 'Store not found');
    const [lat, lng] = coords(req.body.lat, req.body.lng);
    return quote(getSettings(), m, lat, lng);
  }));

  // Off-marketplace requests: staff confirms feasibility, locations and costs before any payment.
  api.post('/special-requests',requireRole('customer'),h(req=>{
    if(process.env.HATID_ACCEPT_SPECIAL_REQUESTS!=='1')fail(503,'Special requests are not open yet');
    const b=req.body||{};
    if(!['buy','pickup'].includes(b.kind))fail(400,'Choose a request type');
    if(b.confirm_allowed!==true)fail(400,'Confirm that the request involves permitted goods');
    const pending=db.prepare("SELECT COUNT(*) AS n FROM special_requests WHERE customer_id=? AND state IN ('requested','quoted','checkout')").get(req.user.id).n;
    if(pending>=5)fail(409,'You already have five open requests');
    const pickup=str(b.pickup_name,'Store or pickup name',{min:2,max:100});
    const pickupAddress=str(b.pickup_address,'Pickup address',{min:5,max:200});
    const dropoff=str(b.dropoff_address,'Delivery address',{min:5,max:200});
    const instructions=str(b.instructions,'Instructions',{min:5,max:1200});
    const budget=b.kind==='buy'?num(b.budget,'Maximum purchase budget',{min:100,max:1000000,int:true}):0;
    const id=db.prepare('INSERT INTO special_requests(customer_id,kind,pickup_name,pickup_address,dropoff_address,instructions,budget) VALUES(?,?,?,?,?,?,?)').run(req.user.id,b.kind,pickup,pickupAddress,dropoff,instructions,budget).lastInsertRowid;
    events.toRole('admin','special_request',{id:Number(id)});
    return db.prepare('SELECT * FROM special_requests WHERE id=?').get(id);
  }));
  api.get('/special-requests',requireRole('customer'),h(req=>db.prepare('SELECT * FROM special_requests WHERE customer_id=? ORDER BY id DESC LIMIT 100').all(req.user.id)));
  api.post('/special-requests/:id/cancel',requireRole('customer'),h(req=>{
    const r=db.prepare("UPDATE special_requests SET state='cancelled',updated_at=datetime('now') WHERE id=? AND customer_id=? AND state IN ('requested','quoted')").run(req.params.id,req.user.id);
    if(!r.changes)fail(409,'Request cannot be cancelled here');
    return {ok:true};
  }));
  api.post('/special-requests/:id/pay',requireRole('customer'),async(req,res,next)=>{try{
    if(process.env.HATID_ACCEPT_SPECIAL_REQUESTS!=='1'||process.env.HATID_ACCEPT_ORDERS!=='1')fail(503,'Special request payment is closed');
    payments.settings();
    const r=db.prepare("SELECT *,quote_expires_at>datetime('now') AS valid FROM special_requests WHERE id=? AND customer_id=?").get(req.params.id,req.user.id);
    if(!r)fail(404,'Request not found');
    if(r.state!=='quoted'||!r.valid)fail(409,'An active quote is required');
    if(db.prepare("SELECT 1 FROM prepaid_checkouts WHERE customer_id=? AND state='pending'").get(req.user.id))fail(409,'Resolve your pending payment first');
    const reference='PH-'+crypto.randomBytes(12).toString('hex');
    const amount=r.purchase_amount+r.delivery_fee;
    const snapshot={special_request_id:r.id,subtotal:r.purchase_amount,q:{delivery_fee:r.delivery_fee,rider_earning:r.rider_earning,distance_km:r.distance_km},lat:r.dropoff_lat,lng:r.dropoff_lng,address:r.dropoff_address,notes:r.instructions,items:[{id:null,name:r.kind==='buy'?'Special purchase (quoted)':'Special pickup',price:r.purchase_amount,qty:1}]};
    tx(()=>{
      db.prepare('INSERT INTO prepaid_checkouts(reference,customer_id,snapshot,amount) VALUES(?,?,?,?)').run(reference,req.user.id,JSON.stringify(snapshot),amount);
      db.prepare("UPDATE special_requests SET state='checkout',checkout_reference=?,updated_at=datetime('now') WHERE id=?").run(reference,r.id);
    });
    const session=await payments.create(reference,amount);
    const url=new URL(session.attributes.checkout_url);
    if(url.origin!=='https://checkout.paymongo.com'||!/^cs_[A-Za-z0-9]+$/.test(session.id))fail(502,'Unexpected payment checkout response');
    db.prepare('UPDATE prepaid_checkouts SET session_id=?,checkout_url=? WHERE reference=?').run(session.id,url.href,reference);
    res.json({reference,checkout_url:url.href});
  }catch(e){next(e);}});

  api.post('/orders', requireRole('customer'), async (req,res,next) => { try {
    const b = req.body || {};
    const m = db.prepare('SELECT * FROM merchants WHERE id = ? AND active = 1').get(b.merchant_id);
    if (!m) fail(404, 'Store not found or closed');
    const [lat, lng] = coords(b.lat, b.lng);
    const address = str(b.address, 'Delivery address', { min: 5, max: 200 });
    const notes = str(b.notes, 'Notes', { optional: true, max: 300 });
    if (b.payment_method !== 'ewallet') fail(400,'Prepaid online payment is required; COD is unavailable');
    if(process.env.HATID_ACCEPT_ORDERS!=='1')fail(503,'Online ordering is closed');
    payments.settings();
    if (!Array.isArray(b.items) || b.items.length === 0) fail(400, 'Your cart is empty');
    if (b.items.length > 50) fail(400, 'Too many items');

    const productStmt = db.prepare('SELECT * FROM products WHERE id = ? AND merchant_id = ?');
    const merged = new Map();
    for (const it of b.items) {
      const qty = num(it?.qty, 'Quantity', { min: 1, max: 50, int: true });
      const p = productStmt.get(it.product_id, m.id);
      if (!p) fail(400, 'An item in your cart is no longer on the menu');
      if (!p.available) fail(400, `${p.name} is sold out`);
      const prev = merged.get(p.id);
      merged.set(p.id, { p, qty: (prev?.qty || 0) + qty });
    }
    // Prices always come from the database, never from the client.
    const subtotal = [...merged.values()].reduce((s, { p, qty }) => s + p.price * qty, 0);
    const q = quote(getSettings(), m, lat, lng);
    if (!q.serviceable) fail(400, `Sorry, that address is ${q.distance_km} km away — outside our delivery area`);

    const existing=db.prepare("SELECT * FROM prepaid_checkouts WHERE customer_id=? AND order_id IS NULL AND state='pending' ORDER BY created_at DESC LIMIT 1").get(req.user.id);
    if(existing) return res.status(409).json({error:'You already have a pending checkout. Open it from your account before placing another order.',reference:existing.reference});
    const reference='HT-'+crypto.randomBytes(12).toString('hex');
    const snapshot={merchant_id:m.id,subtotal,q,lat,lng,address,notes,items:[...merged.values()].map(({p,qty})=>({id:p.id,name:p.name,price:p.price,qty}))};
    db.prepare('INSERT INTO prepaid_checkouts(reference,customer_id,snapshot,amount) VALUES (?,?,?,?)').run(reference,req.user.id,JSON.stringify(snapshot),subtotal+q.delivery_fee);
    const session=await payments.create(reference,subtotal+q.delivery_fee);
    const url=new URL(session.attributes.checkout_url);
    if(url.origin!=='https://checkout.paymongo.com'||!/^cs_[A-Za-z0-9]+$/.test(session.id))fail(502,'Unexpected payment checkout response');
    db.prepare('UPDATE prepaid_checkouts SET session_id=?,checkout_url=? WHERE reference=?').run(session.id,url.href,reference);
    res.json({reference,checkout_url:url.href});
    } catch(e){next(e);}
  });

  function finalizeCheckout(checkout,session){
    const paymentId=payments.paid(session,checkout);
    if(!paymentId)return null;
    let created=false;
    const id=tx(()=>{
      const row=db.prepare('SELECT * FROM prepaid_checkouts WHERE reference=?').get(checkout.reference);
      if(row.order_id)return row.order_id;
      const s=JSON.parse(row.snapshot);
      let special;
      if(s.special_request_id){
        special=db.prepare("SELECT * FROM special_requests WHERE id=? AND checkout_reference=? AND state='checkout'").get(s.special_request_id,row.reference);
        if(!special)fail(409,'Special request needs reconciliation');
        const pickup=db.prepare("INSERT INTO merchants(name,category,emoji,address,lat,lng,prep_minutes,active) VALUES(?,'Internal special pickup','📦',?,?,?,0,0)").run(special.pickup_name,special.pickup_address,special.pickup_lat,special.pickup_lng);
        s.merchant_id=Number(pickup.lastInsertRowid);
      }
      const o=db.prepare("INSERT INTO orders(code,customer_id,merchant_id,subtotal,delivery_fee,total,rider_earning,distance_km,payment_method,address,lat,lng,notes) VALUES (?,?,?,?,?,?,?,?,'ewallet',?,?,?,?)").run(row.reference,row.customer_id,s.merchant_id,s.subtotal,s.q.delivery_fee,row.amount,s.q.rider_earning,s.q.distance_km,s.address,s.lat,s.lng,s.notes);
      const oid=Number(o.lastInsertRowid);
      const add=db.prepare('INSERT INTO order_items(order_id,product_id,name,price,qty) VALUES (?,?,?,?,?)');
      for(const p of s.items)add.run(oid,p.id,p.name,p.price,p.qty);
      db.prepare("UPDATE prepaid_checkouts SET order_id=?,payment_id=?,state='paid' WHERE reference=?").run(oid,paymentId,row.reference);
      db.prepare('INSERT INTO settlement_ledger(order_id,payment_id,gross,merchant_due,rider_due,platform_gross) VALUES (?,?,?,?,?,?)').run(oid,paymentId,row.amount,s.subtotal,s.q.rider_earning,s.q.delivery_fee-s.q.rider_earning);
      if(special)db.prepare("UPDATE special_requests SET state='paid',order_id=?,pickup_merchant_id=?,updated_at=datetime('now') WHERE id=?").run(oid,s.merchant_id,special.id);
      addEvent(oid,'placed',special?'Verified special request payment received':'Verified online payment received',row.customer_id);
      created=true;return oid;
    });
    if(created)broadcastOrder(id);
    return loadOrder(id);
  }
  api.get('/checkout/pending',requireRole('customer'),h(req=>{
    const c=db.prepare("SELECT reference,checkout_url FROM prepaid_checkouts WHERE customer_id=? AND state='pending' ORDER BY created_at DESC LIMIT 1").get(req.user.id);
    return c||null;
  }));
  api.post('/checkout/:reference/verify',requireRole('customer'),async(req,res,next)=>{try{
    const c=db.prepare('SELECT * FROM prepaid_checkouts WHERE reference=? AND customer_id=?').get(req.params.reference,req.user.id);
    if(!c)fail(404,'Checkout not found');
    if(c.order_id)return res.json({status:'paid',order:loadOrder(c.order_id)});
    if(!c.session_id)return res.json({status:'pending',checkout_url:null});
    const session=await payments.retrieve(c.session_id);
    const order=finalizeCheckout(c,session);
    if(order)return res.json({status:'paid',order});
    if(session.attributes?.status==='expired'){
      tx(()=>{
        db.prepare("UPDATE prepaid_checkouts SET state='expired' WHERE reference=? AND order_id IS NULL").run(c.reference);
        db.prepare("UPDATE special_requests SET state='quoted',checkout_reference=NULL,updated_at=datetime('now') WHERE checkout_reference=? AND state='checkout'").run(c.reference);
      });
      return res.json({status:'expired'});
    }
    res.json({status:'pending',checkout_url:c.checkout_url});
  }catch(e){next(e);}});
  app.post('/webhooks/paymongo',async(req,res,next)=>{try{
    if(!payments.verify(req.rawBody,req.get('Paymongo-Signature')))return res.status(401).json({error:'Invalid signature'});
    const e=req.body?.data, a=e?.attributes||e;
    if(a?.type!=='checkout_session.payment.paid')return res.json({ok:true});
    const session=a.data;
    const c=db.prepare('SELECT * FROM prepaid_checkouts WHERE session_id=?').get(session?.id||'');
    if(!c||c.order_id)return res.json({ok:true});
    const verified=await payments.retrieve(c.session_id);
    if(!finalizeCheckout(c,verified))return res.status(503).json({error:'Payment not yet verified'});
    res.json({ok:true});
  }catch(e){next(e);}});

  api.post('/orders/:id/rate', requireRole('customer'), h((req) => {
    const o = loadOrder(req.params.id);
    if (!o || o.customer_id !== req.user.id) fail(404, 'Order not found');
    if (o.status !== 'delivered') fail(400, 'You can rate an order once it is delivered');
    if (o.rating) fail(400, 'You already rated this order');
    const rating = num(req.body?.rating, 'Rating', { min: 1, max: 5, int: true });
    const comment = str(req.body?.comment, 'Comment', { optional: true, max: 300 });
    db.prepare('UPDATE orders SET rating = ?, rating_comment = ?, updated_at = datetime(\'now\') WHERE id = ?')
      .run(rating, comment, o.id);
    broadcastOrder(o.id);
    return loadOrder(o.id);
  }));

  // ---------- shared order endpoints ----------
  api.get('/orders', requireRole(), h((req) => {
    const where = [];
    const params = [];
    if (req.user.role === 'customer') { where.push('o.customer_id = ?'); params.push(req.user.id); }
    if (req.user.role === 'rider') { where.push('o.rider_id = ?'); params.push(req.user.id); }
    if (req.user.role === 'merchant') { where.push('m.owner_id = ?'); params.push(req.user.id); }
    if (req.query.status) {
      const list = String(req.query.status).split(',').filter((s) => STATUS_LABEL[s]);
      if (list.length) { where.push(`o.status IN (${list.map(() => '?').join(',')})`); params.push(...list); }
    }
    if (req.user.role === 'admin' && req.query.q) {
      where.push('(o.code LIKE ? OR c.name LIKE ? OR m.name LIKE ?)');
      const like = `%${req.query.q}%`;
      params.push(like, like, like);
    }
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const ids = db.prepare(`SELECT o.id FROM orders o
      JOIN users c ON c.id = o.customer_id JOIN merchants m ON m.id = o.merchant_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY o.id DESC LIMIT ${limit}`).all(...params);
    return ids.map((r) => viewFor(req.user, loadOrder(r.id)));
  }));

  api.get('/orders/:id', requireRole(), h((req) => {
    const o = loadOrder(req.params.id);
    if (!o || !canSee(req.user, o)) fail(404, 'Order not found');
    return viewFor(req.user, o);
  }));

  api.post('/orders/:id/cancel', requireRole('customer', 'admin'), h((req) => {
    const o = loadOrder(req.params.id);
    if (!o || !canSee(req.user, o)) fail(404, 'Order not found');
    if (req.user.role === 'customer' && o.status !== 'placed') {
      fail(400, 'A rider is already on this order. Please contact support to cancel.');
    }
    if (['delivered', 'cancelled'].includes(o.status)) fail(400, `Order is already ${o.status}`);
    const reason = str(req.body?.reason, 'Reason', { optional: true, max: 200 }) ||
      (req.user.role === 'admin' ? 'Cancelled by support' : 'Cancelled by customer');
    tx(() => {
      db.prepare('UPDATE orders SET status = \'cancelled\', cancel_reason = ?, updated_at = datetime(\'now\') WHERE id = ?').run(reason, o.id);
      addEvent(o.id, 'cancelled', reason, req.user.id);
      db.prepare("UPDATE settlement_ledger SET state='refund_required',updated_at=datetime('now') WHERE order_id=? AND state='held'").run(o.id);
    });
    broadcastOrder(o.id);
    return loadOrder(o.id);
  }));

  // ---------- rider ----------
  api.post('/rider/status', requireRole('rider'), h((req) => {
    const online = req.body?.online ? 1 : 0;
    db.prepare('UPDATE riders SET online = ? WHERE user_id = ?').run(online, req.user.id);
    events.toRole('admin', 'riders', { id: req.user.id, online });
    return db.prepare('SELECT * FROM riders WHERE user_id = ?').get(req.user.id);
  }));

  api.post('/rider/location', requireRole('rider'), h((req) => {
    const [lat, lng] = coords(req.body?.lat, req.body?.lng);
    const accuracy = readFix(req.body)?.accuracy ?? null;
    saveRiderFix(req.user.id, { lat, lng, accuracy });
    const active = db.prepare(`SELECT o.id, o.customer_id, o.status, m.owner_id FROM orders o JOIN merchants m ON m.id = o.merchant_id
      WHERE o.rider_id = ? AND o.status IN ('accepted','picked_up','in_transit')`).all(req.user.id);
    const payload = { rider_id: req.user.id, lat, lng, accuracy };
    for (const o of active) {
      events.toUsers([o.customer_id], 'rider_location', { ...payload, order_id: o.id });
      // The store only needs to see the rider while they're on the way to collect.
      if (o.owner_id && o.status === 'accepted') events.toUsers([o.owner_id], 'rider_location', { ...payload, order_id: o.id });
    }
    events.toRole('admin', 'rider_location', payload);
    return { ok: true };
  }));

  api.get('/rider/jobs', requireRole('rider'), h((req) => {
    const ids = db.prepare(`SELECT id FROM orders WHERE status = 'placed' AND rider_id IS NULL ORDER BY id`).all();
    return ids.map(r=>viewFor(req.user,loadOrder(r.id)));
  }));

  api.post('/orders/:id/accept', requireRole('rider'), h((req) => {
    const rider = db.prepare('SELECT * FROM riders WHERE user_id = ?').get(req.user.id);
    if (!rider.online) fail(400, 'Go online first to accept jobs');
    const busy = db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE rider_id = ? AND status IN ('accepted','picked_up','in_transit')`).get(req.user.id).n;
    if (busy > 0) fail(400, 'Finish your current delivery first');
    const ok = tx(() => {
      // Conditional update makes acceptance atomic: two riders can't grab the same job.
      const r = db.prepare(`UPDATE orders SET rider_id = ?, status = 'accepted', updated_at = datetime('now')
        WHERE id = ? AND status = 'placed' AND rider_id IS NULL`).run(req.user.id, req.params.id);
      if (r.changes === 1) {
        const fix = readFix(req.body);
        saveRiderFix(req.user.id, fix);
        addEvent(Number(req.params.id), 'accepted', `${req.user.name} accepted the order`, req.user.id, fix);
      }
      return r.changes === 1;
    });
    if (!ok) fail(409, 'Sorry, this job was just taken by another rider');
    broadcastOrder(req.params.id);
    return loadOrder(req.params.id);
  }));

  api.post('/orders/:id/advance', requireRole('rider'), h((req) => {
    const o = loadOrder(req.params.id);
    if (!o || o.rider_id !== req.user.id) fail(404, 'Order not found');
    const next = RIDER_NEXT[o.status];
    if (!next) fail(400, `Order is ${o.status}; nothing to update`);
    if (next === 'picked_up' && o.merchant_owner_id && o.store_status !== 'ready') {
      fail(400, 'The store hasn’t marked this order ready yet');
    }
    if (req.body?.status && req.body.status !== next) fail(400, `Next step is ${STATUS_LABEL[next]}`);
    tx(() => {
      db.prepare(`UPDATE orders SET status = ?, updated_at = datetime('now')
        ${next === 'delivered' ? ", delivered_at = datetime('now')" : ''} WHERE id = ?`).run(next, o.id);
      const fix = readFix(req.body);
      saveRiderFix(req.user.id, fix);
      addEvent(o.id, next, null, req.user.id, fix);
      if(next==='delivered')db.prepare("UPDATE settlement_ledger SET state='payable',updated_at=datetime('now') WHERE order_id=? AND state='held'").run(o.id);
    });
    broadcastOrder(o.id);
    return loadOrder(o.id);
  }));

  api.get('/rider/earnings', requireRole('rider'), h((req) => {
    const sum = (where) => db.prepare(`SELECT COUNT(*) AS trips, COALESCE(SUM(rider_earning),0) AS earned,
      COALESCE(SUM(CASE WHEN payment_method='cod' THEN total ELSE 0 END),0) AS cod_collected
      FROM orders WHERE rider_id = ? AND status = 'delivered' ${where}`).get(req.user.id);
    const rating = db.prepare('SELECT AVG(rating) AS avg, COUNT(rating) AS n FROM orders WHERE rider_id = ? AND rating IS NOT NULL').get(req.user.id);
    return {
      today: sum("AND date(delivered_at, '+8 hours') = date('now', '+8 hours')"),
      week: sum("AND delivered_at >= datetime('now', '-7 days')"),
      all_time: sum(''),
      rating: { avg: rating.avg ? Math.round(rating.avg * 10) / 10 : null, count: rating.n },
    };
  }));

  // ---------- admin ----------
  const admin = express.Router();
  admin.use(requireRole('admin'));
  admin.get('/special-requests',h(()=>db.prepare("SELECT s.*,u.name AS customer_name FROM special_requests s JOIN users u ON u.id=s.customer_id ORDER BY CASE s.state WHEN 'requested' THEN 0 WHEN 'quoted' THEN 1 ELSE 2 END,s.id DESC LIMIT 200").all()));
  admin.post('/special-requests/:id/quote',h(req=>{
    const r=db.prepare("SELECT * FROM special_requests WHERE id=?").get(req.params.id);
    if(!r||!['requested','quoted'].includes(r.state))fail(409,'Request is not available for quotation');
    const b=req.body||{};
    if(b.confirm_review!==true)fail(400,'Confirm pickup, permitted goods, supplier availability and purchase funding');
    const [pl,pn]=coords(b.pickup_lat,b.pickup_lng),[dl,dn]=coords(b.dropoff_lat,b.dropoff_lng);
    const q=quote(getSettings(),{lat:pl,lng:pn,prep_minutes:0},dl,dn);
    if(!q.serviceable)fail(400,'Outside delivery service area');
    const amount=r.kind==='buy'?num(b.purchase_amount,'Purchase amount',{min:100,max:r.budget,int:true}):0;
    const note=str(b.quote_note,'Quote details',{min:5,max:500});
    db.prepare("UPDATE special_requests SET state='quoted',purchase_amount=?,delivery_fee=?,rider_earning=?,distance_km=?,pickup_lat=?,pickup_lng=?,dropoff_lat=?,dropoff_lng=?,quote_note=?,quoted_by=?,quote_expires_at=datetime('now','+30 minutes'),updated_at=datetime('now') WHERE id=?").run(amount,q.delivery_fee,q.rider_earning,q.distance_km,pl,pn,dl,dn,note,req.user.id,r.id);
    return db.prepare('SELECT * FROM special_requests WHERE id=?').get(r.id);
  }));
  admin.post('/special-requests/:id/decline',h(req=>{
    const note=str(req.body?.reason,'Reason',{min:3,max:500});
    const r=db.prepare("UPDATE special_requests SET state='declined',quote_note=?,updated_at=datetime('now') WHERE id=? AND state IN ('requested','quoted')").run(note,req.params.id);
    if(!r.changes)fail(409,'Request cannot be declined');
    return {ok:true};
  }));

  admin.get('/stats', h(() => {
    const today = "date(created_at, '+8 hours') = date('now', '+8 hours')"; // Manila time
    const one = (sql) => db.prepare(sql).get();
    const byStatus = {};
    for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').all()) byStatus[r.status] = r.n;
    const daily = db.prepare(`SELECT date(created_at, '+8 hours') AS day, COUNT(*) AS orders,
        COALESCE(SUM(CASE WHEN status='delivered' THEN total END),0) AS gmv
      FROM orders WHERE created_at >= datetime('now', '-7 days') GROUP BY day ORDER BY day`).all();
    return {
      orders_today: one(`SELECT COUNT(*) AS n FROM orders WHERE ${today}`).n,
      gmv_today: one(`SELECT COALESCE(SUM(total),0) AS n FROM orders WHERE status='delivered' AND ${today}`).n,
      fees_today: one(`SELECT COALESCE(SUM(delivery_fee - rider_earning),0) AS n FROM orders WHERE status='delivered' AND ${today}`).n,
      active_orders: one(`SELECT COUNT(*) AS n FROM orders WHERE status IN ('placed','accepted','picked_up','in_transit')`).n,
      waiting_for_rider: byStatus.placed || 0,
      riders_online: one(`SELECT COUNT(*) AS n FROM riders r JOIN users u ON u.id=r.user_id WHERE r.online=1 AND u.status='active'`).n,
      riders_pending: one(`SELECT COUNT(*) AS n FROM users WHERE role='rider' AND status='pending'`).n,
      merchants_pending: one(`SELECT COUNT(*) AS n FROM users WHERE role='merchant' AND status='pending'`).n,
      customers: one(`SELECT COUNT(*) AS n FROM users WHERE role='customer'`).n,
      avg_rating: one('SELECT ROUND(AVG(rating),1) AS n FROM orders WHERE rating IS NOT NULL').n,
      by_status: byStatus,
      daily,
    };
  }));

  admin.get('/users', h((req) => {
    const role = ['customer', 'rider', 'admin', 'merchant'].includes(req.query.role) ? req.query.role : null;
    const rows = db.prepare(`SELECT u.*, r.vehicle, r.plate, r.online, r.lat, r.lng, r.accuracy, r.last_seen,
        (SELECT id FROM merchants WHERE owner_id = u.id LIMIT 1) AS store_id,
        (SELECT name FROM merchants WHERE owner_id = u.id LIMIT 1) AS store_name,
        (SELECT category || ' · ' || address FROM merchants WHERE owner_id = u.id LIMIT 1) AS store_info,
        (SELECT active FROM merchants WHERE owner_id = u.id LIMIT 1) AS store_active,
        (SELECT COUNT(*) FROM orders o WHERE (o.customer_id = u.id OR o.rider_id = u.id)) AS order_count,
        (SELECT COUNT(*) FROM orders o WHERE o.rider_id = u.id AND o.status IN ('accepted','picked_up','in_transit')) AS active_jobs,
        (SELECT ROUND(AVG(rating),1) FROM orders o WHERE o.rider_id = u.id AND rating IS NOT NULL) AS rating
      FROM users u LEFT JOIN riders r ON r.user_id = u.id
      ${role ? 'WHERE u.role = ?' : ''} ORDER BY u.id DESC`).all(...(role ? [role] : []));
    return rows.map(({ password_hash, ...u }) => u);
  }));

  admin.patch('/users/:id', h((req) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    if (!u) fail(404, 'User not found');
    if (u.id === req.user.id) fail(400, 'You cannot change your own status');
    const status = req.body?.status;
    if (!['active', 'suspended'].includes(status)) fail(400, 'Status must be active or suspended');
    if(status==='active' && ['rider','merchant'].includes(u.role)){
      const reference=str(req.body?.verification_reference,'Verification record reference',{min:5,max:160});
      tx(()=>{
        db.prepare('INSERT INTO verification_reviews(user_id,reviewer_id,reference) VALUES(?,?,?)').run(u.id,req.user.id,reference);
        db.prepare('UPDATE users SET status=? WHERE id=?').run(status,u.id);
      });
    }else db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, u.id);
    if (status === 'suspended' && u.role === 'rider') db.prepare('UPDATE riders SET online = 0 WHERE user_id = ?').run(u.id);
    if (u.role === 'merchant') {
      // Approving a new business opens its store; suspending an owner closes it.
      if (status === 'suspended') db.prepare('UPDATE merchants SET active = 0 WHERE owner_id = ?').run(u.id);
      if (status === 'active' && u.status === 'pending') db.prepare('UPDATE merchants SET active = 1 WHERE owner_id = ?').run(u.id);
    }
    events.toUsers([u.id], 'account', { status });
    events.closeUser(u.id);
    return { ok: true };
  }));

  admin.post('/orders/:id/assign', h((req) => {
    const o = loadOrder(req.params.id);
    if (!o) fail(404, 'Order not found');
    if (!['placed', 'accepted'].includes(o.status)) fail(400, 'Only orders not yet picked up can be (re)assigned');
    const riderId = num(req.body?.rider_id, 'Rider', { int: true, min: 1 });
    const r = db.prepare(`SELECT u.* FROM users u JOIN riders r ON r.user_id = u.id WHERE u.id = ? AND u.role = 'rider'`).get(riderId);
    if (!r) fail(404, 'Rider not found');
    if (r.status !== 'active') fail(400, `${r.name} is not an active rider`);
    const busy = db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE rider_id = ? AND id != ? AND status IN ('accepted','picked_up','in_transit')`).get(riderId, o.id).n;
    if (busy) fail(400, `${r.name} is already on a delivery`);
    tx(() => {
      db.prepare(`UPDATE orders SET rider_id = ?, status = 'accepted', updated_at = datetime('now') WHERE id = ?`).run(riderId, o.id);
      addEvent(o.id, 'accepted', `Assigned to ${r.name} by support`, req.user.id);
    });
    broadcastOrder(o.id, { previousRiderId: o.rider_id });
    return loadOrder(o.id);
  }));

  admin.get('/settlements',h(()=>db.prepare("SELECT l.*,o.code,o.status,o.merchant_id,o.rider_id FROM settlement_ledger l JOIN orders o ON o.id=l.order_id ORDER BY l.order_id DESC LIMIT 500").all()));
  admin.post('/settlements/:id/reconcile',h(req=>{
    const l=db.prepare('SELECT * FROM settlement_ledger WHERE order_id=?').get(req.params.id);
    if(!l||!['payable','refund_required'].includes(l.state))fail(409,'Settlement not available');
    const reference=str(req.body?.reference,'Verified external transaction reference',{min:5,max:160});
    const state=l.state==='payable'?'reconciled':'refunded';
    db.prepare("UPDATE settlement_ledger SET state=?,reconciliation_ref=?,reconciled_by=?,updated_at=datetime('now') WHERE order_id=?").run(state,reference,req.user.id,l.order_id);
    return {ok:true,state};
  }));

  // Merchants
  const merchantFields = (b, partial) => {
    const out = {};
    const has = (k) => !partial || b[k] !== undefined;
    if (has('name')) out.name = str(b.name, 'Name', { max: 80 });
    if (has('category')) out.category = str(b.category, 'Category', { max: 40 });
    if (has('emoji')) out.emoji = str(b.emoji, 'Icon', { optional: true, max: 8 }) || '🍽️';
    if (has('address')) out.address = str(b.address, 'Address', { max: 200 });
    if (has('lat')) out.lat = num(b.lat, 'Latitude', { min: -90, max: 90 });
    if (has('lng')) out.lng = num(b.lng, 'Longitude', { min: -180, max: 180 });
    if (has('prep_minutes')) out.prep_minutes = num(b.prep_minutes ?? 15, 'Prep time', { min: 0, max: 180, int: true });
    if (b.active !== undefined) out.active = b.active ? 1 : 0;
    return out;
  };
  admin.post('/merchants', h((req) => {
    const f = merchantFields(req.body || {}, false);
    const r = db.prepare('INSERT INTO merchants (name, category, emoji, address, lat, lng, prep_minutes) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(f.name, f.category, f.emoji, f.address, f.lat, f.lng, f.prep_minutes);
    return db.prepare('SELECT * FROM merchants WHERE id = ?').get(r.lastInsertRowid);
  }));
  admin.patch('/merchants/:id', h((req) => {
    if(db.prepare('SELECT 1 FROM special_requests WHERE pickup_merchant_id=?').get(req.params.id))fail(403,'Internal pickup is not a marketplace store');
    const f = merchantFields(req.body || {}, true);
    const keys = Object.keys(f);
    if (!keys.length) fail(400, 'Nothing to update');
    const r = db.prepare(`UPDATE merchants SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k]), req.params.id);
    if (!r.changes) fail(404, 'Store not found');
    return db.prepare('SELECT * FROM merchants WHERE id = ?').get(req.params.id);
  }));

  // Products
  const productFields = (b, partial) => {
    const out = {};
    const has = (k) => !partial || b[k] !== undefined;
    if (has('name')) out.name = str(b.name, 'Name', { max: 80 });
    if (has('description')) out.description = str(b.description, 'Description', { optional: true, max: 200 });
    if (has('price')) out.price = Math.round(num(b.price, 'Price', { min: 0, max: 1000000 }));
    if (b.available !== undefined) out.available = b.available ? 1 : 0;
    return out;
  };
  admin.post('/merchants/:id/products', h((req) => {
    if(db.prepare('SELECT 1 FROM special_requests WHERE pickup_merchant_id=?').get(req.params.id))fail(403,'Internal pickup is not a marketplace store');
    if (!db.prepare('SELECT 1 FROM merchants WHERE id = ?').get(req.params.id)) fail(404, 'Store not found');
    const f = productFields(req.body || {}, false);
    const r = db.prepare('INSERT INTO products (merchant_id, name, description, price) VALUES (?, ?, ?, ?)')
      .run(req.params.id, f.name, f.description, f.price);
    return db.prepare('SELECT * FROM products WHERE id = ?').get(r.lastInsertRowid);
  }));
  admin.patch('/products/:id', h((req) => {
    const f = productFields(req.body || {}, true);
    const keys = Object.keys(f);
    if (!keys.length) fail(400, 'Nothing to update');
    const r = db.prepare(`UPDATE products SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k]), req.params.id);
    if (!r.changes) fail(404, 'Item not found');
    return db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  }));
  admin.delete('/products/:id', h((req) => {
    const r = db.prepare('DELETE FROM products WHERE id = ?').run(req.params.id);
    if (!r.changes) fail(404, 'Item not found');
    return { ok: true };
  }));

  // Settings
  admin.get('/settings', h(() => getSettings()));
  admin.put('/settings', h((req) => {
    const b = req.body || {};
    const rules = {
      base_fee: { min: 0, max: 100000, int: true },
      per_km_fee: { min: 0, max: 100000, int: true },
      free_km: { min: 0, max: 50 },
      rider_share_pct: { min: 0, max: 100, int: true },
      max_distance_km: { min: 1, max: 100 },
    };
    tx(() => {
      for (const [k, rule] of Object.entries(rules)) {
        if (b[k] !== undefined) db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(String(num(b[k], k, rule)), k);
      }
    });
    return getSettings();
  }));

  // ---------- business owner (merchant) ----------
  const store = express.Router();
  store.use(requireRole('merchant'));
  const myStore = (req) => {
    const m = db.prepare('SELECT * FROM merchants WHERE owner_id = ?').get(req.user.id);
    if (!m) fail(404, 'No store is linked to your account. Contact support.');
    return m;
  };
  const myProduct = (req) => {
    const p = db.prepare('SELECT p.* FROM products p JOIN merchants m ON m.id = p.merchant_id WHERE p.id = ? AND m.owner_id = ?')
      .get(req.params.id, req.user.id);
    if (!p) fail(404, 'Item not found');
    return p;
  };

  store.get('/', h((req) => {
    const m = myStore(req);
    m.products = db.prepare('SELECT * FROM products WHERE merchant_id = ? ORDER BY id').all(m.id);
    return m;
  }));

  store.patch('/', h((req) => {
    const m = myStore(req);
    const b = req.body || {};
    const f = {};
    if (b.active !== undefined) f.active = b.active ? 1 : 0;
    if (b.prep_minutes !== undefined) f.prep_minutes = num(b.prep_minutes, 'Prep time', { min: 0, max: 180, int: true });
    if (b.emoji !== undefined) f.emoji = str(b.emoji, 'Icon', { max: 8 });
    if (b.lat !== undefined || b.lng !== undefined) [f.lat, f.lng] = coords(b.lat, b.lng);
    const keys = Object.keys(f);
    if (!keys.length) fail(400, 'Nothing to update');
    db.prepare(`UPDATE merchants SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k]), m.id);
    return db.prepare('SELECT * FROM merchants WHERE id = ?').get(m.id);
  }));

  store.post('/products', h((req) => {
    const m = myStore(req);
    const f = productFields(req.body || {}, false);
    const r = db.prepare('INSERT INTO products (merchant_id, name, description, price) VALUES (?, ?, ?, ?)')
      .run(m.id, f.name, f.description, f.price);
    return db.prepare('SELECT * FROM products WHERE id = ?').get(r.lastInsertRowid);
  }));
  store.patch('/products/:id', h((req) => {
    const p = myProduct(req);
    const f = productFields(req.body || {}, true);
    const keys = Object.keys(f);
    if (!keys.length) fail(400, 'Nothing to update');
    db.prepare(`UPDATE products SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k]), p.id);
    return db.prepare('SELECT * FROM products WHERE id = ?').get(p.id);
  }));
  store.delete('/products/:id', h((req) => {
    db.prepare('DELETE FROM products WHERE id = ?').run(myProduct(req).id);
    return { ok: true };
  }));

  store.get('/stats', h((req) => {
    const m = myStore(req);
    const today = "date(created_at, '+8 hours') = date('now', '+8 hours')";
    const row = db.prepare(`SELECT
        COUNT(*) AS orders,
        COALESCE(SUM(CASE WHEN status = 'delivered' THEN subtotal END), 0) AS sales,
        COALESCE(SUM(CASE WHEN status = 'cancelled' THEN 1 END), 0) AS cancelled
      FROM orders WHERE merchant_id = ? AND ${today}`).get(m.id);
    const top = db.prepare(`SELECT oi.name, SUM(oi.qty) AS qty FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.merchant_id = ? AND o.status != 'cancelled' AND date(o.created_at, '+8 hours') = date('now', '+8 hours')
      GROUP BY oi.name ORDER BY qty DESC LIMIT 5`).all(m.id);
    const week = db.prepare(`SELECT COALESCE(SUM(subtotal), 0) AS sales, COUNT(*) AS orders FROM orders
      WHERE merchant_id = ? AND status = 'delivered' AND created_at >= datetime('now', '-7 days')`).get(m.id);
    return { today: row, week, top_items: top };
  }));

  const STORE_NEXT = { new: 'preparing', preparing: 'ready' };
  const STORE_NOTE = { preparing: 'Store accepted and is preparing the order', ready: 'Order is ready for pickup' };
  api.post('/orders/:id/store-status', requireRole('merchant'), h((req) => {
    const o = loadOrder(req.params.id);
    if (!o || o.merchant_owner_id !== req.user.id) fail(404, 'Order not found');
    if (!['placed', 'accepted'].includes(o.status)) fail(400, 'This order has already left the store or was cancelled');
    const next = STORE_NEXT[o.store_status];
    if (!next) fail(400, 'This order is already marked ready');
    if (req.body?.status && req.body.status !== next) fail(400, `Next step is ${next}`);
    tx(() => {
      db.prepare(`UPDATE orders SET store_status = ?, updated_at = datetime('now') WHERE id = ?`).run(next, o.id);
      addEvent(o.id, next, STORE_NOTE[next], req.user.id);
    });
    broadcastOrder(o.id);
    return viewFor(req.user, loadOrder(o.id));
  }));

  api.post('/orders/:id/reject', requireRole('merchant'), h((req) => {
    const o = loadOrder(req.params.id);
    if (!o || o.merchant_owner_id !== req.user.id) fail(404, 'Order not found');
    if (!['placed', 'accepted'].includes(o.status)) fail(400, 'This order can no longer be rejected');
    const why = str(req.body?.reason, 'Reason', { optional: true, max: 200 }) || 'Store unable to fulfil the order';
    const reason = `Store couldn’t take this order: ${why}`;
    tx(() => {
      db.prepare(`UPDATE orders SET status = 'cancelled', cancel_reason = ?, updated_at = datetime('now') WHERE id = ?`).run(reason, o.id);
      addEvent(o.id, 'cancelled', reason, req.user.id);
      db.prepare("UPDATE settlement_ledger SET state='refund_required',updated_at=datetime('now') WHERE order_id=? AND state='held'").run(o.id);
    });
    broadcastOrder(o.id);
    return viewFor(req.user, loadOrder(o.id));
  }));

  api.use('/store', store);
  api.use('/admin', admin);
  api.use((_req, _res, next) => next(new HttpError(404, 'Not found')));

  app.use('/api', api);
  app.use('/vendor/leaflet', express.static(path.join(__dirname, '..', 'node_modules', 'leaflet', 'dist')));
  app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError || [502,503].includes(err.status)) return res.status(err.status).json({ error: err.message });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on our side' });
  });

  return app;
}

module.exports = { createApp, STATUS_LABEL, ACTIVE_STATUSES };
