'use strict';
/*
 * JigudaWA+ session lease
 * -----------------------------------------------------------------
 * The app folder lives on Google Drive, so the same WhatsApp session
 * (wa_auth*) is visible from several computers. When two of them connect
 * the same number at once, WhatsApp sends "Stream Errored (conflict)"
 * (440) every minute, the Signal keys drift apart ("Bad MAC", messages
 * that a phone/Web cannot decrypt) and campaigns are interrupted.
 *
 * The fix: a tiny per-number lease file. Whichever computer claims it is
 * the one allowed to connect that number. Every other computer stays on
 * "standby" and only shows the UI. The owner refreshes the lease every
 * few seconds; if it stops (app closed, laptop asleep), the lease goes
 * stale and another computer can take over automatically - or at once
 * with the "Use this PC" button.
 *
 * A lease is a hint, not a hard lock: Google Drive can take a while to
 * sync it. Conflicts are therefore also handled in server.js, which parks
 * itself on standby when another computer owns the lease.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const TTL_MS = 5 * 60 * 1000;          // owner is considered gone after 5 quiet minutes
const STALE_SOON_MS = 90 * 1000;       // UI hint: "last seen" older than this looks suspicious

/* A stable id for THIS computer. The hostname alone is not enough: two
 * laptops can share a name (cloned/renamed), and then both would believe a
 * lease is theirs and connect at once. The user profile and the CPU model
 * make the id much harder to collide, and it never changes for a given
 * laptop (unlike an IP or a MAC address of a removable adapter). */
function machineId() {
  const parts = [os.hostname(), os.homedir(), (os.userInfo && os.userInfo().username) || ''];
  const cpu = (os.cpus && os.cpus()[0] && os.cpus()[0].model) || '';
  const hash = crypto.createHash('sha1').update(parts.join('|') + '|' + cpu).digest('hex').slice(0, 6);
  const name = String(os.hostname() || 'pc').toLowerCase().replace(/[^a-z0-9.\-]/g, '-');
  return name + '-' + hash;
}

function create(opts) {
  const o = opts || {};
  const dataDir = o.dataDir || path.join(__dirname, 'data');
  const log = typeof o.log === 'function' ? o.log : () => {};
  const dir = path.join(dataDir, 'locks');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* read-only folder: leases stay best effort */ }

  const machine = String(o.machine || machineId());
  /* Older versions wrote only the hostname. Leases from that format are
     recognised as this machine's when the recorded process is not running
     here, so the first start after the upgrade does not lock itself out. */
  const baseName = String(os.hostname() || 'pc').toLowerCase().replace(/[^a-z0-9.\-]/g, '-');
  const pid = process.pid;
  const pidAlive = p => { const n = Number(p) || 0; if (!n) return false; try { process.kill(n, 0); return true; } catch { return false; } };
  const fileOf = devId => path.join(dir, 'wa-' + String(devId).replace(/[^a-z0-9._-]/gi, '_') + '.json');

  function read(devId) {
    let raw;
    try { raw = fs.readFileSync(fileOf(devId), 'utf8'); } catch { return null; }
    let j;
    try { j = JSON.parse(raw); } catch { return null; }
    if (!j || typeof j !== 'object') return null;
    const at = Number(j.at) || 0;
    const ageMs = Math.max(0, Date.now() - at);
    const jm = String(j.machine || j.host || '').toLowerCase();
    const mine = jm === machine || (jm === baseName && !pidAlive(j.pid));
    return {
      machine: String(j.machine || j.host || 'unknown'),
      host: String(j.host || j.machine || 'unknown'),
      at,
      ageMs,
      fresh: ageMs < TTL_MS,
      staleSoon: ageMs > STALE_SOON_MS,
      busy: Boolean(j.busy),
      pid: Number(j.pid) || 0,
      mine
    };
  }

  function write(devId, extra) {
    const payload = {
      machine,
      host: os.hostname() || machine,
      pid,
      at: Date.now()
    };
    Object.assign(payload, extra || {});
    const file = fileOf(devId);
    const tmp = file + '.' + pid + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(payload));
      fs.renameSync(tmp, file);
      return payload;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      log('lease write failed for ' + devId + ': ' + e.message);
      return null;
    }
  }

  /* Can this computer connect the number?  claims it when nobody else owns it. */
  function tryClaim(devId, extra) {
    const cur = read(devId);
    if (cur && cur.mine) { write(devId, extra); return { ok: true, owner: cur }; }
    if (cur && cur.fresh) return { ok: false, owner: cur };
    if (cur && !cur.fresh) log('taking over ' + devId + ' from idle ' + cur.host);
    write(devId, extra);
    return { ok: true, owner: read(devId) };
  }

  function forceClaim(devId, extra) {
    write(devId, extra);
    return read(devId);
  }

  function refresh(devId, extra) {
    const cur = read(devId);
    if (cur && !cur.mine && cur.fresh) return false;   // somebody else took the number
    write(devId, extra);
    return true;
  }

  function release(devId) {
    const cur = read(devId);
    if (cur && !cur.mine) return;
    try { fs.unlinkSync(fileOf(devId)); } catch { /* ignore */ }
  }

  function ownerOf(devId) { return read(devId); }

  return { dir, machine, read, write, tryClaim, forceClaim, refresh, release, ownerOf, TTL_MS, STALE_SOON_MS };
}

module.exports = { create, TTL_MS, STALE_SOON_MS };
