'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const STORAGE_KEY = 'opencluely-relay-settings';

  const els = {
    url: $('relay-url'),
    room: $('relay-room'),
    token: $('relay-token'),
    connect: $('btn-connect'),
    disconnect: $('btn-disconnect'),
    dot: $('dot'),
    status: $('status-text'),
    log: $('log'),
    content: $('content'),
    opacity: $('opacity'),
    opacityValue: $('opacity-value')
  };

  let socket = null;
  let nextId = 1;
  const pending = new Map();

  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      els.url.value = saved.url || '';
      els.room.value = saved.room || '';
      els.token.value = saved.token || '';
    } catch (_) { /* ignore corrupt storage */ }
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        url: els.url.value.trim(),
        room: els.room.value.trim(),
        token: els.token.value
      }));
    } catch (_) { /* storage may be disabled */ }
  }

  function log(message) {
    const time = new Date().toLocaleTimeString();
    els.log.textContent = `[${time}] ${message}\n` + els.log.textContent;
  }

  function setStatus(state, text) {
    els.dot.className = 'dot' + (state ? ' ' + state : '');
    els.status.textContent = text;
  }

  function sendCommand(action, params) {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      log('Not connected.');
      return;
    }
    const id = String(nextId++);
    pending.set(id, action);
    socket.send(JSON.stringify({ type: 'command', payload: { id, action, params: params || {} } }));
  }

  function connect() {
    const url = els.url.value.trim().replace(/\/$/, '');
    const room = els.room.value.trim();
    const token = els.token.value;
    if (!url || !room || !token) {
      log('Fill in relay URL, room and token first.');
      return;
    }
    if (!/^wss?:\/\//i.test(url)) {
      log('Relay URL must start with ws:// or wss://.');
      return;
    }
    saveSettings();

    if (socket) {
      try { socket.close(); } catch (_) { /* ignore */ }
    }

    setStatus('', 'Connecting…');
    socket = new WebSocket(url);

    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ type: 'auth', room, token, role: 'mobile' }));
    });

    socket.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch (_) { return; }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'auth:ok') {
        setStatus('on', 'Connected');
        log('Connected to relay.');
        els.connect.disabled = true;
        els.disconnect.disabled = false;
        return;
      }
      if (msg.type === 'auth:error') {
        setStatus('err', 'Auth failed');
        log('Authentication failed: ' + (msg.error || 'unknown'));
        return;
      }
      if (msg.type === 'result') {
        const result = msg.payload || {};
        const action = pending.get(result.id) || 'command';
        pending.delete(result.id);
        log(`${action}: ${result.ok ? 'ok' : 'error — ' + (result.error || 'unknown')}`);
        return;
      }
      if (msg.type === 'status') {
        const payload = msg.payload || {};
        log(`Desktop status: ${payload.interactive ? 'interactive' : 'click-through'}`);
        return;
      }
      if (msg.type === 'error') {
        log('Relay error: ' + (msg.error || 'unknown'));
      }
    });

    socket.addEventListener('close', () => {
      setStatus('', 'Disconnected');
      els.connect.disabled = false;
      els.disconnect.disabled = true;
      log('Disconnected from relay.');
    });

    socket.addEventListener('error', () => {
      setStatus('err', 'Connection error');
      log('WebSocket error.');
    });
  }

  function disconnect() {
    if (socket) {
      try { socket.close(); } catch (_) { /* ignore */ }
      socket = null;
    }
  }

  els.connect.addEventListener('click', connect);
  els.disconnect.addEventListener('click', disconnect);

  $('btn-show').addEventListener('click', () => sendCommand('overlay.show'));
  $('btn-hide').addEventListener('click', () => sendCommand('overlay.hide'));
  $('btn-click-on').addEventListener('click', () => sendCommand('overlay.clickthrough', { enabled: true }));
  $('btn-click-off').addEventListener('click', () => sendCommand('overlay.clickthrough', { enabled: false }));

  const STEP = 20;
  $('btn-up').addEventListener('click', () => sendCommand('overlay.move', { dx: 0, dy: -STEP }));
  $('btn-down').addEventListener('click', () => sendCommand('overlay.move', { dx: 0, dy: STEP }));
  $('btn-left').addEventListener('click', () => sendCommand('overlay.move', { dx: -STEP, dy: 0 }));
  $('btn-right').addEventListener('click', () => sendCommand('overlay.move', { dx: STEP, dy: 0 }));

  els.opacity.addEventListener('input', () => {
    els.opacityValue.textContent = els.opacity.value + '%';
  });
  $('btn-opacity').addEventListener('click', () => {
    sendCommand('overlay.opacity', { opacity: Number(els.opacity.value) / 100 });
  });

  $('btn-content').addEventListener('click', () => {
    const content = els.content.value;
    if (!content.trim()) {
      log('Enter some content first.');
      return;
    }
    sendCommand('overlay.content', { content });
  });

  loadSettings();
})();
