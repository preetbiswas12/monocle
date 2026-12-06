'use strict';

/**
 * Minimal room-based WebSocket relay.
 *
 * Protocol
 * --------
 * 1. Client connects and sends:
 *      { type: 'auth', room, token, role: 'desktop' | 'mobile' }
 * 2. Server replies:
 *      { type: 'auth:ok', role, peers }  |  { type: 'auth:error', error }
 * 3. Mobile sends commands:
 *      { type: 'command', payload: { id, action, params } }
 *    Server forwards to desktop peers as:
 *      { type: 'command', from: <socketId>, payload }
 * 4. Desktop replies with results:
 *      { type: 'result', payload: { id, ok, error? } }
 *    Server forwards to mobile peers.
 * 5. Desktop sends status broadcasts:
 *      { type: 'status', payload: { ... } }
 *    Server forwards to mobile peers.
 *
 * Configuration (environment):
 *   RELAY_PORT       - listen port (default 8787)
 *   RELAY_HOST       - bind host (default 0.0.0.0)
 *   RELAY_TOKEN      - shared secret used for every room
 *   RELAY_ROOMS      - optional JSON object mapping room -> token
 *   RELAY_MAX_BYTES  - max inbound message size (default 65536)
 */

const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.RELAY_PORT || 8787);
const HOST = process.env.RELAY_HOST || '0.0.0.0';
const SHARED_TOKEN = process.env.RELAY_TOKEN || '';
const MAX_BYTES = Number(process.env.RELAY_MAX_BYTES || 65536);

let ROOM_TOKENS = {};
if (process.env.RELAY_ROOMS) {
  try {
    ROOM_TOKENS = JSON.parse(process.env.RELAY_ROOMS);
  } catch (err) {
    console.error('[relay] RELAY_ROOMS is not valid JSON:', err.message);
    process.exit(1);
  }
}

if (!SHARED_TOKEN && Object.keys(ROOM_TOKENS).length === 0) {
  console.error('[relay] Set RELAY_TOKEN or RELAY_ROOMS before starting.');
  process.exit(1);
}

/** @type {Map<string, Map<string, {ws: WebSocket, role: string, id: string}>>} */
const rooms = new Map();
let nextSocketId = 1;

function roomForToken(room, token) {
  if (Object.prototype.hasOwnProperty.call(ROOM_TOKENS, room)) {
    return ROOM_TOKENS[room] === token;
  }
  return Boolean(SHARED_TOKEN) && token === SHARED_TOKEN;
}

function safeSend(ws, obj) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(obj));
  } catch (_) {
    /* ignore send failures; close handler cleans up */
  }
}

function peersIn(room, role) {
  const peers = rooms.get(room);
  if (!peers) return [];
  const result = [];
  for (const client of peers.values()) {
    if (!role || client.role === role) result.push(client);
  }
  return result;
}

function broadcast(room, role, message, excludeId) {
  for (const peer of peersIn(room, role)) {
    if (peer.id !== excludeId) safeSend(peer.ws, message);
  }
}

function disconnect(ws) {
  const meta = ws.__relay;
  if (!meta || !meta.room) return;
  const peers = rooms.get(meta.room);
  if (peers) {
    peers.delete(meta.id);
    if (peers.size === 0) rooms.delete(meta.room);
    else {
      for (const peer of peers.values()) {
        safeSend(peer.ws, { type: 'peer:leave', role: meta.role, peers: peers.size });
      }
    }
  }
  meta.room = null;
}

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

const wss = new WebSocketServer({ server, maxPayload: MAX_BYTES });

wss.on('connection', (ws) => {
  ws.__relay = { id: String(nextSocketId++), room: null, role: null, alive: true };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return safeSend(ws, { type: 'error', error: 'Invalid JSON' });
    }
    if (!msg || typeof msg !== 'object') {
      return safeSend(ws, { type: 'error', error: 'Invalid message' });
    }

    const meta = ws.__relay;

    if (msg.type === 'auth') {
      if (meta.room) return; // already authenticated
      const room = String(msg.room || '').trim();
      const token = String(msg.token || '');
      const role = String(msg.role || '');
      if (!room || room.length > 128) {
        return safeSend(ws, { type: 'auth:error', error: 'Invalid room' });
      }
      if (!['desktop', 'mobile'].includes(role)) {
        return safeSend(ws, { type: 'auth:error', error: 'Invalid role' });
      }
      if (!roomForToken(room, token)) {
        return safeSend(ws, { type: 'auth:error', error: 'Unauthorized' });
      }

      meta.room = room;
      meta.role = role;
      if (!rooms.has(room)) rooms.set(room, new Map());
      rooms.get(room).set(meta.id, { ws, role, id: meta.id });

      const peers = rooms.get(room).size;
      safeSend(ws, { type: 'auth:ok', role, peers });
      broadcast(room, null, { type: 'peer:join', role, peers }, meta.id);
      console.log(`[relay] ${role} joined room ${room} (${peers} peers)`);
      return;
    }

    if (!meta.room) {
      return safeSend(ws, { type: 'error', error: 'Not authenticated' });
    }

    if (msg.type === 'ping') {
      return safeSend(ws, { type: 'pong', at: Date.now() });
    }

    if (msg.type === 'command') {
      if (meta.role !== 'mobile') return;
      return broadcast(meta.room, 'desktop', {
        type: 'command',
        from: meta.id,
        payload: msg.payload
      });
    }

    if (msg.type === 'result') {
      if (meta.role !== 'desktop') return;
      return broadcast(meta.room, 'mobile', {
        type: 'result',
        from: meta.id,
        payload: msg.payload
      });
    }

    if (msg.type === 'status') {
      if (meta.role !== 'desktop') return;
      return broadcast(meta.room, 'mobile', {
        type: 'status',
        from: meta.id,
        payload: msg.payload
      });
    }

    safeSend(ws, { type: 'error', error: 'Unknown message type' });
  });

  ws.on('close', () => disconnect(ws));
  ws.on('error', () => disconnect(ws));
});

// Drop half-open connections every 30s.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      disconnect(ws);
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) { /* ignore */ }
  }
}, 30000);

wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, HOST, () => {
  console.log(`[relay] listening on ws://${HOST}:${PORT}`);
});
