'use strict';
/*
 * JigudaWA+ Pro - OPEN CODE  :  module resolver preload
 * ---------------------------------------------------------------
 * Why this file exists
 *   The app folder lives on Google Drive. Node resolves bare imports
 *   (`@whiskeysockets/baileys`, `qrcode`, `xlsx`, ...) by walking up the
 *   directory tree, so it finds  ..\node_modules  on the Drive share and
 *   streams thousands of small files on demand. Startup then takes minutes.
 *
 *   This preload redirects bare module names to the complete runtime copy of
 *   node_modules that ships in this app's own "runtime" folder. Relative
 *   imports (./autoreply, ./server) still resolve normally from this folder,
 *   so the app code and data stay exactly where they are.
 *
 * Loaded with:  jiguda-helper.exe -r "<this file>" server.js
 */

const Module = require('module');
const path = require('path');

const LOCAL = process.env.JWA_MODULES;

if (LOCAL) {
  // A synthetic parent whose search path is exactly the local node_modules.
  const fakeParent = {
    id: '<jiguda-local>',
    filename: path.join(LOCAL, '_local.js'),
    paths: [LOCAL]
  };

  const original = Module._resolveFilename;

  Module._resolveFilename = function (request, parent, isMain, options) {
    const isBare =
      typeof request === 'string' &&
      request.length > 0 &&
      request[0] !== '.' &&
      !path.isAbsolute(request) &&
      !request.startsWith('node:');

    if (isBare) {
      try {
        return original.call(this, request, fakeParent, isMain, options);
      } catch (_) {
        // Fall through to normal resolution so a missing optional package
        // produces the same error the app would normally report.
      }
    }
    return original.call(this, request, parent, isMain, options);
  };
}
