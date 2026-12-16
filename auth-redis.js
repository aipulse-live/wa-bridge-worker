'use strict';
/**
 * Baileys auth state backed by Upstash Redis over its REST API.
 * Works on hosts with an ephemeral filesystem (Render free, etc.).
 *
 * Env: UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
 */

const { initAuthCreds, BufferJSON } = require('@whiskeysockets/baileys');

function makeClient(url, token, prefix) {
  const base = url.replace(/\/$/, '');
  const key = (k) => encodeURIComponent(prefix + k);

  async function get(k) {
    const r = await fetch(`${base}/get/${key(k)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!r.ok) throw new Error('redis get ' + r.status + ' ' + (await r.text()).slice(0, 120));
    const j = await r.json();
    if (!j || j.result == null) return null;
    return JSON.parse(j.result, BufferJSON.reviver);
  }

  async function set(k, value) {
    const body = JSON.stringify(value, BufferJSON.replacer);
    const r = await fetch(`${base}/set/${key(k)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
      body,
    });
    if (!r.ok) throw new Error('redis set ' + r.status + ' ' + (await r.text()).slice(0, 120));
  }

  async function del(k) {
    await fetch(`${base}/del/${key(k)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  async function clearAll() {
    let cursor = '0';
    do {
      const r = await fetch(`${base}/scan/${encodeURIComponent(cursor)}/match/${encodeURIComponent(prefix + '*')}/count/100`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!r.ok) throw new Error('redis scan ' + r.status + ' ' + (await r.text()).slice(0, 120));
      const j = await r.json();
      const result = (j && j.result) || [];
      cursor = String(result[0] || '0');
      const keys = result[1] || [];
      if (keys.length) {
        const delRes = await fetch(`${base}/del/${keys.map(encodeURIComponent).join('/')}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!delRes.ok) throw new Error('redis del ' + delRes.status + ' ' + (await delRes.text()).slice(0, 120));
      }
    } while (cursor !== '0');
  }

  return { get, set, del, clearAll };
}

async function useRedisAuthState(prefix, url, token) {
  const store = makeClient(url, token, prefix);
  const creds = (await store.get('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {};
          for (const id of ids) {
            const v = await store.get(`keys:${type}:${id}`);
            if (v != null) out[id] = type === 'app-state-sync-key' ? v : v;
          }
          return out;
        },
        set: async (data) => {
          for (const type of Object.keys(data)) {
            for (const id of Object.keys(data[type] || {})) {
              const v = data[type][id];
              if (v == null) await store.del(`keys:${type}:${id}`);
              else await store.set(`keys:${type}:${id}`, v);
            }
          }
        },
      },
    },
    saveCreds: () => store.set('creds', creds),
    reset: async () => { await store.del('creds'); },
    clearAll: () => store.clearAll(),
  };
}

module.exports = { useRedisAuthState };

/* ---------------------------------------------------------------- ioredis */

function useIoredisAuthState(prefix, url) {
  const Redis = require('ioredis');
  const client = new Redis(url, { maxRetriesPerRequest: 3, lazyConnect: false });
  const k = (x) => prefix + x;

  async function get(key) {
    const raw = await client.get(k(key));
    if (raw == null) return null;
    return JSON.parse(raw, BufferJSON.reviver);
  }
  async function set(key, value) {
    await client.set(k(key), JSON.stringify(value, BufferJSON.replacer));
  }
  async function del(key) {
    await client.del(k(key));
  }

  const credsPromise = (async () => (await get('creds')) || initAuthCreds())();

  return credsPromise.then((creds) => ({
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {};
          for (const id of ids) {
            const v = await get(`keys:${type}:${id}`);
            if (v != null) out[id] = v;
          }
          return out;
        },
        set: async (data) => {
          for (const type of Object.keys(data)) {
            for (const id of Object.keys(data[type] || {})) {
              const v = data[type][id];
              if (v == null) await del(`keys:${type}:${id}`);
              else await set(`keys:${type}:${id}`, v);
            }
          }
        },
      },
    },
    saveCreds: () => set('creds', creds),
    reset: async () => { await del('creds'); },
    clearAll: async () => {
      let cursor = '0';
      do {
        const [next, keys] = await client.scan(cursor, 'MATCH', prefix + '*', 'COUNT', 100);
        cursor = next;
        if (keys.length) await client.del(keys);
      } while (cursor !== '0');
    },
  }));
}

module.exports = { useRedisAuthState, useIoredisAuthState };
