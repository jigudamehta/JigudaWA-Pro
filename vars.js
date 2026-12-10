'use strict';
/*
 * JigudaWA+ variable rendering (server side)
 * -----------------------------------------------------------------
 * Campaign drafts were the only place that replaced {{name}} style
 * placeholders, and only in the browser. Templates applied to the
 * composer, auto-replies and reminders reached the helper still
 * containing {{name}}, so the recipient saw the raw placeholder.
 *
 * render() is now used by the helper for every outgoing message
 * (text, caption, footer, button labels/values), so any path - campaign,
 * template, auto-reply, reminder, test send - gets the same values.
 *
 * Unknown or empty values are left untouched ({{...}} stays visible) so a
 * half-filled mailing is obvious instead of silently sending blanks.
 */

function normKey(k) {
  return String(k == null ? '' : k).toLowerCase().replace(/[^a-z0-9]/g, '');
}

const PHONE_KEYS = ['phone', 'number', 'mobile', 'mobilenumber', 'phonenumber', 'whatsapp', 'whatsappnumber', 'contactnumber', 'tel', 'telephone'];
const NAME_KEYS = ['name', 'fullname', 'customername', 'contactname', 'displayname'];
const FIRST_KEYS = ['firstname', 'fname', 'first'];
const LAST_KEYS = ['lastname', 'lname', 'surname', 'last'];
const BUSINESS_KEYS = ['business', 'businessname', 'company', 'companyname', 'shop', 'shopname', 'store'];

function prettyPhone(p) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  return '+' + digits;
}

function greetingFor(hour) {
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function pad(n) { return (n < 10 ? '0' : '') + n; }

/* Builds the lookup table for one recipient. Every caller passes what it
 * knows; anything missing simply leaves the placeholder in the message. */
function makeContext(parts) {
  const p = parts && typeof parts === 'object' ? parts : {};
  const now = p.now instanceof Date ? p.now : new Date();
  const name = String(p.name == null ? '' : p.name).trim();
  const parts2 = name.split(/\s+/).filter(Boolean);
  const map = {};

  if (name) {
    for (const k of NAME_KEYS) map[k] = name;
    const first = parts2[0] || name;
    const last = parts2.length > 1 ? parts2[parts2.length - 1] : '';
    for (const k of FIRST_KEYS) map[k] = first;
    if (last) for (const k of LAST_KEYS) map[k] = last;
    map.initials = parts2.map(w => w[0]).join('').slice(0, 4).toUpperCase();
  }
  if (p.phone) {
    const phone = prettyPhone(p.phone);
    if (phone) for (const k of PHONE_KEYS) map[k] = phone;
    map.digits = String(p.phone).replace(/\D/g, '');
  }
  if (p.business) for (const k of BUSINESS_KEYS) map[k] = String(p.business).trim();

  map.date = pad(now.getDate()) + '/' + pad(now.getMonth() + 1) + '/' + now.getFullYear();
  map.today = map.date;
  map.time = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  map.day = DAYS[now.getDay()];
  map.weekday = map.day;
  map.month = MONTHS[now.getMonth()];
  map.year = String(now.getFullYear());
  map.greeting = greetingFor(now.getHours());

  for (const [k, v] of Object.entries(p.vars || {})) {
    const key = normKey(k);
    if (!key) continue;
    if (v == null || String(v) === '') continue;
    map[key] = String(v);
  }
  return map;
}

const PLACEHOLDER = /\{\{\s*([^{}]{1,40}?)\s*\}\}/g;

/* Replace {{key}} using ctx. Unknown keys are returned unchanged. */
function render(text, ctx) {
  if (text == null) return '';
  const s = String(text);
  if (s.indexOf('{{') === -1) return s;
  return s.replace(PLACEHOLDER, (all, key) => {
    let k = normKey(key);
    if (!k) return all;
    if (PHONE_KEYS.includes(k)) k = 'phone';
    else if (NAME_KEYS.includes(k)) k = 'name';
    else if (FIRST_KEYS.includes(k)) k = 'firstname';
    else if (LAST_KEYS.includes(k)) k = 'lastname';
    else if (BUSINESS_KEYS.includes(k)) k = 'business';
    const v = ctx && ctx[k];
    if (v == null || String(v) === '') return all;
    return String(v);
  });
}

/* Does a string contain any {{...}} placeholder? */
function hasVars(text) { return /\{\{[^{}]{1,40}\}\}/.test(String(text == null ? '' : text)); }

module.exports = { render, makeContext, hasVars, normKey, prettyPhone, PHONE_KEYS, NAME_KEYS };
