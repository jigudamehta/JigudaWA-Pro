'use strict';
/*
 * JigudaWA+ local helper  (v2.2)
 *  - serves index_v2.html on http://localhost:3000
 *  - MANUAL mode : opens whatsapp://send?... links in WhatsApp Desktop so every chat gets an
 *                  unsent DRAFT; you click Send yourself (no automation of sending).
 *  - AUTO mode   : links one or more WhatsApp numbers as connected devices (Baileys, QR) and sends in the
 *                  background. Against WhatsApp's Terms of Service; numbers can be banned.
 *  - AUTO-REPLY  : answers incoming private messages by rules (keywords, welcome, business hours).
 *
 * Test hooks (not used in normal running):  JWA_BAILEYS=<module path>  JWA_FAST=1  PORT=<n>
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const AR = require('./autoreply');
const ENGINE = require('./buttons_engine');
const REMINDERS = require('./remind_runtime');
const GOOGLE = require('./google_sync');
const SHARED = require('./shared_sync');
const VARS = require('./vars');
const SESSION_LEASE = require('./session_lease');
let REM = null;                                              // reminders runtime (created after the devices exist)
let GSYNC = null;
let SYNC = null;

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 3050;
const HOST = '127.0.0.1';
const AUTH_DIR = path.join(ROOT, 'wa_auth');                 // device d1 keeps using this folder (no rescan after upgrading)
const MEDIA_DIR = path.join(ROOT, 'media');
const DATA_DIR = path.join(ROOT, 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const WORKSPACE_FILE = path.join(DATA_DIR, 'workspace.json');
const DEVICES_FILE = path.join(DATA_DIR, 'devices.json');
const AR_FILE = path.join(DATA_DIR, 'autoreply.json');
const GROUPS_FILE = path.join(DATA_DIR, 'groups.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const MAX_UPLOAD = 64 * 1024 * 1024;
const MAX_DEVICES = 5;
const VERSION = 'A.1.4.2';
const BOOT = crypto.randomUUID();                              // changes on every helper start; open pages reload when it changes
const T = process.env.JWA_FAST ? 0.002 : 1;                  // test hook: shrink human-like delays

for (const d of [MEDIA_DIR, DATA_DIR, BACKUP_DIR]) fs.mkdirSync(d, { recursive: true });

/* ---------- optional dependencies (page explains what to do if missing) ---------- */
let baileys = null, QRCode = null, pino = null, depError = null;
try {
  baileys = require(process.env.JWA_BAILEYS || '@whiskeysockets/baileys');
  QRCode = require('qrcode');
  pino = require('pino');
} catch (e) { depError = e.message; }

/* ---- delivery reliability: "Waiting for this message" fixes ----
 * 1) getMessage: when a phone cannot decrypt a message it asks us to re-send it; Baileys needs the original
 *    content back (undefined when unknown, never an empty message).
 * 2) retry counter cache, so a failing chat does not loop forever.
 * 3) fresh encryption session once per contact per helper run (see freshSession). */
const sentCache = new Map();
function remember(res) {
  try { if (res && res.key && res.key.id && res.message) { sentCache.set(res.key.id, res.message); if (sentCache.size > 3000) sentCache.delete(sentCache.keys().next().value); } } catch { /* best effort */ }
  return res;
}
const retryCache = (() => { const m = new Map(); return { get: k => m.get(k), set: (k, v) => { m.set(k, v); if (m.size > 5000) m.delete(m.keys().next().value); }, del: k => m.delete(k), flushAll: () => m.clear() }; })();
async function freshSession(dev, sock, jid) {
  /* Forcing a brand-new Signal session on every first send makes the other
     side receive a pre-key message it cannot match to an existing chat, which
     shows up as "Waiting for this message" and messages that never arrive.
     Only do it when explicitly asked (JWA_FRESH_SESSION=1). */
  if (process.env.JWA_FRESH_SESSION !== '1') return;
  dev.fresh = dev.fresh || new Set();
  if (dev.fresh.has(jid)) return;
  dev.fresh.add(jid);
  try { if (typeof sock.assertSessions === 'function') await sock.assertSessions([jid], true); } catch (e) { log('Could not refresh session for', jid.split('@')[0], '-', e.message); }
}
const send = async (sock, jid, content) => remember(await sock.sendMessage(jid, content));

const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

/* ---------- one sender per number ----------
   The app folder is shared through Google Drive, so two computers see the
   same wa_auth folders. Two simultaneous connections to one number make
   WhatsApp answer 440 (conflict) every minute and corrupt the Signal
   sessions, which is what shows up as undecryptable messages ("This message
   couldn't load") and campaigns stopping halfway. The lease file decides
   which computer may connect each number; the others stay on standby. */
const LEASE = SESSION_LEASE.create({ dataDir: DATA_DIR, log: (...a) => log('[lease]', ...a) });
const LEASE_HEARTBEAT_MS = 15000;

function anyQueueRunning() {
  return Object.values(store.queues).some(q => q && !q.finished && (q.status === 'running' || q.status === 'waiting'));
}

function leaseExtra(dev) {
  return { name: dev.name, busy: anyQueueRunning(), version: VERSION };
}

/* Contact names and the business name for {{name}} style variables, cached
   briefly because the workspace file is shared and can be edited from any
   computer. */
let wsCache = { at: 0, map: new Map(), business: '' };
function refreshWsCache() {
  const map = new Map();
  let business = '';
  try {
    const d = readWorkspaceData();
    for (const c of (d.contacts || [])) {
      const p = String(c && c.phone || '').replace(/\D/g, '');
      if (p) map.set(p, c);
    }
    business = String((d.settings || {}).business || '');
  } catch { /* workspace not ready yet */ }
  wsCache = { at: Date.now(), map, business };
}
function contactFor(phone) {
  if (Date.now() - wsCache.at > 10000) refreshWsCache();
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return null;
  if (wsCache.map.has(digits)) return wsCache.map.get(digits);
  for (const [k, c] of wsCache.map) if (k.endsWith(digits) || digits.endsWith(k)) return c;
  return null;
}

function varsContextFor(m) {
  const raw = m && typeof m === 'object' ? m : {};
  const phone = raw.phone || (String(raw.jid || '').split('@')[0].split(':')[0]);
  if (Date.now() - wsCache.at > 10000) refreshWsCache();
  const contact = contactFor(phone);
  return VARS.makeContext({
    name: raw.name || (contact && contact.name) || '',
    phone: phone || (contact && contact.phone) || '',
    business: wsCache.business,
    vars: raw.vars || {},
    now: raw.now instanceof Date ? raw.now : new Date()
  });
}

/* ---------- speed presets (seconds) ---------- */
const SPEEDS = {
  slow:     { min: 15, max: 30, breakEvery: 20, breakMin: 180, breakMax: 300 },
  balanced: { min: 8,  max: 15, breakEvery: 30, breakMin: 60,  breakMax: 120 },
  fast:     { min: 3,  max: 6,  breakEvery: 0,  breakMin: 0,   breakMax: 0 }
};

/* ---------- persistent store (queues, stats, auto-reply memory) ---------- */
let store = { queues: {}, stats: { bySender: {} }, ar: { state: { seen: {}, last: {}, day: {} }, log: [] } };
try { store = Object.assign(store, JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'))); } catch { /* first run */ }
store.queues = store.queues || {};
store.stats = store.stats || { bySender: {} };
store.stats.bySender = store.stats.bySender || {};
store.ar = store.ar || {};
store.ar.state = Object.assign({ seen: {}, last: {}, day: {}, welcomed: {} }, store.ar.state || {});
store.ar.log = Array.isArray(store.ar.log) ? store.ar.log : [];

let saveTimer = null, storeDirty = false, storeMtime = 0;
try { storeMtime = fs.statSync(STORE_FILE).mtimeMs; } catch { /* first run */ }
/* Two computers share data\store.json. Auto-reply memory (who has already
   been welcomed, when a rule last answered, the daily counter) must therefore
   be merged by keeping the newest timestamp. Before this, the other laptop's
   older copy could win the last write and make an existing customer look new
   again - which sent the welcome message a second time after a reconnect. */
function mergeArState(mine, theirs) {
  if (!mine || !theirs || typeof theirs !== 'object') return false;
  let changed = false;
  for (const bucket of ['seen', 'last', 'welcomed']) {
    const a = mine[bucket] = mine[bucket] || {};
    const b = theirs[bucket];
    if (!b || typeof b !== 'object') continue;
    for (const k of Object.keys(b)) {
      const v = b[k], n = typeof v === 'number' ? v : 0;
      if (!(k in a) || (typeof a[k] === 'number' ? a[k] : 0) < n) { a[k] = v; changed = true; }
    }
  }
  const d = mine.day = mine.day || {};
  const e = theirs.day;
  if (e && typeof e === 'object') {
    for (const k of Object.keys(e)) {
      const v = e[k];
      if (!v || typeof v !== 'object') continue;
      const cur = d[k];
      const newer = !cur
        || String(v.d || '') > String(cur.d || '')
        || (String(v.d || '') === String(cur.d || '') && (Number(v.n) || 0) > (Number(cur.n) || 0));
      if (newer) { d[k] = v; changed = true; }
    }
  }
  return changed;
}
function writeStore() {
  try {
    /* Another computer may have created a campaign after we last loaded the
       shared file. Never drop it just because we are saving our own state. */
    try {
      const disk = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      if (disk && disk.queues && typeof disk.queues === 'object') {
        for (const [id, q] of Object.entries(disk.queues)) {
          if (q && typeof q === 'object' && !store.queues[id]) store.queues[id] = q;
        }
      }
      mergeArState(store.ar && store.ar.state, disk && disk.ar && disk.ar.state);
    } catch { /* first run */ }
    const tmp = STORE_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(store)); fs.renameSync(tmp, STORE_FILE);
    storeDirty = false;
    try { storeMtime = fs.statSync(STORE_FILE).mtimeMs; } catch { /* ignore */ }
  }
  catch (e) { log('Could not save data/store.json:', e.message); }
}
function saveSoon() { storeDirty = true; clearTimeout(saveTimer); saveTimer = setTimeout(writeStore, 400); }
function saveNow() { clearTimeout(saveTimer); writeStore(); if (REM) REM.flush(); }

/* Campaigns live in the shared data folder, so a campaign can be scheduled
   from the other laptop. Pick up queues another computer wrote without ever
   touching a queue this computer is sending right now. */
function refreshQueuesFromDisk() {
  if (storeDirty) return;
  try {
    const st = fs.statSync(STORE_FILE);
    if (!st.mtimeMs || st.mtimeMs === storeMtime) return;
    const disk = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    storeMtime = st.mtimeMs;
    if (mergeArState(store.ar && store.ar.state, disk && disk.ar && disk.ar.state)) saveSoon();
    const dq = disk && disk.queues;
    if (!dq || typeof dq !== 'object') return;
    for (const [id, q] of Object.entries(dq)) {
      if (!q || typeof q !== 'object' || runningIds.has(id)) continue;
      const mine = store.queues[id];
      /* Adopt new campaigns and any update from the computer that finished,
         cancelled or paused it. Leave this computer's own live copy alone. */
      if (!mine || mine.finished || ['done', 'cancelled', 'paused', 'missed'].includes(q.status)) store.queues[id] = q;
    }
  } catch { /* the other computer is writing the file: read it next tick */ }
}
process.on('SIGINT', () => { saveNow(); process.exit(0); });
process.on('SIGTERM', () => { saveNow(); process.exit(0); });
process.on('exit', () => {
  try { for (const d of devices.values()) LEASE.release(d.id); } catch { /* ignore */ }
  saveNow();
});

/* Startup recovery: a campaign that was mid-flight when the app closed/restarted
   keeps its place so it can be continued instead of being lost. A scheduled
   campaign that came due while the computer was off is NOT dropped: it stays
   scheduled and the scheduler below starts it as soon as the number is
   connected, however late that is. */
(function recover() {
  const now = Date.now();
  for (const q of Object.values(store.queues)) {
    /* If another computer owns this number right now it is still sending, so
       leave its campaign exactly as it is. */
    const lease = LEASE.ownerOf(q.deviceId);
    if (lease && !lease.mine && lease.fresh) continue;
    if (q.status === 'running' || q.status === 'waiting') {
      q.status = 'paused';
      q.pausedReason = 'app restarted while this campaign was sending';
      q.finished = false;
      q.nextAt = null;
    } else if (q.status === 'scheduled' && q.scheduleAt && q.scheduleAt <= now) {
      q.lateBy = now - q.scheduleAt;
    }
  }
  saveSoon();
})();

/* ---------- auto-reply configuration (lives on the helper so it works with the page closed) ---------- */
let arCfg = AR.defaultConfig();
try { arCfg = AR.sanitizeConfig(JSON.parse(fs.readFileSync(AR_FILE, 'utf8'))); } catch { /* first run */ }
function saveArCfg() {
  const tmp = AR_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(arCfg)); fs.renameSync(tmp, AR_FILE);
}

/* ---------- devices (several WhatsApp numbers) ---------- */
const devices = new Map();
const authDirOf = id => id === 'd1' ? AUTH_DIR : path.join(ROOT, 'wa_auth_' + id);
const mkDev = d => ({ id: d.id, name: String(d.name || 'Number'), state: depError ? 'no-deps' : 'idle', connected: false, phone: null, qr: null, lastError: null, sock: null, timer: null, removed: false, arChain: Promise.resolve() });
function saveDevices() {
  const tmp = DEVICES_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ devices: [...devices.values()].map(d => ({ id: d.id, name: d.name })) }));
  fs.renameSync(tmp, DEVICES_FILE);
}
(function loadDevices() {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8')).devices || []; } catch { /* first run */ }
  if (!list.length) list = [{ id: 'd1', name: 'Number 1' }];
  for (const d of list) devices.set(d.id, mkDev(d));
  saveDevices();
})();
const firstConnected = () => [...devices.values()].find(d => d.connected) || null;
/* The lease lives on Google Drive, so its file is read at most every few
   seconds instead of on every status poll from the page. */
let leaseViewCache = { at: 0, map: new Map() };
function leaseView(id) {
  const now = Date.now();
  if (now - leaseViewCache.at > 4000) leaseViewCache = { at: now, map: new Map() };
  if (!leaseViewCache.map.has(id)) leaseViewCache.map.set(id, LEASE.ownerOf(id));
  return leaseViewCache.map.get(id);
}
const deviceView = d => {
  const lease = leaseView(d.id);
  return {
    id: d.id, name: d.name, state: d.state, connected: d.connected, phone: d.phone, qr: d.qr, lastError: d.lastError,
    sent: d.phone ? ((store.stats.bySender[d.phone] || {}).sent || 0) : 0, autoReply: Boolean(arCfg.enabled[d.id]),
    standby: d.state === 'standby',
    owner: lease && !lease.mine ? { host: lease.host, busy: lease.busy, ageMs: lease.ageMs } : null,
    thisPc: LEASE.machine
  };
};

function scheduleReconnect(dev, ms) { clearTimeout(dev.timer); if (!dev.removed) dev.timer = setTimeout(() => connect(dev), ms); }

/* Another computer (or WhatsApp on the same account elsewhere) owns this
   number: keep the UI available but do not connect, or WhatsApp answers 440
   every minute and messages become undecryptable. */
function enterStandby(dev, owner) {
  const was = dev.state;
  dev.state = 'standby';
  dev.connected = false;
  dev.qr = null;
  dev.ownerHost = owner ? owner.host : '';
  dev.ownerSeen = owner ? owner.at : 0;
  if (dev.sock) { try { dev.sock.end(undefined); } catch { /* ignore */ } dev.sock = null; }
  if (was !== 'standby') {
    log(dev.name + ': standby - ' + (dev.ownerHost || 'another computer') + ' is sending on this number');
  }
  scheduleReconnect(dev, 20000);
}

async function connect(dev) {
  if (!baileys || dev.sock || dev.removed || dev.connecting) return;
  const claim = LEASE.tryClaim(dev.id, leaseExtra(dev));
  if (!claim.ok) { enterStandby(dev, claim.owner); return; }
  dev.leaseOk = true;
  dev.connecting = true;
  try {
    const { state, saveCreds } = await baileys.useMultiFileAuthState(authDirOf(dev.id));
    let version;
    try { version = (await baileys.fetchLatestBaileysVersion()).version; } catch { /* use bundled default */ }
    const makeWASocket = baileys.default || baileys.makeWASocket;
    const sock = makeWASocket({
      auth: state, version, logger: pino({ level: process.env.JWA_WA_LOG_LEVEL || 'silent' }),
      getMessage: async key => sentCache.get(key && key.id), msgRetryCounterCache: retryCache,
      browser: baileys.Browsers ? baileys.Browsers.ubuntu('Chrome') : ['Ubuntu', 'Chrome', '22.04.4'],
      keepAliveIntervalMs: 30000,
      defaultQueryTimeoutMs: 60000,
      printQRInTerminal: false, markOnlineOnConnect: false, syncFullHistory: false
    });
    dev.sock = sock; dev.state = 'connecting';
    sock.ev.on('creds.update', saveCreds);
    /* WhatsApp now sends top-level <status> stanzas to companion devices and
       closes the stream with 428 if they are never acknowledged. Baileys 6.7.x
       has no handler for them, so the session goes "open but deaf". Ack them
       exactly like upstream PR #2866/#2883 does. */
    try {
      sock.ws.on('CB:status', node => {
        try {
          const a = (node && node.attrs) || {};
          const ack = { tag: 'ack', attrs: { id: a.id, to: a.from, class: 'status' } };
          if (a.type) ack.attrs.type = a.type;
          if (a.participant) ack.attrs.participant = a.participant;
          Promise.resolve(sock.sendNode(ack)).catch(() => { /* ignore */ });
        } catch { /* ignore */ }
      });
    } catch { /* ignore */ }
    sock.ev.on('messages.upsert', up => onIncoming(dev, up));
    sock.ev.on('connection.update', async u => {
      const { connection, lastDisconnect, qr } = u;
      if (dev.sock !== sock) return;                                   // stale socket
      if (qr) { try { dev.qr = await QRCode.toDataURL(qr, { margin: 1, width: 300 }); dev.state = 'qr'; dev.lastError = null; } catch (e) { dev.lastError = e.message; } }
      if (connection === 'open') {
        dev.connected = true; dev.state = 'open'; dev.qr = null; dev.lastError = null;
        dev.phone = String((sock.user && sock.user.id) || '').split(':')[0].split('@')[0];
        dev.lid = String((sock.user && sock.user.lid) || '').split(':')[0].split('@')[0];
        log('WhatsApp linked: ' + dev.name + ' (+' + dev.phone + ')');
      }
      if (connection === 'close') {
        const err = lastDisconnect && lastDisconnect.error;
        const code = err && err.output && err.output.statusCode;
        const loggedOut = code === baileys.DisconnectReason.loggedOut;
        dev.connected = false; dev.qr = null; dev.sock = null; if (loggedOut) dev.phone = null;
        dev.lastError = err ? String(err.message || err) : null;
        log(dev.name + ': connection closed', code || '', dev.lastError || '');
        if (dev.removed) return;
        const isConflict = code === (baileys.DisconnectReason.connectionReplaced || 440);
        if (loggedOut) {
          dev.state = 'logged-out';
          try { fs.rmSync(authDirOf(dev.id), { recursive: true, force: true }); } catch { /* ignore */ }
          scheduleReconnect(dev, 5000);
        } else if (isConflict) {
          const other = LEASE.ownerOf(dev.id);
          if (other && !other.mine && (other.fresh || other.staleSoon)) {
            enterStandby(dev, other);
          } else {
            dev.state = 'conflict';
            dev.leaseOk = false;
            dev.lastError = 'Another copy of JigudaWA+ is using this session (usually the app left open on the other laptop). Close it there. This computer keeps retrying by itself.';
            const wait = Math.round(rand(45000, 120000));
            log(dev.name + ': session is open in another WhatsApp app - retrying in ' + Math.round(wait / 1000) + 's');
            scheduleReconnect(dev, wait);
          }
        } else {
          dev.state = 'reconnecting';
          scheduleReconnect(dev, 8000 + Math.round(rand(0, 4000)));
        }
      }
    });
  } catch (e) {
    dev.sock = null; dev.state = 'error'; dev.lastError = e.message;
    dev.leaseOk = false;
    log(dev.name + ': connect() failed:', e.message);
    scheduleReconnect(dev, 8000);
  } finally {
    dev.connecting = false;
  }
}

async function dropSocket(dev, logout) {
  const s = dev.sock; dev.sock = null; dev.connected = false; dev.qr = null;
  if (s) {
    if (logout) { try { await s.logout(); } catch { /* ignore */ } }
    try { s.end(undefined); } catch { /* ignore */ }
  }
}

/* ---------- helpers ---------- */
function normPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10) d = '91' + d;
  if (d.length === 11 && d.startsWith('0')) d = '91' + d.slice(1);
  return d.length >= 8 && d.length <= 15 ? d : null;
}

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', mov: 'video/quicktime', '3gp': 'video/3gpp', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', m4a: 'audio/mp4', wav: 'audio/wav', aac: 'audio/aac',
  pdf: 'application/pdf', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain', csv: 'text/csv', zip: 'application/zip'
};

async function loadMedia(file) {
  const base = path.basename(String(file));
  const full = path.join(MEDIA_DIR, base);
  const buf = await fs.promises.readFile(full).catch(() => { throw new Error('Media file missing on the helper: ' + base); });
  const ext = base.split('.').pop().toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';
  const name = base.includes('~') ? base.slice(base.indexOf('~') + 1) : base;
  const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : 'document';
  return { buf, mime, name, kind };
}

function mediaPayload(media, caption) {
  if (media.kind === 'image') return { image: media.buf, caption };
  if (media.kind === 'video') return { video: media.buf, caption, mimetype: media.mime };
  if (media.kind === 'audio') return { audio: media.buf, mimetype: media.mime };
  return { document: media.buf, mimetype: media.mime, fileName: media.name, caption };
}

function fallbackLines(buttons) {
  let q = 0;
  return buttons.map(b => {
    if (b.type === 'quick') { q++; return 'Reply ' + q + ' for ' + b.title; }
    return b.title + ': ' + b.value;
  }).join('\n');
}

async function typing(sock, jid, textLen, scale) {
  try {
    await sock.presenceSubscribe(jid);
    await sock.sendPresenceUpdate('composing', jid);
    await sleep((Math.min(4500, 900 + textLen * 25) + rand(0, 800)) * (scale == null ? T : scale));
    await sock.sendPresenceUpdate('paused', jid);
  } catch { /* typing indicator is best effort */ }
}

/* Sends ONE campaign message from device `dev`.
 * buttonMode: 'text' (numbered replies + links, default) | 'poll' | 'native' (experimental real buttons). */
async function sendOne(dev, m) {
  const sock = dev && dev.sock;
  if (!sock || !dev.connected) throw new Error('WhatsApp is not connected (' + (dev ? dev.name : 'no device') + ')');
  const rawJid = typeof m.jid === 'string' && /@(s\.whatsapp\.net|lid|g\.us)$/.test(m.jid) ? m.jid : null;
  const phone = rawJid ? null : normPhone(m.phone);
  if (!rawJid && !phone) throw new Error('Invalid phone number');
  const jid = rawJid || phone + '@s.whatsapp.net';
  /* {{name}}, {{phone}}, {{date}} ... are filled here for every sender:
     campaigns, templates, auto-replies and reminders. */
  const ctx = varsContextFor(Object.assign({}, m, { phone: phone || m.phone }));
  const render = v => VARS.render(v, ctx);
  const text = render(String(m.text || '')) + (m.caption ? '\n\n' + render(String(m.caption)) : '');
  const buttons = (Array.isArray(m.buttons) ? m.buttons : [])
    .filter(b => b && b.title && (b.type === 'quick' || b.value))
    .slice(0, 5)
    .map(b => Object.assign({}, b, {
      title: render(b.title),
      value: render(b.value || ''),
      id: (b.id && VARS.hasVars(b.id)) ? render(b.id) : b.id
    }));
  const footer = render(String(m.footer || ''));
  const media = m.mediaFile ? await loadMedia(m.mediaFile) : null;
  if (!text.trim() && !media) throw new Error('Empty message');
  const mode = ['menu', 'poll', 'native', 'buttons'].includes(m.buttonMode) ? m.buttonMode : 'text';

  await freshSession(dev, sock, jid);
  if (!m.quick) await typing(sock, jid, text.length);                 // reminders to yourself skip the typing show
  const build = (body) => media ? mediaPayload(media, body) : { text: body };
  const sendBody = async body => {
    if (media && media.kind === 'audio') { await send(sock, jid, mediaPayload(media)); if (body.trim()) await send(sock, jid, { text: body }); }
    else await send(sock, jid, build(body));
  };

  // 1. Interactive Menu (List Message with sections & rows)
  if (buttons.length && mode === 'menu') {
    try {
      remember(await ENGINE.sendMenu(baileys, sock, jid, { text, footer, buttons, media, menuButton: render(String(m.menuButton || '')), menuTitle: render(String(m.menuTitle || '')) }));
      return { mode: 'menu' };
    } catch (e) { log('Interactive menu failed for', phone, '-', e.message, '-> falling back to text list'); }
  }

  // 2. Action Buttons (Real Buttons: URL / Call / Quick Reply)
  if (buttons.length && (mode === 'native' || mode === 'buttons')) {
    try {
      remember(await ENGINE.sendNative(baileys, sock, jid, { text, footer, buttons, media }));
      return { mode: 'buttons' };
    } catch (e) { log('Action buttons failed for', phone, '-', e.message, '-> sending numbered replies'); }
  }

  // 3. WhatsApp Poll
  if (buttons.length && mode === 'poll') {
    const quick = buttons.filter(b => b.type === 'quick'), others = buttons.filter(b => b.type !== 'quick');
    if (quick.length >= 2) {
      const links = others.length ? '\n\n' + fallbackLines(others) : '';
      await sendBody(text + links);
      await send(sock, jid, { poll: { name: String(footer || 'Please choose an option').slice(0, 250), values: quick.map(b => String(b.title).slice(0, 90)), selectableCount: 1 } });
      return { mode: 'poll' };
    }
    /* a poll needs at least 2 options: fall through to numbered replies */
  }

  const body = buttons.length ? text + '\n\n' + (footer ? footer + '\n' : '') + fallbackLines(buttons) : text;
  await sendBody(body);
  return { mode: buttons.length ? 'text-links' : 'plain' };
}

/* ---------- background queues (one chain per device, devices run in parallel) ---------- */
const runningIds = new Set();
const chains = new Map();

function enqueueRun(q) {
  q.status = 'waiting'; q.finished = false; q.ownerPc = LEASE.machine; q.pausedReason = '';
  saveSoon();
  const prev = chains.get(q.deviceId) || Promise.resolve();
  chains.set(q.deviceId, prev.then(() => runQueue(q)).catch(e => log('Queue crashed:', e.message)));
}

async function sleepCancelable(q, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end && !q.cancelled) await sleep(Math.min(500, Math.max(1, end - Date.now())));
}

async function runQueue(q) {
  if (q.cancelled) { finalize(q); return; }
  const dev = devices.get(q.deviceId);
  runningIds.add(q.id);
  q.status = 'running'; q.startedAt = q.startedAt || Date.now(); saveSoon();
  log('Queue started:', q.name, 'via', dev ? dev.name : '(removed device)', '(' + q.messages.length + ' messages, speed ' + q.speed + ')');
  const preset = SPEEDS[q.speed] || SPEEDS.slow;
  let sinceBreak = 0;
  for (let i = q.cursor || 0; i < q.messages.length; i++) {
    if (q.cancelled) break;
    if (!dev || dev.removed) {
      for (let j = i; j < q.messages.length; j++) q.results.push({ id: q.messages[j].id, phone: q.messages[j].phone, ok: false, error: 'number was removed', time: Date.now() });
      q.failed += q.messages.length - i; q.cursor = q.messages.length; break;
    }
    if (!dev.connected) {
      /* Keep the campaign alive while WhatsApp reconnects: a short network
         blip, a helper restart or another PC handing the number back should
         not burn the remaining recipients. Give up only after 30 minutes,
         after a logout, or when another computer owns the number. */
      const waitFrom = Date.now();
      let lastNote = 0, paused = false;
      while (!dev.connected && !q.cancelled) {
        if (dev.state === 'logged-out') break;
        if (dev.state === 'standby') { paused = true; break; }
        if (Date.now() - waitFrom > 30 * 60 * 1000) break;
        if (Date.now() - lastNote > 60000) {
          lastNote = Date.now();
          log('Campaign "' + q.name + '" waiting for ' + dev.name + ' to reconnect (' + Math.round((Date.now() - waitFrom) / 1000) + 's)');
        }
        await sleep(2000);
      }
      if (paused && !q.cancelled) {
        q.status = 'paused';
        q.pausedReason = 'another computer is sending on this number';
        q.nextAt = null; q.finished = false;
        saveSoon(); runningIds.delete(q.id);
        log('Campaign paused: "' + q.name + '" - another computer took ' + dev.name + ' over. Resume it here when this PC owns the number.');
        return;
      }
      if (!dev.connected && !q.cancelled) {
        const why = dev.state === 'logged-out' ? 'WhatsApp was logged out - link the number again' : 'WhatsApp stayed disconnected';
        for (let j = i; j < q.messages.length; j++) q.results.push({ id: q.messages[j].id, phone: q.messages[j].phone, ok: false, error: why, time: Date.now() });
        q.failed += q.messages.length - i; q.cursor = q.messages.length; break;
      }
    }
    if (q.cancelled) break;
    const m = q.messages[i];
    let res;
    /* A dropped connection must not burn recipients: wait for the number to
       come back and try the same message again (up to 5 times) before it is
       counted as failed. */
    for (let attempt = 0; ; attempt++) {
      try { const r = await sendOne(dev, m); res = { ok: true, mode: r.mode }; break; }
      catch (e) {
        const msg = String((e && e.message) || e);
        const transient = /not connected|disconnect|connection|closed|socket|stream|network|timeout|timed out|ECONN|ETIMEDOUT|EAI_AGAIN|rate.?limit|429|50[023]/i.test(msg);
        if (attempt >= 5 || q.cancelled || !transient) { res = { ok: false, error: msg }; break; }
        log('Campaign "' + q.name + '": ' + m.phone + ' not sent (' + msg + ') - retrying in a moment [' + (attempt + 1) + '/5]');
        const from = Date.now();
        while (!q.cancelled && !dev.connected && Date.now() - from < 10 * 60 * 1000) await sleep(2000);
        if (q.cancelled) { res = { ok: false, error: 'cancelled' }; break; }
        if (!dev.connected) { res = { ok: false, error: msg }; break; }
        await sleep(rand(3, 8) * 1000 * T);
      }
    }
    q.results.push(Object.assign({ id: m.id, phone: m.phone, time: Date.now() }, res));
    q.cursor = i + 1;
    if (res.ok) {
      q.sent++;
      const key = dev.phone || 'unknown';
      const s = store.stats.bySender[key] = store.stats.bySender[key] || { sent: 0 };
      s.sent++;
    } else { q.failed++; }
    log((res.ok ? 'sent  ' : 'FAILED') + ' ' + m.phone + (res.ok ? ' [' + res.mode + ']' : ' - ' + res.error) + '  (' + q.cursor + '/' + q.messages.length + ')');
    saveSoon();
    if (i >= q.messages.length - 1) break;
    let wait = rand(preset.min, preset.max) * 1000 * T;
    sinceBreak++;
    if (preset.breakEvery && sinceBreak >= preset.breakEvery) { wait += rand(preset.breakMin, preset.breakMax) * 1000 * T; sinceBreak = 0; }
    q.nextAt = Date.now() + wait;
    await sleepCancelable(q, wait);
  }
  q.nextAt = null;
  finalize(q);
  runningIds.delete(q.id);
}

function finalize(q) {
  if (q.cancelled) {
    for (let j = q.cursor || 0; j < q.messages.length; j++) {
      q.results.push({ id: q.messages[j].id, phone: q.messages[j].phone, ok: false, error: 'cancelled', time: Date.now() });
      q.cancelledCount++;
    }
    q.cursor = q.messages.length;
    q.status = 'cancelled';
  } else q.status = 'done';
  q.finished = true; q.endedAt = Date.now(); saveSoon();
  log('Queue finished:', q.name, '- sent', q.sent, 'failed', q.failed, 'cancelled', q.cancelledCount);
}

/* Continue a campaign that was paused because the number was owned by
   another computer or the app was restarted. Only queues this PC owns. */
function resumePaused(devId) {
  let n = 0;
  for (const q of Object.values(store.queues)) {
    if (!q || q.cancelled || q.finished || q.status !== 'paused') continue;
    if (devId && q.deviceId !== devId) continue;
    const dev = devices.get(q.deviceId);
    if (!dev || dev.removed) continue;
    const lease = LEASE.ownerOf(q.deviceId);
    if (lease && !lease.mine && lease.fresh) continue;          // still another computer's number
    if ((q.cursor || 0) >= q.messages.length) { q.status = 'done'; q.finished = true; continue; }
    log('Resuming paused campaign:', q.name, 'at', (q.cursor || 0) + '/' + q.messages.length);
    enqueueRun(q);
    n++;
  }
  if (n) saveSoon();
  return n;
}

/* scheduler: starts scheduled queues as soon as the number they use is
   connected. A scheduled campaign is never marked "missed" because the
   computer was off at that minute - it starts late instead. It also picks up
   campaigns scheduled from the other laptop. */
setInterval(() => {
  refreshQueuesFromDisk();
  const now = Date.now();
  for (const q of Object.values(store.queues)) {
    if (q.status !== 'scheduled' || !q.scheduleAt || q.scheduleAt > now) continue;
    const dev = devices.get(q.deviceId);
    if (dev && dev.connected) {
      if (q.scheduleAt < now - 60000) {
        const mins = Math.round((now - q.scheduleAt) / 60000);
        q.lateBy = now - q.scheduleAt;
        log('Scheduled queue due ' + mins + ' min ago - starting now (late): ' + q.name);
      } else log('Scheduled queue due:', q.name);
      enqueueRun(q);
    } else if (dev && !dev.connected) {
      /* number not connected here (standby or offline): wait and keep trying,
         the campaign starts the moment the connection is back. */
      if (!dev.sock && !dev.timer) connect(dev);
    }
  }
}, process.env.JWA_FAST ? 300 : 10000);

function summary(q) {
  const dev = devices.get(q.deviceId);
  return {
    id: q.id, name: q.name, campaignId: q.campaignId, status: q.status, speed: q.speed,
    deviceId: q.deviceId, deviceName: dev ? dev.name : '(removed number)',
    total: q.messages.length, sent: q.sent, failed: q.failed, cancelled: q.cancelledCount,
    scheduleAt: q.scheduleAt || null, createdAt: q.createdAt, startedAt: q.startedAt || null,
    endedAt: q.endedAt || null, finished: Boolean(q.finished), nextAt: q.nextAt || null,
    lateBy: q.lateBy || null, pausedReason: q.pausedReason || ''
  };
}

/* ---------- auto-reply ---------- */
let arCount = 0;
function arLog(dev, contact, incoming, action, ok) {
  store.ar.log.unshift({ t: new Date().toISOString(), device: dev.name, contact, incoming: String(incoming || '').slice(0, 80), action, ok: ok !== false });
  if (store.ar.log.length > 50) store.ar.log.length = 50;
  saveSoon();
}
function pruneAr() {
  const st = store.ar.state;
  for (const k of ['seen', 'last', 'day']) {
    const keys = Object.keys(st[k]);
    if (keys.length > 20000) {
      const val = x => typeof st[k][x] === 'number' ? st[k][x] : 0;
      keys.sort((a, b) => val(a) - val(b)).slice(0, Math.floor(keys.length / 2)).forEach(x => delete st[k][x]);
    }
  }
}
function onIncoming(dev, up) {
  if (!up || (up.type !== 'notify' && up.type !== 'append')) return;
  for (const msg of up.messages || []) {
    try { handleIncoming(dev, msg); } catch (e) { log('auto-reply error:', e.message); }
  }
}
function handleIncoming(dev, msg) {
  if (REM && REM.handleIncoming(dev, msg)) return;                      // your own "done" / "snooze" / "remind me ..." messages
  if (AR.ignoreReason(msg, Date.now())) return;
  const jid = msg.key.remoteJid;
  const altJid = msg.key.remoteJidAlt;
  const jidNum = j => String(j || '').split('@')[0].split(':')[0];
  /* One person, two ids: WhatsApp is migrating chats to the @lid id and can
     send one message with the lid and the next with the phone number (very
     common right after a reconnect or for offline messages). Use the
     phone-number id as the stable key for auto-reply memory and pass the other
     id as an alias, so a known customer is never treated as new again. */
  const pnJid = [jid, altJid].find(j => typeof j === 'string' && /@s\.whatsapp\.net$/.test(j));
  const contact = jidNum(pnJid || jid);
  const aliases = [jidNum(jid), jidNum(altJid)].filter((v, i, a) => v && v !== contact && a.indexOf(v) === i);
  const texts = AR.extractTexts(msg.message);
  if (!texts.length) return;
  const d = AR.decide({ cfg: arCfg, state: store.ar.state, devId: dev.id, contact, aliases, texts, now: new Date() });
  if (++arCount % 500 === 0) pruneAr();
  saveSoon();
  if (!d) return;
  if (d.action === 'skip') { arLog(dev, contact, texts[0], 'not sent: ' + d.reason, true); return; }
  dev.arChain = dev.arChain.then(() => sendReply(dev, jid, contact, texts[0], d, msg)).catch(() => { /* logged inside */ });
}
async function sendReply(dev, jid, contact, incoming, d, msg) {
  if (!dev.connected || !dev.sock) { arLog(dev, contact, incoming, d.name + ': not sent (number disconnected)', false); return; }
  try {
    await sleep(rand(5, 15) * 1000 * T);                               // careful pacing: 5-15 s before answering
    if (!dev.connected || !dev.sock) throw new Error('number disconnected');
    /* Reuse the campaign sender so auto-replies can carry images AND the same
       quick/url/call buttons as templates. It also handles the pacing, typing
       indicator and native-button fallbacks. */
    const senderName = String((msg && msg.pushName) || '').trim();
    const r = await sendOne(dev, {
      jid, text: d.text, mediaFile: d.mediaFile || '',
      buttons: Array.isArray(d.buttons) ? d.buttons : [],
      footer: d.footer || '', buttonMode: d.buttonMode || 'text',
      /* {{name}} in a reply = the name the customer uses on WhatsApp. */
      name: senderName, vars: senderName ? { name: senderName } : {}
    });
    arLog(dev, contact, incoming, 'replied: ' + d.name + (r && r.mode && r.mode !== 'plain' ? ' (' + r.mode + ')' : ''), true);
    log('Auto-reply (' + d.name + ') to ' + contact + ' via ' + dev.name);
  } catch (e) { arLog(dev, contact, incoming, d.name + ': failed - ' + e.message, false); }
}

/* ---------- reminders & google sync & shared catalog ---------- */
function readWorkspaceData() { try { return JSON.parse(fs.readFileSync(WORKSPACE_FILE, 'utf8')).data || {}; } catch { return {}; } }
REM = REMINDERS.create({ dataDir: DATA_DIR, devices, log, sendOne, normPhone, readWorkspace: readWorkspaceData, isSentId: id => sentCache.has(id), T, fast: Boolean(process.env.JWA_FAST) });
GSYNC = GOOGLE.createGoogleSync(DATA_DIR, log, REM);
if (GSYNC) GSYNC.validateAuth().catch(() => { /* offline is fine */ });

/* ---------- Google OAuth callback on the registered port ----------
   This OAuth client only has http://localhost:3000/api/wa/google/callback
   registered (the app originally ran on 3000). The fork listens on 3051, so
   during a sign-in we briefly open port 3000 just for the callback. If
   something else is using 3000, the user gets a clear message. */
let googleCbServer = null, googleCbTimer = null;
function googleResultPage(ok, msg) {
  const safe = String(msg || '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  return '<html><body style="font-family:sans-serif;padding:40px;text-align:center">' +
    (ok
      ? '<h2>&#x2705; Google Account connected!</h2><p>You can close this tab and return to JigudaWA+.</p><script>setTimeout(function(){window.close()},2000)</script>'
      : '<h2>&#x274C; Connection failed</h2><p>' + safe + '</p>') +
    '</body></html>';
}
function closeGoogleCallbackServer() {
  if (googleCbTimer) { clearTimeout(googleCbTimer); googleCbTimer = null; }
  if (googleCbServer) { try { googleCbServer.close(); } catch { /* ignore */ } googleCbServer = null; }
}
function ensureGoogleCallbackPort() {
  const registered = 'http://localhost:3000/api/wa/google/callback';
  if (PORT === 3000) return Promise.resolve({ redirectUri: 'http://localhost:' + PORT + '/api/wa/google/callback' });
  if (googleCbServer) return Promise.resolve({ redirectUri: registered });
  return new Promise(resolve => {
    const srv = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url, 'http://localhost:3000');
        if (u.pathname !== '/api/wa/google/callback') { res.writeHead(404); res.end('Not found'); return; }
        const code = u.searchParams.get('code');
        if (!code) { res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(googleResultPage(false, 'Missing code')); closeGoogleCallbackServer(); return; }
        await GSYNC.handleCallback(code, registered);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(googleResultPage(true));
        closeGoogleCallbackServer();
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(googleResultPage(false, e.message));
        closeGoogleCallbackServer();
      }
    });
    srv.once('error', e => {
      resolve({ error: e.code === 'EADDRINUSE'
        ? 'Port 3000 is busy. Close the program using it, then click Connect Google again.'
        : 'Could not open the Google sign-in callback on port 3000: ' + e.message });
    });
    srv.listen(3000, '127.0.0.1', () => {
      googleCbServer = srv;
      googleCbTimer = setTimeout(closeGoogleCallbackServer, 10 * 60 * 1000);
      resolve({ redirectUri: registered });
    });
  });
}

function readFullWorkspace() { try { return JSON.parse(fs.readFileSync(WORKSPACE_FILE, 'utf8')); } catch { return { rev: 0, data: {} }; } }
function writePatchWorkspace(patchData) {
  let cur = readFullWorkspace();
  const next = { rev: (cur.rev || 0) + 1, savedAt: new Date().toISOString(), data: Object.assign({}, cur.data || {}, patchData) };
  const tmp = WORKSPACE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next));
  fs.renameSync(tmp, WORKSPACE_FILE);
}
SYNC = SHARED.createSharedSync(DATA_DIR, log, readFullWorkspace, writePatchWorkspace);

/* ---------- WhatsApp Desktop draft launcher (MANUAL mode) ---------- */
const drafts = {};

function openUrl(url) {
  return new Promise((resolve, reject) => {
    let p;
    if (process.platform === 'win32') p = spawn('rundll32', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore', windowsHide: true });
    else if (process.platform === 'darwin') p = spawn('open', [url], { stdio: 'ignore' });
    else p = spawn('xdg-open', [url], { stdio: 'ignore' });
    p.on('error', reject);
    p.on('exit', () => resolve());
    setTimeout(resolve, 1500);
  });
}

async function runDraftJob(job) {
  for (let i = 0; i < job.items.length; i++) {
    if (job.cancelled) break;
    const it = job.items[i];
    const phone = normPhone(it.phone);
    if (!phone) { job.failed.push({ id: it.id, error: 'Invalid phone number' }); continue; }
    const enc = encodeURIComponent(String(it.text || ''));
    const url = job.target === 'web' ? 'https://web.whatsapp.com/send?phone=' + phone + '&text=' + enc : 'whatsapp://send?phone=' + phone + '&text=' + enc;
    if (url.length > 1900) job.warnings.push({ id: it.id, warning: 'Very long message; WhatsApp Desktop may cut it off.' });
    try { await openUrl(url); job.opened.push(it.id); log('Draft opened for', phone, '(' + job.opened.length + '/' + job.items.length + ')'); }
    catch (e) { job.failed.push({ id: it.id, error: String(e.message || e) }); }
    if (i < job.items.length - 1) await sleepCancelableJob(job, job.delaySec * 1000);
  }
  job.finished = true;
}
async function sleepCancelableJob(job, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end && !job.cancelled) await sleep(Math.min(300, end - Date.now()));
}

/* ---------- Group Maker: create a group from an imported number list ----------
 * A group job runs in the background (adding members takes minutes) and the
 * page polls /group/jobs for progress. Only the selected, connected number is
 * used, and a campaign must not be sending from it at the same time.
 * WhatsApp limits a group to 1024 members (including the admin), and people
 * whose privacy says "only my contacts can add me" cannot be added at all -
 * they are reported in the Blocked list instead of failing the whole run. */
const GROUP_BATCH = 5;                      // members per add request
const GROUP_GAP_MIN = 20;                   // seconds between batches (human-like)
const GROUP_GAP_MAX = 35;
const MAX_GROUP_INPUT = 1000;
const groupJobs = new Map();
let groupHistory = [];
try {
  const g = JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8'));
  if (Array.isArray(g.groups)) groupHistory = g.groups;
} catch { /* first run */ }

function saveGroupHistory() {
  let disk = [];
  try { const g = JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8')); if (Array.isArray(g.groups)) disk = g.groups; } catch { /* first run */ }
  const map = new Map();
  for (const g of disk) map.set(g.id, g);
  for (const g of groupHistory) map.set(g.id, g);
  groupHistory = [...map.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 100);
  try {
    const tmp = GROUPS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ groups: groupHistory }));
    fs.renameSync(tmp, GROUPS_FILE);
  } catch (e) { log('Could not save groups.json:', e.message); }
}

function pruneGroupJobs() {
  const done = [...groupJobs.values()].filter(j => j.finishedAt).sort((a, b) => a.finishedAt - b.finishedAt);
  while (done.length > 20) groupJobs.delete(done.shift().id);
}

async function groupSleep(job, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (job.stop) return false;
    await sleep(Math.min(1000, end - Date.now()));
  }
  return !job.stop;
}

async function groupWaitDevice(dev, job, maxMs) {
  const end = Date.now() + (maxMs || 8 * 60 * 1000);
  while (!dev.connected || !dev.sock) {
    if (job.stop) return false;
    if (Date.now() > end) throw new Error(dev.name + ' stayed disconnected, so the group job was stopped.');
    await sleep(3000);
  }
  return true;
}

const groupJobView = j => ({
  id: j.id, name: j.name, description: j.description, deviceId: j.deviceId, deviceName: j.deviceName,
  status: j.status, total: j.total, added: j.added, blocked: j.blocked, failed: j.failed,
  invalid: j.invalid, duplicates: j.duplicates, skippedSelf: j.skippedSelf,
  addedList: j.addedList.slice(0, 600), blockedList: j.blockedList.slice(0, 600), failedList: j.failedList.slice(0, 600),
  groupId: j.groupId, invite: j.invite, createdAt: j.createdAt, startedAt: j.startedAt, finishedAt: j.finishedAt,
  error: j.error, log: j.log.slice(-50)
});

async function runGroupJob(job, dev, phones) {
  job.startedAt = Date.now();
  const say = m => { job.log.push(new Date().toLocaleTimeString() + ' ' + m); log('Group "' + job.name + '":', m); };
  let left = false;
  try {
    job.status = 'starting';
    const seen = new Set([String(dev.phone || '')]);
    const list = [];
    for (const raw of phones) {
      const ph = normPhone(raw);
      if (!ph) { job.invalid++; continue; }
      if (ph === String(dev.phone || '')) { job.skippedSelf++; continue; }
      if (seen.has(ph)) { job.duplicates++; continue; }
      seen.add(ph); list.push(ph);
    }
    job.total = list.length;
    if (!list.length) throw new Error('No usable numbers are left after removing repeats and this group\'s own number.');
    say('Prepared ' + list.length + ' unique number' + (list.length === 1 ? '' : 's') + (job.duplicates ? ' (' + job.duplicates + ' repeat' + (job.duplicates === 1 ? '' : 's') + ' skipped)' : '') + '.');
    if (!(await groupWaitDevice(dev, job))) { job.status = 'stopped'; return; }

    job.status = 'creating';
    let meta = null;
    try { meta = await dev.sock.groupCreate(job.name, []); }
    catch {
      say('WhatsApp did not create an empty group; trying with the first number instead.');
      meta = await dev.sock.groupCreate(job.name, [list[0] + '@s.whatsapp.net']);
    }
    job.groupId = meta && meta.id;
    if (!job.groupId) throw new Error('WhatsApp did not return a group id.');
    say('Group created. Adding members in batches of ' + GROUP_BATCH + '.');
    job.status = 'adding';

    for (let i = 0; i < list.length; i += GROUP_BATCH) {
      if (job.stop) { job.status = 'stopped'; break; }
      if (!(await groupWaitDevice(dev, job))) { job.status = 'stopped'; break; }
      const batch = list.slice(i, i + GROUP_BATCH);
      const before = { a: job.added, b: job.blocked, f: job.failed };
      let res = null, err = null;
      try { res = await dev.sock.groupParticipantsUpdate(job.groupId, batch.map(p => p + '@s.whatsapp.net'), 'add'); }
      catch (e) { err = e; }
      if (err) {
        for (const ph of batch) { job.failedList.push({ phone: ph, reason: String(err.message || err).slice(0, 140) }); job.failed++; }
        say('Batch ' + (Math.floor(i / GROUP_BATCH) + 1) + ' failed: ' + String(err.message || err));
      } else {
        const byPhone = new Map();
        let unmapped = 0;
        for (const r of (Array.isArray(res) ? res : [])) {
          const jid = String(r.jid || '');
          let phone = '';
          if (jid.endsWith('@s.whatsapp.net')) phone = jid.split('@')[0].split(':')[0];
          else if (jid) {
            try { const pn = await dev.sock.signalRepository?.lidMapping?.getPNForLID?.(jid); if (pn) phone = String(pn).split('@')[0].split(':')[0]; } catch { /* best effort */ }
          }
          if (phone) byPhone.set(phone, r); else if (jid) unmapped++;
        }
        for (const ph of batch) {
          const r = byPhone.get(ph);
          /* WhatsApp sometimes lists only the members that failed; the rest
             were added, so a missing row counts as success. */
          if (!r) { job.addedList.push({ phone: ph }); job.added++; continue; }
          const code = String(r.status || '200');
          if (code === '200' || code === '409') { job.addedList.push({ phone: ph }); job.added++; }
          else if (code === '401' || code === '403') { job.blockedList.push({ phone: ph, reason: 'privacy setting blocks adding' }); job.blocked++; }
          else if (code === '404' || code === '408') { job.failedList.push({ phone: ph, reason: 'not on WhatsApp' }); job.failed++; }
          else { job.failedList.push({ phone: ph, reason: 'WhatsApp error ' + code }); job.failed++; }
        }
        const da = job.added - before.a, db = job.blocked - before.b, df = job.failed - before.f;
        say('Batch ' + (Math.floor(i / GROUP_BATCH) + 1) + ': ' + da + ' added' + (db ? ', ' + db + ' privacy-blocked' : '') + (df ? ', ' + df + ' failed' : '') + (unmapped ? ' (' + unmapped + ' result' + (unmapped === 1 ? '' : 's') + ' could not be matched)' : '') + '.');
      }
      if (i + GROUP_BATCH < list.length) {
        const gap = Math.round(rand(GROUP_GAP_MIN, GROUP_GAP_MAX) * 1000 * T);
        say('Waiting ' + Math.max(1, Math.round(gap / 1000)) + 's before the next batch...');
        if (!(await groupSleep(job, gap))) { job.status = 'stopped'; break; }
      }
    }

    if (job.added === 0 && job.groupId && job.status !== 'stopped') {
      try { await dev.sock.groupLeave(job.groupId); left = true; } catch { /* ignore */ }
      throw new Error('Nobody could be added (see the Failed list). The empty group was removed.');
    }
    if (job.status === 'adding') job.status = 'done';

    if (job.description && job.groupId) {
      try { await dev.sock.groupUpdateDescription(job.groupId, job.description); say('Description saved.'); }
      catch (e) { say('Description could not be saved: ' + String(e.message || e)); }
    }
    if (job.groupId && job.added > 0) {
      try {
        const code = await dev.sock.groupInviteCode(job.groupId);
        if (code) { job.invite = 'https://chat.whatsapp.com/' + code; say('Invite link ready.'); }
      } catch (e) { say('Invite link is not available: ' + String(e.message || e)); }
    }
  } catch (e) {
    job.error = String(e.message || e);
    if (job.status !== 'stopped') job.status = 'failed';
    say('Stopped: ' + job.error);
    if (job.groupId && job.added === 0 && !left) { try { await dev.sock.groupLeave(job.groupId); } catch { /* ignore */ } }
  } finally {
    job.finishedAt = Date.now();
    if (job.groupId && job.added > 0 && !job.invite) {
      try { const code = await dev.sock.groupInviteCode(job.groupId); if (code) job.invite = 'https://chat.whatsapp.com/' + code; } catch { /* ignore */ }
    }
    groupHistory.unshift({
      id: job.id, name: job.name, deviceId: job.deviceId, deviceName: job.deviceName,
      groupId: job.groupId, invite: job.invite, status: job.status,
      total: job.total, added: job.added, blocked: job.blocked, failed: job.failed,
      createdAt: job.createdAt, finishedAt: job.finishedAt
    });
    groupHistory = groupHistory.slice(0, 100);
    saveGroupHistory();
    pruneGroupJobs();
    log('Group job', job.name, 'finished:', job.status, '- added', job.added, 'blocked', job.blocked, 'failed', job.failed);
  }
}

/* ---------- HTTP ---------- */
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const b = await readBody(req, 20 * 1024 * 1024);
  if (!b.length) return {};
  try { return JSON.parse(b.toString('utf8')); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}
function sendFile(res, file, type) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(data);
  });
}
function hostOk(req) {
  const h = String(req.headers.host || '').toLowerCase();
  return h === 'localhost:' + PORT || h === '127.0.0.1:' + PORT;
}
function originOk(req) {
  const o = req.headers.origin;
  return !o || o === 'http://localhost:' + PORT || o === 'http://127.0.0.1:' + PORT;
}

function referencedMedia() {
  const set = new Set();
  for (const q of Object.values(store.queues)) {
    if (!['scheduled', 'missed', 'waiting', 'running'].includes(q.status)) continue;
    for (const m of q.messages) if (m.mediaFile) set.add(path.basename(m.mediaFile));
  }
  const add = o => { if (o && o.mediaFile) set.add(path.basename(o.mediaFile)); };
  add(arCfg.welcome); add(arCfg.hours); arCfg.rules.forEach(add);
  if (REM) REM.mediaRefs().forEach(f => set.add(path.basename(f)));          // files used by auto-reply are never cleared
  return set;
}

const MANIFEST = {
  name: 'JigudaWA+', short_name: 'JigudaWA+', description: 'WhatsApp campaign workspace',
  start_url: '/', scope: '/', display: 'standalone', background_color: '#f4f8f6', theme_color: '#137a52',
  icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }]
};

const server = http.createServer(async (req, res) => {
  try {
    if (!hostOk(req)) { res.writeHead(403); res.end('Forbidden'); return; }
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    if (req.method === 'GET') {
      if (p === '/' || p === '/index.html' || p === '/index_v2.html') return sendFile(res, path.join(ROOT, 'index_v2.html'), 'text/html; charset=utf-8');
      if (p === '/favicon.ico') return sendFile(res, path.join(ROOT, 'jigudawa.ico'), 'image/x-icon');
      if (p === '/icon-192.png') return sendFile(res, path.join(ROOT, 'icon-192.png'), 'image/png');
      if (p === '/icon-512.png') return sendFile(res, path.join(ROOT, 'icon-512.png'), 'image/png');
      if (p === '/manifest.webmanifest') { res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(MANIFEST)); return; }
      if (p === '/vendor/xlsx.full.min.js') {
    /* The backend packages live in the runtime folder (JWA_MODULES), not in
       this app folder, so resolve the bundled Excel reader from there first. */
    let f = '';
    for (const base of [process.env.JWA_MODULES, path.join(ROOT, 'node_modules')]) {
      if (!base) continue;
      const c = path.join(base, 'xlsx', 'dist', 'xlsx.full.min.js');
      if (fs.existsSync(c)) { f = c; break; }
    }
    return sendFile(res, f || path.join(ROOT, 'node_modules', 'xlsx', 'dist', 'xlsx.full.min.js'), 'application/javascript; charset=utf-8');
  }
      if (p.startsWith('/sample_data/') && /^[\w.\-]+\.csv$/.test(path.basename(p))) return sendFile(res, path.join(ROOT, 'sample_data', path.basename(p)), 'text/csv; charset=utf-8');
    }

    if (!p.startsWith('/api/wa/')) { res.writeHead(404); res.end('Not found'); return; }
    // Google OAuth callback must bypass origin check (redirect from Google servers)
    if (req.method !== 'GET' && !originOk(req) && route !== 'google/callback') return json(res, 403, { error: 'Blocked: request did not come from this page.' });
    const route = p.slice('/api/wa/'.length);

    if (req.method === 'GET' && route === 'status') {
      const qs = Object.values(store.queues), list = [...devices.values()], fc = firstConnected();
      return json(res, 200, {
        version: VERSION, boot: BOOT, root: ROOT, baileys: Boolean(baileys), depError,
        machine: LEASE.machine,
        devices: list.map(deviceView), maxDevices: MAX_DEVICES,
        connected: Boolean(fc), phone: fc ? fc.phone : null,                       // compatibility: any number linked
        runningQueues: [...runningIds],
        missed: qs.filter(q => q.status === 'missed').length,
        scheduled: qs.filter(q => q.status === 'scheduled').length,
        autoReplyOn: list.filter(d => arCfg.enabled[d.id]).length,
        reminders: REM ? REM.status() : { active: 0, missed: 0 }
      });
    }

    /* ----- workspace data (contacts, lists, templates, history, settings) ----- */
    if (req.method === 'GET' && route === 'data') {
      let ws = { rev: 0, data: null };
      try { ws = JSON.parse(fs.readFileSync(WORKSPACE_FILE, 'utf8')); } catch { /* first run */ }
      return json(res, 200, ws);
    }
    if (req.method === 'PUT' && route === 'data') {
      const b = await readJson(req);
      let cur = { rev: 0, data: null };
      try { cur = JSON.parse(fs.readFileSync(WORKSPACE_FILE, 'utf8')); } catch { /* first run */ }
      if (Number(b.rev) !== cur.rev) return json(res, 409, { error: 'Data changed in another tab or window.', rev: cur.rev, data: cur.data });
      if (!b.data || typeof b.data !== 'object') return json(res, 400, { error: 'No data.' });
      const next = { rev: cur.rev + 1, savedAt: new Date().toISOString(), data: b.data };
      const today = new Date().toISOString().slice(0, 10);
      const bak = path.join(BACKUP_DIR, 'workspace-' + today + '.json');
      if (cur.data && !fs.existsSync(bak)) {
        try {
          fs.writeFileSync(bak, JSON.stringify(cur));
          const olds = fs.readdirSync(BACKUP_DIR).filter(f => /^workspace-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
          while (olds.length > 5) fs.unlinkSync(path.join(BACKUP_DIR, olds.shift()));
        } catch (e) { log('Backup failed:', e.message); }
      }
      const tmp = WORKSPACE_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(next));
      fs.renameSync(tmp, WORKSPACE_FILE);
      if (SYNC) SYNC.exportToShared(b.data);
      return json(res, 200, { ok: true, rev: next.rev });
    }

    /* ----- devices ----- */
    if (req.method === 'POST' && route === 'device/add') {
      const b = await readJson(req);
      if (devices.size >= MAX_DEVICES) return json(res, 409, { error: 'Up to ' + MAX_DEVICES + ' numbers can be linked.' });
      const id = 'd' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
      const dev = mkDev({ id, name: String(b.name || '').trim().slice(0, 40) || ('Number ' + (devices.size + 1)) });
      devices.set(id, dev); saveDevices(); connect(dev);
      return json(res, 200, { ok: true, id });
    }
    if (req.method === 'POST' && route === 'device/rename') {
      const b = await readJson(req); const dev = devices.get(b.id);
      if (!dev) return json(res, 404, { error: 'Unknown number.' });
      dev.name = String(b.name || '').trim().slice(0, 40) || dev.name; saveDevices();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && route === 'device/remove') {
      const b = await readJson(req); const dev = devices.get(b.id);
      if (!dev) return json(res, 404, { error: 'Unknown number.' });
      dev.removed = true; clearTimeout(dev.timer);
      await dropSocket(dev, true);
      try { fs.rmSync(authDirOf(dev.id), { recursive: true, force: true }); } catch { /* ignore */ }
      for (const q of Object.values(store.queues)) {
        if (q.deviceId === dev.id && ['scheduled', 'missed'].includes(q.status)) { q.cancelled = true; q.status = 'cancelled'; q.finished = true; }
        else if (q.deviceId === dev.id && !q.finished) q.cancelled = true;
      }
      devices.delete(dev.id); delete arCfg.enabled[dev.id]; saveDevices(); saveArCfg(); saveSoon(); if (REM) REM.onDeviceRemoved(dev.id);
      LEASE.release(dev.id);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && route === 'reconnect') {
      const b = await readJson(req); const dev = devices.get(b.id) || [...devices.values()][0];
      if (!dev) return json(res, 404, { error: 'No number to reconnect.' });
      await dropSocket(dev, false); clearTimeout(dev.timer);
      LEASE.forceClaim(dev.id, leaseExtra(dev));
      dev.leaseOk = true; dev.state = 'idle'; dev.ownerHost = '';
      connect(dev);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && route === 'takeover') {
      const b = await readJson(req).catch(() => ({}));
      const targets = b && b.id ? [devices.get(b.id)] : [...devices.values()];
      let n = 0;
      for (const dev of targets) {
        if (!dev || dev.removed) continue;
        await dropSocket(dev, false); clearTimeout(dev.timer); dev.timer = null;
        LEASE.forceClaim(dev.id, leaseExtra(dev));
        dev.leaseOk = true; dev.state = 'idle'; dev.lastError = null; dev.ownerHost = '';
        connect(dev);
        n++;
      }
      if (n) setTimeout(() => resumePaused(b && b.id ? b.id : null), 4000);
      log('This PC took over ' + n + ' WhatsApp number' + (n === 1 ? '' : 's'));
      return json(res, 200, { ok: true, devices: n, machine: LEASE.machine });
    }
    if (req.method === 'POST' && route === 'logout') {
      const b = await readJson(req); const dev = devices.get(b.id);
      if (!dev) return json(res, 404, { error: 'Unknown number.' });
      await dropSocket(dev, true);
      dev.phone = null; dev.state = 'logged-out';
      LEASE.release(dev.id); dev.leaseOk = false;
      try { fs.rmSync(authDirOf(dev.id), { recursive: true, force: true }); } catch { /* ignore */ }
      scheduleReconnect(dev, 1500);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && route === 'test') {
      const b = await readJson(req);
      const dev = devices.get(b.deviceId) || firstConnected();
      if (!dev || !dev.connected) return json(res, 409, { error: 'That WhatsApp number is not linked yet.' });
      const r = await sendOne(dev, { jid: b.jid, phone: b.phone, text: b.text, caption: b.caption, mediaFile: b.mediaFile, buttons: b.buttons, footer: b.footer, buttonMode: b.buttonMode, menuButton: b.menuButton, menuTitle: b.menuTitle });
      return json(res, 200, { ok: true, mode: r.mode });
    }

    /* ----- auto-reply ----- */
    if (req.method === 'GET' && route === 'autoreply') return json(res, 200, { config: arCfg, log: store.ar.log });
    if (req.method === 'PUT' && route === 'autoreply') {
      const b = await readJson(req);
      arCfg = AR.sanitizeConfig(b.config);
      for (const id of Object.keys(arCfg.enabled)) if (!devices.has(id)) delete arCfg.enabled[id];
      saveArCfg();
      return json(res, 200, { ok: true, config: arCfg });
    }
    if (req.method === 'POST' && route === 'autoreply/clearlog') { store.ar.log = []; saveSoon(); return json(res, 200, { ok: true }); }

    /* ----- media ----- */
    if (req.method === 'POST' && route === 'upload') {
      const raw = decodeURIComponent(String(req.headers['x-filename'] || 'file'));
      const safe = path.basename(raw).replace(/[^\w.\- ()]/g, '_').slice(0, 120) || 'file';
      const body = await readBody(req, MAX_UPLOAD);
      if (!body.length) return json(res, 400, { error: 'Empty upload.' });
      const file = Date.now().toString(36) + crypto.randomBytes(2).toString('hex') + '~' + safe;
      fs.writeFileSync(path.join(MEDIA_DIR, file), body);
      return json(res, 200, { ok: true, file, name: safe, size: body.length });
    }
    if (req.method === 'GET' && route === 'media') {
      const files = fs.readdirSync(MEDIA_DIR).map(f => { const st = fs.statSync(path.join(MEDIA_DIR, f)); return { file: f, size: st.size, mtime: st.mtimeMs }; });
      return json(res, 200, { files, bytes: files.reduce((n, f) => n + f.size, 0) });
    }
    if (req.method === 'POST' && route === 'media/clear') {
      const keep = referencedMedia(); let deleted = 0, kept = 0, bytes = 0;
      for (const f of fs.readdirSync(MEDIA_DIR)) {
        if (keep.has(f)) { kept++; continue; }
        const full = path.join(MEDIA_DIR, f);
        try { bytes += fs.statSync(full).size; fs.unlinkSync(full); deleted++; } catch { /* ignore */ }
      }
      return json(res, 200, { ok: true, deleted, kept, bytesFreed: bytes });
    }

    /* ----- background send + schedule ----- */
    if (req.method === 'POST' && route === 'send') {
      const b = await readJson(req);
      const msgs = Array.isArray(b.messages) ? b.messages : [];
      if (!msgs.length) return json(res, 400, { error: 'No messages to send.' });
      const dev = devices.get(b.deviceId) || firstConnected() || [...devices.values()][0];
      if (!dev) return json(res, 409, { error: 'No WhatsApp number is set up. Add one on the Devices page.' });
      const scheduleAt = b.scheduleAt ? Number(new Date(b.scheduleAt)) : null;
      if (b.scheduleAt && !Number.isFinite(scheduleAt)) return json(res, 400, { error: 'Invalid schedule time.' });
      const future = scheduleAt && scheduleAt > Date.now() + 5000 * T;
      if (!future) {
        const gj = [...groupJobs.values()].find(j => j.deviceId === dev.id && !j.finishedAt);
        if (gj) return json(res, 409, { error: 'A WhatsApp group is being created from ' + dev.name + ' ("' + gj.name + '"). Wait for it to finish before sending a campaign.' });
      }
      if (!future && !dev.connected) {
        if (dev.state === 'standby') {
          return json(res, 409, { error: dev.name + ' is being sent from ' + (dev.ownerHost || 'another computer') + '. Click "Use this PC" on the Devices page to send from here.' });
        }
        return json(res, 409, { error: dev.name + ' is not linked. Scan its QR on the Devices page first.' });
      }
      const senderSent = dev.phone ? ((store.stats.bySender[dev.phone] || {}).sent || 0) : 0;
      if (!future && msgs.length > 20 && senderSent < 20 && !b.confirmLarge) {
        return json(res, 409, { needConfirm: true, error: dev.name + ' has barely been used for bulk sending (' + senderSent + ' sent through JigudaWA+). Sending ' + msgs.length + ' messages at once is a high ban risk.' });
      }
      const clean = [];
      for (const m of msgs) {
        const phone = normPhone(m.phone);
        if (!phone) continue;
        clean.push({
          id: String(m.id || crypto.randomUUID()), phone, name: String(m.name || ''), text: String(m.text || ''), caption: String(m.caption || ''),
          mediaFile: m.mediaFile ? path.basename(String(m.mediaFile)) : '',
          buttons: Array.isArray(m.buttons) ? m.buttons.slice(0, 10) : [], footer: String(m.footer || ''),
          buttonMode: ['poll', 'native', 'menu', 'buttons'].includes(m.buttonMode) ? m.buttonMode : 'text',
          menuButton: String(m.menuButton || ''), menuTitle: String(m.menuTitle || '')
        });
      }
      if (!clean.length) return json(res, 400, { error: 'No valid phone numbers.' });
      const q = {
        id: crypto.randomUUID(), name: String(b.name || 'Campaign'), campaignId: String(b.campaignId || ''), deviceId: dev.id,
        speed: SPEEDS[b.speed] ? b.speed : 'slow', messages: clean, results: [], cursor: 0,
        sent: 0, failed: 0, cancelledCount: 0, createdAt: Date.now(), scheduleAt: future ? scheduleAt : null,
        status: future ? 'scheduled' : 'waiting', finished: false, cancelled: false
      };
      store.queues[q.id] = q;
      if (future) { saveNow(); log('Scheduled', q.name, 'via', dev.name, 'for', new Date(scheduleAt).toLocaleString()); }
      else enqueueRun(q);
      return json(res, 200, { queueId: q.id, total: clean.length, status: q.status, deviceId: dev.id });
    }
    /* ----- Group Maker ----- */
    if (req.method === 'POST' && route === 'group/create') {
      const b = await readJson(req);
      const name = String(b.name || '').trim();
      const description = String(b.description || '').trim().slice(0, 512);
      const phones = Array.isArray(b.phones) ? b.phones : [];
      if (!name) return json(res, 400, { error: 'Enter a group name.' });
      if (name.length > 100) return json(res, 400, { error: 'Group names can be at most 100 characters.' });
      if (!phones.length) return json(res, 400, { error: 'Add at least one phone number.' });
      if (phones.length > MAX_GROUP_INPUT) return json(res, 400, { error: 'Too many numbers. A WhatsApp group holds 1024 members including you, so import at most ' + MAX_GROUP_INPUT + '.' });
      const dev = devices.get(String(b.deviceId || '')) || firstConnected();
      if (!dev) return json(res, 409, { error: 'No WhatsApp number is set up. Add one on the Devices page.' });
      if (!dev.connected) {
        if (dev.state === 'standby') return json(res, 409, { error: dev.name + ' is being used on another computer. Click "Use this PC" on the Devices page first.' });
        return json(res, 409, { error: dev.name + ' is not linked. Scan its QR on the Devices page first.' });
      }
      const busy = Object.values(store.queues).find(q => q.deviceId === dev.id && !q.finished && (q.status === 'running' || q.status === 'waiting'));
      if (busy) return json(res, 409, { error: 'A campaign is sending from ' + dev.name + '. Finish, pause or cancel it before creating a group.' });
      const active = [...groupJobs.values()].find(j => j.deviceId === dev.id && !j.finishedAt);
      if (active) return json(res, 409, { error: 'This number is already creating "' + active.name + '". Wait for it to finish first.' });
      const job = {
        id: crypto.randomUUID(), name, description, deviceId: dev.id, deviceName: dev.name,
        status: 'starting', total: 0, added: 0, blocked: 0, failed: 0, invalid: 0, duplicates: 0, skippedSelf: 0,
        addedList: [], blockedList: [], failedList: [], groupId: '', invite: '', error: '',
        createdAt: Date.now(), startedAt: null, finishedAt: null, stop: false, log: []
      };
      groupJobs.set(job.id, job);
      runGroupJob(job, dev, phones).catch(e => {
        job.status = 'failed'; job.error = String(e.message || e); job.finishedAt = Date.now();
        log('Group job crashed:', job.error);
      });
      return json(res, 200, { jobId: job.id, deviceId: dev.id, total: phones.length });
    }
    if (req.method === 'POST' && route === 'group/stop') {
      const b = await readJson(req);
      const job = groupJobs.get(String(b.id || ''));
      if (!job) return json(res, 404, { error: 'Unknown group job.' });
      if (!job.finishedAt) { job.stop = true; job.log.push(new Date().toLocaleTimeString() + ' Stop requested...'); }
      return json(res, 200, { ok: true, status: job.status });
    }
    if (req.method === 'GET' && route === 'group/jobs') {
      const jobs = [...groupJobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 20).map(groupJobView);
      return json(res, 200, { jobs, history: groupHistory.slice(0, 30) });
    }
    if (req.method === 'GET' && route === 'queues') {
      const list = Object.values(store.queues).sort((a, b) => b.createdAt - a.createdAt).slice(0, 100).map(summary);
      return json(res, 200, { queues: list });
    }
    if (req.method === 'POST' && route === 'queue/resume') {
      const b = await readJson(req); const q = store.queues[b.id];
      if (!q) return json(res, 404, { error: 'Unknown queue.' });
      if (!['paused', 'interrupted'].includes(q.status)) return json(res, 409, { error: 'That campaign is not paused.' });
      const dev = devices.get(q.deviceId);
      if (!dev) return json(res, 409, { error: 'The number for this campaign was removed.' });
      if (!dev.connected) return json(res, 409, { error: dev.name + ' is not connected on this computer. Link it on the Devices page first.' });
      const lease = LEASE.ownerOf(q.deviceId);
      if (lease && !lease.mine && lease.fresh) return json(res, 409, { error: dev.name + ' is being sent from ' + (lease.host || 'another computer') + '. Use "Use this PC" on the Devices page first.' });
      const left = q.messages.length - (q.cursor || 0);
      if (left <= 0) { q.status = 'done'; q.finished = true; saveSoon(); return json(res, 200, { ok: true, remaining: 0 }); }
      q.cancelled = false; q.finished = false; q.pausedReason = '';
      enqueueRun(q);
      log('Campaign resumed by hand:', q.name, '(' + left + ' left)');
      return json(res, 200, { ok: true, remaining: left });
    }
    if (req.method === 'GET' && route === 'queue') {
      const q = store.queues[url.searchParams.get('id')];
      if (!q) return json(res, 404, { error: 'Unknown queue.' });
      return json(res, 200, Object.assign(summary(q), { results: q.results }));
    }
    if (req.method === 'POST' && route === 'cancel') {
      const b = await readJson(req); const q = store.queues[b.id];
      if (!q) return json(res, 404, { error: 'Unknown queue.' });
      if (['scheduled', 'missed'].includes(q.status)) { q.cancelled = true; q.status = 'cancelled'; q.finished = true; saveSoon(); }
      else if (!q.finished) q.cancelled = true;
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && route === 'schedule/action') {
      const b = await readJson(req); const q = store.queues[b.id];
      if (!q || !['scheduled', 'missed'].includes(q.status)) return json(res, 404, { error: 'That scheduled campaign is no longer waiting.' });
      if (b.action === 'sendnow') {
        const dev = devices.get(q.deviceId);
        if (!dev) return json(res, 409, { error: 'The number for this campaign was removed.' });
        if (!dev.connected) return json(res, 409, { error: dev.name + ' is not linked yet.' });
        q.scheduleAt = null; enqueueRun(q);
      } else if (b.action === 'reschedule') {
        const t = Number(new Date(b.scheduleAt));
        if (!Number.isFinite(t) || t < Date.now() + 5000 * T) return json(res, 400, { error: 'Pick a time in the future.' });
        q.scheduleAt = t; q.status = 'scheduled'; saveSoon();
      } else if (b.action === 'cancel') {
        q.cancelled = true; q.status = 'cancelled'; q.finished = true; saveSoon();
      } else return json(res, 400, { error: 'Unknown action.' });
      return json(res, 200, { ok: true });
    }

    /* ----- manual drafts in WhatsApp Desktop ----- */
    if (req.method === 'POST' && route === 'draft') {
      const b = await readJson(req);
      const items = (Array.isArray(b.items) ? b.items : []).slice(0, 2000);
      if (!items.length) return json(res, 400, { error: 'No drafts to open.' });
      const job = { id: crypto.randomUUID(), target: b.target === 'web' ? 'web' : 'desktop', items, delaySec: Math.max(1, Math.min(10, Number(b.delaySec) || 2)), opened: [], failed: [], warnings: [], cancelled: false, finished: false };
      drafts[job.id] = job;
      runDraftJob(job).catch(e => { job.failed.push({ error: e.message }); job.finished = true; });
      return json(res, 200, { jobId: job.id, total: items.length });
    }
    if (req.method === 'GET' && route === 'draft') {
      const job = drafts[url.searchParams.get('id')];
      if (!job) return json(res, 404, { error: 'Unknown draft job.' });
      return json(res, 200, { total: job.items.length, opened: job.opened, failed: job.failed, warnings: job.warnings, finished: job.finished, cancelled: job.cancelled });
    }
    if (req.method === 'POST' && route === 'draft/cancel') {
      const b = await readJson(req); const job = drafts[b.id];
      if (job) job.cancelled = true;
      return json(res, 200, { ok: true });
    }

    if (REM && (route === 'reminders' || route.startsWith('reminders/'))) {
      const body = req.method === 'GET' ? {} : await readJson(req);
      const out = await REM.route(req.method, route, body);
      if (out) return json(res, out[0], out[1]);
    }


    /* ----- Google Account sync ----- */
    if (req.method === 'GET' && route === 'google/status') {
      return json(res, 200, GSYNC ? GSYNC.getStatus() : { connected: false, configured: false });
    }
    if (req.method === 'POST' && route === 'google/config') {
      const b = await readJson(req);
      if (!GSYNC) return json(res, 503, { error: 'Google sync not initialised.' });
      GSYNC.saveConfig(b.clientId, b.clientSecret);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && route === 'google/auth-url') {
      if (!GSYNC) return json(res, 503, { error: 'Google sync not initialised.' });
      const cb = await ensureGoogleCallbackPort();
      if (cb.error) return json(res, 409, { error: cb.error });
      const url = GSYNC.getAuthUrl(cb.redirectUri);
      if (!url) return json(res, 409, { error: 'Configure Google Client ID first.' });
      return json(res, 200, { url });
    }
    if (req.method === 'GET' && route === 'google/callback') {
      const code = url.searchParams.get('code');
      if (!code) { res.writeHead(400); res.end('Missing code'); return; }
      const redirectUri = 'http://localhost:' + PORT + '/api/wa/google/callback';
      try {
        await GSYNC.handleCallback(code, redirectUri);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body style="font-family:sans-serif;padding:40px;text-align:center"><h2>&#x2705; Google Account connected!</h2><p>You can close this tab and return to JigudaWA+.</p><script>setTimeout(()=>window.close(),2000)</script></body></html>');
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body style="font-family:sans-serif;padding:40px;text-align:center"><h2>&#x274C; Connection failed</h2><p>' + e.message + '</p></body></html>');
      }
      return;
    }
    if (req.method === 'POST' && route === 'google/sync') {
      if (!GSYNC) return json(res, 503, { error: 'Google sync not initialised.' });
      const r = await GSYNC.syncReminders();
      return json(res, r.ok ? 200 : 409, r);
    }
    if (req.method === 'POST' && route === 'google/disconnect') {
      if (!GSYNC) return json(res, 503, { error: 'Google sync not initialised.' });
      GSYNC.disconnect();
      return json(res, 200, { ok: true });
    }

    /* ----- Shared Catalog ----- */
    if (req.method === 'GET' && route === 'shared/status') {
      return json(res, 200, SYNC ? SYNC.getStatus() : { enabled: false });
    }
    if (req.method === 'POST' && route === 'shared/config') {
      const b = await readJson(req);
      if (!SYNC) return json(res, 503, { error: 'Shared sync not available.' });
      SYNC.saveConfig(b.folder, b.enabled);
      return json(res, 200, { ok: true, status: SYNC.getStatus() });
    }
    if (req.method === 'POST' && route === 'shared/sync') {
      if (!SYNC) return json(res, 503, { error: 'Shared sync not available.' });
      const r = SYNC.syncCatalog();
      return json(res, 200, { ok: r, status: SYNC.getStatus() });
    }

    return json(res, 404, { error: 'Unknown API route.' });
  } catch (e) {
    log('Request error:', e.message);
    json(res, e.status || 500, { error: String(e.message || e) });
  }
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.error('\nPort ' + PORT + ' is already in use. Close the other JigudaWA+ helper window and try again.\n');
  else console.error(e);
  process.exit(1);
});
process.on('uncaughtException', e => log('Uncaught error (helper keeps running):', e && e.message));
process.on('unhandledRejection', e => log('Unhandled rejection (helper keeps running):', e && e.message));

/* Lease heartbeat: while this PC is the sender for a number, refresh the
   claim so other computers keep their hands off it. When a standby PC sees
   the claim go stale (other laptop closed/asleep) it picks the number up. */
setInterval(() => {
  for (const dev of devices.values()) {
    if (!dev || dev.removed) continue;
    /* Watchdog: a socket that reports itself connected but whose WebSocket is
       no longer open silently swallows every send. Reconnect immediately. */
    const ws = dev.sock && dev.sock.ws;
    if (dev.connected && ws && typeof ws.readyState === 'number' && ws.readyState !== 1) {
      log(dev.name + ': connection looks dead (socket state ' + ws.readyState + ') - reconnecting');
      try { dev.sock.end(undefined); } catch { /* ignore */ }
      dev.sock = null; dev.connected = false; dev.state = 'reconnecting';
      scheduleReconnect(dev, 2000);
      continue;
    }
    if (dev.state === 'standby') {
      const cur = LEASE.ownerOf(dev.id);
      if (!cur || !cur.fresh || cur.mine) {
        log(dev.name + ': session is free - taking it over');
        dev.state = 'idle';
        connect(dev);
        setTimeout(() => resumePaused(dev.id), 6000);
      }
      continue;
    }
    if (dev.leaseOk && (dev.connected || dev.state === 'reconnecting' || dev.state === 'conflict' || dev.connecting)) {
      LEASE.refresh(dev.id, leaseExtra(dev));
    }
  }
}, LEASE_HEARTBEAT_MS);

server.listen(PORT, HOST, () => {
  console.log('\n  JigudaWA+ helper v' + VERSION + ' running at  http://localhost:' + PORT + '\n  Keep this window open while using the app.\n');
  if (depError) { console.log('  Dependencies missing (' + depError + ').\n  Run  npm install  in this folder, then restart.\n'); return; }
  try { console.log('  WhatsApp library: Baileys ' + require('@whiskeysockets/baileys/package.json').version + '\n'); } catch { /* test hook */ }
  let i = 0;
  for (const dev of devices.values()) setTimeout(() => connect(dev), 1500 * i++ * T);       // stagger several numbers
  setTimeout(() => resumePaused(), 6000);                                                    // continue campaigns that were interrupted
});
