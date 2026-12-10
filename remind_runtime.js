'use strict';
/*
 * JigudaWA+ reminders runtime (v2.3): storage, scheduler, WhatsApp commands, calendar sync, birthdays, daily agenda, API.
 * server.js hands it what it needs (devices, sendOne, ...) and routes /api/wa/reminders* to route().
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const R = require('./reminders');
let ical = null; try { ical = require('node-ical'); } catch { /* optional: Calendar needs  npm install */ }

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const REPEAT_TYPES = ['none', 'minutes', 'hours', 'daily', 'weekly', 'monthly', 'yearly'];

const defaults = () => ({
  graceMin: 30,
  authorizedSenders: [],
  recipientGroups: [
    { id: 'personal', name: 'Personal', members: [] },
    { id: 'wife',     name: 'Wife',     members: [] },
    { id: 'family',   name: 'Family',   members: [] },
    { id: 'staff',    name: 'Staff',    members: [] },
    { id: 'customers',name: 'Customers',members: [] }
  ],
  defaultGroup: 'personal',
  agenda: { enabled: false, time: '08:00', fromId: '', toId: '', onlyIfAny: true },
  calendar: { enabled: false, url: '', leadMin: 10, fromId: '', toId: '' },
  birthdays: { enabled: false, time: '09:00', fromId: '', toId: '', greet: { enabled: false, text: 'Happy Birthday {{name}}! 🎂', annivText: 'Happy Anniversary {{name}}! 💐' } }
});
const str = (v, n) => String(v == null ? '' : v).slice(0, n);
const hhmm = (v, d) => /^\d{2}:\d{2}$/.test(String(v)) ? String(v) : d;

function cleanSettings(s, cur) {
  const d = defaults(); s = s && typeof s === 'object' ? s : {}; cur = cur || d;
  const a = s.agenda || {}, c = s.calendar || {}, b = s.birthdays || {}, g = b.greet || {};
  let url = str(c.url, 2000).trim().replace(/^webcal:\/\//i, 'https://');
  if (url && !/^https:\/\//i.test(url)) url = '';
  const auth = Array.isArray(s.authorizedSenders) ? s.authorizedSenders.map(x => String(x).trim()).filter(Boolean) : (cur.authorizedSenders || d.authorizedSenders);
  const rg = Array.isArray(s.recipientGroups) ? s.recipientGroups.map(g => ({
    id: String(g.id||'').trim(), name: String(g.name||'').trim(),
    members: Array.isArray(g.members) ? g.members.map(x=>String(x).trim()).filter(Boolean) : [],
    groupId: String(g.groupId||'').trim()
  })).filter(g=>g.id) : (cur.recipientGroups || d.recipientGroups);
  const dg = String(s.defaultGroup||cur.defaultGroup||d.defaultGroup||'personal').trim();
  return {
    graceMin: Math.min(1440, Math.max(0.05, Number(s.graceMin) || d.graceMin)),
    authorizedSenders: auth,
    recipientGroups: rg.length ? rg : d.recipientGroups, defaultGroup: dg,
    agenda: { enabled: Boolean(a.enabled), time: hhmm(a.time, d.agenda.time), fromId: str(a.fromId, 40), toId: str(a.toId, 40), onlyIfAny: a.onlyIfAny !== false },
    calendar: { enabled: Boolean(c.enabled) && Boolean(url), url, leadMin: Math.min(1440, Math.max(0, Number(c.leadMin) || 0) || d.calendar.leadMin), fromId: str(c.fromId, 40), toId: str(c.toId, 40) },
    birthdays: { enabled: Boolean(b.enabled), time: hhmm(b.time, d.birthdays.time), fromId: str(b.fromId, 40), toId: str(b.toId, 40),
      greet: { enabled: Boolean(g.enabled), text: str(g.text || d.birthdays.greet.text, 1000), annivText: str(g.annivText || d.birthdays.greet.annivText, 1000) } }
  };
}

function create(ctx) {
  const { devices, log, sendOne, normPhone, readWorkspace, isSentId, T } = ctx;
  const FILE = path.join(ctx.dataDir, 'reminders.json');
  let db = { reminders: [], settings: defaults(), state: { bday: {}, agendaDay: '', calSeen: {}, cal: { lastSync: null, error: '', count: 0, events: [] } } };
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    db.reminders = Array.isArray(j.reminders) ? j.reminders : [];
    db.settings = cleanSettings(j.settings);
    db.state = Object.assign(db.state, j.state || {});
  } catch { /* first run */ }
  /* anything left "busy" by a crash is simply due again */
  let saveT = null, dirty = false, lastMtime = 0;
  try { lastMtime = fs.statSync(FILE).mtimeMs; } catch { /* first run */ }
  const writeNow = () => {
    try {
      /* Pick up a reminder the other laptop added after our last reload, so
         saving our own state never removes it. */
      try {
        const disk = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        if (Array.isArray(disk.reminders)) {
          const byId = new Map(db.reminders.map(r => [r.id, r]));
          for (const d of disk.reminders) {
            if (!d || !d.id) continue;
            const m = byId.get(d.id);
            if (!m) { db.reminders.push(d); continue; }
            /* If the other computer already sent this occurrence, adopt its
               result so we do not send it a second time after a takeover. */
            if ((d.lastFiredAt || 0) > (m.lastFiredAt || 0) || (d.fired || 0) > (m.fired || 0)) Object.assign(m, d);
          }
        }
      } catch { /* first run, or the other computer is writing it */ }
      const tmp = FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, FILE);
      dirty = false; try { lastMtime = fs.statSync(FILE).mtimeMs; } catch { /* ignore */ }
    } catch (e) { log('Could not save reminders:', e.message); }
  };
  const saveSoon = () => { dirty = true; clearTimeout(saveT); saveT = setTimeout(writeNow, 400); };
  const flush = () => { clearTimeout(saveT); writeNow(); };
  const busy = new Set(), seenMsg = new Set();
  /* The folder is shared through Google Drive, so a reminder can be added or
     changed by the other laptop. Reload the file when it changed underneath
     us; never while a reminder is being sent or our own edit is unsaved. */
  function reloadIfChanged() {
    if (dirty || busy.size) return;
    try {
      const st = fs.statSync(FILE);
      if (!st.mtimeMs || st.mtimeMs === lastMtime) return;
      const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      lastMtime = st.mtimeMs;
      if (Array.isArray(j.reminders)) db.reminders = j.reminders;
      if (j.settings) db.settings = cleanSettings(j.settings, db.settings);
      if (j.state) db.state = Object.assign(db.state, j.state);
    } catch { /* file being written by the other computer: try again next tick */ }
  }

  /* ------------------------------------------------------------- recipients */
  const devList = () => [...devices.values()];
  const ownPhones = () => new Set(devList().map(d => d.phone).filter(Boolean));
  const firstConnected = () => devList().find(d => d.connected) || null;
  const pickDev = id => {
    const d = id && devices.get(id);
    if (d && d.connected) return d;
    const any = firstConnected();
    if (d) return d;
    if (any) return any;
    return devList()[0] || null;
  };
  function resolve(to, dev) {
    to = to || { kind: 'self' };
    const selfPhone = dev && dev.phone ? normPhone(dev.phone) : '';
    if (to.kind === 'self') return selfPhone ? [selfPhone] : [];
    if (to.kind === 'device') { const d = devices.get(to.id); const p = d && d.phone ? normPhone(d.phone) : ''; return p ? [p] : []; }
    if (to.kind === 'phone') { const p = normPhone(to.phone); return p ? [p] : []; }
    // Multi-phone @mentions and sendlater targets
    if (to.kind === 'phones') { return [...new Set((to.phones || []).map(p => normPhone(p)).filter(Boolean))]; }
    const ws = readWorkspace() || {}, contacts = ws.contacts || [];
    if (to.kind === 'contact') { const c = contacts.find(x => x.id === to.id); const p = normPhone(c ? c.phone : to.phone); return p ? [p] : []; }
    if (to.kind === 'list') return [...new Set(contacts.filter(c => (c.lists || []).includes(to.id)).map(c => normPhone(c.phone)).filter(Boolean))];
    if (to.kind === 'group') {
      const groups = db.settings.recipientGroups || [];
      const grp = groups.find(g => g.id === to.id);
      if (!grp) return [];
      const phones = [];
      for (const m of (grp.members || [])) {
        if (m.includes('@g.us')) { phones.push(m); continue; }
        const p2 = normPhone(m); if (p2) phones.push(p2);
      }
      if (grp.groupId) phones.push(grp.groupId);
      return [...new Set(phones)];
    }
    return [];
  }
  const isOwnTarget = to => !to || to.kind === 'self' || to.kind === 'device';
  const settingsTarget = o => ({ dev: pickDev(o.fromId), to: o.toId ? { kind: 'device', id: o.toId } : { kind: 'self' } });

  /* ------------------------------------------------------------- sending */
  async function deliver(dev, phones, text, mediaFile, own) {
    if (!dev || !dev.connected) return { ok: false, error: (dev ? dev.name : 'No number') + ' is not connected' };
    if (!phones.length) return { ok: false, error: 'No recipient number' };
    let sent = 0, err = '';
    for (let i = 0; i < phones.length; i++) {
      try { await sendOne(dev, { phone: phones[i], text, mediaFile: mediaFile || '', quick: true }); sent++; }
      catch (e) { err = String(e.message || e); }
      if (i < phones.length - 1 && !own) await sleep(rand(8, 15) * 1000 * T);
    }
    return sent ? { ok: true, sent, error: err } : { ok: false, error: err || 'Send failed' };
  }
  const bodyOf = (r, nagN) => {
    const late = r.lateFrom ? '⏰ *Late reminder* — this was due ' + R.fmtWhen(r.lateFrom) + '\n' : '';
    if (r.source === 'sendlater') return late + r.text;
    const own = isOwnTarget(r.to);
    const isPersonal = r.to && r.to.kind === 'group' && (r.to.id === 'personal' || r.to.id === (db.settings.defaultGroup||'personal'));
    let t = (own || isPersonal ? '⏰ ' : '') + r.text;
    if (nagN) t = '⏰ (' + nagN + ') ' + r.text;
    if (late) t = late + t;
    if (own || isPersonal) t += '\n\n_Reply *done*, *snooze 15m*, or *cancel*._';
    return t;
  };

  async function fire(r) {
    if (busy.has(r.id)) return;
    busy.add(r.id);
    try {
      const dev = pickDev(r.fromId);
      const res = await deliver(dev, resolve(r.to, dev), bodyOf(r), r.mediaFile, isOwnTarget(r.to));
      const now = Date.now();
      r.lastResult = { ok: res.ok, error: res.error || '', at: now };
      if (!res.ok) {
        r.attempts = (r.attempts || 0) + 1;
        if (!/not connected/i.test(res.error) && r.attempts >= 3) { r.attempts = 0; finishOccurrence(r, now, true); }
        saveSoon(); return;
      }
      r.attempts = 0; r.lastFiredAt = now; r.fired = (r.fired || 0) + 1;
      if (r.lateFrom) { r.note = 'Sent late: was due ' + R.fmtWhen(r.lateFrom); r.lateFrom = null; }
      if (r.nag && r.nag.on && isOwnTarget(r.to)) r.awaiting = { n: 0, nextNag: now + Math.max(1, r.nag.everyMin || 10) * 60000 * T };
      finishOccurrence(r, now, false);
      log('Reminder sent:', r.text.slice(0, 40), '(' + dev.name + ')');
      // For sendlater: send a delivery confirmation back to the sending number
      if (r.source === 'sendlater') {
        try {
          const phones = resolve(r.to, dev);
          const toStr = phones.map(p => '+' + p).join(', ');
          const selfPh = dev && dev.phone ? normPhone(dev.phone) : '';
          const confText = '✅ *Message Delivered!*\n📝 ' + r.text.slice(0, 200) + '\n👥 Sent to: *' + toStr + '*\n🕒 At: *' + R.fmtWhen(now) + '*';
          if (selfPh) await say(dev, selfPh, confText);
        } catch (ce) { log('sendlater confirmation error:', ce.message); }
      }
    } finally { busy.delete(r.id); saveSoon(); }
  }
  function finishOccurrence(r, now, failed) {
    const base = r.nextAt;
    let n = R.nextAfterFire(r, base, r.fired || 1);
    if (n != null && n <= now) { const sk = R.skipTo(r, n, now, r.fired || 1); n = sk.nextAt; r.fired = (r.fired || 0) + sk.skipped; }
    if (n == null) { r.status = 'done'; r.nextAt = null; } else r.nextAt = n;
    if (failed) r.note = 'Last attempt failed: ' + ((r.lastResult && r.lastResult.error) || '');
  }

  /* ------------------------------------------------------------- scheduler */
  let ticking = false;
  async function tick() {
    if (ticking) return; ticking = true;
    try {
      reloadIfChanged();
      const now = Date.now(), grace = db.settings.graceMin * 60000;
      for (const r of db.reminders.slice()) {
        if (busy.has(r.id)) continue;
        if (r.snoozeAt && r.snoozeAt <= now) {
          const dev = pickDev(r.fromId);
          if (dev && dev.connected) { r.snoozeAt = null; await deliver(dev, resolve(r.to, dev), bodyOf(r), r.mediaFile, true); if (r.nag && r.nag.on) r.awaiting = { n: 0, nextNag: now + Math.max(1, r.nag.everyMin || 10) * 60000 * T }; saveSoon(); }
        }
        if (r.awaiting && r.awaiting.nextNag <= now) {
          const dev = pickDev(r.fromId);
          if (r.awaiting.n >= (r.nag.max || 3)) { r.awaiting = null; saveSoon(); }
          else if (dev && dev.connected) {
            r.awaiting.n++; r.awaiting.nextNag = now + Math.max(1, r.nag.everyMin || 10) * 60000 * T; saveSoon();
            await deliver(dev, resolve(r.to, dev), bodyOf(r, r.awaiting.n), r.mediaFile, true);
          }
        }
        if (r.status === 'active' && r.nextAt != null && r.nextAt <= now) {
          /* Never drop a reminder because the helper or the number was off.
             Send it now (marked "late") and only then move a repeating
             reminder on to its next future occurrence. */
          if (now - r.nextAt > grace && !r.lateFrom) {
            r.lateFrom = r.nextAt;
            r.note = 'Was due ' + R.fmtWhen(r.nextAt) + ' - sending late';
            saveSoon();
          }
          await fire(r);
        }
      }
      await dailyJobs(now);
    } catch (e) { log('Reminder scheduler error:', e.message); }
    finally { ticking = false; }
  }
  const minutesOf = hm => { const [h, m] = hm.split(':').map(Number); return h * 60 + m; };

  /* ------------------------------------------------------------- birthdays + agenda */
  const mmdd = v => { const m = /^(?:\d{4}-)?(\d{2})-(\d{2})$/.exec(String(v || '')); return m ? m[1] + '-' + m[2] : null; };
  function todaysEvents(now) {
    const ws = readWorkspace() || {}, d = new Date(now), md = pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    const out = [];
    for (const c of ws.contacts || []) {
      if (mmdd(c.dob) === md) out.push({ c, type: 'birthday' });
      if (mmdd(c.anniv) === md) out.push({ c, type: 'anniversary' });
    }
    return out;
  }
  const pad = n => String(n).padStart(2, '0');
  async function dailyJobs(now) {
    const d = new Date(now), nowMin = d.getHours() * 60 + d.getMinutes(), today = R.dayKey(now);
    const b = db.settings.birthdays;
    if (b.enabled && nowMin >= minutesOf(b.time)) {
      const items = todaysEvents(now).filter(x => !db.state.bday[today + ':' + x.c.id + ':' + x.type]);
      if (items.length) {
        const { dev, to } = settingsTarget(b);
        if (dev && dev.connected) {
          for (const x of items) db.state.bday[today + ':' + x.c.id + ':' + x.type] = 1;
          saveSoon();
          const lines = items.map(x => (x.type === 'birthday' ? '🎂 Birthday: *' : '💐 Anniversary: *') + x.c.name + '* (+' + x.c.phone + ')');
          await deliver(dev, resolve(to, dev), '⏰ *Today*\n' + lines.join('\n'), '', true);
          if (b.greet.enabled) for (const x of items) {
            if (x.c.greet !== true) continue;
            const t = (x.type === 'birthday' ? b.greet.text : b.greet.annivText).replace(/\{\{\s*name\s*\}\}/gi, x.c.name);
            await deliver(dev, [normPhone(x.c.phone)].filter(Boolean), t, '', false);
            await sleep(rand(8, 15) * 1000 * T);
          }
          for (const k of Object.keys(db.state.bday)) if (!k.startsWith(today.slice(0, 4))) delete db.state.bday[k];
        }
      }
    }
    const a = db.settings.agenda;
    if (a.enabled && db.state.agendaDay !== today && nowMin >= minutesOf(a.time)) {
      const { dev, to } = settingsTarget(a);
      if (dev && dev.connected) {
        db.state.agendaDay = today; saveSoon();
        const s0 = R.startOfDay(now), s1 = R.endOfDay(now), items = [];
        for (const r of db.reminders) if (r.status === 'active' && r.nextAt != null && r.nextAt >= s0 && r.nextAt <= s1 && r.source !== 'calendar' && isOwnTarget(r.to)) items.push({ at: r.nextAt, title: r.text.split('\n')[0] });
        for (const e of (db.state.cal.events || [])) if (e.at >= s0 && e.at <= s1) items.push({ at: e.at, title: e.title, allDay: e.allDay });
        for (const x of todaysEvents(now)) items.push({ at: s0 + 1, allDay: true, title: (x.type === 'birthday' ? '🎂 ' : '💐 ') + x.c.name });
        if (items.length || !a.onlyIfAny) await deliver(dev, resolve(to, dev), '⏰ ' + R.agendaText(now, items), '', true);
      }
    }
  }

  /* ------------------------------------------------------------- calendar (secret iCal link / .ics) */
  const calKeyFor = (uid, start) => uid + '|' + new Date(start).toISOString();
  function instancesOf(ev, from, to) {
    const out = [];
    const mk = (start, end, e) => out.push({ uid: ev.uid, start: new Date(start), end: end ? new Date(end) : null, title: String((e || ev).summary && (e || ev).summary.val != null ? (e || ev).summary.val : (e || ev).summary || '(no title)'), location: String((e || ev).location && (e || ev).location.val != null ? (e || ev).location.val : (e || ev).location || ''), allDay: ev.datetype === 'date' });
    try {
      if (ev.rrule && typeof ical.expandRecurringEvent === 'function') {
        for (const i of ical.expandRecurringEvent(ev, { from, to, includeOverrides: true, excludeExdates: true, expandOngoing: false })) mk(i.start, i.end, i.event || i);
        return out;
      }
      if (ev.rrule) { for (const dt of ev.rrule.between(from, to, true)) { const k = dt.toISOString(); if (ev.exdate && Object.values(ev.exdate).some(x => new Date(x).toISOString() === k)) continue; const ov = ev.recurrences && ev.recurrences[k.slice(0, 10)]; mk(ov ? ov.start : dt, ov ? ov.end : ev.end && new Date(dt.getTime() + (ev.end - ev.start)), ov || ev); } return out; }
    } catch (e) { log('Calendar: could not expand a repeating event:', e.message); }
    if (ev.start && ev.start >= from && ev.start <= to) mk(ev.start, ev.end);
    return out;
  }
  function eventsFromIcs(text, from, to) {
    const parsed = ical.sync.parseICS(text), out = [];
    for (const k of Object.keys(parsed)) { const ev = parsed[k]; if (ev && ev.type === 'VEVENT' && ev.start) out.push(...instancesOf(ev, from, to)); }
    return out;
  }
  function applyEvents(list, now, windowEnd, cfg, replaceMissing) {
    let created = 0;
    const live = new Set();
    for (const e of list) {
      if (e.allDay) continue;
      const startMs = e.start.getTime(); if (startMs <= now) continue;
      const key = calKeyFor(e.uid, startMs); live.add(key);
      if (db.state.calSeen[key]) continue;
      let at = startMs - cfg.leadMin * 60000;
      if (at <= now) { if (startMs - now < 60000) continue; at = now + 5000; }
      const when = R.fmtTime(startMs);
      const fromDev = pickDev(cfg.fromId);
      const calFrom = fromDev ? fromDev.id : '';
      const calTo = cfg.toId ? { kind: 'device', id: cfg.toId } : { kind: 'self' };
      db.reminders.push({ id: crypto.randomUUID(), text: '📅 *' + e.title + '* at ' + when + (cfg.leadMin ? ' (in ' + cfg.leadMin + ' min)' : '') + (e.location ? '\n📍 ' + e.location : ''), html: '', fromId: calFrom, to: calTo,
        nextAt: at, repeat: { type: 'none' }, untilAt: null, count: null, fired: 0, status: 'active', nag: { on: false }, mediaFile: '', mediaName: '', source: 'calendar', key, createdAt: now });
      db.state.calSeen[key] = startMs; created++;
    }
    if (replaceMissing) db.reminders = db.reminders.filter(r => !(r.source === 'calendar' && r.status === 'active' && r.key && !live.has(r.key) && r.nextAt > now && (r.fired || 0) === 0 && db.state.calSeen[r.key] && db.state.calSeen[r.key] <= windowEnd));
    for (const k of Object.keys(db.state.calSeen)) if (db.state.calSeen[k] < now - 3 * 86400000) delete db.state.calSeen[k];
    return created;
  }
  async function syncCalendar(force) {
    const c = db.settings.calendar, now = Date.now();
    if (!ical) { db.state.cal.error = 'The calendar package is not installed. Close the helper and run run_local.bat again.'; return { ok: false, error: db.state.cal.error }; }
    if (!c.url || (!c.enabled && !force)) return { ok: false, error: 'Calendar link is not set.' };
    try {
      const resp = await fetch(c.url, { redirect: 'follow', signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'JigudaWA+' } });
      if (!resp.ok) throw new Error('Google answered ' + resp.status + '. Check that the secret link is correct.');
      const text = await resp.text();
      if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error('That link did not return a calendar.');
      const from = new Date(now - 6 * 3600000), to = new Date(now + 36 * 3600000);
      const evs = eventsFromIcs(text, from, to);
      db.state.cal.events = evs.filter(e => e.start.getTime() >= R.startOfDay(now)).map(e => ({ at: e.start.getTime(), title: e.title, allDay: e.allDay, location: e.location })).slice(0, 200);
      const created = applyEvents(evs, now, to.getTime(), c, true);
      db.state.cal.lastSync = now; db.state.cal.error = ''; db.state.cal.count = evs.length;
      saveSoon();
      return { ok: true, events: evs.length, created };
    } catch (e) { db.state.cal.error = String(e.message || e); saveSoon(); return { ok: false, error: db.state.cal.error }; }
  }
  function importIcs(text) {
    if (!ical) return { ok: false, error: 'The calendar package is not installed. Close the helper and run run_local.bat again.' };
    if (!/BEGIN:VCALENDAR/i.test(String(text))) return { ok: false, error: 'That is not a calendar (.ics) file.' };
    const now = Date.now(), evs = eventsFromIcs(String(text), new Date(now), new Date(now + 14 * 86400000)).filter(e => !e.allDay).slice(0, 500);
    const cfg = Object.assign({}, db.settings.calendar, { leadMin: db.settings.calendar.leadMin || 10 });
    const created = applyEvents(evs, now, now + 14 * 86400000, cfg, false);
    saveSoon();
    return { ok: true, events: evs.length, created };
  }

  /* ------------------------------------------------------------- WhatsApp commands from your own numbers */
  const userOf = jid => String(jid || '').split('@')[0].split(':')[0];
  const lastFired = () => db.reminders.filter(r => r.lastFiredAt && (isOwnTarget(r.to) || (r.to && r.to.kind === 'group')) && Date.now() - r.lastFiredAt < 24 * 3600000).sort((a, b) => b.lastFiredAt - a.lastFiredAt);
  function summaryLines(r) { return '*' + r.text.split('\n')[0].replace(/\*/g, '') + '*'; }
  async function say(dev, phone, text) {
    try {
      const sendDev = (dev && dev.connected) ? dev : (firstConnected() || pickDev());
      if (!sendDev || !sendDev.connected) {
        log('Reminder reply failed: no connected WhatsApp number');
        return;
      }
      await sendOne(sendDev, { phone, text, quick: true });
      log('Sent reminder confirmation to +' + normPhone(phone));
    } catch (e) {
      log('Reminder reply error to ' + phone + ':', e.message);
    }
  }
  function fromParse(p, dev, toDevId, now, groupId) {
    const defGroup = db.settings.defaultGroup || 'personal';
    const gid = groupId || defGroup;
    const to = toDevId ? { kind: 'device', id: toDevId } : { kind: 'group', id: gid };
    const fromDev = (dev && dev.id) ? dev : pickDev();
    const fromId = fromDev ? fromDev.id : '';
    return { id: crypto.randomUUID(), text: p.what, html: '', fromId, to,
      nextAt: p.at, repeat: p.repeat, untilAt: p.untilAt, count: p.count,
      fired: 0, status: 'active', nag: { on: false }, mediaFile: '', mediaName: '',
      source: 'whatsapp', createdAt: now };
  }
  function resolveSenderDev(text, fallbackDev) {
    let senderDev = null;
    let cleanText = text;
    const vm = /\bvia\s+([+\d\w]+)\b/i.exec(text);
    if (vm) {
      const raw = vm[1].trim();
      const norm = raw.replace(/\D/g, '');
      const list = devList();
      senderDev = list.find(d => {
        const p = (d.phone || d.name || '').replace(/\D/g, '');
        if (norm && p && (p.endsWith(norm.slice(-10)) || norm.endsWith(p.slice(-10)))) return true;
        if (d.id.toLowerCase() === raw.toLowerCase()) return true;
        if ((d.name || '').toLowerCase() === raw.toLowerCase()) return true;
        return false;
      });
      cleanText = cleanText.replace(/\bvia\s+[+\d\w]+\b/i, '').trim();
    }
    if (!senderDev) {
      senderDev = fallbackDev || firstConnected() || devList()[0] || null;
    }
    const fromId = senderDev ? senderDev.id : (fallbackDev ? fallbackDev.id : '');
    return { senderDev, fromId, cleanText };
  }
  /* returns true when the message was one of YOUR commands (so auto-reply must not answer it) */
  function handleIncoming(dev, msg) {
    try {
      reloadIfChanged();
      const k = msg && msg.key; if (!k || !k.remoteJid || !msg.message) return false;
      if (isSentId(k.id) || seenMsg.has(k.id)) return false;
      const jid = k.remoteJid;
      if (jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return false;

      // Extract message text safely unwrapping ephemeral/view-once layers
      let m = msg.message;
      while (m && (m.ephemeralMessage || m.viewOnceMessage || m.viewOnceMessageV2 || m.documentWithCaptionMessage)) {
        m = (m.ephemeralMessage || m.viewOnceMessage || m.viewOnceMessageV2 || m.documentWithCaptionMessage).message;
      }
      if (!m) return false;
      const text = (m.conversation || (m.extendedTextMessage && m.extendedTextMessage.text) || (m.imageMessage && m.imageMessage.caption) || '').trim();
      if (!text) return false;

      const cmd = R.parseCommand(text);
      if (!cmd) return false;

      // Check age (15 min cutoff)
      const ts = Number(msg.messageTimestamp && (msg.messageTimestamp.low != null ? msg.messageTimestamp.low : msg.messageTimestamp)) * 1000;
      if (ts && Math.abs(Date.now() - ts) > 15 * 60000) return false;

      const user = userOf(jid);
      const sender10 = user.replace(/\D/g, '').slice(-10);
      const authList = (db.settings.authorizedSenders || [])
        .map(p => String(p).replace(/\D/g, '').slice(-10)).filter(Boolean);

      // Verify authorization
      const isFromMe = Boolean(k.fromMe);
      const isAuthNum = authList.includes(sender10);
      const isKnownDevice = devList().some(d => (d.phone && d.phone.endsWith(sender10)) || (d.lid && user.startsWith(d.lid)));
      const isAuthorized = isFromMe || isAuthNum || isKnownDevice;

      if (!isAuthorized) {
        log('Ignored reminder command from unauthorized sender:', user, text);
        return false;
      }

      seenMsg.add(k.id);
      if (seenMsg.size > 500) seenMsg.delete(seenMsg.values().next().value);

      log('Reminder command detected from ' + (isFromMe ? 'own device ' + dev.name : user) + ':', text);

      // Reply to the sender. A command typed on this PC's own linked number
      // has isFromMe = true, so dev.phone is the number that gets the reply.
      const targetSenders = new Set();
      if (!isFromMe && sender10.length === 10) targetSenders.add(sender10);
      if (isFromMe && dev && dev.phone) targetSenders.add(dev.phone.replace(/\D/g, '').slice(-10));
      if (!targetSenders.size && dev && dev.phone) targetSenders.add(dev.phone.replace(/\D/g, '').slice(-10));

      const now = Date.now();
      (async () => {
        if (cmd.cmd === 'remind') {
          // 1. Resolve sender device (via <number> or the current connected number)
          const { senderDev, fromId, cleanText: textNoVia } = resolveSenderDev(cmd.text, dev);
          let reminderText = textNoVia;
          let groupId = db.settings.defaultGroup || 'personal';

          // 2. Extract ALL @phone mentions (e.g. @9876543210 or @ 9876543210 or to @ 9876543210)
          const phoneAtRe = /@\s*(\d{7,15})/g;
          const mentionedPhones = [];
          let mpa;
          while ((mpa = phoneAtRe.exec(reminderText)) !== null) {
            const ph = normPhone(mpa[1]);
            if (ph) mentionedPhones.push(ph);
          }
          if (mentionedPhones.length) {
            // Strip @ mentions and optional preceding/trailing 'to'
            reminderText = reminderText.replace(/(?:\bto\s+)?@\s*\d{7,15}/gi, '').trim().replace(/\bto\s*$/i, '').trim();
          }

          // 3. Extract @groupName mention (only if no phone @mentions)
          if (!mentionedPhones.length) {
            const gm = /@([\w-]+)[\s.!,]*$/i.exec(reminderText);
            if (gm) {
              const tag = gm[1].toLowerCase();
              const found = (db.settings.recipientGroups || []).find(g => g.id === tag || g.name.toLowerCase() === tag);
              if (found) { groupId = found.id; reminderText = reminderText.slice(0, gm.index).trim(); }
            }
          }

          const p = R.parse(reminderText, now);
          if (!p.ok) {
            for (const ph of targetSenders) await say(senderDev, ph, '❓ ' + p.error);
            return;
          }

          const senderPhone = (senderDev && (senderDev.phone || senderDev.name)) || (dev && dev.phone) || '';
          const senderFmt = senderPhone ? '+' + senderPhone.replace(/\D/g, '') : 'this number';

          if (mentionedPhones.length) {
            // Send to this number and the mentioned numbers.
            const selfPh = senderDev && senderDev.phone ? normPhone(senderDev.phone) : '';
            const allRecipients = [...new Set([selfPh, ...mentionedPhones].filter(Boolean))];
            const r = fromParse(p, dev, '', now, groupId);
            r.fromId = fromId;
            r.to = { kind: 'phones', phones: allRecipients };
            db.reminders.push(r);
            saveSoon();
            const toStr = allRecipients.map(ph => '+' + ph).join(', ');
            log('Scheduled reminder (multi-phone):', r.text, 'at', R.fmtWhen(r.nextAt), 'from:', senderFmt, 'to:', toStr);
            const replyText = '✅ *Reminder Set!*\n📝 ' + summaryLines(r) + '\n🕒 ' + R.fmtWhen(r.nextAt) + '\n📤 Sending via: *' + senderFmt + '* to: *' + toStr + '*' + (p.notes.length ? '\nℹ️ ' + p.notes.join(' ') : '');
            for (const ph of targetSenders) await say(senderDev, ph, replyText);
          } else {
            const r = fromParse(p, dev, '', now, groupId);
            r.fromId = fromId;
            db.reminders.push(r);
            saveSoon();
            log('Scheduled reminder:', r.text, 'at', R.fmtWhen(r.nextAt), 'from:', senderFmt, 'group:', groupId);
            const grpName = (db.settings.recipientGroups || []).find(g => g.id === groupId)?.name || groupId;
            const replyText = '✅ *Reminder Set!*\n📝 ' + summaryLines(r) + '\n🕒 ' + R.fmtWhen(r.nextAt) + (r.repeat.type !== 'none' ? '\n🔁 ' + R.describeRepeat(r.repeat, r.untilAt, r.count) : '') + '\n📤 Sending via: *' + senderFmt + '* to: *' + grpName + '*' + (p.notes.length ? '\nℹ️ ' + p.notes.join(' ') : '');
            for (const ph of targetSenders) await say(senderDev, ph, replyText);
          }
          return;
        }

        // --- "send later" / scheduled outbound message ---
        if (cmd.cmd === 'sendlater') {
          // Format: scheduled message to drink water at 13:00 hrs via <number> to @9876543210
          // Or: send later payment reminder of ₹ 100 on 18 nov 23:00 hrs @9876543210
          let slText = cmd.text.replace(/^(?:send\s*later|schedule(?:d)?\s*(?:msgs?|messages?)|send\s+at)\s*/i, '').trim();

          // 1. Resolve sender device (via <number> or the current connected number)
          const { senderDev, fromId, cleanText: textNoVia } = resolveSenderDev(slText, dev);
          slText = textNoVia;

          // 2. Extract @phone mentions (supports '@9876543210' or '@ 9876543210' or 'to @ 9876543210')
          const slPhoneRe = /@\s*(\d{7,15})/g;
          const slPhones = [];
          let slm;
          while ((slm = slPhoneRe.exec(slText)) !== null) {
            const ph = normPhone(slm[1]);
            if (ph) slPhones.push(ph);
          }
          if (!slPhones.length) {
            for (const ph of targetSenders) await say(senderDev, ph, '❓ Please add recipient numbers like @9876543210 @9876543211');
            return;
          }

          // 3. Clean @phone mentions and optional 'to' from the text
          let clean = slText.replace(/(?:\bto\s+)?@\s*\d{7,15}/gi, '').trim().replace(/\bto\s*$/i, '').trim().replace(/[\s.,]+$/, '');

          // 4. Identify time part using splitters:
          // ', send on ', ', send at ', ' send on ', ' send at ', ', on ', ' on ', ', at ', ' at '
          const splitRe = /(?:,\s*|\s+)(?:send\s+(?:on|at)\s+|on\s+|at\s+)/gi;
          let sendAt = null;
          let msgBody = clean;

          const matches = [...clean.matchAll(splitRe)];
          for (let i = matches.length - 1; i >= 0; i--) {
            const m = matches[i];
            const candidateTime = clean.slice(m.index + m[0].length).trim();
            const timeNorm = candidateTime.replace(/\b(?:hrs|hr)\b/gi, '').trim();
            const p = R.parse('remind me test ' + timeNorm, now);
            if (p.ok) {
              let at = p.at;
              if (at <= now) {
                if (now - at < 60000) at = now + 5000;
                else at += 86400000;
              }
              sendAt = at;
              msgBody = clean.slice(0, m.index).trim();
              break;
            }
          }

          // Fallback: test whole string with R.parse
          if (!sendAt) {
            const p = R.parse(clean, now);
            if (p.ok && p.at > now) {
              sendAt = p.at;
              msgBody = p.what;
            }
          }

          if (!sendAt || sendAt <= now) {
            for (const ph of targetSenders) await say(senderDev, ph, '❓ Could not understand the send time. Try:\n_scheduled message to drink water at 13:00 hrs to @9876543210_');
            return;
          }

          // If msgBody starts with 'to ', strip it for cleaner message (e.g. "to drink water" -> "drink water")
          msgBody = msgBody.replace(/^to\s+/i, '').trim();

          if (!msgBody) {
            for (const ph of targetSenders) await say(senderDev, ph, '❓ Please include a message body. Try:\n_scheduled message to drink water at 13:00 hrs to @9876543210_');
            return;
          }

          // Create a reminder that fires at sendAt, sending msgBody to slPhones
          const slReminder = {
            id: crypto.randomUUID(),
            text: msgBody,
            html: '',
            fromId,
            to: { kind: 'phones', phones: slPhones },
            nextAt: sendAt,
            repeat: { type: 'none' },
            untilAt: null,
            count: null,
            fired: 0,
            status: 'active',
            nag: { on: false },
            mediaFile: '',
            mediaName: '',
            source: 'sendlater',
            createdAt: now
          };
          db.reminders.push(slReminder);
          saveSoon();

          const senderPhone = (senderDev && (senderDev.phone || senderDev.name)) || (dev && dev.phone) || '';
          const senderFmt = senderPhone ? '+' + senderPhone.replace(/\D/g, '') : 'this number';
          const toStr = slPhones.map(ph => '+' + ph).join(', ');
          log('Scheduled send-later:', msgBody.slice(0, 40), 'at', R.fmtWhen(sendAt), 'from:', senderFmt, 'to:', toStr);
          const confirmText = '📤 *Scheduled Message Set!*\n📝 ' + msgBody.slice(0, 200) + '\n🕒 Sending at: *' + R.fmtWhen(sendAt) + '*\n📤 Sending via: *' + senderFmt + '*\n👥 To: *' + toStr + '*\n\n_(A delivery confirmation will be sent here.)_';
          for (const ph of targetSenders) await say(senderDev, ph, confirmText);
          return;
        }

        if (cmd.cmd === 'list') {
          const up = db.reminders.filter(r => r.status === 'active' && r.nextAt != null).sort((a, b) => a.nextAt - b.nextAt).slice(0, 6);
          const replyText = up.length ? '📋 *Upcoming Reminders*\n' + up.map(r => '• ' + R.fmtWhen(r.nextAt) + ' – ' + r.text.split('\n')[0]).join('\n') : '📋 No upcoming reminders.';
          for (const ph of targetSenders) await say(dev, ph, replyText);
          return;
        }

        const lf = lastFired();
        const target = lf.find(r => r.awaiting) || lf[0] || db.reminders.filter(r => r.status === 'active' && r.nextAt != null).sort((a, b) => a.nextAt - b.nextAt)[0];
        if (!target) {
          for (const ph of targetSenders) await say(dev, ph, 'ℹ️ No active reminder found to update.');
          return;
        }
        if (cmd.cmd === 'done') {
          target.awaiting = null; target.snoozeAt = null; saveSoon();
          for (const ph of targetSenders) await say(dev, ph, '👍 Done: ' + summaryLines(target));
          return;
        }
        if (cmd.cmd === 'cancel') {
          target.awaiting = null; target.snoozeAt = null; target.status = 'done'; target.nextAt = null; saveSoon();
          for (const ph of targetSenders) await say(dev, ph, '🛑 Stopped & Cancelled: ' + summaryLines(target));
          return;
        }
        if (cmd.cmd === 'snooze') {
          const ms = cmd.ms || 15 * 60000;
          target.awaiting = null; target.snoozeAt = now + ms * T; saveSoon();
          for (const ph of targetSenders) await say(dev, ph, '😴 Snoozed for ' + Math.round(ms / 60000) + ' min: ' + summaryLines(target));
          return;
        }
      })();
      return true;
    } catch (e) { log('Reminder command error:', e.message); return false; }
  }

  /* ------------------------------------------------------------- HTTP API (called by server.js) */
  const view = r => Object.assign({}, r, { repeatText: R.describeRepeat(r.repeat, r.untilAt, r.count), whenText: r.nextAt != null ? R.fmtWhen(r.nextAt) : '' });
  function normalizeRepeat(rep, at) {
    rep = rep && typeof rep === 'object' ? rep : { type: 'none' };
    const type = REPEAT_TYPES.includes(rep.type) ? rep.type : 'none';
    if (type === 'none') return { type: 'none' };
    const o = { type, every: Math.min(999, Math.max(1, Math.floor(Number(rep.every) || 1))) };
    if (type === 'weekly') { o.days = [...new Set((Array.isArray(rep.days) ? rep.days : []).map(Number).filter(n => n >= 0 && n <= 6))].sort(); if (!o.days.length) o.days = [new Date(at).getDay()]; }
    if (type === 'monthly') o.dom = new Date(at).getDate();
    if (type === 'yearly') { o.dom = new Date(at).getDate(); o.month = new Date(at).getMonth(); }
    return o;
  }
  function saveReminder(b) {
    const text = String(b.text == null ? '' : b.text).replace(/\r/g, '').trim().slice(0, 4000);
    if (!text) return [400, { error: 'Write the reminder message first.' }];
    const at = typeof b.at === 'number' ? b.at : Number(new Date(b.at));
    if (!Number.isFinite(at)) return [400, { error: 'Pick a date and time.' }];
    const now = Date.now(), existing = b.id ? db.reminders.find(x => x.id === b.id) : null;
    if (at < now - 60000 && !existing) return [400, { error: 'That time has already passed.' }];
    const to = b.to && typeof b.to === 'object' ? b.to : { kind: 'self' };
    const kind = ['self', 'device', 'phone', 'contact', 'list', 'group'].includes(to.kind) ? to.kind : 'self';
    const toN = { kind, id: str(to.id, 80), name: str(to.name, 80) };
    if (kind === 'phone') { toN.phone = normPhone(to.phone); if (!toN.phone) return [400, { error: 'That phone number does not look valid.' }]; }
    if (kind === 'contact') toN.phone = normPhone(to.phone) || '';
    if (kind === 'device' && !devices.get(toN.id)) return [400, { error: 'That number was removed. Pick another.' }];
    const rep = normalizeRepeat(b.repeat, at);
    const untilAt = rep.type !== 'none' && Number.isFinite(Number(b.untilAt)) && Number(b.untilAt) > 0 ? Number(b.untilAt) : null;
    if (untilAt && untilAt < at) return [400, { error: 'The end date is before the first reminder.' }];
    const count = rep.type !== 'none' && Number(b.count) > 0 ? Math.min(1000, Math.floor(Number(b.count))) : null;
    const nag = { on: Boolean(b.nag && b.nag.on) && (kind === 'self' || kind === 'device'), everyMin: Math.min(240, Math.max(1, Math.floor(Number(b.nag && b.nag.everyMin) || 10))), max: Math.min(10, Math.max(1, Math.floor(Number(b.nag && b.nag.max) || 3))) };
    const r = existing || { id: crypto.randomUUID(), fired: 0, createdAt: now, source: str(b.source, 20) || 'manual' };
    Object.assign(r, { text, html: str(b.html, 8000), fromId: str(b.fromId, 40), to: toN, nextAt: at, repeat: rep, untilAt, count, nag, mediaFile: b.mediaFile ? path.basename(String(b.mediaFile)) : '', mediaName: str(b.mediaName, 200), status: 'active', note: '', awaiting: null, snoozeAt: null, attempts: 0 });
    if (existing) r.fired = 0; else db.reminders.push(r);
    saveSoon();
    return [200, { ok: true, reminder: view(r) }];
  }
  async function route(method, route, b) {
    reloadIfChanged();
    if (method === 'GET' && route === 'reminders') {
      const list = db.reminders.slice().sort((a, c) => (a.nextAt == null) - (c.nextAt == null) || a.nextAt - c.nextAt).map(view);
      return [200, { reminders: list, settings: db.settings, calendar: { lastSync: db.state.cal.lastSync, error: db.state.cal.error, count: db.state.cal.count, hasPackage: Boolean(ical), next: (db.state.cal.events || []).filter(e => e.at > Date.now()).slice(0, 5), events: db.state.cal.events || [] }, now: Date.now() }];
    }
    if (method === 'POST' && route === 'reminders/parse') {
      const p = R.parse(b.text, Date.now());
      if (!p.ok) return [200, p];
      return [200, Object.assign({}, p, { whenText: R.fmtWhen(p.at), repeatText: R.describeRepeat(p.repeat, p.untilAt, p.count), untilText: p.untilAt ? R.fmtWhen(p.untilAt) : '' })];
    }
    if (method === 'POST' && route === 'reminders/save') return saveReminder(b);
    if (method === 'POST' && route === 'reminders/action') {
      const r = db.reminders.find(x => x.id === b.id); if (!r) return [404, { error: 'That reminder no longer exists.' }];
      const now = Date.now();
      if (b.action === 'delete') db.reminders = db.reminders.filter(x => x.id !== r.id);
      else if (b.action === 'pause') { r.status = 'paused'; r.awaiting = null; }
      else if (b.action === 'resume') {
        if (r.nextAt == null || r.nextAt < now - 60000) {
          if (r.repeat && r.repeat.type !== 'none') { const sk = R.skipTo(r, r.nextAt == null ? now : r.nextAt, now, r.fired || 0); if (sk.nextAt == null) return [409, { error: 'This repeating reminder has finished.' }]; r.nextAt = sk.nextAt; }
          else return [409, { error: 'That time has passed. Use Reschedule.' }];
        }
        r.status = 'active'; r.note = '';
      } else if (b.action === 'reschedule') {
        const at = Number(new Date(b.at)); if (!Number.isFinite(at) || at < now) return [400, { error: 'Pick a time in the future.' }];
        r.nextAt = at; r.status = 'active'; r.note = ''; r.fired = r.repeat && r.repeat.type !== 'none' ? r.fired : 0;
      } else if (b.action === 'sendnow') {
        const dev = pickDev(r.fromId); if (!dev || !dev.connected) return [409, { error: (dev ? dev.name : 'The number') + ' is not connected.' }];
        const res = await deliver(dev, resolve(r.to, dev), bodyOf(r), r.mediaFile, isOwnTarget(r.to));
        if (!res.ok) return [409, { error: res.error }];
        r.lastFiredAt = Date.now();
        if (r.status === 'missed') { r.status = 'done'; r.nextAt = null; }
      } else if (b.action === 'done') { r.awaiting = null; r.snoozeAt = null; }
      else if (b.action === 'snooze') { r.awaiting = null; r.snoozeAt = now + (Number(b.ms) || 15 * 60000) * T; }
      else return [400, { error: 'Unknown action.' }];
      saveSoon(); return [200, { ok: true }];
    }
    if (method === 'PUT' && route === 'reminders/settings') {
      db.settings = cleanSettings(b.settings, db.settings); saveSoon();
      if (db.settings.calendar.enabled) syncCalendar(false);
      return [200, { ok: true, settings: db.settings }];
    }
    if (method === 'POST' && route === 'reminders/calendar/sync') { const r = await syncCalendar(true); return [r.ok ? 200 : 409, r.ok ? r : { error: r.error }]; }
    if (method === 'POST' && route === 'reminders/calendar/import') { const r = importIcs(b.ics); return [r.ok ? 200 : 400, r.ok ? r : { error: r.error }]; }
    if (method === 'GET' && route === 'reminders/groups') {
      return [200, { groups: db.settings.recipientGroups || [], defaultGroup: db.settings.defaultGroup || 'personal' }];
    }
    if (method === 'POST' && route === 'reminders/groups') {
      const groups = Array.isArray(b.groups) ? b.groups.map(g => ({
        id: String(g.id||'').trim(), name: String(g.name||'').trim(),
        members: Array.isArray(g.members) ? g.members.map(x=>String(x).trim()).filter(Boolean) : [],
        groupId: String(g.groupId||'').trim()
      })).filter(g=>g.id&&g.name) : db.settings.recipientGroups;
      if (b.defaultGroup !== undefined) db.settings.defaultGroup = String(b.defaultGroup).trim();
      db.settings.recipientGroups = groups;
      saveSoon();
      return [200, { ok: true, groups, defaultGroup: db.settings.defaultGroup }];
    }
    return null;
  }

  function importGoogleEvents(events) {
    const now = Date.now(), leadMin = db.settings.calendar.leadMin || 10;
    let created = 0;
    const cfg = db.settings.calendar;
    for (const e of events) {
      if (e.allDay) continue;
      const key = e.id || ('google_' + e.at);
      if (db.state.calSeen[key]) continue;
      let at = e.at - leadMin * 60000;
      if (at <= now) { if (e.at - now < 60000) continue; at = now + 5000; }
      const when = R.fmtTime(e.at);
      const icon = e.source === 'task' ? '📝 *Task:* ' : '📅 *Event:* ';
      const fromDev = pickDev(cfg.fromId);
      const gFrom = fromDev ? fromDev.id : '';
      const gTo = cfg.toId ? { kind: 'device', id: cfg.toId } : { kind: 'self' };
      db.reminders.push({
        id: crypto.randomUUID(),
        text: icon + '*' + e.title + '* at ' + when + (leadMin ? ' (in ' + leadMin + ' min)' : '') + (e.location ? '\n📍 ' + e.location : ''),
        html: '',
        fromId: gFrom,
        to: gTo,
        nextAt: at,
        repeat: { type: 'none' },
        untilAt: null,
        count: null,
        fired: 0,
        status: 'active',
        nag: { on: false },
        mediaFile: '',
        mediaName: '',
        source: 'google',
        key,
        createdAt: now
      });
      db.state.calSeen[key] = e.at;
      created++;
    }
    db.state.cal.events = events.filter(e => e.at >= R.startOfDay(now)).map(e => ({ at: e.at, title: e.title, allDay: e.allDay, location: e.location })).slice(0, 200);
    saveSoon();
    return created;
  }

  /* start */
  const timer = setInterval(tick, ctx.fast ? 250 : 10000);
  const calTimer = setInterval(() => { if (db.settings.calendar.enabled) syncCalendar(false); }, ctx.fast ? 600000 : 15 * 60000);
  setTimeout(() => { if (db.settings.calendar.enabled) syncCalendar(false); }, ctx.fast ? 500 : 20000);
  timer.unref && timer.unref(); calTimer.unref && calTimer.unref();

  return {
    route, handleIncoming, flush, tick, syncCalendar, importGoogleEvents,
    status: () => ({ active: db.reminders.filter(r => r.status === 'active').length, missed: db.reminders.filter(r => r.status === 'missed').length }),
    mediaRefs: () => db.reminders.filter(r => r.mediaFile && ['active', 'paused', 'missed'].includes(r.status)).map(r => r.mediaFile),
    onDeviceRemoved: id => { for (const r of db.reminders) if (r.fromId === id) r.fromId = ''; db.reminders = db.reminders.filter(r => !(r.to && r.to.kind === 'device' && r.to.id === id)); saveSoon(); }
  };
}
module.exports = { create };
