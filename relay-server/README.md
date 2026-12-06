# Mobile Control Relay

A tiny room-based WebSocket relay used by the desktop app and the mobile
control page (`webapp/control.html`). It forwards commands from a `mobile`
client to the `desktop` client in the same room, and status back the other way.

## Run locally

```bash
cd relay-server
npm install
RELAY_TOKEN='a-long-random-secret' npm start
```

Default bind is `0.0.0.0:8787` (override with `RELAY_PORT` / `RELAY_HOST`).

For multiple rooms, replace `RELAY_TOKEN` with a JSON map:

```bash
RELAY_ROOMS='{"room-one":"secret-one","room-two":"secret-two"}' npm start
```

## Deploy behind TLS

Browsers require `wss://` on HTTPS pages. Put the relay behind a TLS reverse
proxy (Caddy, nginx, Cloudflare Tunnel, etc.) that forwards to port 8787 and
set `MOBILE_RELAY_URL=wss://your-domain` on the desktop app. Never expose the
relay without a strong token; anyone with the room + token can issue commands.

## Health check

`GET /healthz` returns `{"ok":true,"rooms":N}`.
