'use strict';

const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const logger = require('../core/logger').createServiceLogger('RELAY');

const ALLOWED_MESSAGE_TYPES = new Set([
  'auth:ok', 'auth:error', 'command', 'result', 'status',
  'peer:join', 'peer:leave', 'pong', 'error'
]);

const MAX_PAYLOAD_BYTES = 65536;
const HEARTBEAT_MS = 25000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;

function normalizeUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  return value.replace(/\/$/, '');
}

/**
 * Desktop-side WebSocket relay client.
 *
 * Reads configuration from environment (or a persisted pairing file):
 *   MOBILE_RELAY_URL   - ws:// or wss:// relay base URL
 *   MOBILE_RELAY_ROOM  - room identifier shared with the phone
 *   MOBILE_RELAY_TOKEN - shared secret (generated + persisted when omitted)
 *
 * The client never routes API keys or LLM content through the relay unless a
 * command handler explicitly asks it to.
 */
class RelayClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.ws = null;
    this.started = false;
    this.authenticated = false;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.reconnectAttempts = 0;
    this.pairingPath = options.pairingPath || null;
    this.pairing = this.loadPairing(options);

    this.url = normalizeUrl(options.url || process.env.MOBILE_RELAY_URL || this.pairing.url);
    this.room = String(options.room || process.env.MOBILE_RELAY_ROOM || this.pairing.room || '').trim();
    this.token = String(options.token || process.env.MOBILE_RELAY_TOKEN || this.pairing.token || '').trim();
  }

  loadPairing(options) {
    const fallback = { url: '', room: '', token: '' };
    const file = options.pairingPath;
    if (!file) return fallback;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        url: String(parsed.url || ''),
        room: String(parsed.room || ''),
        token: String(parsed.token || '')
      };
    } catch (_) {
      return fallback;
    }
  }

  persistPairing() {
    if (!this.pairingPath) return;
    try {
      fs.mkdirSync(path.dirname(this.pairingPath), { recursive: true });
      fs.writeFileSync(
        this.pairingPath,
        JSON.stringify({ url: this.url, room: this.room, token: this.token }, null, 2),
        { mode: 0o600 }
      );
    } catch (err) {
      logger.warn('Could not persist mobile pairing file', { error: err.message });
    }
  }

  get isConnected() {
    return Boolean(this.ws && this.ws.readyState === 1 && this.authenticated);
  }

  getPairingInfo() {
    return { url: this.url, room: this.room, token: this.token };
  }

  start() {
    if (this.started) return;

    if (!this.url || !this.room) {
      logger.info('Mobile relay not configured; remote control disabled');
      return;
    }
    if (!this.token) {
      this.token = crypto.randomBytes(18).toString('hex');
      logger.info('Generated mobile relay token (see pairing info)');
    }
    this.persistPairing();

    this.started = true;
    this.connect();
    this.heartbeatTimer = setInterval(() => {
      this.send({ type: 'ping' });
    }, HEARTBEAT_MS);
  }

  connect() {
    if (!this.started || !this.url) return;
    let WebSocketImpl;
    try {
      WebSocketImpl = require('ws');
    } catch (_) {
      logger.error('ws package is required for mobile relay; run npm install');
      return;
    }

    this.authenticated = false;
    let ws;
    try {
      ws = new WebSocketImpl(this.url, { handshakeTimeout: 10000 });
    } catch (err) {
      logger.warn('Failed to create relay socket', { error: err.message });
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.on('open', () => {
      this.reconnectAttempts = 0;
      this.send({
        type: 'auth',
        room: this.room,
        token: this.token,
        role: 'desktop'
      });
    });

    ws.on('message', (raw) => this.handleMessage(raw));
    ws.on('close', () => {
      this.authenticated = false;
      if (this.started) this.scheduleReconnect();
    });
    ws.on('error', (err) => {
      logger.debug('Relay socket error', { error: err.message });
    });
  }

  handleMessage(raw) {
    let msg;
    try {
      const text = raw.toString();
      if (Buffer.byteLength(text, 'utf8') > MAX_PAYLOAD_BYTES) return;
      msg = JSON.parse(text);
    } catch (_) {
      return;
    }
    if (!msg || typeof msg !== 'object' || !ALLOWED_MESSAGE_TYPES.has(msg.type)) return;

    if (msg.type === 'auth:ok') {
      this.authenticated = true;
      logger.info('Mobile relay connected', { room: this.room, peers: msg.peers });
      this.emit('connected', { peers: msg.peers });
      return;
    }
    if (msg.type === 'auth:error') {
      this.authenticated = false;
      logger.warn('Mobile relay authentication failed', { error: msg.error });
      this.emit('auth-error', { error: msg.error });
      return;
    }
    if (msg.type === 'error') {
      logger.debug('Relay error', { error: msg.error });
      return;
    }
    if (msg.type === 'pong' || msg.type === 'peer:join' || msg.type === 'peer:leave') return;

    if (msg.type === 'command') {
      this.emit('command', msg.payload);
      return;
    }
    if (msg.type === 'result' || msg.type === 'status') {
      this.emit(msg.type, msg.payload);
    }
  }

  send(obj) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch (err) {
      logger.debug('Relay send failed', { error: err.message });
      return false;
    }
  }

  sendResult(id, ok, error) {
    return this.send({
      type: 'result',
      payload: { id, ok: Boolean(ok), error: error ? String(error) : null }
    });
  }

  sendStatus(status) {
    if (!this.isConnected) return false;
    return this.send({ type: 'status', payload: status });
  }

  scheduleReconnect() {
    if (this.reconnectTimer || !this.started) return;
    const delay = Math.min(
      RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts),
      RECONNECT_MAX_MS
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  stop() {
    this.started = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch (_) { /* ignore */ }
      this.ws = null;
    }
    this.authenticated = false;
    this.removeAllListeners();
  }
}

module.exports = RelayClient;
