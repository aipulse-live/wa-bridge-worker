'use strict';
/**
 * Render (and any PaaS) entry point for the WA bridge worker.
 *
 *   GET /health          -> worker state, no secrets
 *   GET /pair?token=...  -> asks WhatsApp for a fresh pairing code and returns it
 *
 * The real worker starts as soon as this file loads it.
 */

const http = require('http');
const worker = require('./worker.js');

const PORT = process.env.PORT || 3000;
const PAIR_TOKEN = process.env.PAIR_TOKEN || '';
const startedAt = new Date();

function json(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(s);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/health' || url.pathname === '/') {
    return json(res, 200, {
      ok: true,
      service: 'wa-bridge',
      state: worker.getState(),
      number: worker.cfg.number,
      auth: worker.authBackend(),
      pairingCode: worker.getPairingCode() || null,
      pid: process.pid,
      startedAt: startedAt.toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
    });
  }

  if (url.pathname === '/pair') {
    if (!PAIR_TOKEN || url.searchParams.get('token') !== PAIR_TOKEN) {
      return json(res, 401, { ok: false, error: 'bad token' });
    }
    try {
      const code = await worker.requestPairingCode(true);
      if (!code) return json(res, 503, { ok: false, error: 'no code issued (worker not connected yet or rate limited)' });
      return json(res, 200, { ok: true, code, at: new Date().toISOString(), validSeconds: 180 });
    } catch (e) {
      return json(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  }

  return json(res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, () => console.log('[wa-bridge] http listening on :' + PORT));

process.on('SIGTERM', () => {
  console.log('[wa-bridge] SIGTERM');
  server.close(() => process.exit(0));
});
