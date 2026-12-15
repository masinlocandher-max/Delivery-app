# Hatid — delivery platform

One backend, four apps:

| App | URL | Who it's for |
| --- | --- | --- |
| Customer app | `/customer` | Browse stores, order, pay COD or e-wallet, track the rider live, rate the delivery |
| Business owner app | `/merchant` | Receive orders with a sound alert, accept or decline, mark preparing → ready, manage menu, sold-out items, opening and prep time, see daily sales |
| Rider app | `/rider` | Go online, accept jobs, update each step, share location, see earnings |
| Admin console | `/admin` | Live dashboard and map, dispatch and reassign, approve riders and business owners, manage stores, menus and pricing |

## Run it

Requires Node.js 22.13 or newer (it uses Node's built-in SQLite, so nothing native to compile).

```bash
npm install
npm start          # http://localhost:3000
npm test           # API tests for the full order lifecycle
```

Demo accounts (password `password123` for all):

| Role | Email |
| --- | --- |
| Customer | `customer@hatid.app` |
| Business owner (Lola Nena’s Kusina) | `store@hatid.app` |
| Business owner awaiting approval (Kanto Bakery) | `newstore@hatid.app` |
| Rider | `rider@hatid.app`, `rider2@hatid.app` |
| Rider awaiting approval | `newrider@hatid.app` |
| Admin | `admin@hatid.app` |

To see the whole flow, open the apps in separate browser windows: sign in as the rider and go online, order from **Lola Nena’s Kusina** as the customer, accept it as the rider, accept and mark it ready as the business owner, then step it through to delivered. Every screen updates live. In the rider app, **Simulate GPS** moves the rider toward the next stop so the customer's map moves even on a desktop.

## Open it on your phone

Phones only share GPS with **https** pages; plain `http://` works for location only on `localhost`. To try the apps on a phone on the same Wi-Fi:

```bash
# one-time: make a local certificate (mkcert avoids browser warnings: https://github.com/FiloSottile/mkcert)
mkcert -install && mkcert 192.168.1.20 localhost      # use your computer's Wi-Fi IP
HTTPS_KEY=192.168.1.20+1-key.pem HTTPS_CERT=192.168.1.20+1.pem npm start
```

Then open `https://192.168.1.20:3000/customer/` on the phone. Without https the apps still work, but every GPS feature shows "Location needs a secure (https://) connection" — riders can then go online without GPS or use the demo simulator. For a public launch, put the app behind a host that provides https.

## How an order moves

```
placed ──► accepted ──► picked_up ──► in_transit ──► delivered
   │           │
   └───────────┴──► cancelled   (customer: only while "placed"; admin: any time before delivery)
```

- **placed**: the order appears on every online rider's job board.
- **accepted**: the first rider to tap *Accept* wins. Acceptance is a single conditional update, so two riders can never take the same job. Admins can also assign or reassign a rider until pickup.
- A rider holds one active delivery at a time and must be online to accept.

Stores run by a business owner also have a kitchen status that moves alongside the order:

```
new ──► preparing ──► ready        (business owner)
 └──────────┴──► rejected → order cancelled with the store's reason
```

The rider can't mark the order picked up until the store marks it **ready**. Stores without an owner account are managed by admins and skip this step.

Business owners sign up in the business app. The store is created closed and hidden; approving the owner in **Admin → Businesses** opens it. Suspending an owner closes their store. Owners only see their own store's orders and never see customer phone numbers.

## GPS

Every app uses the device's location (browsers only share it over HTTPS, or on `localhost`). Each map has a 📍 button that shows where you are.

| App | What GPS does |
| --- | --- |
| Customer | Stores are sorted nearest-first with distance and arrival time. Checkout starts the drop-off pin at the customer's GPS and warns when the signal is too weak to trust. |
| Rider | Location is required to go online (or the demo simulator). A status pill shows accuracy and how fresh the fix is. The job screen shows live distance to the next stop and "You've arrived". Accept, pick-up, on-the-way and delivered taps are stamped with the rider's GPS position; tapping far from the store or drop-off asks the rider to confirm. |
| Business owner | Set the pickup pin from the phone's GPS while standing at the store. Order tickets show how far away the assigned rider is. |
| Admin | Riders list shows each rider's last GPS fix and flags riders who are online but haven't sent a location in 2 minutes. Order timelines show where each step was tapped and flag pick-ups or deliveries more than 300 m (plus GPS error) from where they should be. |

GPS stamps are evidence for disputes, not proof: phones can be wrong by tens of metres indoors, and location can be faked on a rooted phone. Use the flags to decide what to look into, not to penalise riders automatically.

## Money and pricing

All amounts are stored as integer centavos. Prices are always read from the database when an order is placed; the client's prices are ignored.

Delivery fee = base fee + per-km fee for each km beyond the included distance. Distance is straight-line × 1.3 to approximate city roads. The rider earns a set percentage of the delivery fee. Admins change these rules on the **Pricing** page, which also previews what customers pay and riders earn. Changes apply to new orders only.

## Project layout

```
server/
  index.js     starts the HTTP server
  app.js       all API routes (auth, catalog, orders, rider, admin)
  db.js        SQLite schema and demo data
  auth.js      scrypt password hashing and signed session tokens
  events.js    Server-Sent Events hub for live updates
  pricing.js   distance and fee rules
public/
  index.html   landing page linking the three apps
  customer/ merchant/ rider/ admin/   app shells
  assets/js/   core.js (shared helpers), geo.js (device GPS), map.js (Leaflet), one file per app
  assets/css/app.css
test/api.test.js
```

Configuration via environment variables: `PORT` (default 3000), `DB_PATH` (default `data/hatid.db`), `APP_SECRET` (token signing key; generated and saved to `data/secret.key` if not set), `SEED=0` to skip demo data.

## Before going live

This is a working product foundation, not a finished production launch. These need real decisions or third-party accounts:

- **Payments**: "E-wallet" only marks an order as prepaid. Connect a payment provider (e.g. GCash/Maya via a gateway) and confirm payment before dispatch.
- **Store payouts**: the business app shows sales, but settling money with stores (commission, payout schedule) still needs a decision and a payment process.
- **Business verification**: approval exists, but there's no document upload (DTI/SEC, Mayor’s permit, BIR).
- **Notifications**: live updates work while an app is open. Push notifications or SMS need a provider.
- **Maps**: map tiles come from the public OpenStreetMap servers, which are not meant for heavy commercial traffic. Use a paid tile provider at scale, and a routing API if you want road distances instead of the 1.3× estimate.
- **Rider verification**: the approval flow exists, but there's no document upload (license, OR/CR, NBI clearance).
- **Hosting**: SQLite suits a single server. Move to Postgres when you need several servers. Serve over HTTPS (geolocation requires it on phones), set `APP_SECRET`, and add rate limiting on sign-in.
- **Legal**: privacy notice and consent under the Data Privacy Act, terms of service, and rider agreements.
