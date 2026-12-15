// Server-Sent Events hub: pushes live order updates and rider locations to connected clients.
const clients = new Set(); // { res, userId, role }

function subscribe(req, res, user) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`event: hello\ndata: ${JSON.stringify({ userId: user.id, role: user.role })}\n\n`);
  const client = { res, userId: user.id, role: user.status === 'active' ? user.role : 'pending' };
  clients.add(client);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  const expiry = setTimeout(()=>res.end(), 5*60*1000);
  res.on('close', () => {
    clearTimeout(expiry);
    clearInterval(ping);
    clients.delete(client);
  });
}

function send(filter, event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) if (filter(c)) c.res.write(msg);
}

const toUsers = (ids, event, data) => {
  const set = new Set(ids.filter(Boolean).map(Number));
  send((c) => set.has(c.userId), event, data);
};
const toRole = (role, event, data) => send((c) => c.role === role, event, data);

function closeUser(id) { for (const c of clients) if(c.userId===id)c.res.end(); }

function closeAll() {
  for (const c of clients) c.res.end();
  clients.clear();
}

module.exports = { subscribe, toUsers, toRole, closeAll, closeUser };
