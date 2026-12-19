import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { createServer } from 'vite';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { LIMITS, PROTOCOL_VERSION, activePath, queueEntryPath } from '../../../src/net/contract.ts';
import { resultsDir } from '../lib/artifacts.ts';
import { launchChrome } from '../lib/browser.ts';
import type { AllowRule } from '../lib/console.ts';
import { BOT_DEMO_DIR, E2E_DIST_DIR, VITE_CONFIG_FILE } from '../lib/paths.ts';
import { waitForHttpOk } from '../lib/server.ts';
import {
  DB_HOST, Namespace, assertConsole, atRest, lobbyPhase, matchRoute, matchView, openLobby, pageModule, press, projectFromEnv, reopen,
  sleep, startMatch, suiteEnabled, text, until, views, withPlayers, type Player,
} from '../mp/harness.ts';
import { isPatched, patchMainPlugin } from './main-patch.ts';

/**
 * Reconnecting in real browsers (Phase 1, scenario E10), on the production rules and limits.
 *
 * 1. A player's network is gone for 10 s in the middle of a match: at once the board is covered
 *    and says how long it has been and what that means; the opponent reads that the player has
 *    left; when the network is back, the board shows what was missed and is free again, and the
 *    opponent reads that the player is back. A reload then asks nothing: it is the only tab.
 * 2. The same player opens the game in a second tab: it asks first, then takes the match over,
 *    and the opponent never sees the player go, neither on the screen nor in the database.
 * 3. After a restart the start screen says that a match is waiting, and leads back to it. On an
 *    iPhone the match says once why Scape has to stay open. (And a picture of the turn window's
 *    notice in its place.)
 * 4. The lobby says when the servers are out of reach, when its place on them was given back
 *    because nobody was there, and when the page is too old for them.
 * 5. A player who searches in one tab takes over in another, on the lobby or on the leaderboard:
 *    the first tab ends its search at once, while it is still online (it hears of the new tab's
 *    arrival 6 s late here), so nobody is paired with a search that no tab would open.
 * Each state is photographed at 1280x800 and 390x844 into test-results/reconnect/.
 *
 * main.ts gets the page's guard (src/net/budget.ts) from the integrator. Until then this suite
 * serves the app itself, with those lines added (main-patch.ts), one port above E2E_PORT.
 *
 * Needs the emulators. Runs only against its own project, E2E_RECONNECT_PROJECT (default
 * demo-scape-reconnect-e2e), which it clears. From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-reconnect-e2e VITE_FB_LIMITS= E2E_VITE_MODE=emulator E2E_PORT=5620 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/reconnect
 */

const PROJECT = projectFromEnv('E2E_RECONNECT_PROJECT', 'demo-scape-reconnect-e2e');

/** What Chrome reports while the test has cut the network, and while the SDK finds its way back. */
const NO_NETWORK: AllowRule[] = [
  {
    id: 'no-network',
    why: 'the test takes the network away; the browser reports the connections that fail meanwhile',
    text: /ERR_INTERNET_DISCONNECTED/,
  },
  {
    id: 'long-poll-frame',
    why: 'without a WebSocket the SDK tries long polling; its frame asks for an unload handler, which Chrome refuses',
    kind: 'console',
    type: 'error',
    text: /^Permissions policy violation: unload is not allowed in this document\.$/,
    url: /\/\.lp\?/,
  },
  {
    id: 'long-poll-ended',
    why: 'the SDK ends the long poll it tried once the WebSocket is back',
    kind: 'requestfailed',
    text: /^net::ERR_ABORTED$/,
    url: /\/\.lp\?/,
  },
];

/** Before every page: auto-pass off, so that nothing moves by itself (test/e2e/README.md). */
const NO_AUTOPASS = `localStorage.setItem('scape.autopass.v1', '{"on":false,"explained":true}')`;
/** The page can move its clock ahead (window.__ahead(ms)): ten idle minutes take no ten minutes. */
const CLOCK_AHEAD = `(() => {
  const now = Date.now.bind(Date);
  let ahead = 0;
  Date.now = () => now() + ahead;
  window.__ahead = (ms) => { ahead += ms; };
})()`;
/**
 * tabLock.ts's "arrived" reaches this page HOLD_MS late, so that it stays online that long after the
 * new tab has arrived: the window in which its search used to pair (review client C1). The times it
 * was heard at are in window.__heldArrived.
 */
const HOLD_MS = 6_000;
const HOLD_ARRIVED = `(() => {
  const Original = window.BroadcastChannel;
  if (!Original) return;
  window.__heldArrived = [];
  window.BroadcastChannel = class extends Original {
    addEventListener(type, listener, options) {
      if (type !== 'message' || typeof listener !== 'function') return super.addEventListener(type, listener, options);
      return super.addEventListener(type, (event) => {
        if (event.data && event.data.t === 'arrived') {
          window.__heldArrived.push(Date.now());
          setTimeout(() => listener.call(this, event), ${HOLD_MS});
        } else listener.call(this, event);
      }, options);
    }
  };
})()`;
/** The page thinks that it runs on an iPhone. */
const IPHONE = `Object.defineProperty(Navigator.prototype, 'userAgent', {
  get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
})`;
/** Every cover this load of the page has shown, in window.__covers. */
const WATCH_COVERS = `(() => {
  const seen = [];
  window.__covers = seen;
  new MutationObserver(() => {
    const kind = document.getElementById('online-cover')?.dataset.cover;
    if (kind && seen.at(-1) !== kind) seen.push(kind);
  }).observe(document, { attributes: true, childList: true, subtree: true });
})()`;
/** Every text the opponent's away banner ever had while it was shown, in window.__away. */
const WATCH_AWAY = `(() => {
  const seen = [];
  window.__away = seen;
  const look = () => {
    const away = document.getElementById('match-opponent-away');
    if (away && !away.hidden && seen.at(-1) !== away.textContent) seen.push(away.textContent);
  };
  new MutationObserver(look).observe(document.body, { attributes: true, childList: true, characterData: true, subtree: true });
  look();
})()`;

describe.skipIf(!suiteEnabled(PROJECT, 'production'))(`reconnecting in real browsers (${PROJECT}, production rules)`, () => {
  const ns = new Namespace(PROJECT);
  let browser: Browser | undefined;
  let url = '';
  let closeServer = async () => {};

  beforeAll(async () => {
    ({ url, close: closeServer } = await appServer(inject('e2eBaseURL')));
    await ns.prepare('production');
    browser = await launchChrome();
  });
  afterAll(async () => {
    await browser?.close();
    await ns.restore();
    await closeServer();
  });

  /** The app with the page's guard: the run's own server once main.ts has it, else one of ours. */
  async function appServer(given: string): Promise<{ url: string; close: () => Promise<void> }> {
    if (isPatched(await (await fetch(`${given}src/main.ts`)).text())) return { url: given, close: async () => {} };
    const port = Number(process.env.E2E_PORT ?? 5620) + 1;
    const server = await createServer({
      root: BOT_DEMO_DIR,
      configFile: VITE_CONFIG_FILE,
      mode: 'emulator',
      cacheDir: join(E2E_DIST_DIR, 'reconnect-vite-cache'),
      logLevel: 'warn',
      clearScreen: false,
      plugins: [patchMainPlugin()],
      server: { host: '127.0.0.1', port, strictPort: true, hmr: false, watch: null },
    });
    await server.listen();
    const served = `http://127.0.0.1:${port}${server.config.base}`;
    await waitForHttpOk(served, 60_000);
    expect(isPatched(await (await fetch(`${served}src/main.ts`)).text())).toBe(true);
    return { url: served, close: () => server.close() };
  }

  // ── What is on a page ──

  const cover = (page: Page) => page.evaluate(() => document.getElementById('online-cover')?.dataset.cover ?? null).catch(() => null);
  const shown = (page: Page, selector: string) => page.evaluate((s) => {
    const node = document.querySelector<HTMLElement>(s);
    return node !== null && !node.hidden && node.closest('[hidden]') === null;
  }, selector).catch(() => false);
  const buttons = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>('#online-cover button')]
    .filter((b) => !b.hidden).map((b) => b.textContent));

  /** The page at 1280x800 and at 390x844, into test-results/reconnect/. */
  async function shots(page: Page, name: string): Promise<void> {
    const before = page.viewportSize()!;
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await sleep(150);
      await page.screenshot({ path: join(resultsDir('reconnect'), `${name}-${width}x${height}.png`) });
    }
    await page.setViewportSize(before);
  }

  async function prepare(...players: Player[]): Promise<void> {
    for (const p of players) await p.ctx.context.addInitScript(NO_AUTOPASS);
  }

  /** Settings, Concede, and yes to the question. */
  async function concede(page: Page): Promise<void> {
    await atRest(page);
    if (await page.$('#btn-turn-popup-okay')) await press(page, '#btn-turn-popup-okay').catch(() => {});
    await page.waitForSelector('#turn-popup-overlay', { state: 'detached', timeout: 10_000 });
    await press(page, '#btn-settings');
    await press(page, '#btn-settings-concede');
    await press(page, '#btn-question-confirm');
  }

  /** Every value a row takes on the server from now on, as the database's event stream tells them. */
  function follow(path: string): { readonly values: unknown[]; stop(): void } {
    const values: unknown[] = [];
    const stop = new AbortController();
    void (async () => {
      const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${ns.name}`, {
        headers: { Accept: 'text/event-stream', Authorization: 'Bearer owner' }, signal: stop.signal,
      });
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (let read = await reader.read(); !read.done; read = await reader.read()) {
        buffer += read.value;
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (/^event: (put|patch)$/m.test(block) && data) values.push((JSON.parse(data) as { data: unknown }).data);
        }
      }
    })().catch(() => {});
    return { values, stop: () => stop.abort() };
  }

  // ── 1 ──

  it('10 s offline in a match: covered at once, told how long and what it means, and free again with what was missed', () =>
    withPlayers(browser!, 'reconnect-offline', ['alice', 'bob'], async (alice, bob) => {
      await prepare(alice, bob);
      await startMatch(ns, alice, bob, url, LIMITS);
      await bob.page.evaluate(WATCH_AWAY);

      await alice.ctx.context.setOffline(true); // Network.emulateNetworkConditions({offline: true}) for her pages
      const wentAt = Date.now();
      await until('the cover', () => shown(alice.page, '#match-offline'), Boolean, 5_000);
      expect(Date.now() - wentAt).toBeLessThan(2_500);
      expect(await text(alice.page, '#match-offline strong')).toMatch(/^Reconnecting… 0:0[123]$/);
      expect(await text(alice.page, '#match-offline p')).toBe("Your moves wait until you're back. After about 1:30 offline your opponent can claim the win.");
      expect(await shown(alice.page, '#btn-offline-lobby')).toBe(false);
      await shots(alice.page, 'match-offline');
      await until('bob to read that she has gone', () => shown(bob.page, '#match-opponent-away'), Boolean, 10_000);
      expect(await text(bob.page, '#match-opponent-away')).toMatch(new RegExp(`^${alice.guest} left the match\\. You win in \\d+s unless they come back\\. Your turn clock still runs\\.$`));
      await shots(bob.page, 'opponent-away');

      await sleep(wentAt + 10_300 - Date.now());
      expect(await text(alice.page, '#match-offline strong')).toMatch(/^Reconnecting… 0:1[01]$/);
      expect(await shown(alice.page, '#btn-offline-lobby')).toBe(true);
      await shots(alice.page, 'match-offline-10s');

      await alice.ctx.context.setOffline(false);
      await until('back online', () => shown(alice.page, '#match-online-again'), Boolean, 15_000);
      expect(await shown(alice.page, '#match-offline')).toBe(false);
      await shots(alice.page, 'back-online');
      await until('both at the same move', views(alice.page, bob.page), ([a, b]) => a.session === 'playing' && a.seq === b.seq, 15_000);
      await until('bob to read that she is back', () => shown(bob.page, '#match-opponent-back'), Boolean, 10_000);
      expect(await text(bob.page, '#match-opponent-back')).toBe(`${alice.guest} is back.`);
      expect(await shown(bob.page, '#match-opponent-away')).toBe(false);
      await shots(bob.page, 'opponent-back');

      // A reload in the middle of the match: the page is the only one, so it asks nothing.
      await alice.ctx.context.addInitScript(WATCH_COVERS);
      await alice.page.reload();
      await until('the match after the reload', () => matchView(alice.page), (v) => v.session === 'playing', 30_000);
      await sleep(1_000);
      expect(await alice.page.evaluate(() => (window as unknown as { __covers: string[] }).__covers)).toEqual([]);

      // The board is hers: she concedes, and both read the result.
      await concede(alice.page);
      await until('the result', () => text(bob.page, '#match-result strong'), (t) => t === 'You win: confirmed', 15_000);
      expect(await text(bob.page, '#match-result-why')).toBe('Your opponent conceded.');
      await shots(bob.page, 'result-win');
      await until('her result', () => text(alice.page, '#match-result strong'), (t) => t === 'Your opponent wins: confirmed', 15_000);
      assertConsole([...alice.captures, ...bob.captures], NO_NETWORK);
    }));

  // ── 2 ──

  it('a second tab asks first, then takes the match over, and the opponent never sees the player go', () =>
    withPlayers(browser!, 'reconnect-tabs', ['alice', 'bob'], async (alice, bob) => {
      await prepare(alice, bob);
      const { mid } = await startMatch(ns, alice, bob, url, LIMITS);
      await bob.page.evaluate(WATCH_AWAY);
      const rows = [follow(`matches/${mid}/presence/${alice.uid}/on`), follow(`presence/${alice.uid}/on`)];
      await until('the rows as they are', async () => rows.map((row) => row.values.length), (n) => n.every((x) => x > 0));
      const one = alice.page;
      try {
        const two = await reopen(alice);
        await two.goto(`${url}#/lobby`);
        await until('the question', () => cover(two), (c) => c === 'elsewhere', 15_000);
        expect(await text(two, '#online-cover-title')).toBe('Scape is open in another tab');
        expect(await buttons(two)).toEqual(['Use here', 'Play Willow']);
        expect([await cover(one), (await matchView(one)).session]).toEqual([null, 'playing']);
        await shots(two, 'cover-elsewhere');

        await press(two, '#btn-online-cover');
        await until('the first tab to step back', () => cover(one), (c) => c === 'left', 10_000);
        expect(await text(one, '#online-cover-title')).toBe('Opened in another tab');
        await until('the match in the second tab', () => matchView(two), (v) => v.session === 'playing', 30_000);
        expect(await matchRoute(two)).toBe(mid);
        await shots(one, 'cover-left');
        await sleep(3_000); // whatever the first tab still does, the server has heard it by now

        expect(await bob.page.evaluate(() => (window as unknown as { __away: string[] }).__away)).toEqual([]);
        for (const row of rows) expect([...new Set(row.values)]).toEqual([true]);
        expect(await ns.rest(`presence/${alice.uid}`)).toMatchObject({ on: true, st: 'match' });

        // The match goes on in the second tab.
        await until('both at the same move', views(two, bob.page), ([a, b]) => a.seq === b.seq, 15_000);
        await concede(two);
        await until('the result', () => text(bob.page, '#match-result strong'), (t) => t === 'You win: confirmed', 15_000);
        expect([await cover(one), await cover(two)]).toEqual(['left', null]);
        assertConsole([...alice.captures, ...bob.captures]);
      } finally {
        for (const row of rows) row.stop();
      }
    }));

  // ── 3 ──

  it('after a restart the start screen says that a match is waiting, and leads back to it', () =>
    withPlayers(browser!, 'reconnect-restart', ['alice', 'bob'], async (alice, bob) => {
      await prepare(alice, bob);
      await alice.ctx.context.addInitScript(IPHONE);
      const { mid } = await startMatch(ns, alice, bob, url, LIMITS);
      await until('the note for iPhones', () => shown(alice.page, '#match-ios-note'), Boolean, 10_000);
      expect(await text(alice.page, '#match-ios-note p')).toBe('Keep Scape open during a match. iPhones and iPads pause it in the background: after about 1:30 away your opponent can claim the win, and if you miss the choice of your Ancient, the match ends with no winner.');
      await shots(alice.page, 'ios-note');
      await press(alice.page, '#btn-ios-note-ok');

      // The browser is closed and opened again: at the start.
      await alice.page.close();
      const page = await reopen(alice);
      await page.goto(url);
      await until('the waiting match', () => shown(page, '#match-waiting'), Boolean, 10_000);
      expect(await text(page, '#match-waiting p')).toBe('A match is waiting for you. After about 1:30 away your opponent can claim the win.');
      expect(await page.evaluate(() => document.querySelector('button')?.id)).toBe('btn-return-match');
      await shots(page, 'start-waiting');
      await until('bob to read that she has gone', () => shown(bob.page, '#match-opponent-away'), Boolean, 10_000);

      await press(page, '#btn-return-match');
      await until('the match again', () => matchView(page), (v) => v.session === 'playing', 30_000);
      expect(await matchRoute(page)).toBe(mid);
      await until('bob to read that she is back', () => shown(bob.page, '#match-opponent-back'), Boolean, 10_000);
      await sleep(1_000);
      expect(await shown(page, '#match-ios-note')).toBe(false); // read once on this device

      // The turn window's notice where it stands, beside the auto-pass switch. In a match it comes
      // after 2:15 in one turn, so here it is the item itself, told that the window is ending.
      await pageModule(page, new URL(url).pathname, 'src/ui/match/TurnWindowNotice.ts', `(() => {
        const item = m.mountTurnWindowNotice({ session: { limits: { windowMs: 180000 } }, resilience: { view: () => ({ turn: { mine: true, byWindow: true } }) } });
        document.querySelector('.match-chrome-top').append(item.el);
        item.update();
      })()`);
      expect(await text(page, '.match-chrome-top .match-window-notice:not([hidden])')).toBe("You've had the turn for almost 3 minutes.");
      await shots(page, 'turn-window-notice');
      assertConsole([...alice.captures, ...bob.captures]);
    }));

  // ── 4 ──

  it('the lobby says when the servers are out of reach, when its place was given back, and when the page is too old', () =>
    withPlayers(browser!, 'reconnect-lobby', ['alice', 'bob'], async (alice) => {
      await prepare(alice);
      await alice.ctx.context.addInitScript(CLOCK_AHEAD);
      await openLobby(alice, url);
      const { page } = alice;
      const isOn = () => ns.rest<boolean | null>(`presence/${alice.uid}/on`);

      await alice.ctx.context.setOffline(true);
      await until('no servers', () => cover(page), (c) => c === 'unreachable', 30_000);
      expect(await text(page, '#online-cover-title')).toBe("Can't reach the servers");
      expect(await buttons(page)).toEqual(['Retry', 'Play Willow']);
      await shots(page, 'cover-unreachable');
      await alice.ctx.context.setOffline(false);
      await until('the lobby again', () => cover(page), (c) => c === null, 20_000);

      await page.evaluate(() => (window as unknown as { __ahead: (ms: number) => void }).__ahead(10 * 60_000));
      await until('its place given back', () => cover(page), (c) => c === 'resting', 5_000);
      expect(await text(page, '#online-cover-title')).toBe('Offline to save server slots');
      await until('the others to see it go', isOn, (on) => on === false, 10_000);
      await shots(page, 'cover-resting');
      await page.keyboard.press('Shift');
      await until('the lobby again', () => cover(page), (c) => c === null, 10_000);
      await until('the others to see it back', isOn, (on) => on === true, 10_000);

      await ns.rest('config/version/engine', 'PUT', JSON.stringify(PROTOCOL_VERSION + 1));
      await until('too old', () => cover(page), (c) => c === 'outdated', 10_000);
      expect(await text(page, '#online-cover-title')).toBe('There is a new version of Scape');
      expect(await buttons(page)).toEqual(['Reload to update', 'Play Willow']);
      await shots(page, 'cover-outdated');
      await ns.rest('config/version', 'DELETE');
      await until('the lobby again', () => cover(page), (c) => c === null, 10_000);
      assertConsole(alice.captures, NO_NETWORK);
    }));

  // ── 5 ──

  for (const where of ['lobby', 'leaderboard'] as const) {
    it(`a search in the tab taken over from ends at once, while that tab is still online (the new tab on the ${where})`, () =>
      withPlayers(browser!, `reconnect-search-${where}`, ['hal', 'ivy'], async (hal, ivy) => {
        await prepare(hal, ivy);
        const one = hal.page;
        await one.addInitScript(HOLD_ARRIVED);
        await openLobby(hal, url);
        await openLobby(ivy, url);
        await press(one, '#btn-lobby-play');
        await until('Hal searching', () => lobbyPhase(one), (phase) => phase === 'searching', 15_000);
        expect(await ns.rest(queueEntryPath(hal.uid))).not.toBeNull();

        const two = await reopen(hal);
        await two.goto(`${url}#/${where}`);
        await until('the question', () => cover(two), (c) => c === 'elsewhere', 15_000);
        await press(two, '#btn-online-cover');
        await until('the first tab to step back', () => cover(one), (c) => c === 'left', 10_000);
        await until('the search to end', () => ns.rest(queueEntryPath(hal.uid)), (entry) => entry === null, 10_000);
        const endedAt = Date.now();
        await until('the new tab', () => cover(two), (c) => c === null, 15_000);
        if (where === 'lobby') await until('the lobby, connected', () => text(two, '#lobby-connection'), (t) => t === 'Connected', 30_000);
        else await until('the leaderboard', () => shown(two, '#leaderboard-screen'), Boolean, 30_000);
        const [heard] = await until('the first tab to hear of the new one', () => one.evaluate(() => (window as unknown as { __heldArrived: number[] }).__heldArrived), (at) => at.length === 1, 15_000);
        expect(endedAt, 'the search ended before the first tab went offline').toBeLessThan(heard + HOLD_MS);

        // Somebody presses Play Online: no search of Hal's is left to pair with, nor will be.
        await press(ivy.page, '#btn-lobby-play');
        await until('Ivy searching', () => lobbyPhase(ivy.page), (phase) => phase === 'searching', 15_000);
        await sleep(Math.max(3_000, heard + HOLD_MS + 3_000 - Date.now())); // the first tab has gone
        expect(await lobbyPhase(ivy.page)).toBe('searching');
        expect([await ns.rest(activePath(hal.uid)), await ns.rest(activePath(ivy.uid))]).toEqual([null, null]);
        expect([await cover(one), await cover(two)]).toEqual(['left', null]);
        expect(await ns.rest(`presence/${hal.uid}/on`)).toBe(true);
        if (where === 'lobby') {
          // Nothing to go back to: Hal plays from here, and meets Ivy.
          expect([await lobbyPhase(two), await shown(two, '#btn-lobby-return')]).toEqual(['idle', false]);
          await press(two, '#btn-lobby-play');
          const mid = await until('the match in the new tab', () => matchRoute(two), (m) => m !== null, 30_000);
          await until('the match for Ivy', () => matchRoute(ivy.page), (m) => m === mid, 30_000);
        } else {
          expect([await two.evaluate(() => location.hash), await shown(two, '#leaderboard-screen')]).toEqual(['#/leaderboard', true]);
        }
        assertConsole([...hal.captures, ...ivy.captures]);
      }));
  }
});
