// SQLite storage using Node's built-in driver (no native build step needed).
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const { hashPassword } = require('./auth');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'hatid.db');

function open() {
  if (DB_PATH !== ':memory:') fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  migrate(db);
  seed(db);
  if (process.env.NODE_ENV === 'production') {
    const old=db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status IN ('placed','accepted','picked_up','in_transit') AND id NOT IN (SELECT order_id FROM prepaid_checkouts WHERE order_id IS NOT NULL)").get().n;
    if(old)throw new Error('Unverified legacy active orders: reconcile before production');
    const demo = db.prepare("SELECT password_hash FROM users WHERE email LIKE '%@hatid.app'").all();
    if (demo.some(u => require('./auth').verifyPassword('password123', u.password_hash))) throw new Error('Demo credentials detected; use a clean production database');
  }
  return db;
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      role TEXT NOT NULL CHECK (role IN ('customer','rider','admin','merchant')),
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      phone TEXT,
      password_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending','suspended')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS riders (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      vehicle TEXT NOT NULL DEFAULT 'motorcycle',
      plate TEXT,
      online INTEGER NOT NULL DEFAULT 0,
      lat REAL, lng REAL,
      accuracy REAL,
      last_seen TEXT
    );
    CREATE TABLE IF NOT EXISTS merchants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      emoji TEXT NOT NULL DEFAULT '🍽️',
      address TEXT NOT NULL,
      lat REAL NOT NULL, lng REAL NOT NULL,
      prep_minutes INTEGER NOT NULL DEFAULT 15,
      active INTEGER NOT NULL DEFAULT 1,
      owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      merchant_id INTEGER NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      price INTEGER NOT NULL CHECK (price >= 0),
      available INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      customer_id INTEGER NOT NULL REFERENCES users(id),
      merchant_id INTEGER NOT NULL REFERENCES merchants(id),
      rider_id INTEGER REFERENCES users(id),
      status TEXT NOT NULL DEFAULT 'placed'
        CHECK (status IN ('placed','accepted','picked_up','in_transit','delivered','cancelled')),
      subtotal INTEGER NOT NULL,
      delivery_fee INTEGER NOT NULL,
      total INTEGER NOT NULL,
      rider_earning INTEGER NOT NULL,
      distance_km REAL NOT NULL,
      payment_method TEXT NOT NULL CHECK (payment_method IN ('cod','ewallet')),
      address TEXT NOT NULL,
      lat REAL NOT NULL, lng REAL NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      rating INTEGER, rating_comment TEXT,
      cancel_reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      delivered_at TEXT,
      store_status TEXT NOT NULL DEFAULT 'new' CHECK (store_status IN ('new','preparing','ready'))
    );
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
    CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
    CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(rider_id);
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      product_id INTEGER,
      name TEXT NOT NULL,
      price INTEGER NOT NULL,
      qty INTEGER NOT NULL CHECK (qty > 0)
    );
    CREATE TABLE IF NOT EXISTS order_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      actor_id INTEGER,
      lat REAL, lng REAL, accuracy REAL,  -- where the rider was when they tapped this step
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  upgrade(db);
  db.exec(`CREATE TABLE IF NOT EXISTS prepaid_checkouts (
    reference TEXT PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES users(id),
    session_id TEXT UNIQUE, checkout_url TEXT, snapshot TEXT NOT NULL,
    amount INTEGER NOT NULL, order_id INTEGER UNIQUE REFERENCES orders(id),
    payment_id TEXT UNIQUE, state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','paid','expired')), created_at TEXT NOT NULL DEFAULT(datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS special_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK(kind IN ('buy','pickup')), pickup_name TEXT NOT NULL, pickup_address TEXT NOT NULL,
    dropoff_address TEXT NOT NULL, instructions TEXT NOT NULL, budget INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'requested' CHECK(state IN ('requested','quoted','checkout','paid','declined','cancelled')),
    purchase_amount INTEGER, delivery_fee INTEGER, rider_earning INTEGER, distance_km REAL,
    pickup_lat REAL,pickup_lng REAL,dropoff_lat REAL,dropoff_lng REAL, quote_note TEXT, quoted_by INTEGER REFERENCES users(id),
    quote_expires_at TEXT, checkout_reference TEXT UNIQUE REFERENCES prepaid_checkouts(reference),
    order_id INTEGER UNIQUE REFERENCES orders(id),pickup_merchant_id INTEGER UNIQUE REFERENCES merchants(id),
    created_at TEXT NOT NULL DEFAULT(datetime('now')),updated_at TEXT NOT NULL DEFAULT(datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_special_customer ON special_requests(customer_id,state);
  CREATE TABLE IF NOT EXISTS customer_consents(user_id INTEGER NOT NULL REFERENCES users(id),policy_version TEXT NOT NULL,accepted_at TEXT NOT NULL DEFAULT(datetime('now')),PRIMARY KEY(user_id,policy_version));
  CREATE TABLE IF NOT EXISTS verification_reviews(
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), reviewer_id INTEGER NOT NULL REFERENCES users(id),
    reference TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT(datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS settlement_ledger(
    order_id INTEGER PRIMARY KEY REFERENCES orders(id), payment_id TEXT NOT NULL UNIQUE,
    gross INTEGER NOT NULL, merchant_due INTEGER NOT NULL, rider_due INTEGER NOT NULL, platform_gross INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'held' CHECK(state IN ('held','payable','refund_required','reconciled','refunded')),
    reconciliation_ref TEXT, reconciled_by INTEGER REFERENCES users(id), updated_at TEXT NOT NULL DEFAULT(datetime('now'))
  );`);
  if(!db.prepare('PRAGMA table_info(prepaid_checkouts)').all().some(c=>c.name==='state')) db.exec("ALTER TABLE prepaid_checkouts ADD COLUMN state TEXT NOT NULL DEFAULT 'pending'");

}

// Bring databases created by earlier versions up to the current schema.
function upgrade(db) {
  const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  if (!cols('merchants').includes('owner_id')) {
    db.exec('ALTER TABLE merchants ADD COLUMN owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
  }
  for (const c of ['lat', 'lng', 'accuracy']) {
    if (!cols('order_events').includes(c)) db.exec(`ALTER TABLE order_events ADD COLUMN ${c} REAL`);
  }
  if (!cols('riders').includes('accuracy')) db.exec('ALTER TABLE riders ADD COLUMN accuracy REAL');
  if (!cols('orders').includes('store_status')) {
    db.exec(`ALTER TABLE orders ADD COLUMN store_status TEXT NOT NULL DEFAULT 'new' CHECK (store_status IN ('new','preparing','ready'))`);
  }
  // SQLite can't alter a CHECK constraint in place, so rebuild users if it predates the merchant role.
  const usersSql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'users'").get().sql;
  if (!usersSql.includes("'merchant'")) {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    db.exec(`CREATE TABLE users_new ${usersSql.slice(usersSql.indexOf('(')).replace("'admin')", "'admin','merchant')")}`);
    db.exec('INSERT INTO users_new SELECT * FROM users; DROP TABLE users; ALTER TABLE users_new RENAME TO users;');
    db.exec('COMMIT');
    db.exec('PRAGMA foreign_keys = ON');
  }
}

const DEFAULT_SETTINGS = {
  base_fee: 4900,        // ₱49.00 (all money is stored in centavos)
  per_km_fee: 1000,      // ₱10.00 per km after the first 2 km
  free_km: 2,
  rider_share_pct: 80,   // rider keeps 80% of the delivery fee
  max_distance_km: 15,
};

function seed(db) {
  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insertSetting.run(k, String(v));

  const count = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (process.env.NODE_ENV === 'production' && process.env.SEED === '1') throw new Error('Demo seeding forbidden in production');
  if (count > 0) return;
  if (process.env.SEED !== '1') {
    const email = process.env.ADMIN_EMAIL, password = process.env.ADMIN_PASSWORD;
    if (email || password || process.env.NODE_ENV === 'production') {
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !password || password.length < 16 || password.length > 100) throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (16–100 characters) for first startup');
      db.prepare("INSERT INTO users(role,name,email,password_hash,status) VALUES('admin','Hatid administrator',?,?,'active')").run(email.toLowerCase(),hashPassword(password));
    }
    return;
  }

  const addUser = db.prepare(
    'INSERT INTO users (role, name, email, phone, password_hash, status) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const pw = hashPassword('password123');
  addUser.run('admin', 'Ops Admin', 'admin@hatid.app', '09170000000', pw, 'active');
  addUser.run('customer', 'Maria Santos', 'customer@hatid.app', '09171234567', pw, 'active');
  const owner = addUser.run('merchant', 'Nena Bautista', 'store@hatid.app', '09178880000', pw, 'active');
  const owner2 = addUser.run('merchant', 'Carlo Lim', 'newstore@hatid.app', '09178881111', pw, 'pending');
  const r1 = addUser.run('rider', 'Jun Dela Cruz', 'rider@hatid.app', '09179876543', pw, 'active');
  const r2 = addUser.run('rider', 'Paolo Reyes', 'rider2@hatid.app', '09175551234', pw, 'active');
  const r3 = addUser.run('rider', 'Ana Villanueva', 'newrider@hatid.app', '09175550000', pw, 'pending');
  const addRider = db.prepare('INSERT INTO riders (user_id, vehicle, plate, lat, lng) VALUES (?, ?, ?, ?, ?)');
  addRider.run(r1.lastInsertRowid, 'motorcycle', 'NCR 1234', 14.5547, 121.0244);
  addRider.run(r2.lastInsertRowid, 'bicycle', null, 14.5605, 121.0300);
  addRider.run(r3.lastInsertRowid, 'motorcycle', 'NCR 7788', null, null);

  // Sample merchants around Makati / BGC, Metro Manila.
  const addMerchant = db.prepare(
    'INSERT INTO merchants (name, category, emoji, address, lat, lng, prep_minutes) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const addProduct = db.prepare(
    'INSERT INTO products (merchant_id, name, description, price) VALUES (?, ?, ?, ?)'
  );
  const merchants = [
    ['Lola Nena’s Kusina', 'Filipino', '🍲', 'Legazpi Village, Makati', 14.5560, 121.0170, 20, [
      ['Chicken Adobo Rice Bowl', 'Slow-braised in cane vinegar and garlic', 18500],
      ['Pork Sinigang', 'Sour tamarind broth, good for two', 32000],
      ['Kare-Kare', 'Oxtail in peanut sauce with bagoong', 39500],
      ['Halo-Halo', 'Ube, leche flan, shaved ice', 14500],
    ]],
    ['Daily Grind Coffee', 'Coffee', '☕', 'Salcedo Village, Makati', 14.5598, 121.0230, 8, [
      ['Spanish Latte', 'Double shot, condensed milk', 16500],
      ['Iced Americano', 'Single origin Benguet beans', 13000],
      ['Ensaymada', 'Butter, sugar, aged cheese', 9500],
      ['Ube Cheese Pandesal (4 pcs)', 'Baked this morning', 12000],
    ]],
    ['Sari-Sari Express', 'Grocery', '🛒', 'Poblacion, Makati', 14.5650, 121.0300, 10, [
      ['Rice 5kg', 'Well-milled', 29500],
      ['Eggs (1 dozen)', 'Medium', 11500],
      ['Drinking Water 6L', 'Purified', 8500],
      ['Instant Noodles (5-pack)', 'Assorted flavors', 7500],
    ]],
    ['Botika Plus', 'Pharmacy', '💊', 'Bel-Air, Makati', 14.5620, 121.0280, 5, [
      ['Paracetamol 500mg (10 tabs)', 'For fever and pain', 6000],
      ['Vitamin C 500mg (30 caps)', 'Daily immune support', 25000],
      ['Face Masks (box of 50)', '3-ply', 18000],
    ]],
  ];
  for (const [name, cat, emoji, addr, lat, lng, prep, products] of merchants) {
    const m = addMerchant.run(name, cat, emoji, addr, lat, lng, prep);
    for (const [pn, pd, price] of products) addProduct.run(m.lastInsertRowid, pn, pd, price);
  }
  // Lola Nena's is run by a business owner who uses the store app; the others are managed by admins.
  db.prepare("UPDATE merchants SET owner_id = ? WHERE name LIKE 'Lola Nena%'").run(owner.lastInsertRowid);
  // A store waiting for approval: hidden from customers until an admin approves its owner.
  const pendingStore = db.prepare(
    'INSERT INTO merchants (name, category, emoji, address, lat, lng, prep_minutes, active, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)'
  ).run('Kanto Bakery', 'Bakery', '🥐', 'San Antonio Village, Makati', 14.5655, 121.0150, 10, owner2.lastInsertRowid);
  addProduct.run(pendingStore.lastInsertRowid, 'Pandesal (10 pcs)', 'Fresh every morning', 5000);
}

module.exports = { open, DEFAULT_SETTINGS };
