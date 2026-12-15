const { open } = require('./db');
const { createApp } = require('./app');

const PORT = Number(process.env.PORT) || 3000;
const db = open();
const app = createApp(db);

app.listen(PORT, () => {
  console.log(`Hatid is running on http://localhost:${PORT}`);
  console.log('  Customer app: /customer   Rider app: /rider   Admin console: /admin');
});
