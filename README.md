# PAHALIW — Masinloc Connect prepaid delivery marketplace

The release candidate uses prepaid online checkout only. No COD. See [launch requirements](docs/LAUNCH.md). The root is the public customer storefront, with guest browsing and account-required checkout. Separate direct routes: /merchant, /rider and /admin. Node.js >=22.13, Express, persistent SQLite, Leaflet and SSE.

Run npm ci, npm test. Local demo data requires explicit SEED=1 outside production. Production must use a clean persistent database, secure secrets, HTTPS, and verified payment-provider credentials. Do not enable HATID_ACCEPT_ORDERS before the release gates in docs/LAUNCH.md are satisfied.

## Production hostname
The assigned production destination is https://pahaliw.masinloc-zambales.com. This is a deployment target, not a statement that DNS, TLS, or hosting is already active. Preserve the Masinloc Connect identity and SENZ attribution.
