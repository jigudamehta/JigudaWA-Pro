'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

function createSharedSync(dataDir, log, readWorkspace, writeWorkspace) {
  const configFile = path.join(dataDir, 'shared_config.json');
  let config = { sharedFolder: '', enabled: false };

  function loadConfig() {
    try {
      if (fs.existsSync(configFile)) config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } catch (e) { log('Error loading shared_config:', e.message); }
  }
  loadConfig();

  function getSharedFilePath() {
    if (!config.enabled || !config.sharedFolder) return null;
    return path.join(config.sharedFolder, 'jigudawa_shared_catalog.json');
  }

  function getStatus() {
    const sp = getSharedFilePath();
    let folderExists = false, fileExists = false, lastUpdated = null, count = { contacts: 0, lists: 0, templates: 0 };
    if (config.sharedFolder) {
      try {
        folderExists = fs.existsSync(config.sharedFolder) && fs.statSync(config.sharedFolder).isDirectory();
        if (folderExists && sp && fs.existsSync(sp)) {
          fileExists = true;
          const data = JSON.parse(fs.readFileSync(sp, 'utf8'));
          lastUpdated = data.updatedAt || null;
          count.contacts = (data.contacts || []).length;
          count.lists = (data.lists || []).length;
          count.templates = (data.templates || []).length;
        }
      } catch (e) { /* ignore */ }
    }
    return {
      enabled: config.enabled,
      sharedFolder: config.sharedFolder,
      folderExists,
      fileExists,
      lastUpdated,
      counts: count
    };
  }

  function saveConfig(sharedFolder, enabled) {
    config.sharedFolder = String(sharedFolder || '').trim();
    config.enabled = Boolean(enabled && config.sharedFolder);
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
    if (config.enabled) syncCatalog();
  }

  function exportToShared(workspaceData) {
    if (!config.enabled || !config.sharedFolder) return false;
    try {
      if (!fs.existsSync(config.sharedFolder)) fs.mkdirSync(config.sharedFolder, { recursive: true });
      const sp = getSharedFilePath();
      const payload = {
        app: 'JigudaWA+',
        version: 'A.1.0.0',
        machine: os.hostname(),
        updatedAt: new Date().toISOString(),
        contacts: Array.isArray(workspaceData.contacts) ? workspaceData.contacts : [],
        lists: Array.isArray(workspaceData.lists) ? workspaceData.lists : [],
        templates: Array.isArray(workspaceData.templates) ? workspaceData.templates : []
      };
      fs.writeFileSync(sp + '.tmp', JSON.stringify(payload, null, 2));
      fs.renameSync(sp + '.tmp', sp);
      log('Shared database updated on disk by this PC');
      return true;
    } catch (e) {
      log('Failed to write to shared folder:', e.message);
      return false;
    }
  }

  function importFromShared() {
    const sp = getSharedFilePath();
    if (!sp || !fs.existsSync(sp)) return false;
    try {
      const remote = JSON.parse(fs.readFileSync(sp, 'utf8'));
      if (!remote || typeof remote !== 'object') return false;
      const cur = readWorkspace();
      const data = cur.data || {};

      data.contacts = Array.isArray(remote.contacts) ? remote.contacts : (data.contacts || []);
      data.lists = Array.isArray(remote.lists) ? remote.lists : (data.lists || []);
      data.templates = Array.isArray(remote.templates) ? remote.templates : (data.templates || []);

      writeWorkspace(data);
      log('Synced shared catalog from', remote.machine || 'another PC', `(${data.contacts.length} contacts, ${data.templates.length} templates)`);
      return true;
    } catch (e) {
      log('Failed to read from shared catalog:', e.message);
      return false;
    }
  }

  function syncCatalog() {
    const sp = getSharedFilePath();
    if (!sp) return false;
    if (fs.existsSync(sp)) {
      return importFromShared();
    } else {
      const cur = readWorkspace();
      if (cur && cur.data) return exportToShared(cur.data);
    }
    return false;
  }

  // Periodic check for remote changes (every 5 seconds)
  let lastMtime = 0;
  const pollTimer = setInterval(() => {
    if (!config.enabled) return;
    const sp = getSharedFilePath();
    if (!sp || !fs.existsSync(sp)) return;
    try {
      const mtime = fs.statSync(sp).mtimeMs;
      if (lastMtime && mtime > lastMtime + 500) {
        lastMtime = mtime;
        importFromShared();
      } else if (!lastMtime) {
        lastMtime = mtime;
      }
    } catch { /* ignore */ }
  }, 5000);
  pollTimer.unref && pollTimer.unref();

  return {
    getConfig: () => config,
    saveConfig,
    getStatus,
    exportToShared,
    importFromShared,
    syncCatalog
  };
}

module.exports = { createSharedSync };
