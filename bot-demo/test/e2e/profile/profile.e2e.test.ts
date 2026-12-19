import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { historyPath, leaderboardPath, presencePath, profilePath, ratingPath, walletPath } from '../../../src/net/contract.ts';
import { deleteUsers, verifyByMail } from '../../net/account-emulator.ts';
import { resultsDir, saveFailureArtifacts } from '../lib/artifacts.ts';
import { launchChrome, newE2EContext } from '../lib/browser.ts';
import type { AllowRule } from '../lib/console.ts';
import { Namespace, assertConsole, hash, openLobby, press, projectFromEnv, sleep, suiteEnabled, text, until, type Player } from '../mp/harness.ts';

/**
 * Scenario E9 of the plan (§7.4) in a real browser, on the production rules and /config: the SP
 * pill and the profiles after ranked games, the own and another player's. The ranked games are rows
 * the test's owner connection writes, as an applied game leaves them (ratings, history, wallet, lb).
 *
 * 1. A guest: no pill, and the own profile shows the way to an account. The guest makes an account
 *    in the app. Then the pill: its SP, the first-win bonus, and how it follows a new wallet row at
 *    once. Its link opens the own profile: the numbers, "ranked games only", the SP, the last 20
 *    games by the server's time (a chosen match id pins nothing). An opponent's name in a game row
 *    opens that player's profile; a name on the leaderboard does too, and going back to a profile
 *    within the minute reads nothing. A player that doesn't exist; no connection, then back.
 *
 * It measures what each view reads and what the pill's listener costs (the payload of the
 * database's frames), writes bytes.json, and takes screenshots at 1280x800 and 390x844 into
 * test-results/profile/, each after a check that nothing sticks out sideways, that buttons and
 * links are at least 44 px high and that no text is under 11 px.
 *
 * It clears the database namespace of its project, demo-scape-profile-e2e unless
 * E2E_PROFILE_PROJECT names another one, and deletes the Auth users it made, by uid. From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-profile-e2e VITE_FB_LIMITS= E2E_VITE_MODE=emulator E2E_PORT=5720 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/profile
 */

const PROJECT = projectFromEnv('E2E_PROFILE_PROJECT', 'demo-scape-profile-e2e');
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../../tools/config/${file}`, import.meta.url), 'utf8'));
const CONFIG = tool('config.prod.json');
const SEASON: string = CONFIG.season.k;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const PASSWORD = 'not-a-real-password';
const run = `${Date.now() % 100_000_000}`;
const MID = (i: number) => `-Nmatch${String(i).padStart(13, '0')}`;
/** A match id that sorts after every push id, and one that sorts before them all. */
const LAST_KEY = 'z'.repeat(20);
const FIRST_KEY = '-'.repeat(20);
/** The rows a profile is made of. */
const PROFILE_ROWS = /^\/?(profiles|ratings|history|presence|wallet)\//;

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
    await ns.rest('', 'PATCH', JSON.stringify({ ...tool('seed.json'), config: CONFIG }));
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

  /** Two screenshots, at 1280x800 and at 390x844, each after a check of the layout of `root`. */
  async function shots(page: Page, name: string, root: string, scrollTo?: string): Promise<void> {
    const before = page.viewportSize()!;
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await sleep(150);
      if (scrollTo) await page.locator(scrollTo).scrollIntoViewIfNeeded();
      expect(await layout(page, root), `${name} at ${width}x${height}`).toEqual({ sticksOut: [], small: [], tiny: [] });
      await page.screenshot({ path: join(resultsDir('profile'), `${name}-${width}x${height}.png`), animations: 'disabled' });
    }
    await page.setViewportSize(before);
  }
  /**
   * In `root`: what sticks out of the window sideways, buttons and links under 44 px high, text under
   * 11 px (the lobby's panel headings too: 11 px since p1-mobile).
   */
  const layout = (page: Page, root: string) => page.evaluate((selector) => {
    const all = [...document.querySelector(selector)!.querySelectorAll<HTMLElement>('*')].filter((node) => node.getClientRects().length > 0);
    const label = (node: HTMLElement) => node.id || `${node.tagName.toLowerCase()}.${node.className}`;
    return {
      sticksOut: [document.scrollingElement!.scrollWidth > innerWidth ? 'the page' : '', ...all.filter((node) => {
        const box = node.getBoundingClientRect();
        return box.width > 0 && (box.left < -0.5 || box.right > innerWidth + 0.5);
      }).map(label)].filter(Boolean),
      small: all.filter((node) => (node.tagName === 'BUTTON' || node.tagName === 'A') && node.getBoundingClientRect().height < 43.5).map(label),
      tiny: all.filter((node) => [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent!.trim() !== '')
        && parseFloat(getComputedStyle(node).fontSize) < 11).map(label),
    };
  }, root);

  /** Makes the guest in the lobby an account, the way a player does; ends in the lobby. */
  async function becomeAccount(player: Player, username: string): Promise<void> {
    const { page } = player;
    made += 1;
    const email = `profile-sp-${run}${made}@test.invalid`; // can't exist (RFC 2606)
    const view = (wanted: string) => until(`the account page: ${wanted}`,
      () => page.evaluate(() => document.getElementById('account-screen')?.dataset.view ?? ''), (now) => now === wanted, 30_000);
    await press(page, '#btn-lobby-account');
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

  const view = (page: Page) => page.evaluate(() => document.getElementById('profile-screen')?.dataset.view ?? '');
  const shownView = (page: Page, uid: string) =>
    until(`the profile of ${uid}`, () => page.evaluate(() => {
      const root = document.getElementById('profile-screen');
      return root ? `${root.dataset.uid} ${root.dataset.view}` : '';
    }), (now) => now === `${uid} shown`, 30_000);
  /** Each game as "result | opponent | how | change | rating | when". */
  const games = (page: Page) => page.$$eval('#pf-games tbody tr', (rows) => rows.map((row) =>
    ['.pf-result', '.pf-opponent', '.pf-why', '.pf-change', '.pf-after', 'time'].map((selector) => row.querySelector(selector)?.textContent ?? '').join(' | ')));
  const stats = (page: Page) => page.$$eval('#pf-ranked .pf-stat', (cells) => cells.map((cell) => `${cell.querySelector('dt')?.textContent}: ${cell.querySelector('dd')?.textContent}`));

  it('E9: the SP pill after ranked games, the own profile, an opponent from a game row and players from the leaderboard', () =>
    withViewer('e9', async (me, frames) => {
      const { page } = me;
      await openLobby(me, url);

      // A guest: no pill, and the own profile is the way to an account.
      for (const part of ['#lobby-sp-pill', '#lobby-first-win']) expect(await page.locator(part).isHidden(), part).toBe(true);
      await page.evaluate(() => { location.hash = '#/profile'; });
      await until('the guest\'s profile', () => view(page), (now) => now === 'guest', 30_000);
      expect([await text(page, '#pf-label'), await text(page, '#pf-name'), await text(page, '#pf-nudge-text'), await text(page, '#btn-profile-account')]).toEqual([
        'Your profile', me.guest, "You're playing as a guest. Create an account to keep a rating, a title and your match history.", 'Create account or sign in',
      ]);
      await shots(page, 'guest', '#profile-screen');
      await press(page, '#btn-profile-back');
      await until('the lobby', () => text(page, '#lobby-connection'), (now) => now === 'Connected', 30_000);
      await becomeAccount(me, 'Rowan');

      // Ranked games as the apply leaves them. Rowan's 25, newest first: won but every fourth, against
      // Ann and Bob in turn, the rating walking back from 1312; the newest 20 are shown. The newest
      // has the smallest key and the oldest the greatest, the others' keys run against time too.
      const now = Date.now();
      const today = Math.floor(now / DAY);
      const WHY: Record<number, string> = { 0: 'concede', 1: 'abandon', 3: 'afk', 5: 'ruled' };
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
        [profilePath('ann1')]: { n: 'Ann', k: 'ann', at: now - 40 * DAY, c: '#33aa77' },
        [profilePath('bob1')]: { n: 'Bob', k: 'bob', at: now - 12 * DAY },
        [profilePath('cat1')]: { n: 'Cat', k: 'cat', at: now - 2 * DAY },
        [ratingPath(me.uid)]: { r: 1312, g: 25, w: 19, l: 6, st: 3, bs: 3, best: 1312, dd: today, dn: 1, at: now - HOUR / 2 },
        [ratingPath('ann1')]: { r: 1480, g: 31, w: 20, l: 11, st: -1, bs: 6, best: 1502, dd: today, dn: 1, at: now - HOUR / 2 },
        [ratingPath('bob1')]: { r: 1450, g: 18, w: 10, l: 8, st: -1, bs: 3, best: 1466, dd: today, dn: 1, at: now - 1.5 * HOUR },
        [historyPath(me.uid)]: mine,
        // The newest two games from the other side.
        [historyPath('ann1')]: { [FIRST_KEY]: { o: me.uid, n: 'Rowan', w: false, d: -16, r: 1480, why: 'concede', at: now - HOUR / 2 } },
        [historyPath('bob1')]: { [MID(1)]: { o: me.uid, n: 'Rowan', w: false, d: -16, r: 1450, why: 'abandon', at: now - 1.5 * HOUR } },
        [presencePath('ann1')]: { on: false, at: now - 3 * HOUR, n: 'Ann', st: 'lobby' },
        [walletPath(me.uid)]: { sp: 160, fw: today - 1, m: MID(1) },
        [`${leaderboardPath(SEASON)}/ann1`]: { r: 1480, n: 'Ann' },
        [`${leaderboardPath(SEASON)}/bob1`]: { r: 1450, n: 'Bob' },
        [`${leaderboardPath(SEASON)}/${me.uid}`]: { r: 1312, n: 'Rowan' },
      }));

      // The pill: the account's SP, with one listener on its own wallet; then a ranked win, at once.
      await until('the pill', () => text(page, '#lobby-sp-pill'), (now2) => now2 === '160 SP', 30_000);
      expect([await text(page, '#lobby-sp-bonus'), await page.locator('#lobby-first-win').isVisible()]).toEqual(['First win today: +30 SP', true]);
      expect(listens(frames, 0, /^\/?wallet\//).paths).toEqual([`/${walletPath(me.uid)}`]);
      bytes['the pill: its listener and the first answer'] = listens(frames, 0, /^\/?wallet\//);
      await shots(page, 'first-win', '#lobby-first-win');
      const win = frames.length;
      await ns.rest(walletPath(me.uid), 'PUT', JSON.stringify({ sp: 200, fw: today, m: FIRST_KEY }));
      await until('the pill after a win', () => text(page, '#lobby-sp-pill'), (now2) => now2 === '200 SP');
      expect(await text(page, '#lobby-sp-bonus')).toBe('Bonus collected, back at 12:00 AM tomorrow'); // the browser runs in UTC
      bytes['the pill: a ranked win'] = listens(frames, win, /^\/?wallet\//);
      await shots(page, 'first-win-collected', '#lobby-first-win');

      // The name in the bar: the own profile, read once with single gets, and nothing to listen to.
      const own = frames.length;
      await press(page, '#btn-lobby-me');
      await until('the own profile route', () => hash(page), (now2) => now2 === '#/profile');
      await shownView(page, me.uid);
      expect([await text(page, '#pf-label'), await text(page, '#pf-name'), await text(page, '#pf-seen')]).toEqual(['Your profile', 'Rowan', 'Online now, in the lobby']);
      expect(await text(page, '#pf-since')).toMatch(/^Member since /);
      expect(await stats(page)).toEqual([
        'Rating: 1312', 'Title: Adept', 'Best rating: 1312', 'Won and lost: 19 won, 6 lost', 'Win rate: 76%', 'Ranked games: 25',
        'Streak: 3 wins in a row', 'Best streak: 3 wins in a row',
      ]);
      expect(await text(page, '#pf-scope')).toBe('Ranked games only: casual games and games against Willow are not counted.');
      expect([await text(page, '#pf-sp-total'), await text(page, '#pf-sp-bonus'), await text(page, '#pf-sp-about')]).toEqual([
        '200 SP', 'Bonus collected, back at 12:00 AM tomorrow', 'Each ranked game gives 10 SP, and the first ranked win of the day 30 more.',
      ]);
      const rows = await games(page);
      expect(rows).toHaveLength(20);
      expect(rows[0]).toMatch(/^Won \| Ann \| Opponent conceded \| \+16 \| 1312 \| 3\d min ago$/);
      expect(rows.slice(1, 6)).toEqual([
        'Won | Bob | Opponent left the match | +16 | 1296 | 1 h ago',
        'Won | Ann | Played to the end | +16 | 1280 | 2 h ago',
        'Lost | Bob | Ran out of time | −16 | 1264 | 3 h ago',
        'Won | Ann | Played to the end | +16 | 1280 | 4 h ago',
        'Won | Bob | Decided by an admin | +16 | 1264 | 5 h ago',
      ]);
      expect(rows[19]).toBe('Lost | Bob | Played to the end | −16 | 1136 | 19 h ago');
      expect(await page.locator(`#pf-games tr[data-mid="${LAST_KEY}"]`).count()).toBe(0); // the greatest key, the oldest game: not pinned
      expect(await page.locator('#pf-games tbody tr:first-child').getAttribute('data-mid')).toBe(FIRST_KEY);
      expect(listens(frames, own, PROFILE_ROWS).paths).toEqual([]);
      const ownReads = reads(frames, own, PROFILE_ROWS);
      expect(ownReads.map((read) => read.path).filter((path) => path.startsWith('/history'))).toEqual([`/${historyPath(me.uid)}`]);
      bytes['the own profile'] = { reads: ownReads, total: total(ownReads) };
      await shots(page, 'own', '#profile-screen');
      await shots(page, 'own-games', '#profile-screen', '#pf-history');

      // An opponent in a game row opens their profile.
      const other = frames.length;
      await press(page, `#pf-games tr[data-mid="${FIRST_KEY}"] .pf-opponent`);
      await until('Ann\'s route', () => hash(page), (now2) => now2 === '#/profile/ann1');
      await shownView(page, 'ann1');
      expect([await text(page, '#pf-label'), await text(page, '#pf-name'), await text(page, '#pf-seen')]).toEqual(['Player', 'Ann', 'Last seen 3 h ago']);
      expect(await stats(page)).toEqual([
        'Rating: 1480', 'Title: Expert', 'Best rating: 1502', 'Won and lost: 20 won, 11 lost', 'Win rate: 65%', 'Ranked games: 31',
        'Streak: Lost the last game', 'Best streak: 6 wins in a row',
      ]);
      expect(await page.locator('#pf-sp').isHidden()).toBe(true);
      expect(await games(page)).toEqual([expect.stringMatching(/^Lost \| Rowan \| Conceded \| −16 \| 1480 \| 3\d min ago$/)]);
      expect(await page.$eval('#pf-swatch', (node) => getComputedStyle(node).backgroundColor)).toBe('rgb(51, 170, 119)');
      const annReads = reads(frames, other, PROFILE_ROWS);
      expect(annReads.map((read) => read.path).sort()).toEqual(['/history/ann1', '/presence/ann1', '/profiles/ann1', '/ratings/ann1']);
      expect(listens(frames, other, PROFILE_ROWS).paths).toEqual([]);
      bytes['another player\'s profile'] = { reads: annReads, total: total(annReads) };
      await shots(page, 'other', '#profile-screen');

      // The leaderboard: a name opens that profile; back on the board, Ann again: the page's copy.
      await page.evaluate(() => { location.hash = '#/leaderboard'; });
      await until('the board', () => page.locator('#lb-rows tr').count(), (count) => count === 3, 30_000);
      await press(page, 'a.lb-name[href="#/profile/bob1"]');
      await until('Bob\'s route', () => hash(page), (now2) => now2 === '#/profile/bob1');
      await shownView(page, 'bob1');
      expect([await text(page, '#pf-name'), await text(page, '#pf-seen'), (await stats(page))[1]]).toEqual(['Bob', '', 'Title: Expert']);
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
