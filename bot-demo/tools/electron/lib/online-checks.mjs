// The checks that need the emulators: C6 sign-in, C8 the same player, C9 presence, and C4's
// online screens.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { goOnline, goTo, opened, storedUid, withSdk } from './screens.mjs';
import { text, until } from './suite.mjs';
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
 * C6: what a server gets to see of the packaged page, and whether the page may read an answer
 * that allows no other origin (no Access-Control-Allow-Origin). The server is our own: the Auth
 * emulator allows everybody, so it cannot tell.
 */
export async function checkOriginHeaders(check, desktop, port) {
  const seen = {};
  const note = (what, { headers }) => {
    seen[what] = { origin: headers.origin ?? null, referer: headers.referer ?? null };
  };
  const server = createServer((request, response) => {
    note(request.method.toLowerCase(), request);
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"answer":42}');
  });
  server.on('upgrade', (request, socket) => {
    note('webSocket', request);
    // RFC 6455: accept the connection, then close it at once (an empty close frame).
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.end(Buffer.from([0x88, 0x00]));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  try {
    const read = await desktop.page.evaluate(async (at) => {
      await new Promise((done) => { new WebSocket(`ws://${at}/`).onclose = done; });
      // What the Auth SDK sends: JSON with a header of its own, so a browser would ask first (OPTIONS).
      return fetch(`http://${at}/`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-client-version': 'check' }, body: '{}' })
        .then((answer) => answer.json(), (error) => error.message);
    }, `127.0.0.1:${port}`);
    check.fact('sentByThePage', seen);
    check.fact('corsApplies', read.answer !== 42);
    check.expect(seen.post !== undefined && read.answer === 42, `The page could not read the answer of a server that allows no other origin: ${JSON.stringify(read)}.`, {
      cause: 'Chromium applies CORS to this page, so every server has to allow its origin.',
      fix: 'Nothing in the app; Google\'s servers would have to answer this origin. Try it with the real project.',
      when: 'now',
    });
    check.note('Electron lets a page from a file talk to every server: the sign-in sends no Origin and no Referer, and CORS is not applied. So Google\'s sign-in '
      + 'servers cannot turn the desktop app away for its origin, but an API key that is restricted to web addresses (HTTP referrers) will not work in it. '
      + 'The database\'s connection does name its origin, file://. With app:// the page gets a real origin and CORS applies, so the sign-in has to be checked again then.');
  } finally {
    server.closeAllConnections();
    server.close();
  }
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

/** Every online screen that a route opens. Feature agents fill them in; the routes stay. */
const ROUTES = [
  ['Account', '#/account'],
  ['Profile', '#/profile'],
  ['Leaderboard', '#/leaderboard'],
  ['Friends', '#/friends'],
  ['Admin', '#/admin'],
  ['A match that does not exist', `#/match/${'-'.repeat(19)}A`],
];

/** C4: each online screen, and the way back from it. Starts and ends in the lobby. */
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

/** C8: location.reload(), which signing in and out will use (PLAN §3.8), keeps the page and the player. */
export async function checkReload(check, page, me) {
  await page.evaluate(() => location.reload());
  await page.waitForSelector('#btn-play');
  await goOnline(page, 'the app after a reload');
  check.fact('samePlayerAfterAReload', (await storedUid(page)) === me.uid && (await text(page, '#lobby-you')) === `You are ${me.name}`);
  check.expect(check.facts.samePlayerAfterAReload, 'Another player after location.reload().');
}

/**
 * C8: how long until the new player is on the disk. Chromium keeps localStorage in memory and
 * writes it 5 s later, then at most once a minute, and always when the app closes: a crash loses
 * what is not written yet. Reads the profile's own files.
 */
export async function untilOnDisk(check, desktop, me) {
  const folder = join(desktop.profile, 'Local Storage', 'leveldb');
  const written = () => readdirSync(folder).some((file) => readFileSync(join(folder, file)).includes(me.uid));
  await until('the player on the disk', async () => written(), Boolean, 90_000);
  check.measure('playerOnTheDiskAfterMs', Math.round(performance.now() - me.at));
  check.note('Electron writes what the app stores to the disk after 5 s, later at most once a minute, and always when the app closes normally. After a crash or '
    + 'a power cut the last minute can be missing: a guest or sign-in that is seconds old, Willow\'s last game. Cure, if wanted: session.flushStorageData() in electron/main.cjs.');
}

/** C8: the player after a relaunch is the one from before. `how` says what came before it. */
export function checkSamePlayer(check, me, again, how) {
  const same = again.uid === me.uid && (again.name === null || again.name === me.name);
  check.fact(how, same);
  check.measure(`${how}, online after ms`, again.ms);
  check.expect(same, `${how}: ${again.name ?? again.uid} instead of ${me.name}.`);
}
