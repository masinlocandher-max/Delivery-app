const fs = require('node:fs');
const https = require('node:https');
const { open } = require('./db');
const { createApp } = require('./app');

const PORT = Number(process.env.PORT) || 3000;
const db = open();
const app = createApp(db);

// Phones only share GPS with https pages (plain http works on localhost only).
// Set HTTPS_KEY and HTTPS_CERT to PEM files to serve https, e.g. for testing on a phone over Wi-Fi.
const { HTTPS_KEY, HTTPS_CERT } = process.env;
const server = HTTPS_KEY && HTTPS_CERT
  ? https.createServer({ key: fs.readFileSync(HTTPS_KEY), cert: fs.readFileSync(HTTPS_CERT) }, app)
  : app;
const scheme = HTTPS_KEY && HTTPS_CERT ? 'https' : 'http';

server.listen(PORT, () => {
  console.log(`Hatid is running on ${scheme}://localhost:${PORT}`);
  console.log('  Customer: /customer   Business: /merchant   Rider: /rider   Admin: /admin');
  if (scheme === 'http') console.log('  Note: phones need https for GPS. See README → "Open it on your phone".');
});
