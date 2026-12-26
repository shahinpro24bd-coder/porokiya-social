'use strict';
// dnjbook realtime service: WebSocket push for chat messages + notifications.
// Connect: ws://localhost:8081/ws?userId=<id>&token=<session token>
// Token is validated against go-api GET /api/me when GO_API_URL is set.
// go-api pushes events via POST /internal/publish (X-Realtime-Secret header).
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 8081);
const GO_API_URL = (process.env.GO_API_URL || '').replace(/\/$/, '');
const SECRET = process.env.REALTIME_SECRET || '';

const rooms = new Map(); // userId -> Set<ws>

function send(ws, payload) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

function publish(userId, event, data) {
  const set = rooms.get(String(userId));
  if (!set) return 0;
  let delivered = 0;
  for (const ws of set) {
    send(ws, { event, data, time: Date.now() });
    delivered += 1;
  }
  return delivered;
}

async function validateToken(token) {
  if (!GO_API_URL) return null; // dev mode: no go-api to check against
  const res = await fetch(`${GO_API_URL}/api/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const body = await res.json().catch(() => null);
  return body && body.user ? body.user : null;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/health') {
    let sockets = 0;
    for (const set of rooms.values()) sockets += set.size;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, users: rooms.size, sockets, backend: 'node-realtime' }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/internal/publish') {
    if (SECRET && req.headers['x-realtime-secret'] !== SECRET) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'bad secret' }));
      return;
    }
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try {
        const { userId, event, data } = JSON.parse(raw || '{}');
        if (!userId || !event) throw new Error('userId and event required');
        const delivered = publish(userId, event, data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, delivered }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(err.message || err) }));
      }
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'not found' }));
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', async (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  let userId = url.searchParams.get('userId') || '';
  const token = url.searchParams.get('token') || '';
  try {
    if (token && GO_API_URL) {
      const user = await validateToken(token);
      if (!user) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      userId = String(user.id);
    }
  } catch {
    socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    socket.destroy();
    return;
  }
  if (!userId) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.userId = userId;
    if (!rooms.has(userId)) rooms.set(userId, new Set());
    rooms.get(userId).add(ws);
    send(ws, { event: 'connected', data: { userId }, time: Date.now() });
    ws.on('message', (raw) => {
      // Client -> server events: ping, typing. Chat messages go through
      // go-api POST /api/messages so they are saved in MySQL first.
      try {
        const msg = JSON.parse(String(raw));
        if (msg.event === 'ping') send(ws, { event: 'pong', time: Date.now() });
        if (msg.event === 'typing' && msg.toUserId) {
          publish(msg.toUserId, 'typing', { fromUserId: userId });
        }
      } catch { /* ignore bad frames */ }
    });
    const cleanup = () => {
      const set = rooms.get(userId);
      if (set) {
        set.delete(ws);
        if (set.size === 0) rooms.delete(userId);
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });
});

// Drop dead sockets.
const heartbeat = setInterval(() => {
  for (const set of rooms.values()) {
    for (const ws of set) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }
}, 30000);
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
});
server.on('close', () => clearInterval(heartbeat));

server.listen(PORT, () => {
  console.log(`dnjbook node-realtime listening on :${PORT}`);
});
