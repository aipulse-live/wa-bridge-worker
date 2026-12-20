'use strict';
/**
 * HTTP control surface for the WA bridge worker (Render / any PaaS).
 *
 *   GET  /ping           -> "ok" (tiny body for keep-alive pingers)
 *   GET  /health         -> public: ok, state, paired (no numbers). With X-Bridge-Token: adds number.
 *   GET  /pair?token=... -> asks WhatsApp for a fresh pairing code
 *   GET  /qr?token=...   -> the current pairing QR as a data URL (PNG)
 *   POST /logout?token=..-> unlinks the device and clears the session in Upstash
 *   POST /send?token=... -> sends a WhatsApp text message: {"to":"2010...","text":"..."}
 *
 * CORS: the platform origin (https://www.egyptgoogle.com) may call these.
 */

const http = require('http');
const crypto = require('crypto');
const worker = require('./worker.js');

const PORT = process.env.PORT || 3000;
const PAIR_TOKEN = process.env.PAIR_TOKEN || '';
const startedAt = new Date();

const sendStats = {
  total: 0,
  ok: 0,
  failed: 0,
  lastAt: null,
  lastTo: null,
  lastError: null,
  since: new Date().toISOString(),
};

const reqStats = { total: 0, lastAt: null, lastPath: null, lastStatus: null };

function noteRequest(req, status) {
  try {
    reqStats.total += 1;
    reqStats.lastAt = new Date().toISOString();
    reqStats.lastPath = String(req.url || '').split('?')[0];
    reqStats.lastStatus = status;
    console.log(
      JSON.stringify({
        msg: 'http',
        at: new Date().toISOString(),
        method: req.method,
        path: String(req.url || '').split('?')[0],
        status,
        ip: (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress,
        ua: String(req.headers['user-agent'] || '').slice(0, 90),
      }),
    );
  } catch (e) {}
}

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
  noteRequest(req, code);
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

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function tokenOk(url) {
  return Boolean(PAIR_TOKEN) && url.searchParams.get('token') === PAIR_TOKEN;
}

// Server-to-server auth for /health details: token travels in a header, never in the URL.
function headerTokenOk(req) {
  const direct = String(req.headers['x-bridge-token'] || '').trim();
  const auth = String(req.headers.authorization || '');
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const given = direct || bearer;
  if (!PAIR_TOKEN || !given) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(PAIR_TOKEN, 'utf8');
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }

  if (url.pathname === '/ping') {
    // tiny body on purpose: keep-alive pingers reject large responses
    noteRequest(req, 200);
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, corsHeaders(req)));
    return res.end('ok');
  }

  if (url.pathname === '/health' || url.pathname === '/') {
    // Public body is deliberately minimal: no numbers, no pairing code, no counters.
    const body = {
      ok: true,
      service: 'wa-bridge',
      state: worker.getState(),
      paired: worker.isPaired(),
      uptimeSeconds: Math.round(process.uptime()),
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
    };
    if (headerTokenOk(req)) {
      body.number = worker.cfg.number;
    }
    return json(req, res, 200, body);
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
      const raw = worker.getQr();
      if (!raw) {
        return json(req, res, 404, {
          ok: false,
          error: 'no qr right now (already linked, or worker not ready)',
          paired: worker.isPaired(),
          state: worker.getState(),
        });
      }
      const png = await worker.getQrDataUrl();
      return json(req, res, 200, {
        ok: true,
        qr: raw,
        png,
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

  if (url.pathname === '/send') {
    if (!tokenOk(url)) return json(req, res, 401, { ok: false, error: 'bad token' });
    if (req.method !== 'POST') return json(req, res, 405, { ok: false, error: 'use POST' });
    let body = '';
    try {
      body = await readBody(req, 65536);
    } catch (e) {
      return json(req, res, 413, { ok: false, error: 'body too large' });
    }
    let payload = null;
    try {
      payload = JSON.parse(body || '{}');
    } catch (e) {
      return json(req, res, 400, { ok: false, error: 'invalid_json' });
    }
    const to = payload && (payload.to || payload.number || payload.phone);
    const text = payload && (payload.text || payload.message || payload.body);
    if (!to) return json(req, res, 400, { ok: false, error: 'missing_to' });
    if (!text) return json(req, res, 400, { ok: false, error: 'missing_text' });
    if (String(text).length > 4096) {
      return json(req, res, 413, { ok: false, error: 'text_too_long', maxChars: 4096 });
    }
    sendStats.total += 1;
    sendStats.lastTo = String(to);
    sendStats.lastAt = new Date().toISOString();
    try {
      const out = await worker.sendText(to, text);
      sendStats.ok += 1;
      sendStats.lastError = null;
      return json(req, res, 200, { ok: true, messageId: out.messageId, to: out.to, at: out.at });
    } catch (e) {
      const code = (e && e.code) || 'send_failed';
      const status = code === 'not_connected' || code === 'wa_disabled' ? 503 : code === 'send_failed' ? 502 : 400;
      sendStats.failed += 1;
      sendStats.lastError = code + ': ' + String((e && e.message) || e);
      return json(req, res, status, { ok: false, error: code, detail: String((e && e.message) || e) });
    }
  }

  return json(req, res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, () => console.log('[wa-bridge] http listening on :' + PORT));

process.on('SIGTERM', () => {
  console.log('[wa-bridge] SIGTERM');
  server.close(() => process.exit(0));
});
