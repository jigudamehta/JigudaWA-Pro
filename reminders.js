'use strict';
/*
 * JigudaWA+ reminders engine: pure logic (no WhatsApp, no disk) so it can be tested on its own.
 *   parse(text, now)            natural language -> {ok, what, at, repeat, untilAt, count, toName, notes[]}
 *   advance / skipTo            recurrence: next occurrence of a repeating reminder
 *   parseCommand(text)          WhatsApp replies: done / snooze 10m / list / "remind me ..."
 *   agendaText / fmt*           message texts
 * All times are the PC's local time (the page and the helper run on the same PC).
 */
const B0 = '(?<![\\p{L}\\p{N}_])', B1 = '(?![\\p{L}\\p{N}_])';
const re = (src, flags) => new RegExp(src, flags || 'iu');
const rw = alt => re(B0 + '(?:' + alt + ')' + B1);               // whole-word alternatives (works for Hindi/Gujarati letters too)

const WD = { sunday: 0, sun: 0, ravivar: 0, ravivaar: 0, रविवार: 0, રવિવાર: 0,
  monday: 1, mon: 1, somvar: 1, somvaar: 1, सोमवार: 1, સોમવાર: 1,
  tuesday: 2, tues: 2, tue: 2, mangalvar: 2, mangalvaar: 2, मंगलवार: 2, મંગળવાર: 2,
  wednesday: 3, wed: 3, budhvar: 3, budhvaar: 3, बुधवार: 3, બુધવાર: 3,
  thursday: 4, thurs: 4, thur: 4, thu: 4, guruvar: 4, guruvaar: 4, brihaspativar: 4, गुरुवार: 4, ગુરુવાર: 4,
  friday: 5, fri: 5, shukravar: 5, shukravaar: 5, शुक्रवार: 5, શુક્રવાર: 5,
  saturday: 6, sat: 6, shanivar: 6, shanivaar: 6, शनिवार: 6, શનિવાર: 6 };
const MO = { january: 0, jan: 0, february: 1, feb: 1, march: 2, mar: 2, april: 3, apr: 3, may: 4, june: 5, jun: 5, july: 6, jul: 6,
  august: 7, aug: 7, september: 8, sept: 8, sep: 8, october: 9, oct: 9, november: 10, nov: 10, december: 11, dec: 11 };
const WD_ALT = Object.keys(WD).sort((a, b) => b.length - a.length).join('|');
const MO_ALT = Object.keys(MO).sort((a, b) => b.length - a.length).join('|');

const pad = n => String(n).padStart(2, '0');
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const fmtTime = ms => { const d = new Date(ms); const h = d.getHours(); return ((h % 12) || 12) + ':' + pad(d.getMinutes()) + ' ' + (h < 12 ? 'AM' : 'PM'); };
const fmtDate = ms => { const d = new Date(ms); return DAY_NAMES[d.getDay()] + ', ' + d.getDate() + ' ' + MONTH_NAMES[d.getMonth()] + (d.getFullYear() !== new Date().getFullYear() ? ' ' + d.getFullYear() : ''); };
const fmtWhen = ms => fmtDate(ms) + ' ' + fmtTime(ms);
const startOfDay = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const endOfDay = ms => { const d = new Date(ms); d.setHours(23, 59, 59, 999); return d.getTime(); };
const dayKey = ms => { const d = new Date(ms); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };

/* ------------------------------------------------------------------ parsing */
const DATE_PATS = [
  { r: re(B0 + '(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?(' + MO_ALT + ')(?:[,\\s]+(\\d{4}))?' + B1), f: m => ({ d: +m[1], mo: MO[m[2].toLowerCase()], y: m[3] ? +m[3] : null }) },
  { r: re(B0 + '(' + MO_ALT + ')\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:[,\\s]+(\\d{4}))?' + B1), f: m => ({ d: +m[2], mo: MO[m[1].toLowerCase()], y: m[3] ? +m[3] : null }) },
  { r: re('(?<![\\d:/\\-.])(\\d{1,2})[/\\-.](\\d{1,2})(?:[/\\-.](\\d{2,4}))?(?![\\d:])'), f: m => ({ d: +m[1], mo: +m[2] - 1, y: m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : null }) }
];
function findDate(s, anchored) {
  let best = null;
  for (const p of DATE_PATS) {
    const m = p.r.exec(s);
    if (!m || (anchored && m.index !== 0)) continue;
    const v = p.f(m);
    if (v.mo < 0 || v.mo > 11 || v.d < 1 || v.d > 31) continue;
    if (!best || m.index < best.index) best = { index: m.index, end: m.index + m[0].length, ...v };
  }
  return best;
}

const PART = [
  [rw('morning|subah|subha|savare|savar|सुबह|સવારે|સવાર'), 'morning', 9],
  [rw('afternoon|dopahar|dophar|bapore|दोपहर|બપોરે'), 'afternoon', 14],
  [rw('evening|shaam|sham|saanj|sanje|शाम|સાંજે|સાંજ'), 'evening', 18],
  [rw('tonight|night|raat|raate|रात|રાત્રે'), 'night', 21]
];
const TIME_PATS = [
  { r: re('(?:(?:at|@|by)\\s*)?(?<![\\d:])(\\d{1,2})(?::(\\d{2}))?\\s*(a\\.?m\\.?|p\\.?m\\.?)(?![\\p{L}])'), f: m => ({ h: +m[1], mi: m[2] ? +m[2] : 0, ap: m[3][0].toLowerCase() }) },
  { r: re('(?:(?:at|@|by)\\s*)?(?<![\\d:])([01]?\\d|2[0-3]):([0-5]\\d)(?![\\d:])'), f: m => ({ h: +m[1], mi: +m[2], ap: null }) },
  { r: re('(?:(?:at|@|by)\\s*)?(?<![\\d:/\\-.])(\\d{1,2})\\s*(?:baje|baj|vage|vaage|बजे|વાગ્યે|વાગે)' + B1), f: m => ({ h: +m[1], mi: 0, ap: null, bare: true }) },
  { r: re('(?:at|@)\\s*(?<![\\d:/\\-.])(\\d{1,2})(?![\\d:/\\-.]|\\s*(?:st|nd|rd|th|%))'), f: m => ({ h: +m[1], mi: 0, ap: null, bare: true }) },
  { r: rw('noon|midday'), f: () => ({ h: 12, mi: 0, ap: null, fixed: true }) },
  { r: rw('midnight'), f: () => ({ h: 0, mi: 0, ap: null, fixed: true }) }
];

function parse(input, nowMs) {
  const now = nowMs == null ? Date.now() : nowMs;
  const notes = [];
  let s = ' ' + String(input || '').replace(/\s+/g, ' ').trim() + ' ';
  const orig = s;
  if (s.trim().length < 3) return { ok: false, error: 'Type what to remind you about and when.' };
  const take = (rx) => { const m = rx.exec(s); if (!m) return null; s = s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length); return m; };

  /* --- until / count --- */
  let untilAt = null, count = null, untilGiven = false;
  const kw = re(B0 + '(?:until|till|upto|up\\s+to|through|tak)' + B1 + '\\s*', 'iu');
  const km = kw.exec(s);
  if (km) {
    const rest = s.slice(km.index + km[0].length);
    const d = findDate(rest, true);
    if (d) {
      let after = rest.slice(d.end);
      let tm = null;
      const same = /^\s*(?:,?\s*(?:at\s+)?(?:the\s+)?same\s+time)/i.exec(after);
      if (same) after = after.slice(same[0].length);
      else for (const p of TIME_PATS) { const m = p.r.exec(after); if (m && m.index <= 2) { tm = { p, m }; break; } }
      let used = d.end;
      if (same) used += same[0].length;
      let y = d.y; const ref = new Date(now);
      const mk = yy => new Date(yy, d.mo, d.d, 23, 59, 59, 999);
      if (y == null) { y = ref.getFullYear(); if (mk(y).getTime() < now) y++; }
      let end = mk(y);
      untilGiven = true;
      untilAt = { date: end.getTime(), same: Boolean(same), tm: tm ? tm.p.f(tm.m) : null };
      if (tm) used += tm.m.index + tm.m[0].length;
      s = s.slice(0, km.index) + ' ' + rest.slice(used);
    } else {
      const c = /^(\d+)\s*(?:more\s+)?(times?|days?|weeks?|months?)/i.exec(rest);
      if (c) { count = +c[1]; s = s.slice(0, km.index) + ' ' + rest.slice(c[0].length); }
    }
  }
  let m;
  if ((m = take(re(B0 + 'for\\s+(\\d+)\\s*(days?|weeks?|months?|times?)' + B1)))) count = +m[1];
  else if ((m = take(re(B0 + '(\\d+)\\s*times?' + B1)))) count = +m[1];
  const forUnit = m && /^(?:for)/i.test(m[0]) ? m[2].toLowerCase().replace(/s$/, '') : null;

  /* --- repeat --- */
  let repeat = null;
  const HIN_DAILY = 'daily|everyday|every\\s+day|each\\s+day|har\\s*roz|har\\s*din|roz|rojj|dararoz|darroj|हर\\s*रोज़?|रोज़?|रोजाना|રોજ|દરરોજ';
  if ((m = take(re(B0 + 'every\\s+(\\d+)\\s*(minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)' + B1)))) {
    const u = m[2].toLowerCase();
    repeat = { type: /^min/.test(u) ? 'minutes' : /^h/.test(u) ? 'hours' : /^d/.test(u) ? 'daily' : /^w/.test(u) ? 'weekly' : /^mo/.test(u) ? 'monthly' : 'yearly', every: +m[1] };
  } else if ((m = take(re(B0 + 'every\\s+other\\s+(day|week|month)' + B1)))) {
    repeat = { type: m[1].toLowerCase() === 'day' ? 'daily' : m[1].toLowerCase() === 'week' ? 'weekly' : 'monthly', every: 2 };
  } else if ((m = take(re(B0 + '(?:every|each)\\s+((?:(?:' + WD_ALT + ')(?:\\s*(?:,|and|&)\\s*)?)+)' + B1)))) {
    const days = [...new Set((m[1].match(re('(' + WD_ALT + ')', 'giu')) || []).map(x => WD[x.toLowerCase()]))];
    repeat = { type: 'weekly', every: 1, days: days.sort() };
  } else if ((m = take(re(B0 + '(?:on\\s+)?((?:(?:sundays|mondays|tuesdays|wednesdays|thursdays|fridays|saturdays)(?:\\s*(?:,|and|&)\\s*)?)+)' + B1)))) {
    const days = [...new Set((m[1].match(re('(sunday|monday|tuesday|wednesday|thursday|friday|saturday)', 'giu')) || []).map(x => WD[x.toLowerCase()]))];
    repeat = { type: 'weekly', every: 1, days: days.sort() };
  }
  if (!repeat) {
    if ((m = take(rw('weekdays|working\\s+days')))) repeat = { type: 'weekly', every: 1, days: [1, 2, 3, 4, 5] };
    else if ((m = take(rw('weekends?')))) repeat = { type: 'weekly', every: 1, days: [0, 6] };
    else if ((m = take(rw('hourly|every\\s+hour')))) repeat = { type: 'hours', every: 1 };
    else if ((m = take(rw(HIN_DAILY)))) repeat = { type: 'daily', every: 1 };
    else if ((m = take(rw('weekly|every\\s+week|har\\s*hafte|દર\\s*અઠવાડિયે')))) repeat = { type: 'weekly', every: 1, days: [] };
    else if ((m = take(rw('monthly|every\\s+month|har\\s*mahine|દર\\s*મહિને')))) repeat = { type: 'monthly', every: 1 };
    else if ((m = take(rw('yearly|annually|every\\s+year|har\\s*saal|દર\\s*વર્ષે')))) repeat = { type: 'yearly', every: 1 };
  }
  if (!repeat && count && forUnit) repeat = { type: forUnit === 'week' ? 'weekly' : forUnit === 'month' ? 'monthly' : 'daily', every: 1, days: [] };
  if (!repeat && count && !forUnit) repeat = { type: 'daily', every: 1 };

  /* --- relative time: in 20 minutes --- */
  let relMs = null;
  if ((m = take(re(B0 + '(?:in|after)\\s+(half\\s+an?|an?|\\d+(?:\\.\\d+)?)\\s*(minutes?|mins?|hours?|hrs?|days?|weeks?)' + B1)))) {
    const q = /half/i.test(m[1]) ? 0.5 : /^an?$/i.test(m[1]) ? 1 : parseFloat(m[1]);
    const u = m[2].toLowerCase();
    relMs = q * (/^min/.test(u) ? 60000 : /^h/.test(u) ? 3600000 : /^d/.test(u) ? 86400000 : 604800000);
  } else if ((m = take(re(B0 + '(\\d+)\\s*(minutes?|mins?|minit|minat|मिनट|ghante|ghanta|ghantay|घंटे|કલાક|kalak|din|दिन|divas|hafte|हफ्ते)\\s*(?:baad|bad|mein|me|बाद|पછી|pachi|પછી)' + B1)))) {
    const u = m[2].toLowerCase();
    relMs = +m[1] * (/^(min|मिनट)/.test(u) ? 60000 : /(ghant|घंट|kalak|કલાક)/.test(u) ? 3600000 : /(din|दिन|divas)/.test(u) ? 86400000 : 604800000);
  }

  /* --- date words --- */
  let dayOffset = null, explicitDate = null, weekday = null, tonight = false;
  if ((m = take(rw('day\\s+after\\s+tomorrow|parso|parson|parson|parmdivase|परसों|પરમ\\s*દિવસે')))) dayOffset = 2;
  else if ((m = take(rw('tomorrow|tmrw|tmr|tomo|kal|kale|कल|કાલે')))) dayOffset = 1;
  else if ((m = take(rw('today|aaj|aaje|आज|આજે')))) dayOffset = 0;
  if (dayOffset == null) {
    const d = findDate(s, false);
    if (d) { explicitDate = d; s = s.slice(0, d.index) + ' ' + s.slice(d.end); }
  }
  if (dayOffset == null && !explicitDate && (m = take(re(B0 + '(?:(next|this|coming|on)\\s+)?(' + WD_ALT + ')' + B1)))) {
    weekday = { day: WD[m[2].toLowerCase()], next: /^next$/i.test(m[1] || '') };
  }

  /* --- time of day --- */
  let tod = null, part = null;
  for (const [pr, name, h] of PART) { if (pr.test(s)) { part = { name, h }; break; } }
  for (const p of TIME_PATS) {
    const mm = p.r.exec(s);
    if (mm) { tod = p.f(mm); s = s.slice(0, mm.index) + ' ' + s.slice(mm.index + mm[0].length); break; }
  }
  if (part) { for (const [pr] of PART) { if (pr.test(s)) { take(pr); break; } } }
  let hour = null, minute = 0;
  if (tod) {
    hour = tod.h; minute = tod.mi;
    if (tod.ap === 'p' && hour < 12) hour += 12;
    else if (tod.ap === 'a' && hour === 12) hour = 0;
    else if (!tod.ap && !tod.fixed && hour >= 1 && hour <= 11 && (tod.bare || part)) {
      if (part && (part.name === 'evening' || part.name === 'night' || part.name === 'afternoon') ) hour += 12;
      else if (!part && hour <= 6) hour += 12;                                    // "at 5" -> 5 PM
    }
    if (hour > 23 || minute > 59) return { ok: false, error: 'I could not read that time.' };
  } else if (part) { hour = part.h; }

  /* --- "at the same time" and leftovers --- */
  take(re(B0 + '(?:at\\s+)?(?:the\\s+)?same\\s+time' + B1));

  /* --- work out the first time --- */
  const nowD = new Date(now);
  let at = null;
  if (relMs != null) {
    at = now + relMs;
    if (hour != null && relMs >= 86400000 - 1) { const d = new Date(at); d.setHours(hour, minute, 0, 0); at = d.getTime(); }
  } else {
    let date = null, inferred = false;
    if (explicitDate) {
      let y = explicitDate.y;
      if (y == null) { y = nowD.getFullYear(); const t = new Date(y, explicitDate.mo, explicitDate.d, hour == null ? 9 : hour, minute); if (t.getTime() < now - 60000) { y++; inferred = true; } }
      date = new Date(y, explicitDate.mo, explicitDate.d);
      if (date.getMonth() !== explicitDate.mo) return { ok: false, error: 'That date does not exist.' };
    } else if (dayOffset != null) {
      date = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate() + dayOffset);
    } else if (weekday || (repeat && repeat.type === 'weekly' && repeat.days && repeat.days.length)) {
      const days = weekday ? [weekday.day] : repeat.days;
      const h = hour == null ? 9 : hour;
      for (let i = weekday && weekday.next ? ((7 - nowD.getDay()) % 7) + 1 : 0; i < 22; i++) {      // "next friday" = the Friday of next week
        const d = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate() + i, h, minute);
        if (days.includes(d.getDay()) && d.getTime() > now) { date = new Date(d.getFullYear(), d.getMonth(), d.getDate()); break; }
      }
    }
    if (date) {
      if (hour == null) { hour = 9; minute = 0; notes.push('No time given, so I used 9:00 AM.'); }
      at = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute).getTime();
      if (at <= now && dayOffset === 0 && !explicitDate) { notes.push('That time already passed today.'); }
    } else if (hour != null) {
      let t = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate(), hour, minute).getTime();
      if (t <= now) { t += 86400000; const d = new Date(t); d.setHours(hour, minute, 0, 0); t = d.getTime(); notes.push('That time already passed today, so I set it for tomorrow.'); }
      at = t;
    }
  }
  if (at == null) {
    if (repeat && ['minutes', 'hours'].includes(repeat.type)) at = now + (repeat.type === 'minutes' ? 60000 : 3600000) * repeat.every;
    else return { ok: false, error: 'I could not find a time. Try "tomorrow 3pm", "in 20 minutes" or "every Monday 9am".' };
  }
  if (at <= now - 60000) return { ok: false, error: 'That time has already passed.' };

  /* --- repeat details --- */
  if (repeat) {
    repeat = { every: 1, ...repeat };
    if (repeat.type === 'weekly' && !(repeat.days && repeat.days.length)) repeat.days = [new Date(at).getDay()];
    if (repeat.type === 'monthly') repeat.dom = new Date(at).getDate();
    if (repeat.type === 'yearly') { repeat.dom = new Date(at).getDate(); repeat.month = new Date(at).getMonth(); }
  }
  let until = null;
  if (untilAt) {
    const d = new Date(untilAt.date);
    if (untilAt.tm) {
      let h = untilAt.tm.h; if (untilAt.tm.ap === 'p' && h < 12) h += 12; else if (untilAt.tm.ap === 'a' && h === 12) h = 0;
      d.setHours(h, untilAt.tm.mi, 0, 0);
    } else if (untilAt.same) { const a = new Date(at); d.setHours(a.getHours(), a.getMinutes(), 59, 0); }
    until = d.getTime();
    if (until < at) return { ok: false, error: 'The "until" date is before the first reminder.' };
    if (!repeat) { repeat = { type: 'daily', every: 1 }; notes.push('You gave an end date, so I made it repeat daily.'); }
  }

  /* --- what to say --- */
  let what = s.replace(/\s+/g, ' ');
  let toName = null;
  const nm = /^\s*(?:please\s+)?remind\s+(?!me\b)(?!to\b)([\p{L}][\p{L}\p{N}._ -]{0,30}?)\s+(?:to|that|about|ki|ke\s+liye)\s+/iu.exec(what);
  if (nm) { toName = nm[1].trim(); what = what.slice(nm[0].length); }
  what = what.replace(/^\s*(?:please\s+)?(?:set\s+(?:a\s+)?)?(?:remind(?:er)?(?:\s+me)?|mujhe\s+yaad\s+dila\w*|yaad\s+dila\w*|mane\s+yaad\s+apav\w*)\s*/iu, '');
  for (let i = 0; i < 4; i++) {
    what = what.replace(/^\s*(?:,|\.|and|then|&|to|that|about|ki|ke\s+liye)\s+/iu, '').replace(/\s*(?:,|\.|;|\band\b\s*remind(?:\s+me)?|\band\b|\bthen\b|\bremind(?:\s+me)?\b|\bat\b|\bon\b|\bfrom\b|\bevery\b|\bby\b|\bfor\b)\s*$/iu, '').trim();
  }
  what = what.replace(/\s+([,.;])/g, '$1').replace(/^[,.;\s]+|[,;\s]+$/g, '').trim();
  if (!what) return { ok: false, error: 'What should I remind you about? Example: "remind me tomorrow 3pm to drink water".' };
  if (/^(?:to|that)\s/i.test(what)) what = what.replace(/^(?:to|that)\s+/i, '');
  what = what.charAt(0).toUpperCase() + what.slice(1);
  return { ok: true, what, at, repeat: repeat || { type: 'none' }, untilAt: until, count: count || null, toName, notes };
}

/* ------------------------------------------------------------------ recurrence */
function addMonths(d, n, dom) {
  const x = new Date(d.getFullYear(), d.getMonth() + n, 1, d.getHours(), d.getMinutes(), d.getSeconds());
  const dim = new Date(x.getFullYear(), x.getMonth() + 1, 0).getDate();
  x.setDate(Math.min(dom || d.getDate(), dim));
  return x;
}
/* Next occurrence after `cur` (ms). Returns null for non-repeating. */
function advance(rep, cur) {
  if (!rep || !rep.type || rep.type === 'none') return null;
  const every = Math.max(1, Number(rep.every) || 1), d = new Date(cur);
  switch (rep.type) {
    case 'minutes': return cur + every * 60000;
    case 'hours': return cur + every * 3600000;
    case 'daily': { d.setDate(d.getDate() + every); return d.getTime(); }
    case 'weekly': {
      const days = rep.days && rep.days.length ? rep.days : [d.getDay()];
      const base = startOfDay(cur) - d.getDay() * 86400000;               // approximate week start (fine for ordering)
      for (let i = 1; i <= 7 * every + 7; i++) {
        const c = new Date(cur); c.setDate(c.getDate() + i);
        if (!days.includes(c.getDay())) continue;
        const weeks = Math.round((startOfDay(c.getTime()) - c.getDay() * 86400000 - base) / (7 * 86400000));
        if (weeks % every === 0) return c.getTime();
      }
      return null;
    }
    case 'monthly': return addMonths(d, every, rep.dom).getTime();
    case 'yearly': { const x = new Date(d.getFullYear() + every, rep.month != null ? rep.month : d.getMonth(), 1, d.getHours(), d.getMinutes()); const dim = new Date(x.getFullYear(), x.getMonth() + 1, 0).getDate(); x.setDate(Math.min(rep.dom || d.getDate(), dim)); return x.getTime(); }
    default: return null;
  }
}
/* After firing at `cur`: {nextAt|null}. Applies until/count. `fired` is the number of fires including this one. */
function nextAfterFire(rem, cur, fired) {
  const n = advance(rem.repeat, cur);
  if (n == null) return null;
  if (rem.untilAt && n > rem.untilAt) return null;
  if (rem.count && fired >= rem.count) return null;
  return n;
}
/* After a long pause (helper off): first occurrence > now. Skipped ones count as fired. Returns {nextAt|null, skipped}. */
function skipTo(rem, from, now, firedSoFar) {
  let cur = from, skipped = 0, fired = firedSoFar;
  const step = rem.repeat && rem.repeat.type === 'minutes' ? 60000 * (rem.repeat.every || 1) : rem.repeat && rem.repeat.type === 'hours' ? 3600000 * (rem.repeat.every || 1) : 0;
  if (step && cur <= now) { const k = Math.floor((now - cur) / step) + 1; cur += k * step; skipped += k; fired += k; if (rem.untilAt && cur > rem.untilAt) return { nextAt: null, skipped }; if (rem.count && fired >= rem.count) return { nextAt: null, skipped }; return { nextAt: cur, skipped }; }
  for (let i = 0; i < 4000 && cur <= now; i++) {
    const n = nextAfterFire(rem, cur, ++fired);
    skipped++;
    if (n == null) return { nextAt: null, skipped };
    cur = n;
  }
  return { nextAt: cur > now ? cur : null, skipped };
}

function describeRepeat(rep, untilAt, count) {
  if (!rep || rep.type === 'none') return 'Once';
  const e = rep.every || 1;
  let t;
  if (rep.type === 'minutes') t = e === 1 ? 'Every minute' : 'Every ' + e + ' minutes';
  else if (rep.type === 'hours') t = e === 1 ? 'Every hour' : 'Every ' + e + ' hours';
  else if (rep.type === 'daily') t = e === 1 ? 'Every day' : 'Every ' + e + ' days';
  else if (rep.type === 'weekly') {
    const ds = (rep.days || []).map(x => DAY_NAMES[x]).join(', ');
    t = (e === 1 ? 'Every week' : 'Every ' + e + ' weeks') + (ds ? ' on ' + ds : '');
  } else if (rep.type === 'monthly') t = e === 1 ? 'Every month' : 'Every ' + e + ' months';
  else t = e === 1 ? 'Every year' : 'Every ' + e + ' years';
  if (untilAt) t += ', until ' + fmtDate(untilAt);
  else if (count) t += ', ' + count + ' times';
  return t;
}

/* ------------------------------------------------------------------ WhatsApp commands */
const DONE_RE = /^(?:done|ok done|okay done|completed?|finished|did it|✅|✔️?|👍|ho gaya|hogaya|kari didhu|thai gayu|थयुं|हो गया)[\s.!✅👍]*$/iu;
function parseDuration(t) {
  const m = /(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)?/i.exec(t);
  if (!m) return null;
  const q = parseFloat(m[1]), u = (m[2] || 'm').toLowerCase();
  return q * (u[0] === 'h' ? 3600000 : u[0] === 'd' ? 86400000 : 60000);
}
function parseCommand(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (DONE_RE.test(t)) return { cmd: 'done' };
  let m = /^snooze\b\s*(.*)$/i.exec(t) || /^(?:later|baad mein|pachi)\b\s*(.*)$/i.exec(t);
  if (m) { const ms = m[1].trim() ? parseDuration(m[1]) : 15 * 60000; return { cmd: 'snooze', ms: Math.min(Math.max(ms || 15 * 60000, 60000), 7 * 86400000) }; }
  if (/^(?:list|reminders|my reminders|agenda)$/i.test(t)) return { cmd: 'list' };
  if (/^(?:cancel|stop|delete)(?:\s+(?:reminder|it|all))?$/i.test(t)) return { cmd: 'cancel' };
  if (/^(?:remind\s+me\b|remind(?:er)?\b|set\s+(?:a\s+)?reminder\b|mujhe\s+yaad)/i.test(t)) return { cmd: 'remind', text: t };
  // "send later" / "schedule message" / "scheduled messages" — scheduled outbound message to @numbers
  if (/^(?:send\s*later|schedule(?:d)?\s*(?:msgs?|messages?)|send\s+at)\b/i.test(t)) return { cmd: 'sendlater', text: t };
  return null;
}

/* ------------------------------------------------------------------ message texts */
function agendaText(dateMs, items) {
  const head = '🗓 *Today – ' + fmtDate(dateMs) + '*';
  if (!items.length) return head + '\nNothing scheduled today.';
  return head + '\n' + items.sort((a, b) => a.at - b.at).map(i => '• ' + (i.allDay ? 'All day' : fmtTime(i.at)) + ' – ' + i.title).join('\n');
}

module.exports = { parse, advance, nextAfterFire, skipTo, describeRepeat, parseCommand, agendaText, fmtTime, fmtDate, fmtWhen, dayKey, startOfDay, endOfDay, addMonths, DAY_NAMES };
