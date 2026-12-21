// The checks that need the emulators: C6 sign-in, C8 the same player, C9 presence, and C4's
// online screens.
import { onDisk } from './desktop.mjs';
import { goOnline, goTo, opened, storedUid, withSdk } from './screens.mjs';
import { plainServer } from './servers.mjs';
import { hash, text, until } from './suite.mjs';
import { addScreen } from './ways-back.mjs';

/**
 * C6: Play Online on a new profile signs a guest in, and the sign-in can be renewed (a token lasts
 * an hour; the SDK then gets the next one from another address). Resolves to the player, as
 * goOnline() does.
 */
export async function checkSignIn(check, desktop, backend, chunks) {
  const { page } = desktop;
  const calls = [];
  const listen = (response) => {
    const url = new URL(response.url());
    if (url.host === backend.auth) calls.push(`${url.pathname.split('/').pop()} ${response.status()}`);
  };
  page.on('response', listen);
  const me = await goOnline(page, 'the app');
  const renewed = await withSdk(page, chunks, 'auth.currentUser.getIdToken(true).then((token) => token.length > 0)');
  page.off('response', listen);
  check.fact('calls', calls);
  check.fact('renewed', renewed);
  check.measure('lobbyAfterMs', me.ms);
  check.measure('player', { uid: me.uid, name: me.name });
  check.expect(me.mid === null, 'A new player was taken to a match.');
  check.expect(calls.includes('accounts:signUp 200'), `No sign-up reached the Auth emulator: ${calls.join(', ')}.`);
  check.expect(renewed, 'The sign-in could not be renewed.');
  return me;
}

/**
 * C6: what a server gets to see of the packaged page, and whether CORS applies to it, as to a page
 * on the web: the page may not read an answer that allows no other origin (no
 * Access-Control-Allow-Origin). The server is our own: the Auth emulator allows everybody, so it
 * cannot tell.
 */
export async function checkOriginHeaders(check, desktop, port) {
  const server = await plainServer(port);
  try {
    const read = await desktop.page.evaluate(async (at) => {
      await new Promise((done) => { new WebSocket(`ws://${at}/`).onclose = done; });
      // What the Auth SDK sends: JSON with a header of its own, so the page asks first (OPTIONS).
      return fetch(`http://${at}/`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-client-version': 'check' }, body: '{}' })
        .then((answer) => answer.json(), (error) => error.message);
    }, server.address);
    check.fact('sentByThePage', server.seen);
    check.fact('corsApplies', read.answer !== 42);
    check.expect(read.answer !== 42, 'The page could read the answer of a server that allows no other origin.', {
      cause: 'Chromium does not apply CORS to the page: app:// is not a standard, secure scheme, or web security is off.',
      fix: 'Register app:// as standard and secure, and leave webSecurity as it is (electron/main.cjs).',
      when: 'now',
    });
    check.expect(server.seen.webSocket?.origin === 'app://scape', `The database's connection names the origin ${server.seen.webSocket?.origin}, not app://scape.`);
    check.note('The page has an origin of its own, app://scape, which it names to every server, and CORS applies to it as to a page on the web. '
      + 'So Google\'s sign-in servers have to allow that origin; the emulators allow every one, so the real project shows whether they do. '
      + 'An API key restricted to web addresses (HTTP referrers) would turn the app away, so the game\'s key has to be restricted by API instead.');
  } finally {
    await server.close();
  }
}

/** What checkOriginHeaders provokes on purpose: the page may not read the answer of the server on `port`. */
export function refusedOrigin(port) {
  const why = 'C6 asks a server that allows no other origin on purpose, and the page may not read its answer';
  const url = new RegExp(`^http://127\\.0\\.0\\.1:${port}/`);
  return [
    { id: 'cors', why, kind: 'console', type: 'error', text: new RegExp(`^Access to fetch at 'http://127\\.0\\.0\\.1:${port}/' from origin 'app://scape' has been blocked by CORS policy`) },
    { id: 'cors', why, kind: 'console', type: 'error', text: /^Failed to load resource: net::ERR_FAILED$/, url },
    { id: 'cors', why, kind: 'requestfailed', text: /^net::ERR_FAILED$/, url },
  ];
}

/** C9: the player's row says online, over a WebSocket, and the server's clock is known. */
export async function checkPresence(check, desktop, backend, me, chunks) {
  check.measure('onlineRowAfterMs', await backend.untilPresence(me.uid, true));
  const row = await backend.presence(me.uid);
  const offset = await withSdk(desktop.page, chunks,
    'new Promise((done) => D.onValue(D.ref(db, ".info/serverTimeOffset"), (s) => done(s.val()), { onlyOnce: true }))');
  const { requests } = await desktop.look();
  const transport = [...new Set(requests.filter((r) => r.url.includes(backend.database)).map((r) => r.type))];
  check.fact('row', { on: row.on, st: row.st, ownName: row.n === me.name });
  check.fact('serverTimeOffset', typeof offset);
  check.fact('transport', transport);
  check.measure('serverTimeOffsetMs', offset);
  check.expect(row.on === true && row.st === 'lobby' && row.n === me.name, `The presence row is ${JSON.stringify(row)}.`);
  check.expect(Number.isFinite(offset), `.info/serverTimeOffset is ${JSON.stringify(offset)}.`);
  check.expect(transport.includes('webSocket'), `The database is reached by ${transport.join(', ') || 'nothing'}, not a WebSocket.`);
}

/** C9: the process dies at once. The server has to notice and say that the player is gone. */
export async function checkCrash(check, desktop, backend, me) {
  await backend.untilPresence(me.uid, true);
  const gone = desktop.kill();
  check.measure('offlineAfterACrashMs', await backend.untilPresence(me.uid, false));
  check.fact('offlineAfterACrash', true);
  await gone;
  check.note('The Mac closes a dead app\'s connection, so the server knows at once. After a power cut or a lost network nobody tells it: then the '
    + 'server needs its own timeout, which was not tried here.');
}

/** C9: the window closes and the app quits. */
export async function checkGoodbye(check, desktop, backend, me) {
  await backend.untilPresence(me.uid, true);
  const gone = desktop.quit();
  check.measure('offlineAfterClosingMs', await backend.untilPresence(me.uid, false));
  check.fact('offlineAfterClosing', true);
  await gone;
}

/** What the app prints on the last of these screens. */
export const MISSING_MATCH = {
  id: 'missing-match',
  why: 'one screen is a match that does not exist, and the app says so',
  kind: 'console',
  type: 'warning',
  text: /^\[scape\] online match: you are not a player in this match/,
};

/** Every online screen that a route opens. */
const ROUTES = [
  ['Account', '#/account'],
  ['Profile', '#/profile'],
  ['Leaderboard', '#/leaderboard'],
  ['Friends', '#/friends'],
  ['Admin', '#/admin'],
  ['A match that does not exist', `#/match/${'-'.repeat(19)}A`],
];

/** C4: each online screen, and the way back from it. Starts in the lobby and ends on the start screen. */
export async function tourOnlineScreens(check, page) {
  for (const [name, route] of ROUTES) {
    await goTo(page, route);
    await opened(page);
    await addScreen(check, page, name);
    if (!(await page.$('#lobby-connection'))) {
      await goTo(page, '#/lobby');
      await page.waitForSelector('#lobby-connection');
    }
  }
  await addScreen(check, page, 'Lobby');
  await page.waitForSelector('#btn-play');
}

/**
 * C8: location.reload(), with which signing in and out end, comes back to the
 * same screen as the same player. Ends in the lobby.
 */
export async function checkReload(check, page, me) {
  await goTo(page, '#/account');
  await opened(page);
  await page.evaluate(() => {
    window.__beforeTheReload = true;
    location.reload();
  });
  await until('the page to reload', () => page.evaluate(() => window.__beforeTheReload === undefined && document.querySelector('#app')?.childElementCount > 0).catch(() => false), Boolean);
  await opened(page);
  const route = await hash(page);
  await goTo(page, '#/lobby');
  await until('the lobby', () => text(page, '#lobby-connection'), (t) => t === 'Connected', 30_000);
  const same = (await storedUid(page)) === me.uid && (await text(page, '#lobby-you')) === `You are ${me.name}`;
  check.fact('afterAReload', { samePlayer: same, sameScreen: route === '#/account' });
  check.expect(same, 'Another player after location.reload().');
  check.expect(route === '#/account', `location.reload() on #/account leads to ${route}.`);
}

/**
 * C8: how long until the new player is on the disk. Chromium keeps localStorage in memory and
 * writes it 5 s later, then at most once a minute, and always when the app closes: a crash loses
 * what is not written yet. Reads the profile's own files.
 */
export async function untilOnDisk(check, desktop, me) {
  await until('the player on the disk', async () => onDisk(desktop.profile, me.uid), Boolean, 90_000);
  check.measure('playerOnTheDiskAfterMs', Math.round(performance.now() - me.at));
  check.note('Electron writes what the app stores to the disk after 5 s, later at most once a minute, and always when the app closes normally. After a crash or '
    + 'a power cut the last minute can be missing: a guest or sign-in that is seconds old. Cure, if wanted: session.flushStorageData() in electron/main.cjs.');
}

/** C8: the player after a relaunch is the one from before. `how` says what came before it. */
export function checkSamePlayer(check, me, again, how) {
  const same = again.uid === me.uid && (again.name === null || again.name === me.name);
  check.fact(how, same);
  check.measure(`${how}, online after ms`, again.ms);
  check.expect(same, `${how}: ${again.name ?? again.uid} instead of ${me.name}.`);
}
