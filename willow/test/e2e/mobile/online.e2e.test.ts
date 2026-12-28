import { readFileSync } from 'node:fs';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { deleteUsers } from '../../net/account-emulator.ts';
import { leaderboardPath } from '../../../src/net/contract.ts';
import { launchChrome } from '../lib/browser.ts';
import { KNOWN_PREEXISTING, assertNoUnexpectedConsole, type AllowRule } from '../lib/console.ts';
import { DAY, cupFrom, cupTable } from '../lib/cups.ts';
import {
  Namespace, lobbyPhase, matchView, meetInLobby, openDock, openLobby, openLobbyPart, pickAncients, press, projectFromEnv, sleep, stageTimeNotice, suiteEnabled,
  text, until, views, type Player,
} from '../mp/harness.ts';
import { DEVICES, LOW_PHONES, MORE_PHONES, isPhone, look as lookAt, misplaced, outOfSight, rulesWays, type Device, type Exception } from './devices.ts';
import { becomeAccount, devicePlayer } from './players.ts';

/**
 * Phones and tablets, online (scenario E12 of PLAN §7.4; retention §6.1): the lobby with its tabs,
 * at the foot of the screen on a phone, and the screens it opens (profile, leaderboard, account, friends, admin);
 * an account's lobby with a friend and a private thread; and a match between a phone and a tablet:
 * the connecting panel, the picker and its chat, the board with the match's own items (auto-pass,
 * the opponent's status, the notice about the player's time, the connection, the result) and its chat. Each
 * screen is checked as in mobile.e2e.test.ts (devices.ts) and photographed to test-results/mobile/;
 * and each has one way to the rules (the page's rulebook button, or the board's own). The pages are
 * looked at in the heights that a phone's browser leaves them too, and there as elsewhere what a
 * player came for is in sight before anybody scrolls. Back closes the rulebook, not the page under it.
 *
 * Production rules and limits. Needs the emulators; runs only against its own project,
 * E2E_MOBILE_PROJECT (default demo-scape-mobile-e2e), which it clears, and deletes the Auth users
 * it made, by uid. From willow/:
 *   E2E_MOBILE_PROJECT=demo-scape-mobile-e2e VITE_FB_PROJECT_ID=demo-scape-mobile-e2e VITE_FB_LIMITS= \
 *     E2E_VITE_MODE=emulator E2E_PORT=5730 nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/mobile/online.e2e.test.ts
 */

const PROJECT = projectFromEnv('E2E_MOBILE_PROJECT', 'demo-scape-mobile-e2e');
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../../tools/config/${file}`, import.meta.url), 'utf8'));
const CONFIG = tool('config.test.json');
/** The last Saturday Cup and the next one. */
const [LAST_CUP, NEXT_CUP] = [cupFrom(Date.now() - 6 * DAY), cupFrom(Date.now() + DAY)];
/** Before every page of a match: auto-pass off, so that nothing moves by itself (test/e2e/README.md). */
const NO_AUTOPASS = `localStorage.setItem('scape.autopass.v1', '{"on":false,"explained":true}')`;
/** What Chrome reports while the test has cut a player's network (as test/e2e/reconnect does). */
const NO_NETWORK: AllowRule[] = [
  { id: 'no-network', why: 'the test takes the network away; the browser reports the connections that fail meanwhile', text: /ERR_INTERNET_DISCONNECTED/ },
  {
    id: 'long-poll-frame', why: 'without a WebSocket the SDK tries long polling; its frame asks for an unload handler, which Chrome refuses',
    kind: 'console', type: 'error', text: /^Permissions policy violation: unload is not allowed in this document\.$/, url: /\/\.lp\?/,
  },
  { id: 'long-poll-ended', why: 'the SDK ends the long poll it tried once the WebSocket is back', kind: 'requestfailed', text: /^net::ERR_ABORTED$/, url: /\/\.lp\?/ },
];

/** Parts that may be smaller than a finger or a reader needs: none. */
const OTHERS: Exception[] = [];
/**
 * No rules to reach there: screens that another one lies over, with its own way out, and the board while it says that
 * the opponent is away. On a tablet the two lines of that notice lie over the board's own buttons.
 */
const COVERED = /^(lobby-profile-picker|match-offline|match-opponent-away|match-concede-question)$/;
/** What a player came to a page for: on a phone it is whole, in sight and under nothing, before anybody scrolls. */
const MAIN: Readonly<Record<string, string>> = {
  signin: '.account-input, .account-submit',
  'signin-create': '.account-input, .account-submit',
  'signin-forgot': '.account-input, .account-submit',
  account: '.account-input, .account-submit',
  'lobby-play': '#btn-lobby-play',
  'lobby-play-unread': '#btn-lobby-play',
  'match-picker': '.ancient-select-name',
  'match-result': '#win-overlay > .dialog > *',
};
/** Too low for it. */
const TOO_LOW = [
  'match-picker on phone-390x664', // upright the Ancients stand two in a row, and the third row is under the hand
];
const NOT_A_PLAYER: AllowRule = {
  id: 'not-a-player',
  why: 'the suite opens a match the guest is not in, to see the match screen\'s panel',
  kind: 'console',
  type: 'warning',
  text: /^\[scape\] online match: you are not a player in this match/,
};

const byName = (name: string) => DEVICES.find((d) => d.name === name)!;
const PHONES = ['phone-390x844', 'phone-844x390', 'phone-360x800'].map(byName);
/** For the pages. The board's own low sizes: mobile.e2e.test.ts. */
const PAGE_PHONES = [...PHONES, ...LOW_PHONES];
/** For the board, one more: sideways, as low as Safari's bars leave it. */
const BOARD_PHONES = [...PHONES, MORE_PHONES.find((d) => d.name === 'phone-750x319')!];
const TABLETS = ['tablet-768x1024', 'tablet-1024x768', 'tablet-1180x820'].map(byName);
/** The lobby's shape there (src/screens/lobby/layout.ts). */
const layoutOn = (d: Device) => (d.width <= 820 || d.height <= 500 ? 'narrow' : d.width > 1080 ? 'wide' : 'medium');

describe.skipIf(!suiteEnabled(PROJECT, 'production'))(`mobile online (E12, ${PROJECT})`, () => {
  const url = inject('e2eBaseURL');
  const ns = new Namespace(PROJECT);
  const uids = new Set<string>();
  let browser: Browser;

  beforeAll(async () => {
    await ns.prepare('production');
    browser = await launchChrome();
  });
  beforeEach(async () => {
    await ns.rest('', 'DELETE');
    await ns.rest('', 'PATCH', JSON.stringify({
      ...tool('seed.json'), config: {
        ...CONFIG, cups: { [LAST_CUP.k]: LAST_CUP.times, [NEXT_CUP.k]: NEXT_CUP.times },
        // The lobby's banner stands over its cards while there is news.
        news: { n0: { t: 'The cup begins at noon', b: 'Three hours, every ranked game counts.', go: 'cup', from: 0, end: NEXT_CUP.times.from } },
      },
    }));
    await ns.rest('', 'PATCH', JSON.stringify(cupTable(LAST_CUP.k, LAST_CUP.times.from)));
    // Two names on the leaderboard, a short one and a long one: links that a finger has to hit.
    await ns.rest(leaderboardPath(CONFIG.season.k), 'PUT', JSON.stringify({ ann1: { r: 1700, n: 'Ann' }, bob1: { r: 1683, n: 'Bob_the_long_nam' } }));
  });
  afterAll(async () => {
    await browser?.close();
    await ns.restore();
    await deleteUsers(uids);
  });

  const look = async (page: Page, screen: string, device: Device, extra: Exception[] = [], opts?: { overflowOnly?: boolean }) => {
    await lookAt(page, screen, device, [...OTHERS, ...extra], opts);
    if (!COVERED.test(screen)) expect(await rulesWays(page), `${screen} on ${device.name}: one way to the rules`).toHaveLength(1);
    if (screen in MAIN && isPhone(device) && !TOO_LOW.includes(`${screen} on ${device.name}`)) {
      expect(await outOfSight(page, MAIN[screen]), `${screen} on ${device.name}: out of sight`).toEqual([]);
    }
  };
  const openBook = async (page: Page) => {
    await page.tap('#btn-rulebook');
    await page.waitForSelector('#rulebook #rules-panel:not([hidden])');
  };
  const bookIsClosed = (page: Page) => page.waitForSelector('#rulebook', { state: 'detached' });
  const visible = (page: Page, selector: string) => page.locator(selector).first().isVisible();
  const go = async (page: Page, hash: string, ready: string) => {
    await page.goto(`${url}${hash}`);
    await page.waitForSelector(ready, { state: 'attached', timeout: 30_000 });
  };
  /**
   * A part of the lobby on screen, with a finger where it takes one. Friends are in the lobby's People on
   * a narrow screen; on a wider one, in the list of the chat dock.
   */
  async function part(player: Player, which: 'play' | 'players' | 'chat' | 'friends'): Promise<void> {
    await openLobbyPart(player.page, which, (selector) => player.page.tap(selector));
    if (which === 'friends' && !(await visible(player.page, '#lobby-section-friends'))) {
      await openDock(player.page, (selector) => player.page.tap(selector));
      return;
    }
    expect(await visible(player.page, `#lobby-section-${which}`), `${which} on ${player.name}'s screen`).toBe(true);
  }
  /** One player at several sizes of the same kind of device (phones, or tablets), a look at each. */
  async function looks(player: Player, screen: string, devices: readonly Device[], prepare?: () => Promise<void>): Promise<void> {
    for (const device of devices) {
      await player.page.setViewportSize({ width: device.width, height: device.height });
      await prepare?.();
      await look(player.page, screen, device);
    }
  }
  /** On a phone's board: none of the match's own items lies on a card, on a button or on another of them, and a finger reaches them all. */
  const inPlace = (player: Player) => async () => {
    await sleep(300);
    expect(await misplaced(player.page)).toEqual([]);
  };
  async function closeAll(players: Player[], run: (...p: Player[]) => Promise<void>, rules: AllowRule[] = []): Promise<void> {
    try {
      await run(...players);
      assertNoUnexpectedConsole(players.flatMap((p) => p.captures), [...KNOWN_PREEXISTING, ...rules]);
    } finally {
      for (const p of players) await p.ctx.close();
    }
  }

  it('the lobby as a guest on six devices and in low windows: every part of it, and the screens it opens', async () => {
    for (const device of [...DEVICES, ...LOW_PHONES]) {
      const player = await devicePlayer(browser, device, `guest-${device.name}`, uids);
      await closeAll([player], async () => {
        const { page } = player;
        // Play Online's window, and the rulebook over it: Escape closes the book, and the window stays.
        await go(page, '#/signin', '#signin-window #account-email');
        await look(page, 'signin', device);
        await openBook(page);
        await page.keyboard.press('Escape');
        await bookIsClosed(page);
        expect(await visible(page, '#signin-window #account-email'), 'the window under the book').toBe(true);
        // Its other forms: the longest one, and one with a single field, which holds an address.
        await page.tap('#btn-account-create');
        await look(page, 'signin-create', device);
        await page.tap('#btn-account-sign-in');
        await page.tap('#btn-account-forgot');
        await page.fill('#account-email', 'willow.tree@example.com');
        await look(page, 'signin-forgot', device);
        expect(await page.$eval('#account-email', (field) => field.scrollWidth - field.clientWidth), `the address in its field on ${device.name}`).toBeLessThanOrEqual(0);
        await openLobby(player, url);
        const layout = layoutOn(device);
        expect(await page.evaluate(() => document.getElementById('lobby-screen')?.dataset.layout), device.name).toBe(layout);
        expect(await visible(page, '#lobby-tab-people'), 'the People tab').toBe(layout === 'narrow');
        // A phone's tabs: at the foot of the screen upright, in the bar at its top on its side.
        const tabs = (await page.locator('.lobby-tabs').boundingBox())!;
        if (device.width < 600) expect(tabs.y + tabs.height, 'the tabs at the foot of the screen').toBeGreaterThan(device.height - 2);
        else if (device.height <= 500) expect(tabs.y, 'the tabs in the bar').toBeLessThan(10);
        // Play comes first: the ways to play, the player's rating and account; the leaderboard and the profile in the bar.
        for (const id of ['#btn-lobby-play', '#lobby-ranked-card', '#btn-lobby-account', '#btn-lobby-board', '#btn-lobby-me']) {
          expect(await visible(page, id), `${id} on Play`).toBe(true);
        }
        await look(page, 'lobby-play', device);
        for (const which of ['players', 'chat', 'friends'] as const) {
          await part(player, which);
          expect(await visible(page, '#btn-lobby-play'), `Play Online beside ${which}`).toBe(layout !== 'narrow');
          await look(page, `lobby-${which}`, device);
        }
        await part(player, 'play');
        await page.tap('#btn-lobby-me');
        await page.waitForSelector('#lobby-section-profile #profile-card[data-view="guest"]');
        await look(page, 'lobby-profile', device);
        await page.tap('#btn-pf-picture');
        await page.waitForSelector('#pf-picker');
        await look(page, 'lobby-profile-picker', device);
        await page.tap('#lobby-tab-achievements');
        await page.waitForSelector('#lobby-section-achievements .ach-badge');
        await look(page, 'lobby-achievements', device);
        await page.tap('#lobby-tab-skins');
        await page.waitForSelector('#lobby-section-skins .skins-choice');
        await look(page, 'lobby-skins', device);
        await page.tap('#lobby-tab-cup');
        await page.waitForSelector('#lobby-section-cup #cup-table tbody tr');
        await look(page, 'lobby-cup', device);
        await go(page, '#/profile', '#profile-screen #profile-card[data-view="guest"]');
        await look(page, 'profile', device);
        await go(page, '#/lobby', '#btn-lobby-board');
        await until('connected', () => text(page, '#lobby-connection'), (t) => t === 'Connected', 30_000);
        await page.tap('#btn-lobby-board');
        await page.waitForSelector('#leaderboard-screen .lb-row');
        await look(page, 'leaderboard', device);
        await go(page, '#/account', '#account-screen #account-email');
        await look(page, 'account', device);
        await go(page, '#/friends', '#friends-screen');
        await look(page, 'friends', device);
        // The match screen's panel (connecting, or why a match can't be opened: the same panel),
        // here for a match that doesn't exist.
        await go(page, '#/match/AAAAAAAAAAAAAAAAAAAA', '#match-title');
        await until('the panel', () => text(page, '#match-message'), (t) => t !== '' && !t.startsWith('Connecting'), 30_000);
        await look(page, 'match-panel', device);
        await go(page, '#/admin', '#admin-screen');
        await sleep(500);
        await look(page, 'admin', device, [], { overflowOnly: true });
      }, [NOT_A_PLAYER]);
    }
  });

  it('an account on a phone and on a tablet: signing up for the cup, the lobby\'s chat and friends, a request, a private thread', async () => {
    const wren = await devicePlayer(browser, byName('phone-390x844'), 'wren', uids);
    const juno = await devicePlayer(browser, byName('tablet-768x1024'), 'juno', uids);
    await closeAll([wren, juno], async () => {
      await openLobby(wren, url);
      await openLobby(juno, url);
      await becomeAccount(wren, 'Wren');
      await becomeAccount(juno, 'Juno');
      await wren.page.tap('#lobby-tab-cup');
      await looks(wren, 'lobby-cup-account', PAGE_PHONES);
      await wren.page.tap('#btn-cup-sign-up');
      await until('signed up', () => text(wren.page, '#cup-is-in'), (t) => t === "You're in");
      await looks(wren, 'lobby-cup-in', PAGE_PHONES); // the way back is small, but not for a finger
      await looks(wren, 'lobby-play-in', PAGE_PHONES, () => part(wren, 'play'));
      await looks(wren, 'lobby-chat-account', PAGE_PHONES, () => part(wren, 'chat'));
      await looks(juno, 'lobby-chat-account', TABLETS, () => part(juno, 'chat'));

      await wren.page.setViewportSize({ width: 390, height: 844 });
      await part(wren, 'friends');
      await wren.page.fill('#lobby-friends-add-input', 'juno');
      await wren.page.press('#lobby-friends-add-input', 'Enter');
      await until('the request sent', () => text(wren.page, '#lobby-friends-add-note'), (t) => t === 'Friend request sent to Juno');
      await juno.page.setViewportSize({ width: 768, height: 1024 });
      await part(juno, 'friends');
      await juno.page.waitForSelector('#lobby-friends-requests [data-action="accept"]');
      await looks(juno, 'lobby-friends-request', TABLETS, () => part(juno, 'friends'));
      await juno.page.setViewportSize({ width: 768, height: 1024 });
      await part(juno, 'friends');
      await press(juno.page, '#lobby-friends-requests [data-action="accept"]');
      await until('friends', () => text(wren.page, '#lobby-friends-list .friends-name'), (t) => t === 'Juno');
      await looks(wren, 'lobby-friends-account', PAGE_PHONES);

      await wren.page.setViewportSize({ width: 390, height: 844 });
      await press(wren.page, `#lobby-friends-list [data-uid="${juno.uid}"] .friends-open`);
      await until('the thread', () => visible(wren.page, '#dm-input'), Boolean);
      await wren.page.fill('#dm-input', 'hello from a phone');
      await wren.page.press('#dm-input', 'Enter');
      await until('the line', () => wren.page.$$eval('#dm-log .chatlog-text', (n) => n.map((x) => x.textContent)), (l) => l.includes('hello from a phone'));
      await looks(wren, 'dm-thread', PAGE_PHONES);
      await go(juno.page, '#/friends', '#friends-screen');
      await looks(juno, 'friends-account', TABLETS);

      // An answer while the phone shows Play: its People tab has a mark, upright and on its side, until it has been read.
      const marked = () => wren.page.$$eval('#lobby-tab-people, #lobby-tab-friends', (tabs) =>
        tabs.filter((tab) => tab.getClientRects().length > 0 && getComputedStyle(tab, '::after').content !== 'none').map((tab) => tab.id));
      await wren.page.tap('#btn-dm-back');
      for (const which of ['chat', 'play'] as const) await part(wren, which); // People opens on the chat again
      expect(await marked()).toEqual([]);
      await press(juno.page, `#friends-list [data-uid="${wren.uid}"] .friends-open`);
      await juno.page.fill('#dm-input', 'hello from a tablet');
      await juno.page.press('#dm-input', 'Enter');
      await until('the mark', marked, (tabs) => tabs.includes('lobby-tab-people'));
      await looks(wren, 'lobby-play-unread', PAGE_PHONES);
      await wren.page.tap('#lobby-tab-people');
      expect(await marked()).toEqual(['lobby-tab-friends']);
      await part(wren, 'friends');
      await press(wren.page, `#lobby-friends-list [data-uid="${juno.uid}"] .friends-open`);
      await until('read', marked, (tabs) => tabs.length === 0);
      // The friends' page: how many are online has a row of its own, and the rulebook's button stays in the first.
      await go(wren.page, '#/friends', '#friends-list .friends-row');
      await until('who is online', () => visible(wren.page, '.friends-screen-summary'), Boolean);
      await looks(wren, 'friends-account', PAGE_PHONES, async () => {
        const [title, book] = [await wren.page.locator('.friends-screen-title').boundingBox(), await wren.page.locator('#btn-rulebook').boundingBox()];
        expect([title!.y > book!.y, title!.y < book!.y + book!.height], 'the title and the rulebook in one row').toEqual([true, true]);
      });
    });
  });

  it('Back closes the rulebook and not the lobby under it: a search goes on, and a match that begins comes in the book\'s place', async () => {
    const ann = await devicePlayer(browser, byName('phone-390x844'), 'ann', uids);
    const bo = await devicePlayer(browser, byName('phone-390x844'), 'bo', uids);
    await closeAll([ann, bo], async () => {
      const { page } = ann;
      await openLobby(bo, url);
      await openLobby(ann, url);
      // Loaded anew with the book open: no step of the history is left that does nothing.
      await openBook(page);
      await page.reload();
      await until('connected', () => text(page, '#lobby-connection'), (t) => t === 'Connected', 30_000);
      expect(await page.evaluate(() => history.state)).toBeNull();

      await page.tap('#btn-lobby-play');
      await until('searching', () => lobbyPhase(page), (p) => p === 'searching');
      await openBook(page);
      await page.goBack();
      await bookIsClosed(page);
      expect([await page.evaluate(() => location.hash), await lobbyPhase(page)]).toEqual(['#/lobby', 'searching']);

      await openBook(page);
      const steps = await page.evaluate(() => history.length);
      await press(bo.page, '#btn-lobby-play');
      await until('ann at the picker', () => matchView(page), (m) => m.session === 'picking', 30_000);
      await bookIsClosed(page);
      expect(await page.evaluate(() => history.length), 'no step more than with the book').toBe(steps);
    });
  });

  it('a match between a phone and a tablet: connecting, the picker and its chat, the board, its items, the result', async () => {
    const ann = await devicePlayer(browser, byName('phone-390x844'), 'ann', uids, [NO_AUTOPASS]);
    const bo = await devicePlayer(browser, byName('tablet-768x1024'), 'bo', uids, [NO_AUTOPASS]);
    await closeAll([ann, bo], async () => {
      const mid = await meetInLobby(ann, bo, url);
      expect(mid).toMatch(/^[-0-9A-Za-z_]{20}$/);
      for (const p of [ann, bo]) await until(`${p.name} at the picker`, () => matchView(p.page), (m) => m.session === 'picking', 30_000);
      await ann.page.waitForSelector('.ancient-select-card');
      await looks(ann, 'match-picker', PAGE_PHONES);
      await looks(bo, 'match-picker', TABLETS);
      // The match chat on the picker, from the phone.
      await ann.page.setViewportSize({ width: 390, height: 844 });
      await ann.page.tap('#btn-match-chat');
      await ann.page.waitForSelector('#match-chat-panel:not([hidden])');
      await looks(ann, 'match-picker-chat', PHONES);
      await ann.page.tap('#btn-match-chat');

      await ann.page.setViewportSize({ width: 390, height: 844 });
      await pickAncients(ann, bo, ['nest_of_swarm', 'misty_isle']);
      await until('both playing', views(ann.page, bo.page), ([p, q]) => p.session === 'playing' && q.session === 'playing', 30_000);
      // The phone held upright: the hint first, a line under the bar, then its OK.
      await ann.page.waitForSelector('.rotate-hint');
      expect(await visible(ann.page, '.rotate-hint')).toBe(true);
      await look(ann.page, 'match-board-hint', byName('phone-390x844'));
      expect(await misplaced(ann.page), 'with the hint').toEqual([]);
      await ann.page.tap('#btn-rotate-anyway');
      await looks(ann, 'match-board', BOARD_PHONES, inPlace(ann));
      await looks(bo, 'match-board', TABLETS);
      await ann.page.setViewportSize({ width: 390, height: 844 });
      await ann.page.tap('#btn-match-chat');
      await ann.page.waitForSelector('#match-chat-panel:not([hidden])');
      await looks(ann, 'match-board-chat', BOARD_PHONES);
      await ann.page.setViewportSize({ width: 390, height: 844 });
      await ann.page.tap('#btn-match-chat');

      // The words about the player's time where they stand, the longest of them.
      await stageTimeNotice(ann.page, new URL(url).pathname, 'Your time is up: the game passes for you until you get more time or the turn ends.');
      await looks(ann, 'match-board-time', BOARD_PHONES, inPlace(ann));
      await ann.page.evaluate(() => document.getElementById('staged-time-notice')?.remove());

      // The phone's network goes: its board says so; the tablet reads that the opponent is away.
      await ann.page.setViewportSize({ width: 390, height: 844 });
      await ann.ctx.context.setOffline(true);
      await until('the board covered', () => visible(ann.page, '#match-offline'), Boolean, 15_000);
      await looks(ann, 'match-offline', BOARD_PHONES);
      await until('the opponent away', () => visible(bo.page, '#match-opponent-away'), Boolean, 30_000);
      await looks(bo, 'match-opponent-away', BOARD_PHONES, inPlace(bo));
      await looks(bo, 'match-opponent-away', TABLETS);
      await ann.ctx.context.setOffline(false);
      await until('back online', () => visible(ann.page, '#match-offline'), (shown) => !shown, 30_000);
      await until('the opponent back', () => visible(bo.page, '#match-opponent-away'), (shown) => !shown, 30_000);

      // The tablet concedes, through the in-app question; both read the result.
      await bo.page.setViewportSize({ width: 768, height: 1024 });
      await bo.page.tap('#btn-settings');
      await bo.page.tap('#btn-settings-concede');
      await bo.page.waitForSelector('#game-question');
      await look(bo.page, 'match-concede-question', byName('tablet-768x1024'));
      await bo.page.tap('#btn-question-confirm');
      await ann.page.waitForSelector('#win-overlay', { timeout: 30_000 });
      await until('the result', () => visible(ann.page, '#match-result'), Boolean, 30_000);
      await looks(ann, 'match-result', PAGE_PHONES);
      await bo.page.waitForSelector('#win-overlay', { timeout: 30_000 });
      await looks(bo, 'match-result', TABLETS);
    }, NO_NETWORK);
  });
});
