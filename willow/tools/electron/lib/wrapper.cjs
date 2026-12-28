// The entry file of the staged desktop app (tools/electron/check-packaged.mjs copies it to
// electron/wrapper.cjs in the stage). It is never part of Scape.
//
// It prepares the process and then runs electron/main.cjs unchanged:
//
// - Profile: userData is a throwaway folder that the check made and marked. Without one the
//   process quits before it opens anything, so a stray double-click on the staged app can never
//   touch a player's own profile (it holds their account).
// - Network: only the addresses the check allows (the local emulators) can be reached. Host names
//   do not resolve, and every other request is cancelled and written down.
// - Windows: shown without taking the focus, behind the other windows, with no Dock icon. They
//   keep running at full speed while other windows cover them (backgroundThrottling off; macOS
//   slows a covered window down otherwise).
// - Downloads go to a throwaway folder instead of opening a save dialog, a request to write the
//   Mac's clipboard is written down and refused, and an address that the app hands to the system
//   is only written down: whoever uses this Mac keeps their clipboard and sees no browser open.
//
// What it saw is in globalThis.__scapeCheck.seen, for electronApplication.evaluate(). main.cjs runs
// at once, because Electron takes its scheme (app://) only before it is ready; with
// SCAPE_CHECK_HOLD=1 its app becomes ready, and its window opens, only at __scapeCheck.start(), so
// that the check can attach its listeners before the window exists.
'use strict';

const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const electron = require('electron');
const { isThrowawayProfile, network } = require('./guard.cjs');

const { app } = electron;
const env = process.env;
const profile = env.SCAPE_CHECK_PROFILE ?? '';

if (!isThrowawayProfile(profile, fs)) {
  console.error('[scape-check] SCAPE_CHECK_PROFILE does not name a throwaway profile made by tools/electron/check-packaged.mjs.');
  app.exit(78);
  return;
}

app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setPath('crashDumps', path.join(profile, 'Crashpad'));
app.setAppLogsPath(path.join(profile, 'logs'));

const net = network(JSON.parse(env.SCAPE_CHECK_NETWORK ?? '{}'));
app.commandLine.appendSwitch('host-resolver-rules', net.hostRules);
app.commandLine.appendSwitch('no-proxy-server');
app.commandLine.appendSwitch('use-mock-keychain'); // never a Keychain prompt

if (process.platform === 'darwin') app.setActivationPolicy('accessory');

const seen = {
  /** Every http(s) and ws(s) request, with whether it was let through. */
  requests: [],
  /** The options main.cjs gave each BrowserWindow. */
  windows: [],
  /** Times a window of this app had the focus. */
  focused: 0,
  permissions: [],
  downloads: [],
  /** The addresses that main.cjs gave to the system to open. */
  opened: [],
  /** Renderer or helper processes that died. */
  gone: [],
};

app.on('browser-window-focus', () => { seen.focused += 1; });
app.on('render-process-gone', (_event, _contents, details) => { seen.gone.push({ type: 'renderer', ...details }); });
app.on('child-process-gone', (_event, details) => { seen.gone.push({ ...details }); });

app.whenReady().then(() => {
  const session = electron.session.defaultSession;
  session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, answer) => {
    const ok = net.allows(details.url);
    seen.requests.push({ url: details.url, method: details.method, type: details.resourceType, ok });
    answer({ cancel: !ok });
  });
  session.setPermissionRequestHandler((_contents, permission, answer) => {
    const granted = !permission.startsWith('clipboard'); // Electron's own default grants everything
    seen.permissions.push({ permission, granted });
    answer(granted);
  });
  session.on('will-download', (_event, item) => {
    const entry = { url: item.getURL(), name: item.getFilename(), mime: item.getMimeType(), state: 'started', path: null, bytes: 0 };
    seen.downloads.push(entry);
    entry.path = path.join(env.SCAPE_CHECK_DOWNLOADS ?? path.join(profile, 'downloads'), entry.name);
    item.setSavePath(entry.path);
    item.once('done', (_done, state) => {
      entry.state = state;
      entry.bytes = item.getReceivedBytes();
    });
  });
});

/** BrowserWindow for main.cjs: the same window, shown quietly (see above). */
const QuietWindow = new Proxy(electron.BrowserWindow, {
  construct(Target, [options = {}]) {
    seen.windows.push(JSON.parse(JSON.stringify(options)));
    const window = new Target({
      ...options,
      show: false,
      webPreferences: { ...options.webPreferences, backgroundThrottling: false },
    });
    if (env.SCAPE_CHECK_HIDDEN !== '1') {
      window.once('ready-to-show', () => {
        if (process.platform === 'darwin') window.setAlwaysOnTop(true, 'normal', -1); // one level under normal windows
        window.showInactive();
      });
    }
    return window;
  },
});
let start = () => {};
const go = env.SCAPE_CHECK_HOLD === '1' ? new Promise((resolve) => { start = resolve; }) : Promise.resolve();
/** app for main.cjs: the same app, ready for it once the check has called start(). */
const HeldApp = new Proxy(app, {
  get(target, key) {
    if (key === 'whenReady') return () => go.then(() => target.whenReady());
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});
const own = { app: HeldApp, BrowserWindow: QuietWindow, shell: { openExternal: async (url) => { seen.opened.push(url); } } };
const facade = new Proxy(electron, {
  get: (target, key) => own[key] ?? target[key],
});
const load = Module._load;
Module._load = function loadForMain(request, ...rest) {
  return request === 'electron' ? facade : load.call(this, request, ...rest);
};

globalThis.__scapeCheck = { seen, start: () => start() };
require('./main.cjs');
