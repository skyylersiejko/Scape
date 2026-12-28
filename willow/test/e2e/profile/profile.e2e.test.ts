import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { GUEST_PICTURE_STORAGE_KEY } from '../../../src/net/auth.ts';
import { achievementsPath, cupRowPath, historyPath, isPicture, leaderboardPath, presencePath, profilePath, ratingPath, shopPath, walletPath, winDaysPath } from '../../../src/net/contract.ts';
import { deleteUsers, verifyByMail } from '../../net/account-emulator.ts';
import { resultsDir, saveFailureArtifacts } from '../lib/artifacts.ts';
import { launchChrome, newE2EContext } from '../lib/browser.ts';
import type { AllowRule } from '../lib/console.ts';
import { DAY, HOUR, cupFrom, cupTable } from '../lib/cups.ts';
import { Namespace, assertConsole, hash, openLobby, pageModule, press, projectFromEnv, sleep, suiteEnabled, text, until, type Player } from '../mp/harness.ts';

/**
 * Scenario E9 of the plan (§7.4) in a real browser, on the production rules and /config: the SP
 * pill and the profiles after ranked games, the own and another player's. The ranked games are rows
 * the test's owner connection writes, as an applied game leaves them (ratings, history, wallet, lb).
 *
 * 1. A guest: no pill. The name in the lobby's bar opens the lobby's Profile tab, which shows the way
 *    to an account, and lets the guest choose a picture: a being and the color of its frame. The
 *    others who are online get it, and it goes into the account that the guest makes in the app.
 *    The Achievements tab: all of them, with the one win against Willow that this browser knows of,
 *    and again the way to an account. The Skins tab: a card back with the bug, which that win has
 *    opened. The win goes into the account, and after it the card back.
 *    The Cup tab, from the clock on the banner: the next Saturday Cup, its file for the calendar, the
 *    last one's table, and its winner with the crown.
 *    Then the pill: its SP, the first-win bonus, and how it follows a new wallet row at once. The
 *    tab again: the numbers, "ranked games only", the SP, the last 20 games by the server's time (a
 *    chosen match id pins nothing); another picture; opened again within the minute it reads
 *    nothing. What the ranked games have unlocked: the rows in the database, the three best on the
 *    card, the Achievements tab and its filter, the next one on the Play tab. A color for the card
 *    back, bought with all the SP there are. A cup that is on, with the player in its table and the
 *    badge that the points have earned. An opponent's name in a game row opens that player's
 *    profile, a page; a name on the leaderboard does too, and going back to a profile within the
 *    minute reads nothing. A player that doesn't exist; no connection, then back.
 *
 * It measures what each view reads and what the listeners on the SP cost (the payload of the
 * database's frames), writes bytes.json, and takes screenshots into test-results/profile/, at
 * 1280x800 and 390x844 and for the lobby's tabs at five more sizes, each after a check that nothing
 * sticks out sideways, that buttons and links are at least 36 px high (44 on a touch screen: the
 * mobile suite) and that no text is under 12 px.
 *
 * It clears the database namespace of its project, demo-scape-profile-e2e unless
 * E2E_PROFILE_PROJECT names another one, and deletes the Auth users it made, by uid. From willow/:
 *   VITE_FB_PROJECT_ID=demo-scape-profile-e2e VITE_FB_LIMITS= E2E_VITE_MODE=emulator E2E_PORT=5720 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/profile
 */

const PROJECT = projectFromEnv('E2E_PROFILE_PROJECT', 'demo-scape-profile-e2e');
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../../tools/config/${file}`, import.meta.url), 'utf8'));
const CONFIG = tool('config.prod.json');
const SEASON: string = CONFIG.season.k;
const PASSWORD = 'not-a-real-password';
const run = `${Date.now() % 100_000_000}`;
const MID = (i: number) => `-Nmatch${String(i).padStart(13, '0')}`;
/** A match id that sorts after every push id, and one that sorts before them all. */
const LAST_KEY = 'z'.repeat(20);
const FIRST_KEY = '-'.repeat(20);
/** Every window the own card is looked at in: a wide one, the smallest of the app, a phone on its side, small phones. */
const ALL_SIZES: ReadonlyArray<readonly [number, number]> = [[1440, 900], [1280, 800], [960, 600], [844, 390], [390, 844], [360, 740], [320, 568]];
/** The rows a profile is made of. */
const PROFILE_ROWS = /^\/?(profiles|ratings|history|presence|wallet|shop|ach)\//;
/** Those that the player's SP are worked out from. */
const SP_ROWS = /^\/?(wallet|shop)\//;
const CUP_ROWS = /^\/?cup\//;
const CUP_TABLE = /^\/?cup\/[\d-]+\/s$/;
/** The last cup, six days ago, and the next one, in a day and 23 hours. */
const LAST_CUP = cupFrom(Date.now() - 6 * DAY);
const NEXT_CUP = cupFrom(Date.now() + DAY + 23 * HOUR);

/** What Chrome reports while the test has cut the network, and while the SDK finds its way back. */
const NO_NETWORK: AllowRule[] = [
  { id: 'no-network', why: 'the test takes the network away; the browser reports the connections that fail meanwhile', text: /ERR_INTERNET_DISCONNECTED/ },
  {
    id: 'long-poll-frame',
    why: 'without a WebSocket the SDK tries long polling; its frame asks for an unload handler, which Chrome refuses',
    kind: 'console',
    type: 'error',
    text: /^Permissions policy violation: unload is not allowed in this document\.$/,
    url: /\/\.lp\?/,
  },
  { id: 'long-poll-ended', why: 'the SDK ends the long poll it tried once the WebSocket is back', kind: 'requestfailed', text: /^net::ERR_ABORTED$/, url: /\/\.lp\?/ },
];

interface Frame { readonly out: boolean; readonly text: string }
/** One get the page sent, and the bytes of the request and of its answer. */
interface Read { readonly path: string; readonly out: number; in: number }

describe.skipIf(!suiteEnabled(PROJECT, 'production'))(`profiles and the SP pill in the browser (${PROJECT})`, () => {
  const url = inject('e2eBaseURL');
  const ns = new Namespace(PROJECT);
  const uids = new Set<string>();
  const bytes: Record<string, unknown> = {};
  let browser: Browser;
  let made = 0;

  beforeAll(async () => {
    await ns.prepare('production');
    browser = await launchChrome();
  });
  beforeEach(async () => {
    await ns.rest('', 'DELETE');
    await ns.rest('', 'PATCH', JSON.stringify({
      ...tool('seed.json'), config: { ...CONFIG, cups: { [LAST_CUP.k]: LAST_CUP.times, [NEXT_CUP.k]: NEXT_CUP.times } },
    }));
    await ns.rest('', 'PATCH', JSON.stringify(cupTable(LAST_CUP.k, LAST_CUP.times.from)));
  });
  afterAll(async () => {
    await browser?.close();
    await ns.restore();
    await deleteUsers(uids);
    if (Object.keys(bytes).length > 0) writeFileSync(join(resultsDir('profile'), 'bytes.json'), `${JSON.stringify(bytes, null, 2)}\n`);
  });

  /** One player in its own context; failure artefacts when `play` throws; the context always closed. */
  async function withViewer(name: string, play: (viewer: Player, frames: Frame[]) => Promise<void>): Promise<void> {
    const ctx = await newE2EContext(browser, { determinism: { seed: `profile-${name}` }, clock: false, viewport: { width: 1280, height: 800 } });
    const opened = await ctx.newPage(name);
    const viewer: Player = { name, ctx, page: opened.page, console: opened.console, captures: [opened.console], uid: '', guest: '' };
    const frames: Frame[] = [];
    viewer.page.on('websocket', (ws) => {
      if (!ws.url().includes('/.ws')) return; // the database's, not Vite's
      ws.on('framesent', ({ payload }) => void frames.push({ out: true, text: String(payload) }));
      ws.on('framereceived', ({ payload }) => void frames.push({ out: false, text: String(payload) }));
    });
    ctx.context.on('response', (res) => {
      if (res.url().includes('accounts:signUp')) void res.json().then(({ localId }: { localId: string }) => uids.add(localId), () => {});
    });
    try {
      await play(viewer, frames);
    } catch (error) {
      await saveFailureArtifacts(viewer.page.isClosed() ? null : viewer.page, `profile-${name}`, { console: viewer.captures, error });
      throw error;
    } finally {
      await ctx.close();
    }
  }

  /** A frame's message, or null for the parts of an answer that came in several frames. */
  const message = (frame: Frame): { d?: { r?: number; a?: string; b?: { p?: string } } } | null => {
    try {
      return JSON.parse(frame.text);
    } catch {
      return null;
    }
  };

  /**
   * The gets sent from frame `from` on whose path matches, with the bytes of each request and of its
   * answer. An answer longer than one frame comes as a frame with the number of frames, then those.
   */
  function reads(frames: readonly Frame[], from: number, path: RegExp): Read[] {
    const asked = new Map<number, Read>();
    const found: Read[] = [];
    const answer = (text: string, size: number) => {
      const read = asked.get(message({ out: false, text })?.d?.r ?? -1);
      if (read) read.in += size;
    };
    let parts: { left: number; text: string; size: number } | null = null;
    for (const frame of frames.slice(from)) {
      const size = Buffer.byteLength(frame.text);
      if (frame.out) {
        const d = message(frame)?.d;
        if (d?.a === 'g' && path.test(d.b?.p ?? '')) {
          const read: Read = { path: d.b!.p!, out: size, in: 0 };
          asked.set(d.r!, read);
          found.push(read);
        }
      } else if (parts) {
        parts.text += frame.text;
        parts.size += size;
        if (--parts.left === 0) {
          answer(parts.text, parts.size);
          parts = null;
        }
      } else if (/^\d+$/.test(frame.text)) {
        parts = { left: Number(frame.text), text: '', size };
      } else {
        answer(frame.text, size);
      }
    }
    return found;
  }
  const total = (found: readonly Read[]) => found.reduce((sum, read) => sum + read.out + read.in, 0);

  /** The listens sent from frame `from` on whose path matches, and every byte about them both ways. */
  function listens(frames: readonly Frame[], from: number, path: RegExp): { paths: string[]; out: number; in: number } {
    const asked = new Set<number>();
    const seen = { paths: [] as string[], out: 0, in: 0 };
    for (const frame of frames.slice(from)) {
      const d = message(frame)?.d;
      const size = Buffer.byteLength(frame.text);
      if (frame.out && d?.a === 'q' && path.test(d.b?.p ?? '')) {
        seen.paths.push(d.b!.p!);
        seen.out += size;
        asked.add(d.r!);
      } else if (!frame.out && ((d?.a === 'd' || d?.a === 'm') ? path.test(d.b?.p ?? '') : asked.has(d?.r ?? -1))) {
        seen.in += size;
      }
    }
    return seen;
  }

  /** Screenshots, at 1280x800 and at 390x844 or at `sizes`, each after a check of the layout of `root`. */
  async function shots(page: Page, name: string, root: string, { scrollTo, sizes = [[1280, 800], [390, 844]] }: {
    scrollTo?: string; sizes?: ReadonlyArray<readonly [number, number]>;
  } = {}): Promise<void> {
    const before = page.viewportSize()!;
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await sleep(400);
      if (scrollTo) await page.locator(scrollTo).scrollIntoViewIfNeeded();
      expect(await layout(page, root), `${name} at ${width}x${height}`).toEqual({ sticksOut: [], small: [], tiny: [] });
      await page.screenshot({ path: join(resultsDir('profile'), `${name}-${width}x${height}.png`), animations: 'disabled' });
    }
    await page.setViewportSize(before);
  }
  /** In `root`: what sticks out of the window sideways, buttons and links under 36 px high, text under 12 px. */
  const layout = (page: Page, root: string) => page.evaluate((selector) => {
    const all = [...document.querySelector(selector)!.querySelectorAll<HTMLElement>('*')].filter((node) => node.getClientRects().length > 0);
    const label = (node: HTMLElement) => node.id || `${node.tagName.toLowerCase()}.${node.className}`;
    return {
      sticksOut: [document.scrollingElement!.scrollWidth > innerWidth ? 'the page' : '', ...all.filter((node) => {
        const box = node.getBoundingClientRect();
        return box.width > 0 && (box.left < -0.5 || box.right > innerWidth + 0.5);
      }).map(label)].filter(Boolean),
      small: all.filter((node) => (node.tagName === 'BUTTON' || node.tagName === 'A') && node.getBoundingClientRect().height < 35.5).map(label),
      tiny: all.filter((node) => [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent!.trim() !== '')
        && parseFloat(getComputedStyle(node).fontSize) < 12).map(label),
    };
  }, root);

  /** Makes the guest an account, the way a player does, from the page that `open` leads to; ends in the lobby. */
  async function becomeAccount(player: Player, username: string, open: string): Promise<void> {
    const { page } = player;
    made += 1;
    const email = `profile-sp-${run}${made}@test.invalid`; // can't exist (RFC 2606)
    const view = (wanted: string) => until(`the account page: ${wanted}`,
      () => page.evaluate(() => document.getElementById('account-screen')?.dataset.view ?? ''), (now) => now === wanted, 30_000);
    await press(page, open);
    await view('create');
    for (const [id, value] of Object.entries({ username, email, password: PASSWORD })) await page.fill(`#account-${id}`, value);
    await press(page, '#btn-account-create-go');
    await view('verify');
    await verifyByMail(email);
    await press(page, '#btn-account-verified');
    await view('ready');
    await press(page, '#btn-account-back');
    await until(`in the lobby as ${username}`, () => text(page, '#lobby-you'), (now) => now === `You are ${username}`);
    player.guest = username;
  }

  const view = (page: Page) => page.evaluate(() => document.getElementById('profile-card')?.dataset.view ?? '');
  const shownView = (page: Page, uid: string) =>
    until(`the profile of ${uid}`, () => page.evaluate(() => {
      const card = document.getElementById('profile-card');
      return card ? `${card.dataset.uid} ${card.dataset.view}` : '';
    }), (now) => now === `${uid} shown`, 30_000);
  /** The picture on the card, and the one in the lobby's bar. */
  const pictures = (page: Page) => page.evaluate(() => ['#profile-card .pf-face', '#btn-lobby-me']
    .map((place) => document.querySelector<HTMLElement>(`${place} .picture`)?.dataset.picture ?? ''));
  /** Each game as "result | opponent | how | change | rating | when". */
  const games = (page: Page) => page.$$eval('#pf-games tbody tr', (rows) => rows.map((row) =>
    ['.pf-result', '.pf-opponent', '.pf-why', '.pf-change', '.pf-after', 'time'].map((selector) => row.querySelector(selector)?.textContent ?? '').join(' | ')));
  /** The card back in `place`, as its code; '' is the game's own. */
  const cardBack = (page: Page, place: string) => page.locator(`${place} .skin`).first().getAttribute('data-skin');
  const choose = async (page: Page, ...names: string[]) => { for (const name of names) await press(page, `.skins-choice[title="${name}"]`); };
  /** Each place of the cup's table as "place name won points". */
  const places = (page: Page) => page.$$eval('#cup-table tbody tr', (rows) => rows.map((row) => [...row.children].map((cell) => cell.textContent).join(' ')));
  /** The names on screen that wear the champion's crown. */
  const crowned = (page: Page) => page.$$eval('[data-name-of]', (names) => names.flatMap((name) =>
    name.getClientRects().length > 0 && getComputedStyle(name, '::before').backgroundImage.startsWith('url(') ? [name.textContent] : []));
  /** The achievements on the card. */
  const best = (page: Page) => page.locator('#pf-best .ach-best li').allTextContents();
  /** Each box of numbers as "its name: the number / the smaller one". */
  const stats = (page: Page) => page.$$eval('#pf-ranked .pf-stat', (boxes) => boxes.map((box) =>
    `${box.querySelector('dt')?.textContent}: ${[...box.querySelectorAll('dd')].map((dd) => dd.textContent).join(' / ')}`));

  it('E9: the SP pill after ranked games, the own profile, an opponent from a game row and players from the leaderboard', () =>
    withViewer('e9', async (me, frames) => {
      const { page } = me;
      await openLobby(me, url);

      // A guest: no pill. The name in the bar opens the Profile tab, and that is the way to an account.
      for (const part of ['#lobby-sp-pill', '#lobby-first-win']) expect(await page.locator(part).isHidden(), part).toBe(true);
      await press(page, '#btn-lobby-me');
      await until('the guest\'s profile', () => view(page), (now) => now === 'guest', 30_000);
      expect([await hash(page), await page.locator('#lobby-tab-profile').getAttribute('aria-selected')]).toEqual(['#/lobby', 'true']);
      expect([await text(page, '#pf-name'), await text(page, '#pf-nudge-text'), await text(page, '#btn-profile-account')]).toEqual([
        me.guest, "You're playing as a guest. Create an account to keep a rating, a title and your match history.", 'Create account or sign in',
      ]);

      // Everybody has a picture from the start. The guest takes another one, and the others online get it.
      const [first, inBar] = await pictures(page);
      expect([isPicture(first), inBar]).toEqual([true, first]);
      const ownRow = () => ns.rest<{ i?: string }>(presencePath(me.uid));
      expect((await ownRow()).i, 'a picture nobody chose is not stored').toBeUndefined();
      await press(page, '#btn-pf-picture');
      // Another face first: one guest in 42 has e5 from the start, and to choose what one has changes nothing.
      for (const choice of ['face-id="d"', 'face-id="e"', 'frame-id="5"']) await press(page, `#pf-picker [data-${choice}]`);
      await until('the chosen picture', () => pictures(page), ([card, bar]) => card === 'e5' && bar === 'e5');
      await until('the picture for the others', ownRow, (row) => row.i === 'e5', 15_000);
      await shots(page, 'guest', '#profile-card', { sizes: ALL_SIZES });
      const kept = () => page.evaluate((key) => localStorage.getItem(key), GUEST_PICTURE_STORAGE_KEY);
      expect(await kept()).toBe('e5');

      // A guest's achievements: what this browser knows of, and an account for the ranked ones.
      const badges = () => page.locator('.ach-badge:visible .ach-name').allTextContents();
      await press(page, '#lobby-tab-achievements');
      expect([await text(page, '#ach-sum'), (await badges()).length, await page.locator('#btn-ach-account').isVisible()]).toEqual(['0 of 24 unlocked', 24, true]);
      await pageModule(page, new URL(url).pathname, 'src/net/achievements.ts', 'm.achievementsOfPage().beatWillow()');
      expect(await text(page, '#ach-sum')).toBe('1 of 24 unlocked');
      await shots(page, 'guest-achievements', '#lobby-achievements', { sizes: ALL_SIZES });

      // A card back with the bug, which that win has opened. Nobody else sees it before there is an account.
      await press(page, '#lobby-tab-skins');
      expect([await cardBack(page, '.skins-picture'), await page.locator('.skins .is-locked').count()]).toEqual(['', 20]); // 18 parts, and two ready-made ones that use one
      await choose(page, 'Checks', 'Blue', 'Bug');
      expect([await cardBack(page, '.skins-picture'), await cardBack(page, '.skins-hand'), await text(page, '.skins-hand-note')]).toEqual([
        '241f3', '', 'Opponents see the original until you have an account.',
      ]);
      await choose(page, 'Dots');
      expect([await text(page, '#skins-note'), await cardBack(page, '.skins-picture')]).toEqual(['Complete a ritual to unlock this.', '241f3']);
      await shots(page, 'guest-skins', '#lobby-skins', { sizes: ALL_SIZES });
      await press(page, '#btn-skin-use');
      expect(await text(page, '#skins-note')).toBe('This is your card back now.');

      // The Cup tab, from the banner's clock: when the next one starts, and how the last one ended.
      await press(page, '#btn-banner-cup');
      await until('the last cup\'s table', () => places(page), (rows) => rows.length === 12, 15_000);
      expect([await text(page, '#cup-heading'), await text(page, '#cup-left'), await text(page, '#cup-winner'), await text(page, '#btn-cup-gate')]).toEqual([
        'The Saturday Cup starts in', expect.stringMatching(/^1d 22:\d\d:\d\d$/), 'Last winner: Thistle, 31 points', 'Create an account to sign up for the cup',
      ]);
      expect(await text(page, '#btn-banner-cup')).toContain(await text(page, '#cup-left'));
      expect((await places(page)).slice(0, 2)).toEqual(['1 Thistle 8 31', '2 Moss 8 30']);
      expect([await page.locator('#cup-mine').isVisible(), await crowned(page)]).toEqual([false, ['Thistle', 'Thistle']]); // the last winner, and first in the table
      await shots(page, 'guest-cup', '#lobby-cup', { sizes: ALL_SIZES });
      const [file] = await Promise.all([page.waitForEvent('download'), press(page, '#btn-cup-calendar')]);
      expect([file.suggestedFilename(), await text(page, '#cup-saved')]).toEqual(['saturday-cup.ics', 'Saved as saturday-cup.ics. Open it, and your calendar has the next cup.']);
      await press(page, '#lobby-tab-profile');
      expect([await cardBack(page, '#pf-skin'), await text(page, '#pf-skin .lobby-tile-title')]).toEqual(['241f3', 'Checks and Bug']);

      // The account keeps them all, and the browser forgets the guest's picture.
      await becomeAccount(me, 'Rowan', '#btn-profile-account');
      expect([(await ns.rest<{ i?: string }>(profilePath(me.uid))).i, await kept()]).toEqual(['e5', '']); // '' is none
      await until('the card back in the profile', () => ns.rest<{ s?: string }>(profilePath(me.uid)), (row) => row.s === '241f3', 15_000);
      expect(await page.locator('#lobby-account').isHidden(), 'a complete account needs no box').toBe(true);

      // Ranked games as the apply leaves them. Rowan's 25, newest first: won but every fourth, against
      // Ann and Bob in turn, the rating walking back from 1312; the newest 20 are shown. The newest
      // has the smallest key and the oldest the greatest, the others' keys run against time too.
      const now = Date.now();
      const today = Math.floor(now / DAY);
      const WHY: Record<number, string> = { 0: 'concede', 1: 'abandon', 3: 'afk', 5: 'ruled', 7: 'time' };
      const mine: Record<string, object> = {};
      let rating = 1312;
      for (let k = 0; k < 25; k++) {
        const won = k % 4 !== 3;
        const ann = k % 2 === 0;
        mine[k === 0 ? FIRST_KEY : k === 24 ? LAST_KEY : MID(k)] = {
          o: ann ? 'ann1' : 'bob1', n: ann ? 'Ann' : 'Bob', w: won, d: won ? 16 : -16, r: rating, why: WHY[k] ?? 'game', at: now - (k + 0.5) * HOUR,
        };
        rating -= won ? 16 : -16;
      }
      await ns.rest('', 'PATCH', JSON.stringify({
        [profilePath('ann1')]: { n: 'Ann', k: 'ann', at: now - 40 * DAY, i: 'b3' },
        [profilePath('bob1')]: { n: 'Bob', k: 'bob', at: now - 12 * DAY },
        [profilePath('cat1')]: { n: 'Cat', k: 'cat', at: now - 2 * DAY },
        [ratingPath(me.uid)]: { r: 1312, g: 25, w: 19, l: 6, st: 3, bs: 3, best: 1312, dd: today, dn: 1, at: now - HOUR / 2 },
        [ratingPath('ann1')]: { r: 1480, g: 31, w: 20, l: 11, st: -1, bs: 6, best: 1502, dd: today, dn: 1, at: now - HOUR / 2 },
        [ratingPath('bob1')]: { r: 1450, g: 18, w: 10, l: 8, st: -1, bs: 3, best: 1466, dd: today, dn: 1, at: now - 1.5 * HOUR },
        [historyPath(me.uid)]: mine,
        // The newest two games from the other side.
        [historyPath('ann1')]: { [FIRST_KEY]: { o: me.uid, n: 'Rowan', w: false, d: -16, r: 1480, why: 'concede', at: now - HOUR / 2 } },
        [historyPath('bob1')]: { [MID(1)]: { o: me.uid, n: 'Rowan', w: false, d: -16, r: 1450, why: 'abandon', at: now - 1.5 * HOUR } },
        [achievementsPath('ann1')]: { first: now - 30 * DAY, win1: now - 30 * DAY, win10: now - 9 * DAY, run3: now - 12 * DAY, run5: now - 8 * DAY, settled: now - 20 * DAY, expert: now - 3 * DAY },
        [presencePath('ann1')]: { on: false, at: now - 3 * HOUR, n: 'Ann', st: 'lobby' },
        [walletPath(me.uid)]: { sp: 160, fw: today - 1, m: MID(1) },
        [`${leaderboardPath(SEASON)}/ann1`]: { r: 1480, n: 'Ann' },
        [`${leaderboardPath(SEASON)}/bob1`]: { r: 1450, n: 'Bob' },
        [`${leaderboardPath(SEASON)}/${me.uid}`]: { r: 1312, n: 'Rowan' },
      }));

      // The pill: the account's SP, with one listener on the wallet and one on what was bought; then a ranked win, at once.
      await until('the pill', () => text(page, '#lobby-sp-pill'), (now2) => now2 === '160 SP', 30_000);
      expect([await text(page, '#lobby-sp-bonus'), await page.locator('#lobby-first-win').isVisible()]).toEqual(['First win today: +30 SP', true]);
      expect(listens(frames, 0, SP_ROWS).paths).toEqual([`/${walletPath(me.uid)}`, `/${shopPath(me.uid)}`]);
      bytes['the SP: the listeners and their first answers'] = listens(frames, 0, SP_ROWS);
      await shots(page, 'first-win', '#lobby-first-win');
      const days = () => ns.rest<{ n: number; d: number } | null>(winDaysPath(me.uid));
      expect(await until('the first day with a win', days, (row) => row !== null)).toEqual({ n: 1, d: today - 1 });
      const win = frames.length;
      await ns.rest(walletPath(me.uid), 'PUT', JSON.stringify({ sp: 200, fw: today, m: FIRST_KEY }));
      await until('the pill after a win', () => text(page, '#lobby-sp-pill'), (now2) => now2 === '200 SP');
      expect(await text(page, '#lobby-sp-bonus')).toBe('Bonus collected, back at 12:00 AM tomorrow'); // the browser runs in UTC
      bytes['the SP: a ranked win'] = listens(frames, win, SP_ROWS);
      await shots(page, 'first-win-collected', '#lobby-first-win');

      // The own card: read once with single gets, and nothing to listen to.
      const own = frames.length;
      await press(page, '#btn-lobby-me');
      await shownView(page, me.uid);
      expect([await text(page, '#pf-name'), await text(page, '#pf-title'), await text(page, '#pf-seen')]).toEqual(['Rowan', 'Adept', 'Online now, in the lobby']);
      expect(await text(page, '#pf-since')).toMatch(/^Member since /);
      expect(await stats(page)).toEqual([
        'Rating: 1312 / Best: 1312', 'Won and lost: 19 and 6 / 25 ranked games', 'Win rate: 76%', 'Best streak: 3 wins / Now: 3 wins in a row',
      ]);
      expect(await text(page, '#pf-scope')).toBe('Ranked games only: casual games and games against Willow are not counted.');
      expect([await text(page, '#pf-sp-total'), await text(page, '#pf-sp-bonus'), await text(page, '#pf-sp-about')]).toEqual([
        '200 SP', 'Bonus collected, back at 12:00 AM tomorrow', 'Each ranked game gives 10 SP, and the first ranked win of the day 30 more.',
      ]);
      const rows = await games(page);
      expect(rows).toHaveLength(20);
      expect(rows[0]).toMatch(/^Won \| Ann \| Opponent conceded \| \+16 \| 1312 \| 3\d min ago$/);
      expect(rows.slice(1, 8)).toEqual([
        'Won | Bob | Opponent left the match | +16 | 1296 | 1 h ago',
        'Won | Ann | Played to the end | +16 | 1280 | 2 h ago',
        'Lost | Bob | Stopped playing | −16 | 1264 | 3 h ago',
        'Won | Ann | Played to the end | +16 | 1280 | 4 h ago',
        'Won | Bob | Decided by an admin | +16 | 1264 | 5 h ago',
        'Won | Ann | Played to the end | +16 | 1248 | 6 h ago',
        'Lost | Bob | Ran out of time | −16 | 1232 | 7 h ago',
      ]);
      expect(rows[19]).toBe('Lost | Bob | Played to the end | −16 | 1136 | 19 h ago');
      expect(await page.locator(`#pf-games tr[data-mid="${LAST_KEY}"]`).count()).toBe(0); // the greatest key, the oldest game: not pinned
      expect(await page.locator('#pf-games tbody tr:first-child').getAttribute('data-mid')).toBe(FIRST_KEY);
      expect(listens(frames, own, PROFILE_ROWS).paths).toEqual([]);
      const ownReads = reads(frames, own, PROFILE_ROWS);
      expect(ownReads.map((read) => read.path).filter((path) => path.startsWith('/history'))).toEqual([`/${historyPath(me.uid)}`]);
      bytes['the own profile'] = { reads: ownReads, total: total(ownReads) };
      await shots(page, 'own', '#profile-card', { sizes: ALL_SIZES });
      await shots(page, 'own-games', '#profile-card', { scrollTo: '#pf-history' });

      // What those games have unlocked: in the database, written by this page and once; the three
      // hardest on the card; all of them in their tab; the one that is closest on Play.
      const rowan = ['willow', 'first', 'win1', 'win10', 'run3', 'settled'];
      expect(await until('the second day with a win', days, (row) => row?.n === 2)).toEqual({ n: 2, d: today });
      expect(Object.keys(await ns.rest<object>(achievementsPath(me.uid))).sort()).toEqual([...rowan, 'days'].sort());
      expect(await best(page)).toEqual(['Ten wins', 'On a roll', 'Settled']);
      await press(page, '#btn-pf-achievements');
      expect([await page.locator('#lobby-tab-achievements').getAttribute('aria-selected'), await text(page, '#ach-sum')]).toEqual(['true', '6 of 24 unlocked']);
      expect(await page.locator('.ach-guest').isVisible(), 'an account needs no box').toBe(false);
      const badge = (id: string) => page.locator(`.ach-badge[data-achievement="${id}"] .ach-state`).allTextContents(); // the state, and the part of a card back that it opens
      expect([await badge('win10'), await badge('win50'), await badge('run5'), await badge('roads')]).toEqual([
        [expect.stringMatching(/^Unlocked /)], ['19 of 50'], ['3 of 5', 'Pattern: Zigzag'], ['0 of 5', 'Emblem: Eye'],
      ]);
      await shots(page, 'achievements', '#lobby-achievements', { sizes: ALL_SIZES });
      await press(page, '#btn-ach-unlocked');
      expect(await badges()).toEqual(['First steps', 'First blood', 'Ten wins', 'On a roll', 'Settled', 'Willow bows']);
      await press(page, '#btn-ach-locked');
      expect((await badges()).length).toBe(18);
      await press(page, '#lobby-tab-play');
      expect(await text(page, '#btn-next-achievement')).toBe('Unstoppable: 3 of 5Your next achievement');
      await shots(page, 'next-achievement', '#btn-next-achievement', { scrollTo: '#btn-next-achievement', sizes: ALL_SIZES });
      await press(page, '#btn-next-achievement');
      expect((await badges()).length, 'the tab as it was left').toBe(18);
      await press(page, '#lobby-tab-profile');

      // Another picture for the account: at once on the page, then in the profile and for the others.
      await press(page, '#btn-pf-picture');
      await press(page, '#pf-picker [data-face-id="c"]');
      await until('the account\'s picture', () => pictures(page), ([card, bar]) => card === 'c5' && bar === 'c5');
      await until('the picture in the profile', () => ns.rest<{ i?: string }>(profilePath(me.uid)), (row) => row.i === 'c5');
      await until('the picture for the others', ownRow, (row) => row.i === 'c5', 15_000);
      await shots(page, 'own-picker', '#profile-card', { sizes: ALL_SIZES });
      await press(page, '#btn-pf-picture');
      expect(await page.locator('#pf-picker').isHidden(), 'Done closes the choice').toBe(true);

      // A color for 200 SP, which is all there is: the first press says so, the second one buys it.
      await press(page, '#lobby-tab-skins');
      await choose(page, 'Bone');
      expect(await text(page, '#skins-note')).toBe('This color costs 200 SP. You have 200. Click it again to buy it.');
      await sleep(700); // sooner it would count as a double click
      await choose(page, 'Bone');
      await until('the purchase', () => text(page, '#skins-note'), (now2) => now2 === 'Bone is yours.');
      expect([await ns.rest(shopPath(me.uid)), await text(page, '#lobby-sp-pill'), await cardBack(page, '.skins-picture')]).toEqual([{ bone: 200 }, '0 SP', '2g1f3']);
      await press(page, '#btn-skin-use');
      await until('the card back in the profile', () => ns.rest<{ s?: string }>(profilePath(me.uid)), (row) => row.s === '2g1f3');
      await choose(page, 'Ink');
      expect(await text(page, '#skins-note')).toBe('This color costs 200 SP. You have 0.');
      await shots(page, 'skins', '#lobby-skins', { sizes: ALL_SIZES });
      await press(page, '#lobby-tab-profile');
      expect([await cardBack(page, '#pf-skin'), await text(page, '#pf-sp-total')]).toEqual(['2g1f3', '0 SP']);

      // A cup that is on: the box on Play, the player's points and place, the badge that they have earned.
      const cup = cupFrom(Date.now() - HOUR);
      await ns.rest('', 'PATCH', JSON.stringify(cupTable(cup.k, cup.times.from, { [me.uid]: { n: 'Rowan', p: 8, w: 2, l: 2, g: 25, at: cup.times.from } })));
      await ns.rest(`config/cups/${cup.k}`, 'PUT', JSON.stringify(cup.times));
      await press(page, '#lobby-tab-play');
      await until('the box', () => text(page, '#btn-lobby-cup .lobby-tile-title'), (now2) => now2 === 'The Saturday Cup is on');
      await shots(page, 'cup-on-play', '#lobby-cup-box', { scrollTo: '#lobby-cup-box', sizes: ALL_SIZES });
      const table = frames.length;
      await press(page, '#btn-lobby-cup');
      await until('its table', () => places(page), (rows) => rows.length === 13, 15_000);
      expect([await text(page, '#cup-heading'), await text(page, '#cup-left'), await text(page, '#cup-mine'), await text(page, '#btn-cup-play')]).toEqual([
        'The Saturday Cup ends in', expect.stringMatching(/^01:5\d:\d\d$/), 'You have 8 points: 2 won, 2 lost. The silver badge comes at 12.', 'Play ranked',
      ]);
      expect(await page.locator('#cup-table .is-me').allTextContents()).toEqual(['7Rowan28']); // before Sorrel, who had 8 points later
      expect([await text(page, '#cup-count'), await text(page, '#cup-is-in')]).toEqual(['13 players signed up', "You're in"]);
      expect(listens(frames, table, CUP_ROWS).paths).toEqual([`/cup/${cup.k}/s`]); // who has signed up is followed for the banner already
      bytes['the cup: its table with 13 players, opened'] = listens(frames, table, CUP_ROWS);
      await shots(page, 'cup', '#lobby-cup', { sizes: ALL_SIZES });
      const another = frames.length;
      await ns.rest(`${cupRowPath(cup.k, 'sample1')}/p`, 'PUT', '34');
      await until('the first place', () => places(page), (rows) => rows[0] === '1 Moss 8 34');
      bytes['the cup: one more game in the open table'] = listens(frames, another, CUP_ROWS);
      expect((await until('the badge', () => ns.rest<Record<string, unknown>>(achievementsPath(me.uid)), (row) => 'bronze' in row)).bronze).toBe(cup.k);
      const left = frames.length;
      await press(page, '#btn-cup-play');
      expect(await page.locator('#lobby-tab-play').getAttribute('aria-selected')).toBe('true');
      await ns.rest(`${cupRowPath(cup.k, 'sample1')}/p`, 'PUT', '35');
      await sleep(500);
      expect(listens(frames, left, CUP_TABLE).in, 'a tab that is closed costs nothing').toBeLessThan(120); // the answer to the end of the listen
      await press(page, '#lobby-tab-profile');

      // Away to Play and back within the minute: what the page has, with no read.
      const back = frames.length;
      await press(page, '#lobby-tab-play');
      await press(page, '#lobby-tab-profile');
      await shownView(page, me.uid);
      await sleep(500);
      expect([reads(frames, back, PROFILE_ROWS), listens(frames, back, PROFILE_ROWS).paths]).toEqual([[], []]);

      // An opponent in a game row opens their profile.
      const other = frames.length;
      await press(page, `#pf-games tr[data-mid="${FIRST_KEY}"] .pf-opponent`);
      await until('Ann\'s route', () => hash(page), (now2) => now2 === '#/profile/ann1');
      await shownView(page, 'ann1');
      expect([await text(page, '#pf-name'), await text(page, '#pf-title'), await text(page, '#pf-seen')]).toEqual(['Ann', 'Expert', 'Last seen 3 h ago']);
      expect(await stats(page)).toEqual([
        'Rating: 1480 / Best: 1502', 'Won and lost: 20 and 11 / 31 ranked games', 'Win rate: 65%', 'Best streak: 6 wins / Now: lost the last game',
      ]);
      expect(await best(page)).toEqual(['Expert', 'Unstoppable', 'Ten wins']);
      for (const part of ['#pf-sp', '#pf-skin', '#btn-pf-picture', '#btn-pf-account', '#btn-pf-achievements']) expect(await page.locator(part).count(), part).toBe(0); // the own card only
      expect(await games(page)).toEqual([expect.stringMatching(/^Lost \| Rowan \| Conceded \| −16 \| 1480 \| 3\d min ago$/)]);
      expect((await pictures(page))[0]).toBe('b3');
      const annReads = reads(frames, other, PROFILE_ROWS);
      expect(annReads.map((read) => read.path).sort()).toEqual(['/ach/ann1', '/history/ann1', '/presence/ann1', '/profiles/ann1', '/ratings/ann1']);
      expect(listens(frames, other, PROFILE_ROWS).paths).toEqual([]);
      bytes['another player\'s profile'] = { reads: annReads, total: total(annReads) };
      await shots(page, 'other', '#profile-screen');

      // The leaderboard: a name opens that profile; back on the board, Ann again: the page's copy.
      await page.evaluate(() => { location.hash = '#/leaderboard'; });
      await until('the board', () => page.locator('#lb-rows tr').count(), (count) => count === 3, 30_000);
      await press(page, 'a.lb-name[href="#/profile/bob1"]');
      await until('Bob\'s route', () => hash(page), (now2) => now2 === '#/profile/bob1');
      await shownView(page, 'bob1');
      expect([await text(page, '#pf-name'), await text(page, '#pf-seen'), await text(page, '#pf-title')]).toEqual(['Bob', '', 'Expert']);
      expect(isPicture((await pictures(page))[0]), 'a picture for a player who chose none').toBe(true);
      expect(await games(page)).toEqual(['Lost | Rowan | Left the match | −16 | 1450 | 1 h ago']);
      await page.goBack();
      await until('the board again', () => hash(page), (now2) => now2 === '#/leaderboard');
      const again = frames.length;
      await press(page, 'a.lb-name[href="#/profile/ann1"]');
      await shownView(page, 'ann1');
      expect(reads(frames, again, PROFILE_ROWS)).toEqual([]);

      // A player that doesn't exist.
      await page.evaluate(() => { location.hash = '#/profile/zed9'; });
      await until('nobody', () => view(page), (now2) => now2 === 'missing', 30_000);
      expect(await text(page, '#pf-status')).toBe("There's no profile here. Guests don't have one, and the link may be wrong.");
      await shots(page, 'missing', '#profile-screen');

      // No connection: it says so, and the profile comes once the connection is back.
      await page.evaluate(() => { location.hash = '#/lobby'; });
      await until('the lobby', () => text(page, '#lobby-connection'), (now2) => now2 === 'Connected', 30_000);
      await me.ctx.context.setOffline(true);
      await until('offline', () => text(page, '#lobby-connection'), (now2) => now2 !== 'Connected', 30_000);
      await page.evaluate(() => { location.hash = '#/profile/cat1'; });
      await until('the offline profile', () => view(page), (now2) => now2 === 'offline', 30_000);
      expect(await text(page, '#pf-status')).toBe('No connection. The profile loads as soon as it is back.');
      await shots(page, 'offline', '#profile-screen');
      await me.ctx.context.setOffline(false);
      await shownView(page, 'cat1');
      expect([await text(page, '#pf-name'), await text(page, '#pf-no-games')]).toEqual(['Cat', 'No ranked games yet.']);
      await shots(page, 'no-games', '#profile-screen');

      assertConsole(me.captures, NO_NETWORK);
    }));
});
