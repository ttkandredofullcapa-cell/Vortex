'use strict';
/* =====================================================================
   VORTEX · keys com validade / 1 dispositivo por vez / inspeção + contas por e-mail
   Sem dependências. Como ligar no server.js (ANTES das outras rotas):

       const vortexKeys = require('./vortex-keys');
       app.use(vortexKeys());

   Onde guardar os dados (escolha UM):
     - Upstash Redis (grátis, recomendado no Render free):
         UPSTASH_REDIS_REST_URL  e  UPSTASH_REDIS_REST_TOKEN
     - Arquivo JSON em disco: VX_DATA_DIR=/pasta/com/disco/persistente
       (no Render free o disco é apagado a cada deploy/reinício!)
   ===================================================================== */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/* chave pública ANTIGA (códigos que já existem) e NOVA (login jontex). Só a NOVA manda no painel. */
const PUB_OLD = { kty: 'EC', crv: 'P-256', x: 'm7xqLSc-XTnGYcwJ3WFBUGmrM4NxJkn2vvqlQivCHJ8', y: 'MHLpHvkEs2Ax4Tb1hzhI2dIcsKMqhpzCTsgQFW_Q-5w' };
const PUB_NEW = { kty: 'EC', crv: 'P-256', x: 'tsZjUyqTMmvaOm92XVkAyPASXHatyisaXmQkNpSptNU', y: 'cWKKKVS9hvXUjZQUVS0CfcDA8kBKwP87ur0t1s2JnTI' };
const toKey = j => crypto.createPublicKey({ key: j, format: 'jwk' });
const VERIFY_KEYS = [toKey(PUB_NEW), toKey(PUB_OLD)];
const ADMIN_KEYS = [toKey(PUB_NEW)];

const LOCK_MS = 150000;           // sem sinal por 2,5 min => o aparelho "solta" a key
const MAX_BODY = 600000;
const MAX_SAVE = 400000;

/* ---------- armazenamento ---------- */
function makeStore() {
  const U = process.env.UPSTASH_REDIS_REST_URL, T = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (U && T) {
    const H = { Authorization: 'Bearer ' + T };
    return {
      kind: 'upstash',
      async get(k) {
        const r = await fetch(U.replace(/\/$/, '') + '/get/' + encodeURIComponent(k), { headers: H });
        const j = await r.json();
        return j && j.result ? JSON.parse(j.result) : null;
      },
      async set(k, v) {
        const r = await fetch(U.replace(/\/$/, ''), { method: 'POST', headers: H, body: JSON.stringify(['SET', k, JSON.stringify(v)]) });
        if (!r.ok) throw new Error('upstash ' + r.status);
      }
    };
  }
  const dir = process.env.VX_DATA_DIR || path.join(__dirname, 'vx-data');
  const file = path.join(dir, 'vortex-keys.json');
  let db = {}, timer = null;
  try { fs.mkdirSync(dir, { recursive: true }); db = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { db = {}; }
  const flush = () => {
    timer = null;
    try { fs.writeFileSync(file + '.tmp', JSON.stringify(db)); fs.renameSync(file + '.tmp', file); } catch (e) { console.error('[vortex-keys] erro ao gravar', e.message); }
  };
  return {
    kind: 'file',
    async get(k) { return db[k] ? JSON.parse(JSON.stringify(db[k])) : null; },
    async set(k, v) { db[k] = v; if (!timer) timer = setTimeout(flush, 400); }
  };
}
const store = makeStore();

/* fila por registro: evita duas requisições mexerem na mesma key ao mesmo tempo */
const chains = new Map();
function withLock(k, fn) {
  const prev = chains.get(k) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  chains.set(k, tail);
  tail.then(() => { if (chains.get(k) === tail) chains.delete(k); });
  return next;
}

/* ---------- utilidades ---------- */
const cleanDev = d => { d = String(d || ''); return /^[A-Za-z0-9_-]{10,80}$/.test(d) ? d : ''; };
const cleanName = n => String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20);
function normEmail(e) {
  e = String(e || '').trim().toLowerCase();
  if (e.length > 120 || !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(e)) return '';
  let [l, d] = e.split('@');
  if (d === 'googlemail.com') d = 'gmail.com';
  if (d === 'gmail.com') l = l.split('+')[0].replace(/\./g, ''); // a.b+x@gmail.com == ab@gmail.com
  return l ? l + '@' + d : '';
}

function parseCode(code) {
  const m = /^VX-([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(code || '').replace(/\s+/g, ''));
  if (!m) return null;
  let pay, sig;
  try { pay = Buffer.from(m[1], 'base64url'); sig = Buffer.from(m[2], 'base64url'); } catch (e) { return null; }
  const ok = VERIFY_KEYS.some(k => { try { return crypto.verify('sha256', pay, { key: k, dsaEncoding: 'ieee-p1363' }, sig); } catch (e) { return false; } });
  if (!ok) return null;
  let a; try { a = JSON.parse(pay.toString('utf8')); } catch (e) { return null; }
  if (!Array.isArray(a) || typeof a[0] !== 'string') return null;
  return { id: a[0], mask: +a[1] || 0, coins: +a[2] || 0, lv: +a[3] || 0, exp: +a[4] || 0, dur: Math.max(0, +a[5] || 0), one: a[6] ? 1 : 0 };
}
function adminOk(action, b) {
  const ts = Number(b.ts), id = String(b.id || '');
  if (!id || !isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60000) return false;
  let sig; try { sig = Buffer.from(String(b.sig || ''), 'base64url'); } catch (e) { return false; }
  const msg = Buffer.from('vxadmin|' + action + '|' + id + '|' + ts);
  return ADMIN_KEYS.some(k => { try { return crypto.verify('sha256', msg, { key: k, dsaEncoding: 'ieee-p1363' }, sig); } catch (e) { return false; } });
}
function blankKey(p) {
  return { id: p.id, mask: p.mask, coins: p.coins, lv: p.lv, dur: p.dur, one: p.one, activatedAt: 0, expiresAt: 0, granted: false, revoked: false, lock: null, devices: {} };
}
function touch(r, dev, b, now) {
  const d = r.devices[dev] || (r.devices[dev] = { first: now, last: now, uses: 0, users: [] });
  d.last = now;
  const name = cleanName(b.name), email = normEmail(b.email);
  if (name || email) {
    let u = d.users.find(x => x.name === name && x.email === email);
    if (!u) { u = { name, email, first: now, last: now }; d.users.push(u); if (d.users.length > 20) d.users.shift(); }
    u.last = now;
  }
  return d;
}
const lockedByOther = (r, dev, now) => r.one && r.lock && r.lock.dev !== dev && now - r.lock.ts < LOCK_MS;
const MSG = {
  revoked: 'Essa key foi desativada pelo dono.',
  expired: 'Essa key expirou.',
  locked: 'Essa key está em uso em outro dispositivo. Feche o jogo nele e tente de novo em até 2 minutos.'
};

/* ---------- ações do jogo ---------- */
async function redeem(b) {
  const p = parseCode(b.code), dev = cleanDev(b.deviceId);
  if (!p) return { status: 400, error: 'Código inválido ou adulterado.' };
  if (!dev) return { status: 400, error: 'Aparelho não identificado.' };
  return withLock('key:' + p.id, async () => {
    const now = Date.now();
    const r = (await store.get('key:' + p.id)) || blankKey(p);
    if (r.revoked) return { status: 403, error: MSG.revoked, reason: 'revoked' };
    if (!r.activatedAt) {
      if (p.exp && now > p.exp) return { status: 410, error: 'Esse código expirou.', reason: 'expired' };
      r.activatedAt = now;
      r.expiresAt = p.dur ? now + p.dur : 0;
    }
    if (r.expiresAt && now >= r.expiresAt) return { status: 410, error: MSG.expired, reason: 'expired' };
    if (lockedByOther(r, dev, now)) return { status: 409, error: MSG.locked, reason: 'locked' };
    if (r.one) r.lock = { dev, ts: now };
    const d = touch(r, dev, b, now); d.uses++;
    const leased = !!(p.dur || p.one);
    let grant = true;
    if (leased) { grant = !r.granted; r.granted = true; }   // moedas/níveis de key com tempo só na 1ª ativação
    await store.set('key:' + p.id, r);
    return { ok: true, grant, leased, expiresAt: r.expiresAt, activatedAt: r.activatedAt, serverNow: now, mask: p.mask, coins: p.coins, lv: p.lv };
  });
}
async function ping(b) {
  const id = String(b.id || ''), dev = cleanDev(b.deviceId);
  if (!id || !dev) return { status: 400, error: 'Pedido inválido.' };
  return withLock('key:' + id, async () => {
    const now = Date.now();
    const r = await store.get('key:' + id);
    if (!r) return { status: 404, ok: false, reason: 'unknown', error: 'Key desconhecida.' };
    if (r.revoked) return { status: 403, ok: false, reason: 'revoked', error: MSG.revoked };
    if (r.expiresAt && now >= r.expiresAt) return { status: 410, ok: false, reason: 'expired', error: MSG.expired };
    if (lockedByOther(r, dev, now)) return { status: 409, ok: false, reason: 'locked', error: MSG.locked };
    if (r.one) r.lock = { dev, ts: now };
    touch(r, dev, b, now);
    await store.set('key:' + id, r);
    return { ok: true, expiresAt: r.expiresAt, serverNow: now };
  });
}
async function release(b) {
  const id = String(b.id || ''), dev = cleanDev(b.deviceId);
  if (!id || !dev) return { status: 400, error: 'Pedido inválido.' };
  return withLock('key:' + id, async () => {
    const r = await store.get('key:' + id);
    if (r && r.lock && r.lock.dev === dev) { r.lock = null; await store.set('key:' + id, r); }
    return { ok: true };
  });
}

/* ---------- ações do dono (assinadas com a chave do painel) ---------- */
function view(r, now) {
  const state = r.revoked ? 'revoked' : !r.activatedAt ? 'unused' : (r.expiresAt && now >= r.expiresAt) ? 'expired' : 'active';
  const devices = Object.keys(r.devices).map(k => {
    const d = r.devices[k];
    return { id: k, first: d.first, last: d.last, uses: d.uses, users: d.users, inUse: state === 'active' && !!(r.lock && r.lock.dev === k && now - r.lock.ts < LOCK_MS) };
  }).sort((a, b) => a.first - b.first);
  return { ok: true, found: true, id: r.id, state, activatedAt: r.activatedAt, expiresAt: r.expiresAt, dur: r.dur, one: !!r.one, revoked: !!r.revoked, devices, serverNow: now };
}
async function admin(action, b) {
  if (!adminOk(action, b)) return { status: 401, error: 'Assinatura do dono inválida (entre de novo no painel).' };
  const id = String(b.id);
  return withLock('key:' + id, async () => {
    const now = Date.now();
    const r = await store.get('key:' + id);
    if (!r) return { ok: true, found: false, serverNow: now };
    if (action === 'revoke') { r.revoked = !!b.on; if (r.revoked) r.lock = null; await store.set('key:' + id, r); }
    if (action === 'release') { r.lock = null; await store.set('key:' + id, r); }
    return view(r, now);
  });
}

/* ---------- contas por e-mail ---------- */
async function acctSave(b) {
  const email = normEmail(b.email), name = cleanName(b.name), dev = cleanDev(b.deviceId);
  if (!email) return { status: 400, error: 'E-mail inválido.' };
  if (typeof b.save !== 'string' || b.save.length > MAX_SAVE) return { status: 400, error: 'Save inválido ou grande demais.' };
  try { const o = JSON.parse(b.save); if (!o || typeof o !== 'object') throw 0; } catch (e) { return { status: 400, error: 'Save inválido.' }; }
  return withLock('acct:' + email, async () => {
    const now = Date.now();
    let a = await store.get('acct:' + email);
    if (a && !b.force && Number(b.baseRev) !== a.rev && a.dev !== dev) return { status: 409, error: 'conflict', rev: a.rev, name: a.name, updatedAt: a.updatedAt };
    if (!a) a = { email, rev: 0, created: now };
    a.save = b.save; a.sig = String(b.sig || '').slice(0, 100); a.name = name || a.name || ''; a.rev++; a.updatedAt = now; a.dev = dev;
    await store.set('acct:' + email, a);
    return { ok: true, rev: a.rev, name: a.name, updatedAt: now };
  });
}
async function acctLoad(b) {
  const email = normEmail(b.email);
  if (!email) return { status: 400, error: 'E-mail inválido.' };
  const a = await store.get('acct:' + email);
  if (!a) return { status: 404, error: 'Nenhuma conta encontrada com esse e-mail.' };
  return { ok: true, name: a.name, save: a.save, sig: a.sig || '', rev: a.rev, updatedAt: a.updatedAt };
}

/* ---------- HTTP ---------- */
const hits = new Map();
function limited(ip) {
  const now = Date.now(), h = (hits.get(ip) || []).filter(t => now - t < 60000);
  h.push(now); hits.set(ip, h);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > 60000) hits.delete(k);
  return h.length > 90;
}
function readBody(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  return new Promise(resolve => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > MAX_BODY) { req.destroy(); resolve(null); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}
const ROUTES = {
  'redeem': redeem, 'ping': ping, 'release': release,
  'account/save': acctSave, 'account/load': acctLoad,
  'admin/inspect': b => admin('inspect', b), 'admin/revoke': b => admin('revoke', b), 'admin/release': b => admin('release', b)
};

module.exports = function vortexKeys() {
  return async function (req, res, next) {
    const url = (req.originalUrl || req.url || '').split('?')[0];
    if (!url.startsWith('/api/vx/')) return next && next();
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store');
    const send = (code, o) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    const route = url.slice('/api/vx/'.length).replace(/\/+$/, '');
    if (route === 'health') return send(200, { ok: true, store: store.kind, now: Date.now() });
    const fn = ROUTES[route];
    if (!fn || req.method !== 'POST') return send(404, { ok: false, error: 'Rota não encontrada.' });
    const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();
    if (limited(ip)) return send(429, { ok: false, error: 'Muitas tentativas. Aguarde um minuto.' });
    const b = await readBody(req);
    if (!b || typeof b !== 'object') return send(400, { ok: false, error: 'Pedido inválido.' });
    try {
      const out = await fn(b);
      const code = out.status || 200; delete out.status;
      if (code >= 400 && out.ok === undefined) out.ok = false;
      send(code, out);
    } catch (e) {
      console.error('[vortex-keys]', route, e && e.message);
      send(500, { ok: false, error: 'Erro no servidor.' });
    }
  };
};
module.exports._test = { parseCode, normEmail };
