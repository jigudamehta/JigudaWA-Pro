'use strict';
/*
 * JigudaWA+ Pro - Google Account & Reminders Sync
 * Directly connects to Google Account via OAuth2 to fetch:
 *   - Google Calendar Events
 *   - Google Tasks / Reminders
 */

const fs = require('fs');
const path = require('path');

function createGoogleSync(DATA_DIR, log, REM) {
  const AUTH_FILE = path.join(DATA_DIR, 'google_auth.json');
  const CFG_FILE = path.join(DATA_DIR, 'google_config.json');

  let config = { clientId: '', clientSecret: '' };
  try { config = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch { /* first run */ }

  let auth = null;
  try { auth = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')); } catch { /* not connected */ }

  function saveConfig(clientId, clientSecret) {
    config = { clientId: String(clientId || '').trim(), clientSecret: String(clientSecret || '').trim() };
    fs.writeFileSync(CFG_FILE, JSON.stringify(config, null, 2));
  }

  function saveAuth(data) {
    auth = data;
    fs.writeFileSync(AUTH_FILE, JSON.stringify(auth, null, 2));
  }

  function getStatus() {
    return {
      configured: Boolean(config.clientId && config.clientSecret),
      clientId: config.clientId ? config.clientId.slice(0, 12) + '...' : '',
      connected: Boolean(auth && (auth.tokens || auth.access_token)),
      email: auth ? auth.email : '',
      lastSync: auth ? auth.lastSync : null,
      error: auth ? auth.error : ''
    };
  }

  function getAuthUrl(redirectUri) {
    if (!config.clientId) return null;
    const scopes = [
      'https://www.googleapis.com/auth/calendar.readonly',
      'https://www.googleapis.com/auth/tasks.readonly',
      'https://www.googleapis.com/auth/userinfo.email'
    ].join(' ');

    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: scopes,
      access_type: 'offline',
      prompt: 'consent'
    });
    return 'https://accounts.google.com/o/oauth2/v2/auth?' + params.toString();
  }

  async function handleCallback(code, redirectUri) {
    if (!config.clientId || !config.clientSecret) throw new Error('Google OAuth credentials not configured.');
    
    const params = new URLSearchParams({
      code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code'
    });

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString()
    });

    const tokens = await res.json();
    if (!res.ok) throw new Error(tokens.error_description || tokens.error || 'Failed to exchange Google OAuth code');

    // Fetch user profile email
    let email = '';
    try {
      const uRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: 'Bearer ' + tokens.access_token }
      });
      if (uRes.ok) {
        const uInfo = await uRes.json();
        email = uInfo.email || '';
      }
    } catch { /* best effort */ }

    const authData = {
      tokens,
      email,
      connectedAt: Date.now(),
      lastSync: null,
      error: ''
    };
    saveAuth(authData);
    log('Google Account connected:', email || 'authorized');
    return authData;
  }

  async function getValidAccessToken() {
    if (!auth || !auth.tokens) return null;
    let tokens = auth.tokens;
    const expiry = (auth.tokens.expiry_date || 0);

    // If token expires in less than 5 minutes and we have a refresh token
    if (tokens.refresh_token && (!expiry || Date.now() > expiry - 5 * 60 * 1000)) {
      try {
        const params = new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          refresh_token: tokens.refresh_token,
          grant_type: 'refresh_token'
        });

        const res = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString()
        });
        const nTokens = await res.json();
        if (res.ok) {
          auth.tokens = Object.assign(tokens, nTokens);
          if (nTokens.expires_in) auth.tokens.expiry_date = Date.now() + nTokens.expires_in * 1000;
          auth.error = '';
          saveAuth(auth);
          return auth.tokens.access_token;
        }
        /* Google says the saved sign-in is no longer usable (for example a
           test-mode refresh token expires after 7 days). Tell the user to
           reconnect instead of pretending the calendar synced. */
        const why = nTokens.error_description || nTokens.error || ('HTTP ' + res.status);
        auth.error = 'Google sign-in expired or was revoked (' + why + '). Click Connect Google again.';
        saveAuth(auth);
        log('Google token refresh failed:', why);
        return null;
      } catch (e) {
        auth.error = 'Could not reach Google to refresh the sign-in. Check the internet connection.';
        saveAuth(auth);
        log('Google token refresh failed:', e.message);
        return null;
      }
    }
    return tokens.access_token;
  }

  async function syncReminders() {
    const token = await getValidAccessToken();
    if (!token) return { ok: false, error: (auth && auth.error) || 'Google Account is not connected.' };

    const now = new Date();
    const timeMin = new Date(now.getTime() - 2 * 3600000).toISOString();
    const timeMax = new Date(now.getTime() + 14 * 86400000).toISOString();

    let calCount = 0, taskCount = 0, fetchError = '';
    const events = [];

    // 1. Fetch Calendar Events
    try {
      const cRes = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}&singleEvents=true&orderBy=startTime`, {
        headers: { Authorization: 'Bearer ' + token }
      });
      if (cRes.ok) {
        const cData = await cRes.json();
        for (const item of cData.items || []) {
          const start = item.start.dateTime || item.start.date;
          if (!start) continue;
          events.push({
            id: 'gcal_' + item.id,
            title: item.summary || '(Untitled Event)',
            at: new Date(start).getTime(),
            allDay: !item.start.dateTime,
            location: item.location || '',
            source: 'calendar'
          });
          calCount++;
        }
      } else if (cRes.status === 401 || cRes.status === 403) {
        fetchError = 'Google Calendar rejected the saved sign-in (HTTP ' + cRes.status + '). Click Connect Google again.';
      }
    } catch (e) { log('Google Calendar fetch error:', e.message); }

    // 2. Fetch Tasks / Reminders
    try {
      const tRes = await fetch('https://tasks.googleapis.com/tasks/v1/lists/@default/tasks?showCompleted=false', {
        headers: { Authorization: 'Bearer ' + token }
      });
      if (tRes.ok) {
        const tData = await tRes.json();
        for (const task of tData.items || []) {
          const due = task.due ? new Date(task.due).getTime() : now.getTime() + 3600000;
          events.push({
            id: 'gtask_' + task.id,
            title: task.title || '(Untitled Task)',
            at: due,
            allDay: false,
            location: '',
            source: 'task'
          });
          taskCount++;
        }
      } else if ((tRes.status === 401 || tRes.status === 403) && !fetchError) {
        fetchError = 'Google Tasks rejected the saved sign-in (HTTP ' + tRes.status + '). Click Connect Google again.';
      }
    } catch (e) { log('Google Tasks fetch error:', e.message); }

    auth.lastSync = Date.now();
    auth.error = fetchError;
    saveAuth(auth);
    if (fetchError) {
      log('Google Sync failed:', fetchError);
      return { ok: false, error: fetchError, events: events.length, calCount, taskCount, created: 0 };
    }

    // Apply to Reminders Runtime if available
    let created = 0;
    if (REM && typeof REM.importGoogleEvents === 'function') {
      created = REM.importGoogleEvents(events);
    }

    log(`Google Sync completed: ${calCount} events, ${taskCount} tasks.`);
    return { ok: true, events: events.length, calCount, taskCount, created };
  }

  /* Check the saved sign-in at boot. If the refresh token is dead, getStatus()
     can tell the UI to ask for a reconnect instead of showing a green badge. */
  async function validateAuth() {
    if (!auth || !auth.tokens) return false;
    const token = await getValidAccessToken();
    return Boolean(token);
  }

  function disconnect() {
    auth = null;
    try { fs.unlinkSync(AUTH_FILE); } catch {}
  }

  return {
    getStatus,
    saveConfig,
    getAuthUrl,
    handleCallback,
    syncReminders,
    validateAuth,
    disconnect
  };
}

module.exports = { createGoogleSync };
