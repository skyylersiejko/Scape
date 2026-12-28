const { app, BrowserWindow, ipcMain, Menu, net, protocol, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { answerPage, canReplaceBundle, createLog, createUpdates } = require('./updates.cjs');

const isDev = process.env.ELECTRON_DEV === 'true';
const VITE_DEV_URL = 'http://localhost:5173/willow/';

/**
 * The game's own address, app://scape/. What the page stores belongs to that address alone: a file
 * opened on the computer (file://) has no way to it, as it would if the game were a file itself.
 */
const SCHEME = 'app';
const HOST = 'scape';
const HOME = `${SCHEME}://${HOST}/index.html`;
const DIST = path.join(__dirname, '..', 'dist');

app.setName('Scape');

/**
 * The game has no menu bar. On a Mac it needs one all the same: the keys for copy, paste and
 * select all are entries of the Edit menu there, and without it nobody can paste a password.
 */
function setMenu() {
  const menu = process.platform === 'darwin'
    ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }])
    : null;
  Menu.setApplicationMenu(menu);
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** app://scape/<path> is dist/<path>. Nothing outside dist, no folder and no other host is served. */
function serveGame(request) {
  const url = new URL(request.url);
  let file = null;
  try {
    file = path.join(DIST, decodeURIComponent(url.pathname));
  } catch {
    // a broken %-escape
  }
  const inside = file === null ? '' : path.relative(DIST, file);
  const outside = inside === '' || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
  if (url.host !== HOST || outside || !isFile(file)) return new Response('Not found', { status: 404 });
  return net.fetch(pathToFileURL(file).toString());
}

/** Whether the window may go to `address`: the game's own pages only, which a reload is. */
function isOwn(address) {
  try {
    const url = new URL(address);
    if (isDev) return url.origin === new URL(VITE_DEV_URL).origin;
    return url.protocol === `${SCHEME}:` && url.host === HOST;
  } catch {
    return false;
  }
}

function createWindow() {
  const iconPath = path.join(__dirname, '..', 'build', 'icons', 'icon.png');
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    title: 'Scape',
    icon: iconPath,
    backgroundColor: '#330033',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // A file or link dropped on the window is not opened in it.
      navigateOnDragDrop: false,
    },
  });

  // A link out of the game (the issues page, a mail) opens in the browser or the mail program, never
  // in a window of the app, which would have no way back.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https|mailto):/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // The window shows the game and nothing else: no link or script takes it to another address.
  // Moving between the game's screens never comes here (only the part after # changes).
  win.webContents.on('will-navigate', (event) => {
    if (!isOwn(event.url)) event.preventDefault();
  });

  setMenu();

  if (isDev) {
    win.loadURL(VITE_DEV_URL);
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    win.loadURL(HOME);
  }
}

/**
 * The app's updates (updates.cjs), for the installed app only: one that was started from the source code
 * has nothing to replace, and there is no release for Linux. Which releases they are is in the package,
 * from package.json's "build.publish".
 */
function makeUpdates() {
  const isMac = process.platform === 'darwin';
  const isInstalled = app.isPackaged && (isMac || process.platform === 'win32');
  return createUpdates({
    load: isInstalled
      ? () => ({ updater: require('electron-updater').autoUpdater, squirrel: isMac ? require('electron').autoUpdater : null })
      : null,
    canReplace: () => !isMac || canReplaceBundle(path.join(process.execPath, '..', '..', '..')),
    tell: (state) => BrowserWindow.getAllWindows().forEach((win) => win.webContents.send('update:changed', state)),
    quit: () => app.quit(),
    log: createLog(path.join(app.getPath('userData'), 'updates.log')),
  });
}

function openWindow() {
  const [win] = BrowserWindow.getAllWindows();
  if (!win) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// One copy at a time. A second one can't read what the first one has stored, so it would start as
// a new guest, and forget everything when it closes. Starting it brings the open window to the
// front instead. (macOS does that by itself, Windows and Linux open a second copy.)
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // A standard, secure scheme gives the game an origin of its own, with storage, Web Crypto and
  // fetch(). Electron takes it only before it is ready.
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);

  app.on('second-instance', openWindow);

  const updates = makeUpdates();
  answerPage(ipcMain, updates, isOwn);

  app.whenReady().then(() => {
    protocol.handle(SCHEME, serveGame);
    createWindow();
    updates.start();
  });

  app.on('window-all-closed', () => {
    // A restart for an update closes the window first, and then the app: quitting here as well could
    // come before it, and the app would not open again.
    if (!updates.isRestarting()) app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}
