'use strict';

const logger = require('../core/logger').createServiceLogger('MOBILE');
const config = require('../core/config');

const MAX_CONTENT_LENGTH = 20000;
const STATUS_INTERVAL_MS = 10000;

const ALLOWED_ACTIONS = new Set([
  'overlay.show',
  'overlay.hide',
  'overlay.content',
  'overlay.move',
  'overlay.opacity',
  'overlay.clickthrough',
  'overlay.status'
]);

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function finiteNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Dispatches commands received from the phone to the existing window manager.
 * It deliberately does not own any window lifecycle logic of its own: every
 * action goes through the same public methods the desktop UI already uses, so
 * existing window behaviour (including screen-share guards) stays intact.
 */
class MobileControlManager {
  constructor({ relay, windowManager }) {
    this.relay = relay;
    this.windowManager = windowManager;
    this.statusTimer = null;

    if (this.relay) {
      this.relay.on('command', (payload) => this.handleCommand(payload));
      this.relay.on('connected', () => this.pushStatus());
    }
  }

  start() {
    if (this.statusTimer) return;
    this.statusTimer = setInterval(() => this.pushStatus(), STATUS_INTERVAL_MS);
  }

  stop() {
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
  }

  pushStatus() {
    if (!this.relay || !this.relay.isConnected) return;
    let windows = {};
    try {
      windows = this.windowManager.getWindowStats().windows || {};
    } catch (_) { /* keep empty */ }
    this.relay.sendStatus({
      connected: true,
      interactive: this.windowManager.isInteractive !== false,
      windows,
      at: Date.now()
    });
  }

  async handleCommand(payload) {
    if (!payload || typeof payload !== 'object') return;

    const id = payload.id;
    const action = String(payload.action || '');
    const params = payload.params && typeof payload.params === 'object' ? payload.params : {};

    if (!ALLOWED_ACTIONS.has(action)) {
      logger.warn('Rejected unknown mobile command', { action });
      this.reply(id, false, 'Unknown command');
      return;
    }

    try {
      await this.execute(action, params);
      this.reply(id, true);
      this.pushStatus();
    } catch (err) {
      logger.error('Mobile command failed', { action, error: err.message });
      this.reply(id, false, err.message);
    }
  }

  reply(id, ok, error) {
    if (!this.relay) return;
    this.relay.sendResult(id, ok, error);
  }

  async execute(action, params) {
    const wm = this.windowManager;

    switch (action) {
      case 'overlay.show': {
        await wm.showMainWindow();
        return;
      }

      case 'overlay.hide': {
        wm.hideAllWindows();
        return;
      }

      case 'overlay.content': {
        const content = String(params.content ?? '').slice(0, MAX_CONTENT_LENGTH);
        if (!content.trim()) throw new Error('Content is empty');
        const metadata = {
          source: 'mobile',
          skill: params.skill || config.get('app.name'),
          mobileAt: Date.now()
        };
        wm.showLLMResponse(content, metadata);
        return;
      }

      case 'overlay.move': {
        const mainWindow = wm.getWindow('main');
        if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Overlay window unavailable');

        if (params.x !== undefined && params.y !== undefined) {
          const display = require('electron').screen.getDisplayNearestPoint(
            require('electron').screen.getCursorScreenPoint()
          );
          const area = display.workArea || display.bounds;
          const [width, height] = mainWindow.getSize();
          const x = clamp(finiteNumber(params.x, area.x), area.x, area.x + area.width - width);
          const y = clamp(finiteNumber(params.y, area.y), area.y, area.y + area.height - height);
          mainWindow.setPosition(Math.round(x), Math.round(y));
          if (wm.bindWindows && typeof wm.positionBoundWindows === 'function') {
            // Keep bound windows aligned only if the main window is the anchor.
            wm.boundWindowsPosition = { x: Math.round(x), y: Math.round(y) };
          }
        } else {
          const dx = clamp(finiteNumber(params.dx, 0), -5000, 5000);
          const dy = clamp(finiteNumber(params.dy, 0), -5000, 5000);
          if (typeof wm.moveBoundWindows === 'function') wm.moveBoundWindows(dx, dy);
          else {
            const [x, y] = mainWindow.getPosition();
            mainWindow.setPosition(x + dx, y + dy);
          }
        }
        return;
      }

      case 'overlay.opacity': {
        const opacity = clamp(finiteNumber(params.opacity, 1), 0.1, 1);
        for (const type of ['main', 'llmResponse']) {
          const win = wm.getWindow(type);
          if (win && !win.isDestroyed()) win.setOpacity(opacity);
        }
        return;
      }

      case 'overlay.clickthrough': {
        const clickthrough = Boolean(params.enabled);
        wm.setInteractive(!clickthrough);
        return;
      }

      case 'overlay.status': {
        this.pushStatus();
        return;
      }

      default:
        throw new Error('Unsupported command');
    }
  }
}

module.exports = MobileControlManager;
