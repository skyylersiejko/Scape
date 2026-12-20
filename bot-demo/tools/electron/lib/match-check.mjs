// C10: a whole casual match between the app and a Chrome page, both played by the two-browser
// suites' scripted player through the screen. At the app's third turn it is closed and started
// again, and has to find its way back. On the way, C4 looks at the match's screens.
import { join } from 'node:path';
import { openOpponent } from './browser.mjs';
import { watchConsole } from './console-check.mjs';
import { openSettings } from './page-checks.mjs';
import { brokenPictures, goOnline, settled } from './screens.mjs';
import { serveFiles } from './servers.mjs';
import { APP } from './stage.mjs';
import {
  LIMITS, awayShown, eventsOf, hash, isProblem, lobbyPhase, matchRoute, matchView, newSeat, playToTheEnd, press, rebuild, snapshot, text, until,
} from './suite.mjs';
import { addScreen } from './ways-back.mjs';

const ANCIENT = '.ancient-select-card[data-id="nest_of_swarm"]';

/**
 * `app` is the running app with `me` in its lobby, on `profile`. Resolves to the app that is
 * running at the end (it was started again), back in the lobby.
 */
export async function checkMatch({ backend, checks, desktops, ports, shot, versions }, app, profile, me) {
  const { C4, C5, C10 } = checks;
  let desktop = app;
  const site = await serveFiles(join(APP, 'dist'), ports.opponent);
  let browser = null;
  try {
    browser = await openOpponent();
    versions.chrome = browser.version;
    const { page: theirs } = browser;
    await theirs.goto(site.url);
    const them = await goOnline(theirs, 'the browser');
    backend.players.add(them.uid);

    const mid = await meet(desktop.page, theirs);
    C10.measure('match', { mid, app: me.name, browser: them.name });
    await pickAncients(C4, desktop.page, theirs, shot);
    await leaveAndReturn(C4, desktop.page, mid);

    const seats = [newSeat('the app', () => desktop.page), newSeat('the browser', () => theirs)];
    const from = performance.now();
    let relaunched = false;
    await playToTheEnd(seats, {
      between: async ([mine]) => {
        if (relaunched || !mine || seats[0].turns < 3 || mine.turn !== 'you' || mine.phase !== 'PLAY 1' || mine.stack.length > 0 || mine.overlays.turnPopup) return;
        relaunched = true;
        await shot(desktop.page, 'match-before');
        await watchConsole(C5, desktop);
        desktop = await relaunch(C10, { backend, desktops, profile, desktop, theirs, me, mid });
        await shot(desktop.page, 'match-after');
      },
    });
    C10.expect(relaunched, 'The match ended before the app was started again.');
    C10.measure('played', {
      seconds: Math.round((performance.now() - from) / 1000), turns: seats[0].turns, inputs: seats.map((s) => s.inputs), missed: seats.map((s) => s.missed),
    });
    await checkResult(C10, { backend, desktop, theirs, me, them, mid, seats, shot });
    await addScreen(C4, desktop.page, 'Online: the result');
    await until('the app back in the lobby', () => lobbyPhase(desktop.page), (phase) => phase === 'idle');
    C10.fact('backInTheLobby', (await text(desktop.page, '#lobby-you')) === `You are ${me.name}`);
    C10.measure('browserConsole', browser.console.entries.filter(isProblem).map((e) => e.text.slice(0, 300)));
    return desktop;
  } finally {
    await browser?.close();
    await site.close();
  }
}

/** Both press Play Online; the app waits first, so it creates the match. Resolves to the match id. */
async function meet(mine, theirs) {
  await press(mine, '#btn-lobby-play');
  await until('the app searching', () => lobbyPhase(mine), (phase) => phase === 'searching');
  await press(theirs, '#btn-lobby-play');
  const mid = await until('the app in the match', () => matchRoute(mine), (id) => id !== null, 30_000);
  const same = await until('the browser in the match', () => matchRoute(theirs), (id) => id !== null, 30_000);
  if (same !== mid) throw new Error(`the app is in ${mid}, the browser in ${same}`);
  return mid;
}

async function pickAncients(C4, mine, theirs, shot) {
  for (const page of [mine, theirs]) {
    await until('the Ancient picker', () => matchView(page), (view) => view.session === 'picking', 30_000);
    await settled(page, ANCIENT);
  }
  await shot(mine, 'match-picker');
  await addScreen(C4, mine, 'Online: choose your Ancient', { leave: false });
  await Promise.all([press(mine, ANCIENT), press(theirs, ANCIENT)]);
  for (const page of [mine, theirs]) {
    await until('the board', async () => (await snapshot(page)).screen, (screen) => screen === 'game', 30_000);
  }
}

/** Exit to Lobby on the board, then Return to match in the lobby. */
async function leaveAndReturn(C4, page, mid) {
  await openSettings(page);
  await addScreen(C4, page, 'Online: the board', { through: 'Settings' });
  await page.waitForSelector('#btn-lobby-return');
  await press(page, '#btn-lobby-return');
  await until('the board again', async () => (await snapshot(page)).screen, (screen) => screen === 'game', 30_000);
  C4.fact('returnToMatch', (await matchRoute(page)) === mid);
}

/**
 * Closes the app in the middle of its turn and starts it again. The turn clock (30 s) and the
 * opponent's countdown to a win (abandonMs, 90 s) run on meanwhile.
 */
async function relaunch(check, { backend, desktops, profile, desktop, theirs, me, mid }) {
  const before = await matchView(desktop.page);
  const from = performance.now();
  await desktop.quit();
  const lock = await backend.ns.rest(`active/${me.uid}`);
  await until('the opponent to see that the app left', () => awayShown(theirs), Boolean, 15_000);
  const presence = await backend.ns.rest(`matches/${mid}/presence/${me.uid}`);
  check.fact('whileClosed', { stillInTheMatch: JSON.stringify(lock).includes(mid), opponentIsTold: true, matchPresence: presence?.on });

  const next = await desktops.start('back in the match', profile);
  const start = await next.page.evaluate(() => document.querySelector('#app').textContent);
  check.fact('opensOn', { screen: (await next.page.$('#btn-play-online')) ? 'the start screen' : await hash(next.page), mentionsTheMatch: /\bmatch\b/i.test(start) });
  const again = await goOnline(next.page, 'the app');
  const [mine] = await until('both in step', async () => [await matchView(next.page), await matchView(theirs)],
    ([x, y]) => x.session === 'playing' && x.seq === y.seq && x.turn === y.turn, 30_000);
  await until('the board', async () => (await snapshot(next.page)).game?.turn ?? null, (turn) => turn === 'you', 30_000);
  check.measure('backOnTheBoardAfterMs', Math.round(performance.now() - from));
  check.measure('relaunchAt', { seq: before.seq, then: mine.seq });
  check.fact('resumed', {
    sameMatch: again.mid === mid, samePlayer: again.uid === me.uid, sameMove: mine.seq === before.seq, ownTurn: mine.turn === me.uid, picturesMissing: (await brokenPictures(next.page)).length,
  });
  check.expect(again.mid === mid, `Play Online led to ${again.mid ?? 'the lobby'}, not back to the match.`);
  check.expect(again.uid === me.uid && mine.turn === me.uid, 'The app came back as somebody else.');
  check.expect(Number(mine.seq) >= Number(before.seq), `The match went back from move ${before.seq} to ${mine.seq}.`);
  await until('the opponent to see the app again', () => awayShown(theirs), (shown) => !shown, 15_000);
  if (!check.facts.opensOn.mentionsTheMatch) {
    check.note('After a restart the app opens on the start screen, and nothing there says that a match is waiting. The player has to press Play Online to get back; '
      + `their turn clock (${LIMITS.turnShownMs / 1000} s) and the opponent's countdown to a win (${LIMITS.abandonMs / 1000} s) run on until then.`);
  }
  return next;
}

/** One winner on both screens and in the database, every move valid, no decision left to the clock, both players free again. */
async function checkResult(check, { backend, desktop, theirs, me, them, mid, seats, shot }) {
  await shot(desktop.page, 'match-result');
  const outcome = await until('a final result', () => backend.ns.outcome(mid, LIMITS), (o) => o.kind === 'final', 20_000);
  const node = await backend.ns.match(mid);
  const { replayed } = await rebuild(mid, node, LIMITS);
  const [over] = eventsOf(replayed, 'gameOver');
  const winner = seats[0].result === 'victory' ? me : them;
  const late = eventsOf(replayed, 'timeout').filter((t) => t.kind !== 'early');
  const free = async (uid) => (await until('the player to be free', () => backend.ns.rest(`active/${uid}`), (lock) => lock === null)) === null;
  check.fact('screens', seats.map((s) => s.result).sort().join(' and '));
  check.fact('database', { result: outcome.kind, why: node.result.claim.why, sameWinner: node.result.claim.w === winner.uid });
  check.fact('log', { everyMoveValid: replayed.finding === null, decisionsLeftToTheClock: late.length });
  check.fact('bothFree', (await free(me.uid)) && (await free(them.uid)));
  check.measure('end', { app: seats[0].result, why: over?.why ?? null, moves: node.head.seq });
  check.expect(check.facts.screens === 'defeat and victory', `The screens say ${check.facts.screens}.`);
  check.expect(node.result.claim.w === winner.uid && node.result.claim.why === 'game', `The result is ${JSON.stringify(node.result)}.`);
  check.expect(replayed.finding === null, `The log has an invalid move: ${JSON.stringify(replayed.finding)}.`);
  check.expect(late.length === 0, `${late.length} decisions were left to the clock.`);
  await press(theirs, '#btn-back-lobby');
}
