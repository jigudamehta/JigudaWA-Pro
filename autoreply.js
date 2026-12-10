'use strict';
/*
 * JigudaWA+ auto-reply engine (pure logic, no WhatsApp calls, so it can be tested on its own).
 *
 * Order of decisions for every incoming private message:
 *   1. Auto-reply must be switched ON for that number.
 *   2. Daily guard: at most DAY_CAP auto-replies per contact per day (stops bot-to-bot loops).
 *   3. Business hours: outside the hours -> away message (once per COOLDOWN per contact).
 *   4. Welcome: first message ever seen from that contact on that number -> welcome message.
 *   5. Keyword rules, first match wins; the same rule never repeats to the same contact within COOLDOWN.
 */
const COOLDOWN_MS = 6 * 60 * 60 * 1000;   // same rule / away message at most once per 6 hours per contact
const DAY_CAP = 20;                       // hidden loop guard: max auto-replies per contact per day
const MAX_AGE_MS = 15 * 60 * 1000;        // ignore messages older than 15 minutes (offline backlog)

function defaultConfig() {
  return {
    enabled: {},                                                        // { deviceId: true|false }
    welcome: { enabled: false, text: '', mediaFile: '', mediaName: '', footer: '', buttons: [], buttonMode: 'text', devices: 'all', afterDays: 30 },
    hours: { enabled: false, days: [1, 2, 3, 4, 5, 6], from: '09:00', to: '21:00', text: '', mediaFile: '', mediaName: '', footer: '', buttons: [], buttonMode: 'text', devices: 'all' },
    rules: []                                                           // [{id,name,enabled,match,keywords,text,mediaFile,mediaName,footer,buttons,buttonMode,devices}]
  };
}

const str = (v, n) => String(v == null ? '' : v).slice(0, n);
const scope = v => (v === 'all' || !Array.isArray(v)) ? 'all' : v.map(x => str(x, 40)).slice(0, 20);
const hhmm = (v, d) => /^\d{2}:\d{2}$/.test(String(v)) ? String(v) : d;

/* Buttons travel with a reply exactly like campaign messages: quick, url, call
   or copy. Old Chatbot Wonder rules had replyButton/urlButton; the importer
   converts them to quick/url here. */
function sanitizeButtons(list) {
  return (Array.isArray(list) ? list : []).slice(0, 5).map(b => {
    const type = b && ['url', 'call', 'quick', 'copy'].includes(b.type) ? b.type : 'quick';
    return {
      type,
      title: str(b && b.title, 25).trim(),
      value: str(b && b.value, 300).trim(),
      id: str(b && b.id, 80).trim()
    };
  }).filter(b => b.title && (b.type === 'quick' || b.value));
}
const buttonMode = (m, buttons) => ['menu', 'poll', 'native', 'buttons', 'text'].includes(m)
  ? m : (buttons.length ? 'buttons' : 'text');

function sanitizeConfig(c) {
  const d = defaultConfig(); c = c && typeof c === 'object' ? c : {};
  const en = {}; for (const [k, v] of Object.entries(c.enabled || {})) en[str(k, 40)] = Boolean(v);
  const w = c.welcome || {}, h = c.hours || {};
  const wb = sanitizeButtons(w.buttons), hb = sanitizeButtons(h.buttons);
  return {
    enabled: en,
    welcome: {
      enabled: Boolean(w.enabled), text: str(w.text, 4000), mediaFile: str(w.mediaFile, 200), mediaName: str(w.mediaName, 200),
      footer: str(w.footer, 300), buttons: wb, buttonMode: buttonMode(w.buttonMode, wb), devices: scope(w.devices),
      afterDays: Number.isFinite(Number(w.afterDays)) ? Math.max(0, Math.min(3650, Math.round(Number(w.afterDays)))) : d.welcome.afterDays
    },
    hours: {
      enabled: Boolean(h.enabled),
      days: (Array.isArray(h.days) ? h.days : d.hours.days).map(Number).filter(n => n >= 0 && n <= 6),
      from: hhmm(h.from, d.hours.from), to: hhmm(h.to, d.hours.to),
      text: str(h.text, 4000), mediaFile: str(h.mediaFile, 200), mediaName: str(h.mediaName, 200),
      footer: str(h.footer, 300), buttons: hb, buttonMode: buttonMode(h.buttonMode, hb), devices: scope(h.devices)
    },
    rules: (Array.isArray(c.rules) ? c.rules : []).slice(0, 100).map((r, i) => {
      const rb = sanitizeButtons(r.buttons);
      return {
        id: str(r.id || ('r' + i), 60), name: str(r.name || ('Rule ' + (i + 1)), 80), enabled: r.enabled !== false,
        match: ['exact', 'contains', 'starts'].includes(r.match) ? r.match : 'exact',
        keywords: (Array.isArray(r.keywords) ? r.keywords : String(r.keywords || '').split(',')).map(k => str(k, 100).trim()).filter(Boolean).slice(0, 30),
        text: str(r.text, 4000), mediaFile: str(r.mediaFile, 200), mediaName: str(r.mediaName, 200),
        footer: str(r.footer, 300), buttons: rb, buttonMode: buttonMode(r.buttonMode, rb), devices: scope(r.devices)
      };
    })
  };
}

const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ')
  .replace(/^[\s.!?,:;'"`~*_()-]+|[\s.!?,:;'"`~*_()-]+$/g, '').trim();

function scopeOk(sc, devId) { return sc === 'all' || !Array.isArray(sc) || sc.includes(devId); }

function minutes(hm) { const [h, m] = String(hm).split(':').map(Number); return h * 60 + m; }
function inHours(h, now) {
  if (!(h.days || []).includes(now.getDay())) return false;
  const t = now.getHours() * 60 + now.getMinutes(), a = minutes(h.from), b = minutes(h.to);
  if (a === b) return true;
  return a < b ? (t >= a && t < b) : (t >= a || t < b);        // from > to means overnight
}

function ruleMatches(rule, texts) {
  const kws = rule.keywords.map(norm).filter(Boolean);
  if (!kws.length) return false;
  return texts.map(norm).some(t => t && kws.some(k =>
    rule.match === 'contains' ? t.includes(k) : rule.match === 'starts' ? t.startsWith(k) : t === k));
}

/* state: { seen:{}, last:{}, day:{}, welcomed:{} }  (mutated). Returns null | {action:'skip',reason} | {action:'reply',kind,name,text,mediaFile}
 *
 * `aliases` holds the other WhatsApp ids of the same person (the @lid id and
 * the phone-number id). WhatsApp delivers the same chat with the lid in one
 * message and with the phone number in the next - especially right after a
 * reconnect or for offline messages. Keying the "first message ever" check on
 * only one of those ids made the welcome message arrive again and again, so
 * every id of the person now counts as already seen. */
function decide({ cfg, state, devId, contact, texts, now, aliases }) {
  const nowMs = now.getTime(), ck = devId + ':' + contact;
  state.seen = state.seen || {};
  state.last = state.last || {};
  state.day = state.day || {};
  state.welcomed = state.welcomed || {};
  const aliasKeys = (Array.isArray(aliases) ? aliases : [])
    .map(a => devId + ':' + String(a || '').trim())
    .filter(k => k !== ck && k !== devId + ':');
  /* How long since this person last wrote to this number, counting every id
     they use. `seen` is stamped on every incoming message (even while
     auto-reply is off), so it is the real "last message" time. */
  const lastSeen = Math.max(0, ...[ck, ...aliasKeys].map(k => Number(state.seen[k]) || 0));
  const welcomedBefore = Boolean(state.welcomed[ck] || aliasKeys.some(k => state.welcomed[k]));
  const firstTime = !lastSeen && !welcomedBefore;
  const afterDays = Math.max(0, Number(cfg.welcome && cfg.welcome.afterDays) || 0);
  const returning = lastSeen > 0 && afterDays > 0 && (nowMs - lastSeen) >= afterDays * 86400000;
  state.seen[ck] = nowMs;                                      // tracked even while switched off, so old chats don't get a "welcome" later
  for (const k of aliasKeys) if (!state.seen[k] || state.seen[k] < nowMs) state.seen[k] = nowMs;
  if (!cfg.enabled[devId]) return null;

  const today = now.getFullYear() + '-' + (now.getMonth() + 1) + '-' + now.getDate();
  const dayOf = k => (state.day[k] && state.day[k].d === today ? state.day[k] : null);
  let dc = dayOf(ck);
  for (const k of aliasKeys) { const a = dayOf(k); if (a && (!dc || a.n > dc.n)) dc = a; }
  if (!dc) dc = { d: today, n: 0 };
  state.day[ck] = dc;
  for (const k of aliasKeys) state.day[k] = dc;                 // one counter for every id of the person
  if (dc.n >= DAY_CAP) return { action: 'skip', reason: 'daily limit reached (' + DAY_CAP + ' per contact)' };

  const lastOf = (k, key) => Number(state.last[k + '|' + key]) || 0;
  const cool = key => {
    const newest = [ck, ...aliasKeys].reduce((m, k) => Math.max(m, lastOf(k, key)), 0);
    return !newest || nowMs - newest >= COOLDOWN_MS;
  };
  const reply = (kind, name, key, o) => {
    state.last[ck + '|' + key] = nowMs;
    for (const k of aliasKeys) state.last[k + '|' + key] = nowMs;
    dc.n++;
    const buttons = Array.isArray(o.buttons) ? o.buttons : [];
    return {
      action: 'reply', kind, name, text: o.text || '', mediaFile: o.mediaFile || '',
      footer: o.footer || '', buttons, buttonMode: buttonMode(o.buttonMode, buttons)
    };
  };
  const has = o => Boolean((o.text || '').trim() || o.mediaFile);

  const w = cfg.welcome;
  /* Welcome is checked before business hours so a first-time or returning
     customer actually gets it, even when they write outside opening hours. */
  if ((firstTime || returning) && w.enabled && has(w) && scopeOk(w.devices, devId)) {
    /* `welcomed` still guards against a duplicate when the same chat arrives
       with the person's other id after a reconnect. It no longer blocks a
       genuine return after the configured number of quiet days. */
    state.welcomed[ck] = nowMs;
    for (const k of aliasKeys) state.welcomed[k] = nowMs;
    const quietDays = returning ? Math.floor((nowMs - lastSeen) / 86400000) : 0;
    return reply('welcome', returning ? 'Welcome message (returning after ' + quietDays + ' days)' : 'Welcome message', 'welcome', w);
  }

  const h = cfg.hours;
  if (h.enabled && has(h) && scopeOk(h.devices, devId) && !inHours(h, now)) {
    return cool('hours') ? reply('hours', 'Away message', 'hours', h) : { action: 'skip', reason: 'away message already sent in the last 6 hours' };
  }

  for (const r of cfg.rules) {
    if (!r.enabled || !has(r) || !scopeOk(r.devices, devId) || !ruleMatches(r, texts)) continue;
    return cool('rule:' + r.id) ? reply('rule', r.name, 'rule:' + r.id, r) : { action: 'skip', reason: 'rule "' + r.name + '" already replied in the last 6 hours' };
  }
  return null;
}

/* ---- incoming WhatsApp message helpers ---- */
function unwrap(m) {
  let x = m, guard = 0;
  while (x && guard++ < 6) {
    const inner = (x.ephemeralMessage || x.viewOnceMessage || x.viewOnceMessageV2 || x.documentWithCaptionMessage || x.editedMessage);
    if (!inner || !inner.message) break;
    x = inner.message;
  }
  return x || {};
}
function extractTexts(message) {
  const m = unwrap(message), out = [];
  const push = v => { if (v != null && String(v).trim() !== '') out.push(String(v)); };
  push(m.conversation);
  if (m.extendedTextMessage) push(m.extendedTextMessage.text);
  if (m.imageMessage) push(m.imageMessage.caption);
  if (m.videoMessage) push(m.videoMessage.caption);
  if (m.buttonsResponseMessage) { push(m.buttonsResponseMessage.selectedButtonId); push(m.buttonsResponseMessage.selectedDisplayText); }
  if (m.templateButtonReplyMessage) { push(m.templateButtonReplyMessage.selectedId); push(m.templateButtonReplyMessage.selectedDisplayText); }
  if (m.listResponseMessage) { push(m.listResponseMessage.title); push(m.listResponseMessage.singleSelectReply && m.listResponseMessage.singleSelectReply.selectedRowId); }
  if (m.interactiveResponseMessage) {
    const n = m.interactiveResponseMessage.nativeFlowResponseMessage;
    if (n && n.paramsJson) { try { const p = JSON.parse(n.paramsJson); push(p.id); push(p.display_text); } catch { /* ignore */ } }
    if (m.interactiveResponseMessage.body) push(m.interactiveResponseMessage.body.text);
  }
  return out;
}
/* Returns a reason string when the message must be ignored, else null. */
function ignoreReason(msg, nowMs) {
  const k = msg && msg.key;
  if (!k || !k.remoteJid || !msg.message) return 'empty';
  if (k.fromMe) return 'own message';
  const j = k.remoteJid;
  if (j.endsWith('@g.us')) return 'group';
  if (j === 'status@broadcast' || j.endsWith('@broadcast')) return 'status/broadcast';
  if (j.endsWith('@newsletter')) return 'channel';
  if (!(j.endsWith('@s.whatsapp.net') || j.endsWith('@lid'))) return 'not a private chat';
  const ts = Number(msg.messageTimestamp && (msg.messageTimestamp.low != null ? msg.messageTimestamp.low : msg.messageTimestamp)) * 1000;
  if (ts && nowMs - ts > MAX_AGE_MS) return 'old message';
  return null;
}

module.exports = { COOLDOWN_MS, DAY_CAP, MAX_AGE_MS, defaultConfig, sanitizeConfig, decide, extractTexts, ignoreReason, inHours, norm };
