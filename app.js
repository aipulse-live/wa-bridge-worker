'use strict';
/**
 * HTTP control surface for the WA bridge worker (Render / any PaaS).
 *
 *   GET  /health         -> worker state: state, number, paired, lastError
 *   GET  /pair?token=... -> asks WhatsApp for a fresh pairing code
 *   GET  /qr?token=...   -> the current pairing QR as a data URL (PNG)
 *   POST /logout?token=..-> unlinks the device and clears the session in Upstash
 *
 * CORS: the platform origin (https://www.egyptgoogle.com) may call these.
 */

const http = require('http');
const worker = require('./worker.js');

const PORT = process.env.PORT || 3000;
const PAIR_TOKEN = process.env.PAIR_TOKEN || '';
const startedAt = new Date();

const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS
  || 'https://www.egyptgoogle.com,https://egyptgoogle.com')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function corsHeaders(req) {
  const origin = req.headers.origin || '';
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function json(req, res, code, body) {
  const headers = Object.assign(
    {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
    corsHeaders(req),
  );
  res.writeHead(code, headers);
  res.end(JSON.stringify(body));
}

function tokenOk(url) {
  return Boolean(PAIR_TOKEN) && url.searchParams.get('token') === PAIR_TOKEN;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }

  if (url.pathname === '/health' || url.pathname === '/') {
    return json(req, res, 200, {
      ok: true,
      service: 'wa-bridge',
      state: worker.getState(),
      number: worker.cfg.number,
      paired: worker.isPaired(),
      lastError: worker.getLastError() || null,
      auth: worker.authBackend(),
      pairingCode: worker.getPairingCode() || null,
      pid: process.pid,
      startedAt: startedAt.toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
    });
  }

  if (url.pathname === '/pair') {
    if (!tokenOk(url)) return json(req, res, 401, { ok: false, error: 'bad token' });
    try {
      const code = await worker.requestPairingCode(true);
      if (!code) {
        return json(req, res, 503, {
          ok: false,
          error: 'no code issued (worker not connected yet or rate limited)',
          lastError: worker.getLastError() || null,
        });
      }
      return json(req, res, 200, { ok: true, code, at: new Date().toISOString(), validSeconds: 180 });
    } catch (e) {
      return json(req, res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  }

  if (url.pathname === '/qr') {
    if (!tokenOk(url)) return json(req, res, 401, { ok: false, error: 'bad token' });
    try {
      const qr = await worker.getQrDataUrl();
      if (!qr) {
        return json(req, res, 503, {
          ok: false,
          error: 'no QR available (already paired, or the socket has not produced one yet)',
          paired: worker.isPaired(),
          state: worker.getState(),
        });
      }
      return json(req, res, 200, {
        ok: true,
        qr,
        at: new Date().toISOString(),
        validSeconds: 60,
        hint: 'WhatsApp > Linked devices > Link a device > scan this QR',
      });
    } catch (e) {
      return json(req, res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  }

  if (url.pathname === '/logout') {
    if (!tokenOk(url)) return json(req, res, 401, { ok: false, error: 'bad token' });
    if (req.method !== 'POST') {
      return json(req, res, 405, { ok: false, error: 'use POST' });
    }
    try {
      await worker.logout();
      return json(req, res, 200, {
        ok: true,
        state: worker.getState(),
        paired: worker.isPaired(),
        at: new Date().toISOString(),
      });
    } catch (e) {
      return json(req, res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  }

  return json(req, res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, () => console.log('[wa-bridge] http listening on :' + PORT));

process.on('SIGTERM', () => {
  console.log('[wa-bridge] SIGTERM');
  server.close(() => process.exit(0));
});
