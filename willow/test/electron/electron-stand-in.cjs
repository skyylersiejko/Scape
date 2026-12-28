// Plain Node in Electron's place, for wrapper.test.ts: `node --require electron-stand-in.cjs
// wrapper.cjs` runs the staged entry file and the real electron/main.cjs, and prints as JSON what
// they asked of Electron. Nothing starts.
//
// ASK: a JSON list of addresses the page would request; `answers` says which were let through.
'use strict';

const { EventEmitter } = require('node:events');
const Module = require('node:module');

const calls = [];
const record = (what) => (...args) => { calls.push([what, ...args]); };
const recorded = (...names) => Object.fromEntries(names.map((name) => [name, record(name)]));

let window = null;
class BrowserWindow extends EventEmitter {
  constructor(options) {
    super();
    record('new BrowserWindow')(options);
    Object.assign(this, recorded('loadFile', 'loadURL', 'show', 'showInactive', 'focus', 'setAlwaysOnTop'));
    this.webContents = { setWindowOpenHandler: (handler) => { this.onLink = handler; }, on: record('webContents.on') };
    window = this;
  }

  static getAllWindows() {
    return [];
  }
}

const session = Object.assign(new EventEmitter(), {
  webRequest: { onBeforeRequest: (_filter, listener) => { session.onRequest = listener; } },
  setPermissionRequestHandler: (handler) => { session.onPermission = handler; },
});
const app = Object.assign(new EventEmitter(), {
  ...recorded('exit', 'quit', 'setName', 'setPath', 'setAppLogsPath', 'setActivationPolicy'),
  getPath: () => process.env.SCAPE_CHECK_PROFILE,
  commandLine: recorded('appendSwitch'),
  whenReady: () => Promise.resolve(),
  requestSingleInstanceLock: () => true,
});
const Menu = { ...recorded('setApplicationMenu'), buildFromTemplate: (template) => template };
const protocol = recorded('registerSchemesAsPrivileged', 'handle');
const electron = { app, BrowserWindow, ipcMain: { handle: () => {} }, Menu, net: recorded('fetch'), protocol, session: { defaultSession: session }, shell: recorded('openExternal') };

const load = Module._load;
Module._load = function loadStandIn(request, ...rest) {
  return request === 'electron' ? electron : load.call(this, request, ...rest);
};

/** A download of `name`: what the wrapper does with it. */
function download(name) {
  const item = Object.assign(new EventEmitter(), {
    getURL: () => 'blob:', getFilename: () => name, getMimeType: () => 'application/json', getReceivedBytes: () => 7, setSavePath: record('setSavePath'),
  });
  session.emit('will-download', {}, item);
  item.emit('done', {}, 'completed');
}

setImmediate(() => {
  const result = { calls, answers: {}, permissions: {} };
  if (globalThis.__scapeCheck && process.env.SCAPE_CHECK_HOLD === '1') {
    result.beforeStart = calls.map(([what]) => what);
    globalThis.__scapeCheck.start();
  }
  setImmediate(() => {
    window?.emit('ready-to-show');
    for (const url of JSON.parse(process.env.ASK ?? '[]')) {
      session.onRequest?.({ url, method: 'GET', resourceType: 'fetch' }, ({ cancel }) => { result.answers[url] = !cancel; });
    }
    for (const permission of ['clipboard-sanitized-write', 'clipboard-read', 'fullscreen']) {
      session.onPermission?.(null, permission, (granted) => { result.permissions[permission] = granted; });
    }
    if (session.listenerCount('will-download') > 0) download('scape-check.json');
    window?.onLink?.({ url: 'https://example.org/issues' });
    result.seen = globalThis.__scapeCheck?.seen ?? null;
    process.stdout.write(JSON.stringify(result));
  });
});
