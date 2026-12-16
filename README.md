# wa-bridge on Render (free) + Upstash Redis (free)

Baileys WhatsApp worker for the Social Control `wa_bridge.php` endpoint, packaged to run on
Render's free web service with the WhatsApp session stored in Upstash Redis (Render's disk is
ephemeral, so creds must live outside the container).

## Endpoints

| Path | What it does |
|---|---|
| `GET /health` | worker state, number, auth backend, pairing code if one is live. No secrets. |
| `GET /pair?token=$PAIR_TOKEN` | asks WhatsApp for a fresh pairing code and returns it as JSON |

## Environment

See `.env.example`. Required: `BRIDGE_BASE_URL`, `BRIDGE_TOKEN`, `WA_NUMBER`,
`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `PAIR_TOKEN`.

Without the Upstash variables the worker falls back to a local `auth/` folder (lost on restart).

## Keeping the free service awake

Render free web services spin down after 15 minutes without inbound traffic.
Point a free external pinger (cron-job.org, UptimeRobot) at
`https://<service>.onrender.com/health` every 10 minutes. Each ping resets the idle timer and
keeps the WhatsApp socket alive; if it does spin down, the worker reconnects on the next ping
using the creds in Redis.

## First pairing

1. Deploy, wait for `/health` to answer with `"state": "pairing"`.
2. `curl "https://<service>.onrender.com/pair?token=$PAIR_TOKEN"` â `{"code":"ABCD-1234"}`
3. On the phone: WhatsApp â Linked devices â Link a device â Link with phone number â type the code
   (about 3 minutes before it rotates).
4. `/health` then shows `"state": "connected"` and the worker posts `beat`/`frame` every minute.
