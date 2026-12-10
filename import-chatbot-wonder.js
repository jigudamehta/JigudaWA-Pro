'use strict';
/*
 * JigudaWA+ Pro - OPEN CODE
 * Import templates and auto-replies from the old "Chatbot Wonder" app.
 *
 * The old app stores its data as newline-delimited JSON (one record per line)
 * in  <data dir>\database\templates.db  and  <data dir>\database\auto-replies.db
 * (the .db extension is misleading: they are plain JSON text).
 *
 * This script CONVERTS those files into the formats this app already uses:
 *   data\workspace.json  -> data.templates[]
 *   data\autoreply.json  -> rules[] / welcome
 * It also COPIES every referenced media file into the media\ folder and
 * rewrites the media references, so nothing points at the old app's folders.
 *
 * Nothing is hardcoded: all content comes from the source files.
 *
 * Usage:
 *   jiguda-helper.exe import-chatbot-wonder.js
 *   jiguda-helper.exe import-chatbot-wonder.js --from "C:\...\Chatbot Wonder"
 *   jiguda-helper.exe import-chatbot-wonder.js --dry-run
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const APP_DIR = __dirname;
const DATA_DIR = path.join(APP_DIR, 'data');
const MEDIA_DIR = path.join(APP_DIR, 'media');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const DRY = process.argv.includes('--dry-run');
const SOURCE = path.resolve(arg('--from', path.join(process.env.APPDATA || '', 'Chatbot Wonder')));
const SOURCE_DB = path.join(SOURCE, 'database');

const log = (...a) => console.log(...a);
const report = [];
function note(line) { report.push(line); log(line); }

function readNdjson(file) {
  if (!fs.existsSync(file)) throw new Error('Missing source file: ' + file);
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch (_) { /* skip index/meta lines that are not JSON */ }
  }
  return out;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

function writeJsonAtomic(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

/* Old messages were sometimes saved with literal wrapping quote characters. */
function cleanText(value) {
  let s = String(value == null ? '' : value).replace(/^\uFEFF/, '').trim();
  if (s.length > 1 && s.startsWith('"') && s.endsWith('"')) {
    const inner = s.slice(1, -1);
    if (!inner.includes('"')) s = inner.trim();
  }
  return s;
}

function mediaCaption(media) {
  const cap = media && media.caption;
  if (!cap) return '';
  if (typeof cap === 'string') return cleanText(cap);
  if (cap.message) return cleanText(cap.message);
  return '';
}

function displayName(file) {
  let n = path.basename(String(file || ''));
  /* Old download cache names look like  <uuid>-<original name>.jpeg */
  n = n.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[-_]/i, '');
  n = n.replace(/^\d+-/, '');
  return n || 'media';
}

/* Copy a source media file into media\ and return { mediaFile, mediaName }.
   The token is derived from the source path+size so re-running the import
   reuses the same copy instead of making duplicates. */
const mediaMap = new Map();
function importMedia(srcPath) {
  const p = String(srcPath || '').trim();
  if (!p) return null;
  if (mediaMap.has(p)) return mediaMap.get(p);
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
    note('MEDIA MISSING  ' + p);
    mediaMap.set(p, null);
    return null;
  }
  const name = displayName(p);
  const st = fs.statSync(p);
  const token = crypto.createHash('sha1').update(p + '|' + st.size).digest('hex').slice(0, 10);
  const base = token + '~' + name;
  const dest = path.join(MEDIA_DIR, base);
  if (!DRY && !fs.existsSync(dest)) fs.copyFileSync(p, dest);
  const result = { mediaFile: base, mediaName: name };
  mediaMap.set(p, result);
  note((DRY ? 'MEDIA WOULD COPY  ' : 'MEDIA COPIED     ') + p + '  ->  media\\' + base);
  return result;
}

function mapButtons(list) {
  const out = [];
  for (const b of Array.isArray(list) ? list : []) {
    const title = String(b && b.title || '').trim().slice(0, 25);
    if (!title) continue;
    const type = b.type === 'urlButton' ? 'url' : b.type === 'callButton' ? 'call' : 'quick';
    const value = type === 'quick' ? '' : String(b.payload || '').trim();
    if (type !== 'quick' && !value) continue;
    /* A tapped quick-reply button sends its id, so make the id equal to the
     * title. That way the same text also matches a keyword rule. */
    out.push(type === 'quick' ? { type, title, value, id: title } : { type, title, value });
    if (out.length >= 5) break;                          // the app supports at most 5 action buttons
  }
  return out;
}

function keywordList(value) {
  const arr = Array.isArray(value) ? value : [value];
  return arr.map(k => String(k == null ? '' : k).trim()).filter(Boolean).slice(0, 30);
}

/* --------------------------------------------------------------- templates */
const oldTemplates = readNdjson(path.join(SOURCE_DB, 'templates.db')).filter(t => t && t._id);
const ws = readJson(path.join(DATA_DIR, 'workspace.json'), { rev: 0, savedAt: new Date().toISOString(), data: {} });
ws.data = ws.data || {};
ws.data.templates = Array.isArray(ws.data.templates) ? ws.data.templates : [];

const byName = new Map();
for (const t of ws.data.templates) byName.set(String(t.name || '').trim().toLowerCase(), t);
const nowIso = new Date().toISOString();
let addedT = 0, updatedT = 0;

for (const old of oldTemplates) {
  const name = cleanText(old.name) || ('Template ' + old._id.slice(0, 6));
  const buttons = mapButtons(old.buttons);
  const mediaList = Array.isArray(old.media) ? old.media : [];
  const firstMedia = mediaList.find(m => m && m.path) || null;
  const media = firstMedia ? importMedia(firstMedia.path) : null;
  const capText = mediaCaption(firstMedia);
  let text = cleanText(old.message);
  if (capText) text = (text ? text + '\n\n' : '') + capText;

  const created = old.createdAt && (old.createdAt.$$date || old.createdAt);
  const createdAt = created ? new Date(Number(created)).toISOString() : nowIso;
  const data = {
    name,
    text,
    caption: '',
    captionOn: false,
    buttons,
    footer: cleanText(old.footer),
    buttonMode: buttons.length ? 'buttons' : 'text',
    mediaFile: media ? media.mediaFile : '',
    mediaName: media ? media.mediaName : '',
    created: createdAt
  };

  const existing = byName.get(name.toLowerCase());
  if (existing) {
    Object.assign(existing, data);
    updatedT++;
    note('TEMPLATE UPDATED  ' + name);
  } else {
    const t = Object.assign({ id: crypto.randomUUID() }, data);
    ws.data.templates.push(t);
    byName.set(name.toLowerCase(), t);
    addedT++;
    note('TEMPLATE ADDED    ' + name);
  }
}
ws.rev = (Number(ws.rev) || 0) + 1;
ws.savedAt = nowIso;

/* ------------------------------------------------------------- auto-replies */
const oldRules = readNdjson(path.join(SOURCE_DB, 'auto-replies.db')).filter(r => r && r._id);
const ar = readJson(path.join(DATA_DIR, 'autoreply.json'), null) || {};
ar.enabled = ar.enabled && typeof ar.enabled === 'object' ? ar.enabled : {};
ar.welcome = ar.welcome && typeof ar.welcome === 'object' ? ar.welcome : { enabled: false, text: '', mediaFile: '', mediaName: '', footer: '', buttons: [], buttonMode: 'text', devices: 'all' };
ar.hours = ar.hours && typeof ar.hours === 'object' ? ar.hours : { enabled: false, days: [1, 2, 3, 4, 5, 6], from: '09:00', to: '21:00', text: '', mediaFile: '', mediaName: '', footer: '', buttons: [], buttonMode: 'text', devices: 'all' };
ar.rules = Array.isArray(ar.rules) ? ar.rules : [];

/* Remove our earlier smoke-test rule, but only the exact one we created. */
ar.rules = ar.rules.filter(r => !(r && r.id === 'smoke' && /AUTO-REPLY SMOKE OK/.test(String(r.text || ''))));

const byRuleId = new Map(ar.rules.filter(r => r && r.id).map(r => [r.id, r]));
let addedR = 0, updatedR = 0, welcomeSet = false;

for (const old of oldRules) {
  const keywords = keywordList(old.keyword);
  const mediaList = Array.isArray(old.media) ? old.media : [];
  const firstMedia = mediaList.find(m => m && m.path) || null;
  const media = firstMedia ? importMedia(firstMedia.path) : null;
  const buttons = mapButtons(old.buttons);
  const footer = cleanText(old.footer);
  const text = cleanText(old.message);

  /* The old "bs-welcome" entry is the first-message welcome, which this app
     stores in its dedicated welcome block rather than as a keyword rule. */
  if (keywords.includes('bs-welcome')) {
    ar.welcome.enabled = old.enable !== false;
    ar.welcome.text = text;
    ar.welcome.mediaFile = media ? media.mediaFile : '';
    ar.welcome.mediaName = media ? media.mediaName : '';
    ar.welcome.footer = footer;
    ar.welcome.buttons = buttons;
    ar.welcome.buttonMode = buttons.length ? 'buttons' : 'text';
    ar.welcome.devices = 'all';
    welcomeSet = true;
    note('WELCOME SET       from old rule ' + old._id + (buttons.length ? ' (+' + buttons.length + ' buttons)' : ''));
    continue;
  }

  if (!keywords.length) { note('RULE SKIPPED (no keyword) ' + old._id); continue; }

  const rule = {
    id: 'cw-' + old._id,
    name: keywords[0].slice(0, 80),
    enabled: old.enable !== false,
    match: 'exact',
    keywords: keywords.map(k => k.slice(0, 100)),
    text: text.slice(0, 4000),
    mediaFile: media ? media.mediaFile : '',
    mediaName: media ? media.mediaName : '',
    footer,
    buttons,
    buttonMode: buttons.length ? 'buttons' : 'text',
    devices: 'all'
  };

  const existing = byRuleId.get(rule.id);
  if (existing) { Object.assign(existing, rule); updatedR++; note('RULE UPDATED      ' + rule.name); }
  else { ar.rules.push(rule); byRuleId.set(rule.id, rule); addedR++; note('RULE ADDED        ' + rule.name); }
}

/* --------------------------------------------------------------- write out */
if (DRY) {
  note('DRY RUN - no files were written.');
} else {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(DATA_DIR, 'import-backup-' + stamp);
  fs.mkdirSync(backupDir, { recursive: true });
  for (const f of ['workspace.json', 'autoreply.json']) {
    const src = path.join(DATA_DIR, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(backupDir, f));
  }
  note('BACKUP            data\\' + path.basename(backupDir));
  writeJsonAtomic(path.join(DATA_DIR, 'workspace.json'), ws);
  writeJsonAtomic(path.join(DATA_DIR, 'autoreply.json'), ar);
  note('WROTE             data\\workspace.json (rev ' + ws.rev + ')');
  note('WROTE             data\\autoreply.json');
}

note('DONE  templates +' + addedT + ' ~' + updatedT + '  rules +' + addedR + ' ~' + updatedR + (welcomeSet ? '  welcome: yes' : ''));
fs.writeFileSync(path.join(DATA_DIR, 'import-report.txt'), report.join('\r\n') + '\r\n');
console.log('\nReport saved to data\\import-report.txt');
