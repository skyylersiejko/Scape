const { app, BrowserWindow, Menu, shell } = require('electron');
const path = require('path');

const isDev = process.env.ELECTRON_DEV === 'true';
const VITE_DEV_URL = 'http://localhost:5173/bot-demo/';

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
    },
  });

  // A link out of the game (the issues page, a mail) opens in the browser or the mail program, never
  // in a window of the app, which would have no way back.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https|mailto):/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  setMenu();

  if (isDev) {
    win.loadURL(VITE_DEV_URL);
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    // In production, load the built index.html from the app resources
    win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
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
  app.on('second-instance', openWindow);

  app.whenReady().then(createWindow);

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}
