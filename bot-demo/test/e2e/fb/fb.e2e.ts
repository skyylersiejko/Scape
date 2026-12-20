// Browser checks for the Firebase client foundation and app shell (Phase 0, `fb`).
//
// Run from bot-demo/ (Node 24 runs this TypeScript file directly):
//   nice -n 19 node test/e2e/fb/fb.e2e.ts            all checks
//   nice -n 19 node test/e2e/fb/fb.e2e.ts --offline  skip the emulator checks
//   nice -n 19 node test/e2e/fb/fb.e2e.ts --record-base
//       re-records start-screen.base.html from git ref p0/base (needs git)
//
// Needs Google Chrome (playwright-core, channel 'chrome'). The online checks need the
// shared emulators (auth 127.0.0.1:9199, database 127.0.0.1:9100) and use project
// demo-scape-fb only; they clear presence/ in that namespace first. Ports: 5260 (dev,
// default mode), 5261 (dev, emulator mode), 5262 (preview of a default build), 5263
// (base dev server, --record-base only). Builds go to .e2e-dist/ only.
//
// Checks:
//   A. Default dev build: the start screen equals the base start screen (ids, texts,
//      attributes) without its panel about Willow, plus the Play Online button and the
//      landscape behind it; Willow starts and plays a full round;
//      #/lobby says online play is unavailable; no Firebase traffic and no SDK module
//      is ever requested.
//   B. Default production build: the SDK chunks exist but are never requested on the
//      start screen, in a Willow game or on #/lobby.
//   C. Emulator mode: two players see "2 online"; a reload keeps the uid; a second tab
//      of the same player asks first, opens no connection until it is answered, and
//      closing it keeps the player online; closing a browser drops the count (onDisconnect); #/match/<mid> of a match that
//      does not exist says so, and its Back to Lobby sets st 'lobby' again; leaving for a
//      Willow game closes the database connection and the row goes on:false, with no
//      Firebase traffic during that game.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, createServer, preview, type InlineConfig, type PreviewServer, type ViteDevServer } from 'vite';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';

const HERE = dirname(fileURLToPath(import.meta.url));
const BOT_DEMO = resolve(HERE, '../../..');
const E2E_DIST = join(BOT_DEMO, '.e2e-dist');
const BASE_FIXTURE = join(HERE, 'start-screen.base.html');

const PORT_DEV = 5260;
const PORT_EMU = 5261;
const PORT_PREVIEW = 5262;
const PORT_BASE = 5263;

const PROJECT_ID = 'demo-scape-fb';
const NAMESPACE = `${PROJECT_ID}-default-rtdb`;
const DB = 'http://127.0.0.1:9100';
const AUTH = 'http://127.0.0.1:9199';
const UNAVAILABLE = "Online play isn't available in this build yet";
const OFFLINE_GRACE_MS = 3000;
const AUTH_USER_KEY = 'firebase:authUser:demo-key:[DEFAULT]';

const args = new Set(process.argv.slice(2));
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
const cleanups: Array<() => Promise<unknown> | unknown> = [];

function check(name: string, ok: boolean, detail?: string): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 15000): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last: unknown = null;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ''}`);
}

// ── Network watching ──────────────────────────────────────────────────────────

const FIREBASE_HOSTS = /firebaseio\.com|firebasedatabase\.app|identitytoolkit\.googleapis\.com|securetoken\.googleapis\.com|firebaseapp\.com|firebaseinstallations\.googleapis\.com|firebase\.googleapis\.com|gstatic\.com\/firebasejs/;

function isFirebaseTraffic(url: string): boolean {
  return /^(https?|wss?):\/\/(127\.0\.0\.1|localhost|\[::1\]):(9100|9199)\//.test(url) || FIREBASE_HOSTS.test(url);
}

/** Dev-server URL of a pre-bundled Firebase SDK module. */
function isFirebaseDevModule(url: string): boolean {
  return /\/\.vite\/deps\/firebase_|\/node_modules\/(firebase|@firebase)\//.test(url);
}

interface Traffic {
  requests: Array<{ url: string; at: number }>;
  sockets: Array<{ url: string; at: number; closedAt: number | null }>;
}

function watch(page: Page, traffic: Traffic): void {
  page.on('request', (r) => traffic.requests.push({ url: r.url(), at: Date.now() }));
  page.on('websocket', (ws) => {
    const entry = { url: ws.url(), at: Date.now(), closedAt: null as number | null };
    traffic.sockets.push(entry);
    ws.on('close', () => { entry.closedAt = Date.now(); });
  });
}

function newTraffic(): Traffic {
  return { requests: [], sockets: [] };
}

function firebaseUrls(traffic: Traffic, since = 0): string[] {
  return [
    ...traffic.requests.filter((r) => r.at >= since && isFirebaseTraffic(r.url)).map((r) => r.url),
    ...traffic.sockets.filter((s) => s.at >= since && isFirebaseTraffic(s.url)).map((s) => `ws ${s.url}`),
  ];
}

// ── Servers and browser ───────────────────────────────────────────────────────

function serverConfig(mode: string, port: number, root = BOT_DEMO): InlineConfig {
  return {
    root,
    mode,
    logLevel: 'warn',
    cacheDir: join(root, 'node_modules', `.vite-fb-e2e-${mode}`),
    server: { host: '127.0.0.1', port, strictPort: true, hmr: false, ws: false },
    preview: { host: '127.0.0.1', port, strictPort: true },
  };
}

async function startDev(mode: string, port: number, root = BOT_DEMO): Promise<ViteDevServer> {
  const server = await createServer(serverConfig(mode, port, root));
  await server.listen();
  cleanups.push(() => server.close());
  return server;
}

let browser: Browser | null = null;

async function getBrowser(): Promise<Browser> {
  if (!browser) {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    cleanups.push(() => browser?.close());
  }
  return browser;
}

async function newPage(traffic: Traffic, context?: BrowserContext): Promise<{ context: BrowserContext; page: Page }> {
  const ctx = context ?? await (await getBrowser()).newContext({ viewport: { width: 1600, height: 1000 } });
  const page = await ctx.newPage();
  page.on('dialog', (d) => { void d.dismiss(); });
  page.on('pageerror', (e) => console.log(`      page error: ${e.message}`));
  watch(page, traffic);
  return { context: ctx, page };
}

/**
 * Clicks after moving the pointer away. The game's global button style shifts a hovered
 * button by 2px; a pointer left on a button's edge after a screen swap makes it jitter,
 * which Playwright reports as "not stable".
 */
async function press(page: Page, selector: string): Promise<void> {
  await page.mouse.move(0, 0);
  await page.click(selector);
}

// ── Start screen ──────────────────────────────────────────────────────────────

/** The start screen's root, whitespace collapsed, without what only one of the two compared has: Play Online and the landscape, and the base's panel about Willow. */
async function startScreenSignature(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const root = document.getElementById('app')?.firstElementChild;
    if (!root) return null;
    const clone = root.cloneNode(true) as HTMLElement;
    clone.querySelector('#btn-play-online')?.remove();
    clone.querySelector('.landscape')?.remove();
    clone.querySelector('#willow-widget')?.remove();
    clone.removeAttribute('class');
    return clone.outerHTML.replace(/>\s+</g, '><').replace(/\s+/g, ' ').trim();
  });
}

async function recordBase(): Promise<void> {
  const src = join(E2E_DIST, 'base-src');
  rmSync(src, { recursive: true, force: true });
  mkdirSync(src, { recursive: true });
  const tar = execFileSync('git', ['archive', '--format=tar', 'p0/base', '--', 'bot-demo/index.html', 'bot-demo/src', 'bot-demo/public', 'bot-demo/vite.config.ts', 'bot-demo/tsconfig.json', 'bot-demo/package.json'], { cwd: resolve(BOT_DEMO, '..'), maxBuffer: 256 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-C', src], { input: tar });
  const root = join(src, 'bot-demo');
  symlinkSync(join(BOT_DEMO, 'node_modules'), join(root, 'node_modules'));
  await startDev('development', PORT_BASE, root);
  const traffic = newTraffic();
  const { context, page } = await newPage(traffic);
  await page.goto(`http://127.0.0.1:${PORT_BASE}/bot-demo/`);
  await page.waitForSelector('#btn-play');
  const sig = await startScreenSignature(page);
  await context.close();
  if (!sig) throw new Error('base start screen not found');
  writeFileSync(BASE_FIXTURE, `${sig}\n`);
  console.log(`recorded ${BASE_FIXTURE} from p0/base (${sig.length} chars)`);
}

// ── Willow ────────────────────────────────────────────────────────────────────

/** Picks an Ancient and plays (end turn, pass, no blocks) until a full round is seen. */
async function playWillowRound(page: Page, timeoutMs = 150000): Promise<{ titles: string[]; ok: boolean }> {
  await page.waitForSelector('.ancient-select-card', { timeout: 15000 });
  await press(page, '.ancient-select-card');
  const titles: string[] = [];
  const until = Date.now() + timeoutMs;
  const order = ['#btn-damage-additive', '#btn-done-blocks', '#btn-pass-in-stack', '#btn-pass-priority', '#btn-done-attackers', '#btn-end-turn'];
  while (Date.now() < until) {
    const popup = await page.$('#btn-turn-popup-okay');
    if (popup && await popup.isVisible()) {
      const title = (await page.textContent('.turn-popup-title').catch(() => null))?.trim() ?? '';
      if (title && titles[titles.length - 1] !== title) titles.push(title);
      await popup.click().catch(() => {});
    } else {
      for (const sel of order) {
        const b = await page.$(sel);
        if (b && await b.isVisible() && await b.isEnabled().catch(() => false)) { // gone meanwhile: the board is drawn anew with every move
          await b.click().catch(() => {});
          break;
        }
      }
    }
    const willow = titles.findIndex((t) => t.includes("Willow's turn"));
    if (willow >= 0 && titles.slice(willow + 1).some((t) => t.includes('YOUR TURN'))) return { titles, ok: true };
    if (await page.$('#btn-back-lobby')) return { titles: [...titles, 'game over'], ok: true };
    await sleep(250);
  }
  return { titles, ok: false };
}

// ── Emulator helpers (owner access to this agent's namespace only) ────────────

async function rest(path: string, method = 'GET'): Promise<unknown> {
  const res = await fetch(`${DB}/${path}.json?ns=${NAMESPACE}`, { method, headers: { Authorization: 'Bearer owner' } });
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`);
  return res.json();
}

type Row = { on?: unknown; at?: unknown; st?: unknown; n?: unknown };

async function presenceRows(): Promise<Record<string, Row>> {
  return ((await rest('presence')) ?? {}) as Record<string, Row>;
}

async function authUid(page: Page): Promise<string | null> {
  return page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as { uid?: string }).uid ?? null : null;
  }, AUTH_USER_KEY);
}

async function countText(page: Page): Promise<string> {
  return (await page.textContent('#lobby-online-count'))?.trim() ?? '';
}

async function emulatorsUp(): Promise<boolean> {
  try {
    const a = await fetch(`${AUTH}/emulator/v1/projects/${PROJECT_ID}/config`);
    const d = await fetch(`${DB}/.json?ns=${NAMESPACE}&shallow=true`);
    return a.ok && d.ok;
  } catch {
    return false;
  }
}

// ── A. Default dev build ──────────────────────────────────────────────────────

async function checkDefaultDev(): Promise<void> {
  console.log('\nA. default mode, dev server :5260');
  await startDev('development', PORT_DEV);
  const traffic = newTraffic();
  const { context, page } = await newPage(traffic);
  await page.goto(`http://127.0.0.1:${PORT_DEV}/bot-demo/`);
  await page.waitForSelector('#btn-play');

  const base = readFileSync(BASE_FIXTURE, 'utf8').trim();
  const sig = await startScreenSignature(page);
  check('start screen equals the base start screen (but for Play Online, the landscape and the base\'s panel about Willow)', sig === base,
    sig === base ? `${base.length} chars` : 'DOM differs from start-screen.base.html');
  const online = await page.evaluate(() => {
    const b = document.getElementById('btn-play-online');
    return b ? { text: b.textContent?.trim(), afterStart: b.previousElementSibling?.id === 'btn-play' } : null;
  });
  check('Play Online button follows Start', online?.text === 'Play Online' && online.afterStart === true, JSON.stringify(online));
  check('URL keeps an empty hash on load', new URL(page.url()).hash === '', page.url());

  await press(page, '#btn-play');
  const hash = await page.evaluate(() => location.hash);
  check('Start opens #/willow', hash === '#/willow', hash);
  const round = await playWillowRound(page);
  check('Willow game starts and plays a full round', round.ok, round.titles.join(' -> '));

  await page.evaluate(() => { location.hash = '#/lobby'; });
  const message = await waitFor('unavailable message', async () => (await page.textContent('#online-message'))?.trim());
  check('#/lobby without emulator config says online is unavailable', message === UNAVAILABLE, message);

  const fbTraffic = firebaseUrls(traffic);
  check('no Firebase network traffic (default dev)', fbTraffic.length === 0, fbTraffic.slice(0, 3).join(', '));
  const modules = traffic.requests.filter((r) => isFirebaseDevModule(r.url)).map((r) => r.url);
  check('Firebase SDK never requested (default dev)', modules.length === 0, modules.slice(0, 3).join(', '));
  // Vite's dev client opens a socket to the dev server itself; anything else is a leak.
  const foreign = traffic.sockets.filter((s) => !s.url.startsWith(`ws://127.0.0.1:${PORT_DEV}/`)).map((s) => s.url);
  check('no WebSocket other than the Vite dev client (default dev)', foreign.length === 0, foreign.join(', '));
  await context.close();
}

// ── B. Default production build ───────────────────────────────────────────────

async function checkDefaultBuild(): Promise<void> {
  console.log('\nB. default mode, production build, preview :5262');
  const outDir = join(E2E_DIST, 'fb-web');
  await build({ root: BOT_DEMO, mode: 'production', logLevel: 'warn', build: { outDir, emptyOutDir: true } });
  const assets = readdirSync(join(outDir, 'assets')).filter((f) => f.endsWith('.js'));
  const sdkChunks = assets.filter((f) => /@firebase\/(database|auth|app)|firebaseio\.com/.test(readFileSync(join(outDir, 'assets', f), 'utf8')));
  check('build emits the Firebase SDK as separate lazy chunks', sdkChunks.length > 0, sdkChunks.join(', '));
  const indexHtml = readFileSync(join(outDir, 'index.html'), 'utf8');
  const eager = sdkChunks.filter((f) => indexHtml.includes(f));
  check('no SDK chunk is referenced from index.html', eager.length === 0, eager.join(', '));

  const server: PreviewServer = await preview({ ...serverConfig('production', PORT_PREVIEW), build: { outDir } });
  cleanups.push(() => new Promise<void>((r) => server.httpServer.close(() => r())));
  const traffic = newTraffic();
  const { context, page } = await newPage(traffic);
  await page.goto(`http://127.0.0.1:${PORT_PREVIEW}/bot-demo/`);
  await page.waitForSelector('#btn-play');
  await press(page, '#btn-play');
  await page.waitForSelector('.ancient-select-card');
  await press(page, '.ancient-select-card');
  await page.waitForSelector('#btn-settings', { timeout: 15000 });
  await sleep(1500);
  await page.evaluate(() => { location.hash = '#/lobby'; });
  const message = await waitFor('unavailable message', async () => (await page.textContent('#online-message'))?.trim());
  check('#/lobby in the default build says online is unavailable', message === UNAVAILABLE, message);
  const requested = traffic.requests.filter((r) => sdkChunks.some((c) => r.url.endsWith(`/${c}`))).map((r) => r.url);
  check('SDK chunks never requested (start, Willow, #/lobby)', requested.length === 0, requested.join(', '));
  const fbTraffic = firebaseUrls(traffic);
  check('no Firebase network traffic (default build)', fbTraffic.length === 0, fbTraffic.slice(0, 3).join(', '));
  await context.close();
}

// ── C. Emulator mode ──────────────────────────────────────────────────────────

async function checkEmulator(): Promise<void> {
  console.log('\nC. emulator mode, dev server :5261, project demo-scape-fb');
  if (!(await emulatorsUp())) {
    check('emulators reachable (auth 9199, database 9100)', false);
    return;
  }
  await rest('presence', 'DELETE');
  await startDev('emulator', PORT_EMU);
  const url = `http://127.0.0.1:${PORT_EMU}/bot-demo/`;

  const trafficA = newTraffic();
  const a = await newPage(trafficA);
  await a.page.goto(`${url}#/lobby`);
  await waitFor('A connected', async () => (await a.page.textContent('#lobby-connection'))?.trim() === 'Connected', 20000);
  await waitFor('A sees 1 online', async () => (await countText(a.page)) === '1 online');
  const you = (await a.page.textContent('#lobby-you'))?.trim() ?? '';
  check('lobby shows the guest name', /^You are Guest-\d{4}$/.test(you), you);

  const trafficB = newTraffic();
  const b = await newPage(trafficB);
  await b.page.goto(`${url}#/lobby`);
  await waitFor('both see 2 online', async () => (await countText(a.page)) === '2 online' && (await countText(b.page)) === '2 online', 20000);
  check('two players: both lobbies show "2 online"', true);

  const uidA = await authUid(a.page);
  const uidB = await authUid(b.page);
  let rows = await presenceRows();
  check('two presence rows {on:true, at, n, st:lobby}', !!uidA && !!uidB && uidA !== uidB
    && [uidA, uidB].every((u) => {
      const r = rows[u!];
      return r && r.on === true && typeof r.at === 'number' && r.st === 'lobby' && typeof r.n === 'string' && /^Guest-\d{4}$/.test(r.n);
    }), JSON.stringify(rows));

  await a.page.reload();
  const reloadedAt = Date.now();
  await waitFor('A back in lobby after reload', async () => (await a.page.textContent('#lobby-connection'))?.trim() === 'Connected', 20000);
  const uidAfter = await authUid(a.page);
  check('reload keeps the anonymous uid', uidAfter === uidA, `${uidA} -> ${uidAfter}`);
  await waitFor('2 online after reload', async () => (await countText(a.page)) === '2 online' && (await countText(b.page)) === '2 online', 20000);
  rows = await presenceRows();
  check('reload leaves exactly two rows, both online', Object.keys(rows).length === 2 && rows[uidA!]?.on === true && rows[uidB!]?.on === true, JSON.stringify(rows));

  // One tab of a browser plays online at a time (net/tabLock.ts). A second one asks first; until it
  // is answered it opens no connection, and closing it changes nothing.
  const trafficA2 = newTraffic();
  const a2 = await newPage(trafficA2, a.context);
  await a2.page.goto(`${url}#/lobby`);
  const asks = await waitFor('the question in the second tab', async () => (await a2.page.textContent('#online-cover-title'))?.trim(), 20000).catch(() => '');
  check('a second tab of the same player asks first', asks === 'Scape is open in another tab', asks);
  await sleep(1000);
  const opened = trafficA2.sockets.filter((s) => isFirebaseTraffic(s.url)).map((s) => s.url);
  check('the second tab opens no connection while it asks', opened.length === 0 && (await countText(a.page)) === '2 online', opened.join(', '));
  await a2.page.close();
  await sleep(2000);
  check('closing the second tab keeps the player online', (await presenceRows())[uidA!]?.on === true && (await countText(a.page)) === '2 online', await countText(a.page));

  // A match that does not exist: the match route says why and offers the lobby.
  await a.page.evaluate(() => { location.hash = '#/match/test-match-000000001'; });
  const matchText = await waitFor('match error', async () => {
    const t = (await a.page.textContent('#match-message'))?.trim();
    return t?.startsWith("Couldn't join") ? t : null;
  }, 15000).catch(() => '');
  check('#/match/<mid> of a match that does not exist says so', matchText === "Couldn't join this match: the match does not exist.", matchText);
  await press(a.page, '#btn-match-lobby');
  const stLobby = await waitFor('st lobby', async () => (await presenceRows())[uidA!]?.st === 'lobby', 10000).catch(() => false);
  check('back to the lobby sets st "lobby"', stLobby === true && (await a.page.evaluate(() => location.hash)) === '#/lobby');

  // Closing B's browser fires its onDisconnect.
  await b.context.close();
  await waitFor('A sees 1 online after B left', async () => (await countText(a.page)) === '1 online', 20000);
  rows = await presenceRows();
  check('closing a browser marks that player offline (onDisconnect)', rows[uidB!]?.on === false && typeof rows[uidB!]?.at === 'number', JSON.stringify(rows[uidB!]));

  // Leaving online play for a Willow game closes the database connection.
  await press(a.page, '#btn-lobby-back');
  await a.page.waitForSelector('#btn-play');
  await press(a.page, '#btn-play');
  await a.page.waitForSelector('.ancient-select-card');
  const leftAt = Date.now();
  // Only this document's database sockets: the ones opened since the reload.
  const dbSockets = () => trafficA.sockets.filter((s) => s.at >= reloadedAt && isFirebaseTraffic(s.url));
  const closed = await waitFor('database WebSocket closed', async () =>
    dbSockets().length > 0 && dbSockets().every((s) => s.closedAt !== null), OFFLINE_GRACE_MS + 10000).catch(() => false);
  const closedMs = Date.now() - leftAt;
  // The app's own view, through the same module instance the dev server serves.
  const released = await a.page.evaluate(async () => {
    const fb = await import('/bot-demo/src/net/firebase.ts' as string) as { isConnectionReleased(): boolean; onlineHolds(): number };
    return { released: fb.isConnectionReleased(), holds: fb.onlineHolds() };
  });
  const offlineRow = await waitFor('A offline', async () => (await presenceRows())[uidA!]?.on === false, 10000).catch(() => false);
  check('Willow after the lobby: connection released, socket closed, player shown offline',
    closed === true && released.released && released.holds === 0 && offlineRow === true,
    `socket closed ${closed === true} after ${closedMs} ms, ${JSON.stringify(released)}, row offline ${offlineRow === true}`);
  const quietFrom = Date.now();
  await press(a.page, '.ancient-select-card');
  await sleep(6000);
  const during = firebaseUrls(trafficA, quietFrom);
  check('no Firebase traffic during that Willow game', during.length === 0, during.slice(0, 3).join(', '));
  await a.context.close();
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  mkdirSync(E2E_DIST, { recursive: true });
  if (args.has('--record-base')) {
    await recordBase();
    return;
  }
  if (!existsSync(BASE_FIXTURE)) throw new Error(`missing ${BASE_FIXTURE}; run with --record-base`);
  await checkDefaultDev();
  await checkDefaultBuild();
  if (!args.has('--offline')) await checkEmulator();
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error('ERROR', error);
} finally {
  for (const cleanup of cleanups.reverse()) {
    try { await cleanup(); } catch { /* keep closing the rest */ }
  }
}
const failures = results.filter((r) => !r.ok);
console.log(`\n${results.length - failures.length}/${results.length} checks passed`);
process.exit(failed || failures.length > 0 ? 1 : 0);
