'use strict';
/**
 * WhatsApp worker for the Social Control wa_bridge endpoint.
 * Baileys only: no Chromium, no Puppeteer, no paid service.
 *
 * What it does
 *   - pairs the number with a phone-number pairing code (no QR)
 *   - keeps the session in ./auth (re-pair once, then it reconnects by itself)
 *   - posts a heartbeat and a frame to the bridge every minute
 *   - forwards incoming messages to /inbound in the shape the bridge expects
 *
 * It never sends outgoing messages. Sending stays controlled by the panel.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const pino = require('pino');
const {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  Browsers,
} = require('@whiskeysockets/baileys');
const { useRedisAuthState, useIoredisAuthState } = require('./auth-redis');

/* ------------------------------------------------------------------ env */

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i < 1) continue;
    const key = s.slice(0, i).trim();
    let val = s.slice(i + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

loadEnv(path.join(__dirname, '.env'));

const cfg = {
  base: (process.env.BRIDGE_BASE_URL || '').trim(),
  token: (process.env.BRIDGE_TOKEN || '').trim(),
  number: (process.env.WA_NUMBER || '').replace(/[^0-9]/g, ''),
  authDir: path.resolve(__dirname, process.env.AUTH_DIR || 'auth'),
  heartbeat: Math.max(20, parseInt(process.env.HEARTBEAT_SECONDS || '60', 10) || 60),
  frame: Math.max(20, parseInt(process.env.FRAME_SECONDS || '60', 10) || 60),
  tz: process.env.TZ_NAME || 'Africa/Cairo',
  logLevel: process.env.LOG_LEVEL || 'info',
  noWa: process.env.WA_DISABLED === '1' || process.argv.includes('--no-wa'),
  uploadMedia: process.env.UPLOAD_MEDIA !== '0',
  mediaMaxBytes: Math.max(0, parseInt(process.env.MEDIA_MAX_BYTES || '3145728', 10) || 3145728),
  pairOnly: process.argv.includes('--pair'),
};

const missing = [];
if (!cfg.base) missing.push('BRIDGE_BASE_URL');
if (!cfg.token) missing.push('BRIDGE_TOKEN');
if (!cfg.number && !cfg.noWa) missing.push('WA_NUMBER');
if (missing.length) {
  console.error('Missing settings in .env: ' + missing.join(', ') + '  (see .env.example)');
  process.exit(2);
}

const log = pino({ level: cfg.logLevel });

/* ----------------------------------------------------------------- http */

function bridgeUrl(action) {
  const u = new URL(cfg.base);
  u.searchParams.set('t', cfg.token);
  u.searchParams.set('action', action);
  return u.toString();
}

let cookieJar = '';

function cookieHeader() {
  return cookieJar ? { Cookie: cookieJar } : {};
}

function absorbCookies(res, text) {
  const pairs = [];
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const c of setCookies) {
    const kv = String(c).split(';')[0].trim();
    if (kv) pairs.push(kv);
  }
  const scripted = text.match(/document\.cookie\s*=\s*"([^"]+)"/g) || [];
  for (const s of scripted) {
    const kv = s.match(/"([^"]+)"/)[1];
    if (kv) pairs.push(kv);
  }
  const seen = new Set(cookieJar.split('; ').filter(Boolean).map((p) => p.split('=')[0]));
  for (const kv of pairs) {
    const name = kv.split('=')[0];
    if (!seen.has(name)) {
      cookieJar = cookieJar ? cookieJar + '; ' + kv : kv;
      seen.add(name);
    }
  }
}

async function post(action, body) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(bridgeUrl(action), {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, cookieHeader()),
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      const challenged = res.status === 409 || /document\.cookie/.test(text.slice(0, 300));
      if (challenged) {
        absorbCookies(res, text);
        lastErr = new Error('HTTP ' + res.status + ' challenge ' + text.slice(0, 120));
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 700));
          continue;
        }
        throw lastErr;
      }
      if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + text.slice(0, 180));
      return text;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('bridge request failed');
}

/* ------------------------------------------------------------------ png */
/* The bridge stores a frame image. Baileys has no screen, so we send a tiny
   valid PNG that carries the worker state in its text chunk.               */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function makeFramePng(note) {
  const w = 8;
  const h = 8;
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * stride + 1 + x * 3;
      raw[o] = 37;
      raw[o + 1] = 211;
      raw[o + 2] = 102;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const comment = ('worker: ' + (note || 'baileys') + ' ').padEnd(700, '.').slice(0, 700);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('tEXt', Buffer.from('Comment\0' + comment, 'latin1')),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ----------------------------------------------------------------- time */

function fmtLocal(ts) {
  const d = ts ? new Date(Number(ts) * 1000) : new Date();
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: cfg.tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const g = (k) => (parts.find((p) => p.type === k) || {}).value || '00';
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}:${g('second')}`;
}

/* ---------------------------------------------------------------- state */

let sessionState = 'starting';
let sock = null;
let lastPairAt = 0;
let pairingCode = '';
let authBackend = 'file';
let stopping = false;
let lastError = '';
let lastConnectedAt = 0;
let lastQr = '';
let lastQrAt = 0;
let loggingOut = false;
let clearAuthFn = null;
let credsRef = null;

async function sendBeat(note) {
  try {
    await post('beat', { state: sessionState, number: cfg.number, note: note || '' });
    log.debug({ state: sessionState }, 'beat ok');
  } catch (e) {
    lastError = ('bridge beat: ' + String((e && e.message) || e)).slice(0, 200);
    log.warn({ err: String(e.message || e) }, 'beat failed');
  }
}

async function sendFrame(note) {
  try {
    const png = makeFramePng(sessionState + ' ' + (note || ''));
    const res = await post('frame', {
      image_base64: png.toString('base64'),
      state: sessionState,
      number: cfg.number,
      note: note || '',
    });
    log.debug({ bytes: png.length, res }, 'frame ok');
  } catch (e) {
    lastError = ('bridge frame: ' + String((e && e.message) || e)).slice(0, 200);
    log.warn({ err: String(e.message || e) }, 'frame failed');
  }
}

/* --------------------------------------------------------------- baileys */

function messageText(m) {
  const msg = m.message || {};
  return (
    msg.conversation ||
    (msg.extendedTextMessage && msg.extendedTextMessage.text) ||
    (msg.imageMessage && msg.imageMessage.caption) ||
    (msg.videoMessage && msg.videoMessage.caption) ||
    (msg.documentMessage && msg.documentMessage.caption) ||
    ''
  ).trim();
}

/* Unwrap disappearing/view-once wrappers so the real content is inspected. */
function innerMessage(m) {
  const msg = (m && m.message) || {};
  const wrapped =
    (msg.ephemeralMessage && msg.ephemeralMessage.message) ||
    (msg.viewOnceMessage && msg.viewOnceMessage.message) ||
    (msg.viewOnceMessageV2 && msg.viewOnceMessageV2.message) ||
    (msg.documentWithCaptionMessage && msg.documentWithCaptionMessage.message);
  return wrapped || msg;
}

/* Classify an inbound message: kind, a human-readable body fallback and
   media facts the bridge can store. Text bodies stay exactly as sent. */
function describeMessage(m) {
  const msg = innerMessage(m);
  const text = messageText({ message: msg });
  const pick = (k) => (msg && msg[k]) || null;

  const media = pick('imageMessage') || pick('videoMessage') || pick('audioMessage')
    || pick('stickerMessage') || pick('documentMessage');

  let kind = 'text';
  if (pick('audioMessage')) kind = pick('audioMessage').ptt ? 'voice' : 'audio';
  else if (pick('imageMessage')) kind = 'image';
  else if (pick('videoMessage')) kind = 'video';
  else if (pick('stickerMessage')) kind = 'sticker';
  else if (pick('documentMessage')) kind = 'document';
  else if (pick('locationMessage')) kind = 'location';
  else if (pick('contactMessage') || pick('contactsArrayMessage')) kind = 'contact';
  else if (pick('reactionMessage')) kind = 'reaction';
  else if (!text) kind = 'other';

  let fallback = text;
  if (!fallback) {
    if (kind === 'voice' || kind === 'audio') {
      const secs = Number(media && media.seconds) || 0;
      fallback = '[' + (kind === 'voice' ? 'رسالة صوتية' : 'ملف صوتي') + (secs ? ' ' + secs + ' ث' : '') + ']';
    } else if (kind === 'image') fallback = '[صورة]';
    else if (kind === 'video') fallback = '[فيديو]';
    else if (kind === 'sticker') fallback = '[ستيكر]';
    else if (kind === 'document') fallback = '[ملف' + (media && media.fileName ? ': ' + media.fileName : '') + ']';
    else if (kind === 'location') fallback = '[موقع]';
    else if (kind === 'contact') fallback = '[جهة اتصال]';
    else if (kind === 'reaction') fallback = '[تفاعل]';
    else fallback = '[رسالة غير مدعومة]';
  }

  return {
    kind,
    text,
    body: fallback,
    mime: (media && media.mimetype) || '',
    seconds: media && media.seconds ? Number(media.seconds) : 0,
    fileName: (media && media.fileName) || '',
    hasMedia: Boolean(media),
  };
}

function mediaTypeFor(kind) {
  if (kind === 'voice' || kind === 'audio') return 'audio';
  if (kind === 'image' || kind === 'sticker') return 'image';
  if (kind === 'video') return 'video';
  return 'document';
}

function extForMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('ogg')) return '.ogg';
  if (m.includes('mpeg') || m.includes('mp3')) return '.mp3';
  if (m.includes('mp4')) return '.mp4';
  if (m.includes('jpeg')) return '.jpg';
  if (m.includes('png')) return '.png';
  if (m.includes('webp')) return '.webp';
  if (m.includes('pdf')) return '.pdf';
  return '';
}

function fmtCode(code) {
  const s = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length === 8 ? s.slice(0, 4) + '-' + s.slice(4) : s;
}

async function requestPairingCode() {
  if (cfg.noWa) return;
  if (Date.now() - lastPairAt < 55000) return;
  lastPairAt = Date.now();
  try {
    const code = await sock.requestPairingCode(cfg.number);
    pairingCode = fmtCode(code);
    sessionState = 'pairing';
    console.log('\n==============================================');
    console.log('  PAIRING CODE : ' + pairingCode);
    console.log('  NUMBER       : +' + cfg.number);
    console.log('  Phone: WhatsApp > Linked devices > Link a device');
    console.log('         > Link with phone number instead > type the code');
    console.log('  The code is replaced by a new one about every 3 minutes.');
    console.log('==============================================\n');
    await sendBeat('pairing code issued');
    if (cfg.pairOnly) setTimeout(() => process.exit(0), 1500);
  } catch (e) {
    lastError = ('pairing: ' + String((e && e.message) || e)).slice(0, 200);
    log.warn({ err: String(e.message || e) }, 'pairing code request failed');
  }
}

async function startSocket() {
  let authState, saveCreds;
  if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    const redis = await useRedisAuthState(process.env.AUTH_PREFIX || 'wa-bridge:', process.env.UPSTASH_REDIS_REST_URL, process.env.UPSTASH_REDIS_REST_TOKEN);
    authState = redis.state;
    saveCreds = redis.saveCreds;
    authBackend = 'redis';
    clearAuthFn = async () => {
      if (typeof redis.clearAll === 'function') await redis.clearAll();
      else await redis.reset();
    };
    log.info('auth state: Upstash Redis (REST)');
  } else if (process.env.REDIS_URL) {
    const redis = await useIoredisAuthState(process.env.AUTH_PREFIX || 'wa-bridge:', process.env.REDIS_URL);
    authState = redis.state;
    saveCreds = redis.saveCreds;
    authBackend = 'redis';
    clearAuthFn = async () => {
      if (typeof redis.clearAll === 'function') await redis.clearAll();
      else await redis.reset();
    };
    log.info('auth state: Redis (REDIS_URL)');
  } else {
    const file = await useMultiFileAuthState(cfg.authDir);
    authState = file.state;
    saveCreds = file.saveCreds;
    authBackend = 'file';
    log.info({ dir: cfg.authDir }, 'auth state: local files');
  }
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch (e) {
    log.warn({ err: String(e.message || e) }, 'version fetch failed, using library default');
  }

  credsRef = () => authState.creds;

  sock = makeWASocket({
    auth: authState,
    version,
    logger: pino({ level: 'silent' }),
    browser: (Browsers && Browsers.ubuntu && Browsers.ubuntu('Chrome')) || ['Ubuntu', 'Chrome', '22.04'],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;

    if (qr) {
      lastQr = qr;
      lastQrAt = Date.now();
    }

    if (qr && !authState.creds.registered) {
      sessionState = sessionState === 'connected' ? sessionState : 'pairing';
      await requestPairingCode();
    }

    if (connection === 'open') {
      sessionState = 'connected';
      lastConnectedAt = Date.now();
      lastError = '';
      lastQr = '';
      lastQrAt = 0;
      log.info({ number: cfg.number }, 'session open');
      await sendFrame('session open');
      await sendBeat('session open');
    }

    if (connection === 'close') {
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode
        : 0;
      const loggedOut = code === DisconnectReason.loggedOut || code === 401;
      sessionState = loggedOut ? 'logged_out' : 'reconnecting';
      lastError = 'connection closed (' + code + ')';
      log.warn({ code, loggedOut }, 'connection closed');
      await sendBeat('connection closed (' + code + ')');
      if (loggedOut) {
        console.error('\nSession was unlinked on the phone. Delete the auth folder and run --pair again.\n');
        if (loggingOut) return;
        process.exit(1);
      }
      if (stopping) return;
      setTimeout(() => {
        startSocket().catch((e) => {
          log.error({ err: String(e.message || e) }, 'restart failed');
          setTimeout(() => startSocket().catch(() => {}), 10000);
        });
      }, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return;
    const out = [];
    for (const m of messages) {
      try {
        if (!m.message || !m.key || m.key.fromMe) continue;
        const jid = m.key.remoteJid || '';
        if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) continue;
        const from = jid.split('@')[0].split(':')[0];
        const info = describeMessage(m);
        if (!from) continue;
        log.info(
          {
            from,
            kind: info.kind,
            hasText: Boolean(info.text),
            hasMedia: info.hasMedia,
            mime: info.mime || undefined,
            seconds: info.seconds || undefined,
            fileName: info.fileName || undefined,
          },
          'inbound message',
        );
        const row = {
          from,
          name: m.pushName || '',
          body: info.body,
          // the bridge has accepted more than one field name for the text;
          // send the same value under each so nothing arrives empty
          text: info.body,
          message: info.body,
          type: info.kind,
          at: fmtLocal(m.messageTimestamp),
          id: m.key.id || '',
        };
        if (info.hasMedia && cfg.uploadMedia) {
          try {
            const buf = await downloadMediaMessage(
              m,
              'buffer',
              {},
              { logger: log, reuploadRequest: sock && sock.updateMediaMessage },
            );
            if (buf && buf.length) {
              if (buf.length > cfg.mediaMaxBytes) {
                row.media_skipped = 'too large (' + buf.length + ' bytes)';
                log.warn({ from, bytes: buf.length }, 'inbound media too large, skipped');
              } else {
                row.media_base64 = buf.toString('base64');
                row.media_type = mediaTypeFor(info.kind);
                row.media_mime = info.mime || 'application/octet-stream';
                row.media_name = info.fileName || ('wa-' + (m.key.id || Date.now()) + extForMime(info.mime));
                row.media_bytes = buf.length;
                log.info({ from, kind: info.kind, bytes: buf.length, mime: row.media_mime }, 'inbound media attached');
              }
            }
          } catch (e) {
            row.media_error = String((e && e.message) || e);
            log.warn({ from, err: row.media_error }, 'inbound media download failed');
          }
        }
        row.jid = jid;
        if (jid.endsWith('@lid')) row.is_lid = true;
        if (info.mime) row.mime = info.mime;
        if (info.seconds) row.seconds = info.seconds;
        if (info.fileName) row.file_name = info.fileName;
        if (info.hasMedia) row.has_media = true;
        if (info.kind !== 'text') row.caption = info.text || '';
        if (jid.endsWith('@g.us')) row.group = true;
        out.push(row);
      } catch (e) {
        log.warn({ err: String(e.message || e) }, 'skipped a message');
      }
    }
    if (!out.length) return;
    try {
      const res = await post('inbound', { messages: out });
      log.info({ count: out.length, res }, 'inbound forwarded');
    } catch (e) {
      const hasMedia = out.some((r) => r.media_base64);
      if (hasMedia) {
        // the bridge may reject the larger payload; retry once without the bytes
        const lean = out.map((r) => {
          const c = Object.assign({}, r);
          delete c.media_base64;
          return c;
        });
        log.warn({ err: String(e.message || e) }, 'inbound with media failed, retrying without bytes');
        try {
          const res2 = await post('inbound', { messages: lean });
          log.info({ count: lean.length, res: res2, media_dropped: true }, 'inbound forwarded');
        } catch (e2) {
          log.error({ err: String(e2.message || e2) }, 'inbound failed');
        }
      } else {
        log.error({ err: String(e.message || e) }, 'inbound failed');
      }
    }
  });

  return sock;
}

/* ------------------------------------------------------------------ main */

async function main() {
  log.info({ bridge: cfg.base, number: cfg.number, noWa: cfg.noWa }, 'worker starting');

  if (!cfg.noWa) {
    await startSocket();
  } else {
    log.info('WA_DISABLED=1: endpoint self-test only');
    sessionState = 'starting';
  }

  setInterval(() => {
    if (!stopping) sendBeat('');
  }, cfg.heartbeat * 1000);

  setInterval(() => {
    if (!stopping) sendFrame('');
  }, cfg.frame * 1000);

  // keep re-issuing a pairing code while the number is not linked yet
  setInterval(() => {
    if (!stopping && !cfg.noWa && sessionState === 'pairing') requestPairingCode();
  }, 7200000);

  await sendFrame('worker started');
  await sendBeat('worker started');

  // Test hook: posts one sample inbound row so the bridge side can be checked
  // without a phone. Needs both the flag and ALLOW_SELF_TEST=1.
  if (process.argv.includes('--self-test-inbound') && process.env.ALLOW_SELF_TEST === '1') {
    const sample = {
      from: '201000000000',
      name: 'self test',
      body: 'self test message from the worker',
      at: fmtLocal(),
      id: 'self-test-' + Date.now(),
    };
    const res = await post('inbound', { messages: [sample] });
    log.info({ res }, 'self test inbound sent');
    setTimeout(() => process.exit(0), 500);
  }
}

function shutdown(sig) {
  stopping = true;
  log.info({ sig }, 'shutting down');
  try {
    if (sock && sock.end) sock.end(undefined);
  } catch (e) {}
  setTimeout(() => process.exit(0), 500);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => log.error({ err: String((e && e.message) || e) }, 'unhandled rejection'));

main().catch((e) => {
  console.error('fatal:', e && e.message ? e.message : e);
  process.exit(1);
});


/* ------------------------------------------------------- http control api */

/* ------------------------------------------------------------- sending */

/* ------------------------------------------------- send watchdog helpers */

/* A WhatsApp socket can report "connected" and still never resolve a send (zombie).
   Every send is raced against SEND_TIMEOUT_MS; on timeout the socket is torn down and
   rebuilt from the saved auth state, then the send is retried once. */
const SEND_TIMEOUT_MS = Math.max(10000, parseInt(process.env.SEND_TIMEOUT_MS || '30000', 10) || 30000);
let sendWatchdogReconnects = 0;
let sendWatchdogLastReason = '';
let reconnectInFlight = null;

function sendWatchdogState() {
  return { sendTimeoutMs: SEND_TIMEOUT_MS, reconnects: sendWatchdogReconnects, lastReason: sendWatchdogLastReason };
}

function reconnectNow(reason) {
  if (reconnectInFlight) return reconnectInFlight;
  sendWatchdogReconnects += 1;
  sendWatchdogLastReason = String(reason || '');
  reconnectInFlight = (async () => {
    log.error({ reason: String(reason || ''), count: sendWatchdogReconnects }, 'send watchdog: socket looks dead, reconnecting');
    try {
      if (sock && sock.end) sock.end(new Error('send_watchdog_reconnect'));
    } catch (e) {}
    // Do NOT open a second socket here: ending the socket fires the existing
    // connection-close handler, which restarts it after 3s. Opening one ourselves
    // created two live sessions and WhatsApp answered 440 (connection replaced).
    sessionState = 'reconnecting';
    await new Promise((r) => setTimeout(r, 500));
    log.info({ count: sendWatchdogReconnects }, 'send watchdog: socket closed, waiting for the auto-restart');
    reconnectInFlight = null;
  })();
  return reconnectInFlight;
}

async function waitForConnected(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (sock && sessionState === 'connected') return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function withSendTimeout(promise, ms) {
  let timer = null;
  return Promise.race([
    promise.finally(() => { if (timer) clearTimeout(timer); }),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error('send_timeout after ' + ms + 'ms');
        e.code = 'send_timeout';
        reject(e);
      }, ms);
    }),
  ]);
}

async function sendOnce(jid, text) {
  const sent = await withSendTimeout(sock.sendMessage(jid, { text: String(text) }), SEND_TIMEOUT_MS);
  const id = (sent && sent.key && sent.key.id) || '';
  return { id, to: jid, at: new Date().toISOString() };
}

async function sendText(to, text) {
  const raw = String(to || '').trim();
  let jid;
  let digits;
  if (raw.includes('@')) {
    // allow the platform to reply to the exact chat it received from (phone JID or LID)
    const [user, server] = raw.split('@');
    const okServer = ['s.whatsapp.net', 'lid', 'g.us', 'c.us'].includes(server);
    digits = user.replace(/[^0-9]/g, '');
    if (!okServer || digits.length < 8 || digits.length > 20) {
      const err = new Error('invalid_number');
      err.code = 'invalid_number';
      throw err;
    }
    jid = digits + '@' + server;
  } else {
    digits = raw.replace(/[^0-9]/g, '');
  }
  if (!jid && (digits.length < 8 || digits.length > 15)) {
    const err = new Error('invalid_number');
    err.code = 'invalid_number';
    throw err;
  }
  if (!text || !String(text).trim()) {
    const err = new Error('empty_text');
    err.code = 'empty_text';
    throw err;
  }
  if (cfg.noWa) {
    const err = new Error('wa_disabled');
    err.code = 'wa_disabled';
    throw err;
  }
  if (!sock || sessionState !== 'connected') {
    const err = new Error('not_connected');
    err.code = 'not_connected';
    throw err;
  }
  if (!jid) jid = digits + '@s.whatsapp.net';
  try {
    const out = await sendOnce(jid, text);
    log.info({ to: jid, chars: String(text).length, id: out.id }, 'outbound message sent');
    return { messageId: out.id, to: jid, at: out.at };
  } catch (e) {
    if (e && e.code === 'send_timeout') {
      log.warn({ to: jid, timeoutMs: SEND_TIMEOUT_MS }, 'send watchdog: send did not return, reconnecting');
      await reconnectNow('send timeout after ' + SEND_TIMEOUT_MS + 'ms');
      await waitForConnected(25000);
      try {
        const out2 = await sendOnce(jid, text);
        log.info({ to: jid, id: out2.id }, 'outbound message sent after reconnect');
        return { messageId: out2.id, to: jid, at: out2.at, reconnected: true };
      } catch (e2) {
        log.error({ to: jid, err: String((e2 && e2.message) || e2) }, 'outbound message failed after reconnect');
        const err2 = new Error('send_failed_after_reconnect: ' + String((e2 && e2.message) || e2));
        err2.code = 'send_failed';
        throw err2;
      }
    }
    log.warn({ to: jid, err: String((e && e.message) || e) }, 'outbound message failed');
    const err = new Error('send_failed: ' + String((e && e.message) || e));
    err.code = 'send_failed';
    throw err;
  }
}

/* --------------------------------------------------------- qr + logout */

async function getQrDataUrl() {
  if (!lastQr) return null;
  if (Date.now() - lastQrAt > 60000) return null;
  const QRCode = require('qrcode');
  return QRCode.toDataURL(lastQr, { margin: 1, width: 320 });
}

async function logout() {
  loggingOut = true;
  stopping = true;
  lastError = '';
  try {
    if (sock && typeof sock.logout === 'function') await sock.logout();
  } catch (e) {
    lastError = 'logout: ' + String((e && e.message) || e);
  }
  try {
    if (clearAuthFn) await clearAuthFn();
  } catch (e) {
    lastError = 'clear auth: ' + String((e && e.message) || e);
  }
  try {
    if (sock && sock.end) sock.end(undefined);
  } catch (e) {}
  sock = null;
  credsRef = null;
  lastQr = '';
  lastQrAt = 0;
  pairingCode = '';
  lastPairAt = 0;
  sessionState = 'logged_out';
  stopping = false;
  loggingOut = false;
  setTimeout(() => {
    startSocket().catch((e) => log.error({ err: String((e && e.message) || e) }, 'restart after logout failed'));
  }, 1500);
}

/* Watchdog: if the socket is stuck (not connected, not pairing) for too long,
   exit on purpose so the host restarts the container instead of idling dead. */
const watchdogMinutes = Math.max(0, parseInt(process.env.WATCHDOG_MINUTES || '5', 10) || 5);
if (!cfg.noWa && watchdogMinutes > 0) {
  const bootAt = Date.now();
  setInterval(() => {
    if (loggingOut) return;
    if (sessionState === 'connected' || sessionState === 'pairing' || sessionState === 'logged_out') return;
    const since = Math.max(bootAt, lastConnectedAt || 0);
    const stuckMinutes = (Date.now() - since) / 60000;
    if (stuckMinutes >= watchdogMinutes) {
      log.error({ state: sessionState, stuckMinutes: Math.round(stuckMinutes) }, 'watchdog: socket stuck, exiting for a restart');
      try {
        if (sock && sock.end) sock.end(undefined);
      } catch (e) {}
      setTimeout(() => process.exit(1), 500);
    }
  }, 60000);
}

function getQr() {
  if (!lastQr) return null;
  if (Date.now() - lastQrAt > 60000) return null;
  return lastQr;
}

module.exports = {
  cfg,
  // force=true ignores the 55s throttle so /pair always returns a fresh code
  requestPairingCode: async (force) => {
    if (force) lastPairAt = 0;
    await requestPairingCode();
    return pairingCode;
  },
  getState: () => sessionState,
  getPairingCode: () => pairingCode,
  getLastError: () => lastError,
  isPaired: () => {
    try {
      if (sessionState === 'connected') return true;
      const c = credsRef && credsRef();
      return Boolean(c && c.registered);
    } catch (e) {
      return false;
    }
  },
  getQr,
  getQrDataUrl,
  logout,
  sendText,
  sendWatchdogState,
  authBackend: () => authBackend,
};
