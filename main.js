'use strict';
/*
 * JigudaWA+ Pro shell
 * ------------------------------------------------------------
 * Why this exists:
 *   The original app opens its UI as `msedge.exe --app=...` / `chrome.exe --app=...`
 *   and runs the helper as `node.exe`. Any "close all browsers" / "kill node" tool
 *   therefore terminates it.
 *
 *   This shell runs the exact same UI in Electron (process name = JigudaWA / electron,
 *   never chrome/msedge/node) and runs the backend through a renamed copy of node
 *   (`jiguda-helper.exe`). Same code, different process identity.
 *
 * Isolation:
 *   - Runs on its own port (default 3051, so it can run next to the live app on 3050).
 *   - server.js uses __dirname for data/, media/, wa_auth/ => this folder gets its own
 *     fresh store. Your live app's data is never touched.
 */

const { app, BrowserWindow, Tray, Menu, dialog, shell, powerSaveBlocker } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');

const APP_DIR = __dirname;
const PORT = Number(process.env.JWA_PORT) || 3051;
const URL = `http://127.0.0.1:${PORT}`;

const DATA_DIR = path.join(APP_DIR, 'data');
const LOG_FILE = path.join(DATA_DIR, 'helper.log');
fs.mkdirSync(DATA_DIR, { recursive: true });

/* Runtime location.
   Preferred order:
     1. JWA_RUNTIME environment variable (tests / advanced use)
     2. runtime-path.txt next to this file (written by "Use local runtime.cmd")
     3. this app's own "runtime" folder (single portable folder)
     4. the old %LOCALAPPDATA% location (legacy)
   A local runtime avoids Google Drive streaming thousands of files on a
   laptop where the Drive copy is only partly downloaded. */
function readRuntimePathFile() {
  try {
    const f = path.join(APP_DIR, 'runtime-path.txt');
    if (!fs.existsSync(f)) return '';
    const line = fs.readFileSync(f, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || '';
    if (!line) return '';
    return path.resolve(line.replace(/^"(.*)"$/, '$1'));
  } catch (_) { return ''; }
}

const RUNTIME_DIR = (() => {
  const exists = p => { try { return Boolean(p) && fs.existsSync(p); } catch (_) { return false; } };
  const legacy = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'JigudaWA-Electron');
  const candidates = [
    process.env.JWA_RUNTIME,
    readRuntimePathFile(),
    path.join(APP_DIR, 'runtime'),
    legacy
  ].filter(Boolean);
  for (const c of candidates) if (exists(c)) return c;
  return path.join(APP_DIR, 'runtime');
})();

/* Keep Electron's cache/profile inside the same folder, not in C:\Users\... */
try {
  const profile = path.join(RUNTIME_DIR, 'userdata');
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
} catch (_) { /* fall back to Electron's default if the folder is read-only */ }

// Electron/Chromium hardening: never throttle timers because the window is hidden/minimised.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

let win = null;
let tray = null;
let helper = null;
let logStream = null;
let quitting = false;
let spawnAttempts = 0;
let portBusy = false;
let restartTimer = null;
let splashTimer = null;
let rapidFails = 0;
let splashSince = 0;
let offerShown = false;
let installing = false;

/* ------------------------------------------------------------------ helpers */

function helperCandidates() {
  const list = [
    path.join(RUNTIME_DIR, 'jiguda-helper.exe'),                               // portable runtime
    path.join(RUNTIME_DIR, 'node', 'node.exe'),                                // portable Node downloaded by the installer
    path.join(APP_DIR, 'jiguda-helper.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'JigudaWA-Electron', 'jiguda-helper.exe'),
    'node.exe'                                                                 // last resort: Node on PATH
  ];
  const seen = new Set();
  return list.filter(c => {
    if (!c || seen.has(c.toLowerCase())) return false;
    seen.add(c.toLowerCase());
    if (c === 'node.exe') return true;
    try { return fs.existsSync(c); } catch (_) { return false; }
  });
}
let helperCandIdx = 0;
function helperExe() {
  const list = helperCandidates();
  return list[helperCandIdx] || list[0] || null;
}

function nodePath() {
  // Resolution order matters: loading Baileys straight off a Google Drive folder
  // is extremely slow (Drive streams thousands of small files on demand), so the
  // runtime copy inside this folder is preferred.
  const candidates = [
    path.join(RUNTIME_DIR, 'node_modules'),                                    // runtime in this folder
    path.join(APP_DIR, 'node_modules'),                                        // portable install inside the app folder
    path.join(APP_DIR, '..', 'node_modules')                                   // last resort: original app
  ];
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(path.join(c, '@whiskeysockets', 'baileys'))) return c;
    } catch (_) {}
  }
  return candidates[0];
}

function log(line) {
  try {
    if (!logStream) {
      /* Keep the log small: it lives on Google Drive and would otherwise grow
         into megabytes of Baileys chatter that syncs all day. */
      try {
        if (fs.statSync(LOG_FILE).size > 3 * 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
      } catch (_) { /* no log yet */ }
      logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
    }
    logStream.write(`[${new Date().toISOString()}] ${line}\n`);
  } catch (_) { /* logging must never crash the app */ }
}

function probe(cb, tries) {
  tries = tries == null ? 160 : tries;
  const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/wa/status', timeout: 800 }, res => {
    res.resume();
    cb(res.statusCode < 500);
  });
  const retry = () => {
    if (tries <= 0) return cb(false);
    setTimeout(() => probe(cb, tries - 1), 400);
  };
  req.on('error', retry);
  req.on('timeout', () => { req.destroy(); retry(); });
}

/* --------------------------------------------------------------- backend */

function startHelper() {
  if (quitting) return;
  if (portBusy) return;

  /* No runtime at all: a black "helper is starting" screen would never end.
     Offer the one-time install instead (the installer picks a local disk). */
  if (!runtimeInstalled()) {
    log('no runtime found on this laptop');
    if (win) setTimeout(startSplash, 600);
    setTimeout(() => offerLocalRuntime('missing'), 2500);
    return;
  }

  const exe = helperExe();
  if (!exe) {
    dialog.showErrorBox('JigudaWA+ Pro',
      'jiguda-helper.exe was not found.\n\nRun install-runtime.cmd once.\n\nLooked in:\n' + RUNTIME_DIR);
    return;
  }

  spawnAttempts++;
  log(`starting helper: ${exe} server.js (port ${PORT})`);
  log(`runtime: ${RUNTIME_DIR}`);

  const modules = nodePath();
  const env = Object.assign({}, process.env, {
    PORT: String(PORT),
    NODE_PATH: modules,
    JWA_MODULES: modules,
    JWA_RUNTIME: RUNTIME_DIR
  });

  // local-modules.js redirects bare imports to the local node_modules copy so
  // Node never tries to stream the package tree from Google Drive.
  const args = ['-r', path.join(APP_DIR, 'local-modules.js'), 'server.js'];

  helper = spawn(exe, args, {
    cwd: APP_DIR,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const spawnedAt = Date.now();
  let spawnFailed = false;

  helper.stdout.on('data', d => log('OUT ' + String(d).trimEnd()));
  helper.stderr.on('data', d => {
    const s = String(d);
    log('ERR ' + s.trimEnd());
    if (s.includes('EADDRINUSE')) {
      portBusy = true;
      log(`port ${PORT} already in use - watchdog paused`);
      dialog.showMessageBox({
        type: 'warning',
        title: 'JigudaWA+ Pro',
        message: `Port ${PORT} is already in use.`,
        detail: 'Another helper is already running on this port. Close it, or set a different JWA_PORT for this fork.',
        buttons: ['OK']
      });
    }
  });

  helper.on('exit', (code, sig) => {
    helper = null;
    log(`helper exit code=${code} signal=${sig}`);
    if (quitting || portBusy || spawnFailed) return;

    /* If the executable starts and dies immediately, it is probably a broken
       or not-downloaded copy of node. Try the next candidate once or twice
       before falling back to the slow watchdog retry. */
    const aliveMs = Date.now() - spawnedAt;
    if (aliveMs < 4000) {
      rapidFails++;
      const list = helperCandidates();
      if (rapidFails >= 2 && helperCandIdx + 1 < list.length) {
        helperCandIdx++;
        rapidFails = 0;
        log(`helper keeps exiting; trying ${list[helperCandIdx]}`);
        setTimeout(startHelper, 800);
        return;
      }
    } else {
      rapidFails = 0;
    }

    const delay = Math.min(30000, 2000 * Math.max(1, spawnAttempts));
    restartTimer = setTimeout(() => {
      if (quitting) return;
      log(`watchdog restart (attempt ${spawnAttempts + 1})`);
      startHelper();
      if (win) setTimeout(startSplash, 1500);
    }, delay);
  });

  helper.on('error', e => {
    spawnFailed = true;
    log('helper error: ' + e.message);
    const list = helperCandidates();
    if (!quitting && helperCandIdx + 1 < list.length) {
      helperCandIdx++;
      log(`trying fallback helper: ${list[helperCandIdx]}`);
      setTimeout(startHelper, 600);
    }
  });

  setTimeout(startSplash, 1200);
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

function helperLogTail(n) {
  try {
    const txt = fs.readFileSync(LOG_FILE, 'utf8');
    return txt.split(/\r?\n/).filter(Boolean).slice(-(n || 24)).join('\n');
  } catch (_) { return '(helper.log has not been written yet)'; }
}

function showSplash() {
  if (!win || quitting || installing) return;
  const tail = escapeHtml(helperLogTail(26));
  const runtime = escapeHtml(RUNTIME_DIR);
  const html =
    '<!doctype html><meta charset="utf-8"><body style="background:#15161a;color:#ddd;font:15px Segoe UI,Arial;padding:34px 40px">' +
    '<h2 style="margin:0 0 8px">JigudaWA+ helper is starting…</h2>' +
    `<p style="color:#aaa;margin:0 0 18px">Waiting for http://127.0.0.1:${PORT}</p>` +
    `<p style="margin:0 0 6px"><b>Runtime:</b> <code>${runtime}</code></p>` +
    '<p style="color:#aaa;margin:0 0 14px">This page refreshes itself. If it stays here, the last helper messages are below.</p>' +
    `<pre style="white-space:pre-wrap;background:#0e0f12;border:1px solid #2a2c33;border-radius:8px;padding:14px;max-height:52vh;overflow:auto;font:12px Consolas,monospace;color:#cfd3dc">${tail}</pre>` +
    '<p style="color:#e0b34a;margin-top:18px">Still stuck after a minute?</p>' +
    '<ol style="color:#bbb;line-height:1.6"><li>Close this window (it keeps running in the tray), then Quit from the tray.</li>' +
    '<li>Double-click <b>Use local runtime.cmd</b> in this folder. It keeps data on this folder and moves only the ~690 MB runtime to a normal local disk.</li>' +
    '<li>Start the app again.</li></ol>' +
    '</body>';
  try { win.loadURL('data:text/html,' + encodeURIComponent(html)); } catch (_) {}
}

/* ------------------------------------------------- runtime not ready helpers */

function runtimeInstalled() {
  const list = [
    path.join(RUNTIME_DIR, 'jiguda-helper.exe'),
    path.join(APP_DIR, 'jiguda-helper.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'JigudaWA-Electron', 'jiguda-helper.exe')
  ];
  return list.some(f => { try { return Boolean(f) && fs.existsSync(f); } catch (_) { return false; } });
}

function runtimeIsInsideApp() {
  try {
    const a = path.resolve(RUNTIME_DIR).toLowerCase();
    const b = path.resolve(APP_DIR).toLowerCase();
    return a === b || a.startsWith(b + path.sep);
  } catch (_) { return false; }
}

function showInstallingScreen() {
  if (splashTimer) { clearTimeout(splashTimer); splashTimer = null; }
  if (!win || quitting) return;
  const runtime = escapeHtml(RUNTIME_DIR);
  const tail = escapeHtml(helperLogTail(20));
  const html =
    '<!doctype html><meta charset="utf-8"><body style="background:#15161a;color:#ddd;font:15px Segoe UI,Arial;padding:34px 40px">' +
    '<h2 style="margin:0 0 8px">Setting up the runtime…</h2>' +
    '<p style="color:#aaa;margin:0 0 16px">One-time step. It can take a few minutes and needs internet.</p>' +
    `<p style="margin:0 0 6px"><b>Installing to:</b> <code>${runtime}</code></p>` +
    '<p style="color:#aaa;margin:0 0 14px">The app restarts by itself when this finishes. Progress is written to <code>install-log.txt</code>; the newest lines are below.</p>' +
    `<pre style="white-space:pre-wrap;background:#0e0f12;border:1px solid #2a2c33;border-radius:8px;padding:14px;max-height:52vh;overflow:auto;font:12px Consolas,monospace;color:#cfd3dc">${tail}</pre>` +
    '</body>';
  try { win.loadURL('data:text/html,' + encodeURIComponent(html)); } catch (_) {}
}

/* Run the installer for a local runtime, then restart the app so it picks the
   new path up. Used both when no runtime exists and when a Drive-based runtime
   refuses to come up. */
function installLocalRuntime() {
  if (installing) return;
  const ps = path.join(APP_DIR, 'install-runtime.ps1');
  if (!fs.existsSync(ps)) {
    dialog.showErrorBox('JigudaWA+ Pro',
      'install-runtime.ps1 is missing from this folder, so the runtime cannot be set up here.');
    return;
  }
  installing = true;
  log('installing a local runtime');
  showInstallingScreen();
  const child = spawn('powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, '-Local'],
    { cwd: APP_DIR, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let last = '';
  const onData = d => { last = String(d); log('INSTALL ' + last.trimEnd()); };
  child.stdout.on('data', onData);
  child.stderr.on('data', d => log('INSTALL-ERR ' + String(d).trimEnd()));
  child.on('error', e => {
    installing = false;
    log('installer error: ' + e.message);
    dialog.showErrorBox('JigudaWA+ Pro', 'Could not start the installer.\n\n' + e.message);
  });
  child.on('exit', code => {
    installing = false;
    if (code === 0) {
      log('local runtime installed - restarting');
      app.relaunch();
      app.exit(0);
      return;
    }
    log('installer failed with exit ' + code);
    dialog.showMessageBox({
      type: 'error',
      title: 'JigudaWA+ Pro',
      message: 'The runtime could not be installed (exit ' + code + ').',
      detail: 'Details are in install-log.txt.\n\nLast output:\n' + (last || helperLogTail(15)),
      buttons: ['Open log folder', 'Close']
    }).then(r => {
      if (r.response === 0) { try { shell.openPath(APP_DIR); } catch (_) {} }
    });
  });
}

/* Ask before doing anything that changes the machine. "missing" means the app
   cannot start at all, "stuck" means a Drive-based runtime did not come up. */
function offerLocalRuntime(kind) {
  if (offerShown || quitting || installing) return;
  offerShown = true;
  const stuck = kind === 'stuck';
  const opts = {
    type: stuck ? 'question' : 'warning',
    title: 'JigudaWA+ Pro',
    message: stuck
      ? 'The helper is not responding from the Google Drive runtime.'
      : 'This laptop does not have the app runtime yet.',
    detail: stuck
      ? 'The runtime copy inside the Google Drive folder is probably not fully downloaded, which keeps the helper from starting.\n\n'
        + 'Install a fresh copy on a normal local disk (D:, E: ...). All data, media and WhatsApp sessions stay in the Google Drive folder.'
      : 'Install it on a normal local disk (D:, E: ...). All data, media and WhatsApp sessions stay in this Google Drive folder.\n\n'
        + 'This is a one-time step, needs internet, and usually takes a few minutes.',
    buttons: stuck ? ['Fix it now (recommended)', 'Keep waiting'] : ['Install now', 'Quit'],
    defaultId: 0,
    cancelId: 1,
    noLink: true
  };
  const p = win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts);
  p.then(r => {
    if (r.response === 0) { installLocalRuntime(); return; }
    if (!stuck) { quitting = true; app.quit(); }
  }).catch(() => {});
}

function startSplash() {
  if (splashTimer) { clearTimeout(splashTimer); splashTimer = null; }
  if (!win || quitting || installing) return;
  probe(ok => {
    if (quitting || installing) return;
    if (ok) {
      splashSince = 0;
      try { win.loadURL(URL); } catch (_) {}
      return;
    }
    if (!splashSince) splashSince = Date.now();
    showSplash();
    /* A Drive-based runtime that has not answered after 90 s will not start:
       offer to move it to a local disk instead of leaving a black screen. */
    if (!offerShown && Date.now() - splashSince > 90000 && runtimeIsInsideApp()) {
      offerLocalRuntime('stuck');
    }
    splashTimer = setTimeout(startSplash, 3000);
  }, 3);
}

/* ------------------------------------------------------------------- window */

function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#15161a',
    icon: path.join(APP_DIR, 'jigudawa.ico'),
    autoHideMenuBar: true,
    title: 'JigudaWA+ Pro',
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });

  win.once('ready-to-show', () => {
    if (!quitting) win.show();
  });

  // Close button -> hide to tray (same behaviour as Chatbot Wonder).
  win.on('close', e => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
      log('window hidden to tray');
    }
  });

  // Never let the app open a random external page inside the shell.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\/(127\.0\.0\.1|localhost):/i.test(url)) return { action: 'allow' };
    shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });

  startSplash();
}

function createTray() {
  try {
    tray = new Tray(path.join(APP_DIR, 'jigudawa.ico'));
    tray.setToolTip('JigudaWA+ Pro');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open JigudaWA+', click: () => { if (win) { win.show(); win.focus(); } } },
      { label: 'Restart helper', click: () => { log('manual restart'); if (helper) helper.kill(); else startHelper(); } },
      { label: 'Open data folder', click: () => shell.openPath(DATA_DIR) },
      { label: 'Open helper log', click: () => shell.openPath(LOG_FILE) },
      { type: 'separator' },
      { label: 'Quit', click: () => { quitting = true; app.quit(); } }
    ]));
    tray.on('double-click', () => { if (win) { win.show(); win.focus(); } });
  } catch (e) {
    log('tray unavailable: ' + e.message);
  }
}

/* --------------------------------------------------------------------- boot */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { win.show(); win.focus(); }
  });

  app.whenReady().then(() => {
    log('app start; runtime=' + RUNTIME_DIR);
    log('helper candidates: ' + helperCandidates().join(' | '));
    createWindow();
    createTray();
    startHelper();

    try {
      powerSaveBlocker.start('prevent-app-suspension');
    } catch (_) {}

    app.on('activate', () => {
      if (win) { win.show(); win.focus(); }
    });
  });

  // Keep running in the tray when the window is closed.
  app.on('window-all-closed', () => { /* no-op on purpose */ });

  app.on('before-quit', () => {
    quitting = true;
    if (restartTimer) clearTimeout(restartTimer);
    if (splashTimer) clearTimeout(splashTimer);
    log('app quitting - stopping helper');
    try { if (helper) helper.kill(); } catch (_) {}
    try { if (logStream) logStream.end(); } catch (_) {}
  });
}
