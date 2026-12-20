import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { historyPath, leaderboardPath, ratingPath } from '../../../src/net/contract.ts';
import { adminPath, modLogPath, rankedBanPath } from '../../../src/net/social-contract.ts';
import { deleteUsers, verifyByMail } from '../../net/account-emulator.ts';
import { resultsDir, saveFailureArtifacts } from '../lib/artifacts.ts';
import { launchChrome, newE2EContext } from '../lib/browser.ts';
import { Namespace, assertConsole, hash, openLobby, press, projectFromEnv, sleep, suiteEnabled, text, until, type Player } from '../mp/harness.ts';

/**
 * The leaderboard and the staff's Top 100 tab in a real browser, on the production rules and the
 * production /config (place: 10 games).
 *
 * 1. The board: three placed players and one still in placement, who has the best rating and is
 *    not on it. Best first, equal ratings on one place, the viewer's own row marked, a name opens
 *    the profile and Back shows the board again without reading it again. Then a full board the
 *    viewer has dropped off: 100 rows, "Top 100 starts at …", and no row or place of the viewer.
 * 2. The Top 100 tab, as an admin: a row's last 50 games with both warnings, a ranked ban with its
 *    log entry, its lifting, and the tab closing when the role goes.
 *
 * It measures what each view reads (the payload of the database's frames) and takes screenshots
 * at 1280x800 and 390x844 into test-results/leaderboard/ (bytes.json there too).
 *
 * It clears the database namespace of its project, demo-scape-leaderboard-e2e unless
 * E2E_LEADERBOARD_PROJECT names another one, and deletes the Auth user it made, by uid. From
 * bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-leaderboard-e2e VITE_FB_LIMITS= E2E_VITE_MODE=emulator E2E_PORT=5680 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/leaderboard
 */

const PROJECT = projectFromEnv('E2E_LEADERBOARD_PROJECT', 'demo-scape-leaderboard-e2e');
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../../tools/config/${file}`, import.meta.url), 'utf8'));
const CONFIG = tool('config.prod.json');
const SEASON: string = CONFIG.season.k;
const DAY = 86_400_000;
const PASSWORD = 'not-a-real-password';
const run = `${Date.now() % 100_000_000}`;

interface Rated { readonly n: string; readonly r: number; readonly g: number }
interface Frame { readonly out: boolean; readonly text: string }
/** One get the page sent, and the bytes of the request and of its answer. */
interface Read { readonly path: string; readonly out: number; in: number }

describe.skipIf(!suiteEnabled(PROJECT, 'production'))(`the leaderboard in the browser (${PROJECT})`, () => {
  const url = inject('e2eBaseURL');
  const ns = new Namespace(PROJECT);
  const uids = new Set<string>();
  const bytes: Record<string, unknown> = {};
  let browser: Browser;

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
    if (Object.keys(bytes).length > 0) writeFileSync(join(resultsDir('leaderboard'), 'bytes.json'), `${JSON.stringify(bytes, null, 2)}\n`);
  });

  /** One player in its own context; failure artefacts when `play` throws; the context always closed. */
  async function withViewer(name: string, play: (viewer: Player, frames: Frame[]) => Promise<void>): Promise<void> {
    const ctx = await newE2EContext(browser, { determinism: { seed: `leaderboard-${name}` }, clock: false, viewport: { width: 1280, height: 800 } });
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
      await saveFailureArtifacts(viewer.page.isClosed() ? null : viewer.page, `leaderboard-${name}`, { console: viewer.captures, error });
      throw error;
    } finally {
      await ctx.close();
    }
  }

  /**
   * The gets sent from frame `from` on whose path matches, with the bytes of each request and of its
   * answer. An answer longer than one frame comes as a frame with the number of frames, then those.
   */
  function reads(frames: readonly Frame[], from: number, path: RegExp): Read[] {
    const asked = new Map<number, Read>();
    const found: Read[] = [];
    const answer = (message: string, size: number) => {
      const r = (JSON.parse(message) as { d?: { r?: number } }).d?.r;
      const read = r === undefined ? undefined : asked.get(r);
      if (read) read.in += size;
    };
    let parts: { left: number; text: string; size: number } | null = null;
    for (const frame of frames.slice(from)) {
      const size = Buffer.byteLength(frame.text);
      if (frame.out) {
        const message = JSON.parse(frame.text) as { d?: { r?: number; a?: string; b?: { p?: string } } };
        if (message.d?.a === 'g' && path.test(message.d.b?.p ?? '')) {
          const read: Read = { path: message.d.b!.p!, out: size, in: 0 };
          asked.set(message.d.r!, read);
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

  /** Two screenshots, at 1280x800 and at 390x844, each after a check of the layout. */
  async function shots(page: Page, name: string, scrollTo?: string): Promise<void> {
    const before = page.viewportSize()!;
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await sleep(150);
      if (scrollTo) await page.locator(scrollTo).scrollIntoViewIfNeeded();
      expect(await layout(page), `${name} at ${width}x${height}`).toEqual({ sticksOut: [], small: [], tiny: [] });
      await page.screenshot({ path: join(resultsDir('leaderboard'), `${name}-${width}x${height}.png`), animations: 'disabled' });
    }
    await page.setViewportSize(before);
  }
  /** In the board or the tab: what sticks out of the window sideways, buttons under 44 px high, text under 11 px. */
  const layout = (page: Page) => page.evaluate(() => {
    const root = document.querySelector('#leaderboard-screen, #t100')!;
    const all = [...root.querySelectorAll<HTMLElement>('*')].filter((node) => node.getClientRects().length > 0);
    const label = (node: HTMLElement) => node.id || `${node.tagName.toLowerCase()}.${node.className}`;
    return {
      sticksOut: [document.scrollingElement!.scrollWidth > innerWidth ? 'the page' : '', ...all.filter((node) => {
        const box = node.getBoundingClientRect();
        return box.width > 0 && (box.left < -0.5 || box.right > innerWidth + 0.5) && !node.closest('.t100-scroll, .t100-hidden');
      }).map(label)].filter(Boolean),
      small: all.filter((node) => node.tagName === 'BUTTON' && node.getBoundingClientRect().height < 43.5).map(label),
      tiny: all.filter((node) => [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent!.trim() !== '')
        && parseFloat(getComputedStyle(node).fontSize) < 11).map(label),
    };
  });

  /** Ratings rows for everybody, board rows for those placed (`g` at least config/elo/place). */
  async function seed(players: Record<string, Rated>): Promise<void> {
    const patch: Record<string, unknown> = {};
    for (const [uid, { n, r, g }] of Object.entries(players)) {
      const w = Math.ceil(g / 2);
      patch[ratingPath(uid)] = { r, g, w, l: g - w, st: 0, bs: 0, best: r, dd: 0, dn: 0, at: Date.now() - DAY };
      if (g >= CONFIG.elo.place) patch[`${leaderboardPath(SEASON)}/${uid}`] = { r, n };
    }
    await ns.rest('', 'PATCH', JSON.stringify(patch));
  }

  /** Makes the guest in the lobby an account, the way a player does; ends in the lobby. */
  async function becomeAccount(player: Player, username: string): Promise<void> {
    const { page } = player;
    const email = `leaderboard-${run}1@test.invalid`; // can't exist (RFC 2606)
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

  /** The rows on the board as they read. */
  const boardRows = (page: Page) => page.$$eval('#lb-rows tr', (rows) => rows.map((row) => ({
    uid: row.getAttribute('data-uid'),
    place: row.querySelector('.lb-place')?.textContent,
    name: row.querySelector('.lb-name')?.textContent,
    href: row.querySelector('.lb-name')?.getAttribute('href'),
    you: row.querySelector('.lb-you')?.textContent ?? null,
    title: row.querySelector('.lb-rank')?.textContent,
    rating: row.querySelector('.lb-rating')?.textContent,
    mine: row.classList.contains('is-me') && row.getAttribute('aria-current') === 'true',
  })));
  const rowCount = (page: Page, count: number) =>
    until(`${count} rows on the board`, () => page.locator('#lb-rows tr').count(), (now) => now === count, 30_000);

  it('the board: three placed players, best first, equal ratings on one place, the own row marked; one in placement is not on it', () =>
    withViewer('board', async (me, frames) => {
      const { page } = me;
      await openLobby(me, url);
      await becomeAccount(me, 'Rowan');
      await seed({
        ann1: { n: 'Ann', r: 1480, g: 31 },
        bob1: { n: 'Bob', r: 1480, g: 12 },
        [me.uid]: { n: 'Rowan', r: 1312, g: 10 },
        pia1: { n: 'Pia', r: 1530, g: 9 }, // one game short of being placed
      });
      expect(Object.keys(await ns.rest<object>(leaderboardPath(SEASON))).sort()).toEqual(['ann1', 'bob1', me.uid].sort());

      const mark = frames.length;
      await page.evaluate(() => { location.hash = '#/leaderboard'; });
      await rowCount(page, 3);
      expect(await boardRows(page)).toEqual([
        { uid: 'ann1', place: '1', name: 'Ann', href: '#/profile/ann1', you: null, title: 'Expert', rating: '1480', mine: false },
        { uid: 'bob1', place: '1', name: 'Bob', href: '#/profile/bob1', you: null, title: 'Expert', rating: '1480', mine: false },
        { uid: me.uid, place: '3', name: 'Rowan', href: `#/profile/${me.uid}`, you: 'You', title: 'Adept', rating: '1312', mine: true },
      ]);
      expect(await page.locator('[data-uid="pia1"]').count()).toBe(0);
      expect(await page.locator('#leaderboard-screen').textContent()).not.toMatch(/Pia|Provisional/);
      expect(await text(page, '#lb-season')).toBe('Season 1');
      expect(await text(page, '#lb-as-of')).toMatch(/^As of /);
      expect(await text(page, '#lb-foot')).toBe('Players appear here once they have played 10 ranked games.');
      expect(await text(page, '#lb-status')).toBe('');
      const refresh = page.locator('#btn-lb-refresh');
      expect([await refresh.isDisabled(), await refresh.getAttribute('title')]).toEqual([true, 'The board can be refreshed once a minute.']);
      // The own row stands out from the others.
      const tint = (uid: string) => page.$eval(`[data-uid="${uid}"] td`, (cell) => getComputedStyle(cell).backgroundColor);
      expect(await tint(me.uid)).not.toBe(await tint('ann1'));
      const boardReads = reads(frames, mark, /^\/?lb\//);
      expect(boardReads.map((read) => read.path)).toEqual([`/${leaderboardPath(SEASON)}`]);
      bytes['board, 3 rows'] = { reads: boardReads, total: total(boardReads) };
      await shots(page, 'board');

      // A name opens the profile; Back shows the board kept from a moment ago, without a read.
      const before = frames.length;
      await press(page, 'a.lb-name[href="#/profile/ann1"]');
      await until('the profile route', () => hash(page), (now) => now === '#/profile/ann1');
      await until('the board gone', () => page.locator('#leaderboard-screen').count(), (now) => now === 0);
      await page.goBack();
      await until('the board route', () => hash(page), (now) => now === '#/leaderboard');
      await rowCount(page, 3);
      expect(reads(frames, before, /^\/?lb\//)).toEqual([]);

      // A full board the viewer has dropped off: 100 rows, where the top 100 starts, no row of theirs.
      // 110 more from 1900 down by 5: top084 has Ann and Bob's 1480, and the cut falls after top097.
      const crowd = Object.fromEntries(Array.from({ length: 110 }, (_, i) => [`top${String(i).padStart(3, '0')}`, { n: `Player${i}`, r: 1900 - 5 * i, g: 20 + i }]));
      await seed(crowd);
      const full = frames.length;
      await page.reload();
      await rowCount(page, 100);
      const rows = await boardRows(page);
      const line = (i: number) => `${rows[i].place} ${rows[i].uid} ${rows[i].rating}`;
      expect([0, 83, 84, 85, 86, 87, 99].map(line)).toEqual([
        '1 top000 1900', '84 top083 1485', '85 ann1 1480', '85 bob1 1480', '85 top084 1480', '88 top085 1475', '100 top097 1415',
      ]);
      expect(rows.some((row) => row.uid === me.uid || row.mine || row.you !== null)).toBe(false);
      expect(await text(page, '#lb-foot')).toBe('Top 100 starts at 1415.');
      expect(await page.locator('#leaderboard-screen').textContent()).not.toMatch(/Rowan|You/);
      const fullReads = reads(frames, full, /^\/?lb\//);
      expect(fullReads.map((read) => read.path)).toEqual([`/${leaderboardPath(SEASON)}`]);
      bytes['board, 100 rows'] = { reads: fullReads, total: total(fullReads) };
      await shots(page, 'board-full');
      await shots(page, 'board-full-end', '#lb-foot');

      assertConsole(me.captures);
    }));

  it('the Top 100 tab: a row\'s last 50 games with both warnings, a ban with its log entry, its lifting, and the role going', () =>
    withViewer('admin', async (me, frames) => {
      const { page } = me;
      await openLobby(me, url); // a guest is enough: the rules ask admins/{uid}, nothing else
      await ns.rest(adminPath(me.uid), 'PUT', 'true');
      await seed({
        ann1: { n: 'Ann', r: 1480, g: 61 },
        bob1: { n: 'Bob', r: 1450, g: 40 },
        cat1: { n: 'Cat', r: 1390, g: 25 },
        alt1: { n: 'Alt One', r: 1010, g: 4 },
        alt2: { n: 'Alt Two', r: 1040, g: 6 },
      });
      // Ann's last 52 games, oldest first: the first two fall outside the 50 read. Of the 50, 30 are
      // wins, 28 of them against two accounts with fewer than 15 games.
      const start = Date.now() - 3 * DAY;
      const games = [
        ...Array.from({ length: 2 }, () => ({ o: 'cat1', n: 'Cat', w: true })),
        ...Array.from({ length: 20 }, () => ({ o: 'alt1', n: 'Alt One', w: true })),
        ...Array.from({ length: 8 }, () => ({ o: 'alt2', n: 'Alt Two', w: true })),
        ...Array.from({ length: 2 }, () => ({ o: 'bob1', n: 'Bob', w: true })),
        ...Array.from({ length: 20 }, (_, i) => ({ o: i % 2 === 0 ? 'bob1' : 'cat1', n: i % 2 === 0 ? 'Bob' : 'Cat', w: false })),
      ];
      let rating = 1288; // so that the newest is Ann's rating now, 1480
      const history = Object.fromEntries(games.map((game, i) => {
        const d = game.w ? 16 : -16;
        rating += d;
        return [`-Nmatch${String(i).padStart(13, '0')}`, { ...game, d, r: rating, why: i === 51 ? 'concede' : 'game', at: start + i * 3_600_000 }];
      }));
      await ns.rest(historyPath('ann1'), 'PUT', JSON.stringify(history));

      await page.evaluate(() => { location.hash = '#/admin'; });
      await until('the tabs', () => page.locator('button[data-tab="top-100"]').count(), (now) => now === 1, 30_000);
      await press(page, 'button[data-tab="top-100"]'); // the first tab opens by itself, and other tabs may come first
      await until('the Top 100 tab', () => page.locator('#t100 .t100-table tbody tr').count(), (now) => now === 3, 30_000);
      expect(await page.locator('#t100 .t100-table tbody tr').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-uid')))).toEqual(['ann1', 'bob1', 'cat1']);
      await shots(page, 't100-list');

      const mark = frames.length;
      await press(page, 'button[aria-label="Review Ann"]');
      await until('50 games', () => page.locator('#t100-games tbody tr').count(), (now) => now === 50, 30_000);
      await until('the ban state', () => text(page, '#t100-ban-state'), (now) => now === 'Not banned from ranked.');
      expect(await page.locator('#t100-warnings .t100-warn').allTextContents()).toEqual([
        'More than half of the wins come from 2 or fewer opponents: 28 of 30.',
        'More than half of the wins come from opponents with fewer than 15 ranked games: 28 of 30.',
      ]);
      expect(await page.locator('#t100-opponents li').allTextContents()).toEqual([
        'Alt One: 20 wins, 4 ranked games', 'Alt Two: 8 wins, 6 ranked games', 'Bob: 2 wins, 40 ranked games',
      ]);
      expect(await page.locator('#t100-games tbody tr').first().locator('td').allTextContents())
        .toEqual([expect.any(String), 'Cat', 'Lost', '−16', '1480', 'conceded']); // Cat has no win in the 50, so no count
      const review = reads(frames, mark, /./);
      expect(review.map((read) => read.path).sort()).toEqual(['/history/ann1', '/mod/rb/ann1', '/ratings/alt1/g', '/ratings/alt2/g', '/ratings/bob1/g']);
      bytes['Top 100 tab, one row'] = { reads: review, total: total(review) };
      await shots(page, 't100-review');

      // The ban: until the date the form offers (a week on), with a reason; its log entry.
      await page.fill('#t100-why', 'Wins from two new accounts');
      await press(page, '#btn-t100-ban');
      await until('banned', () => text(page, '#t100-ban-result'), (now) => now === 'Banned from ranked.');
      expect(await text(page, '#t100-ban-state')).toMatch(/^Banned from ranked until .+\. Reason: Wins from two new accounts$/);
      const ban = await ns.rest<{ until: number; why: string; at: number; log: string }>(rankedBanPath('ann1'));
      expect(Math.abs(ban.until - (ban.at + 7 * DAY))).toBeLessThan(120_000);
      expect(await ns.rest(modLogPath(ban.log))).toEqual({ by: me.uid, act: 'rban', tgt: 'ann1', until: ban.until, why: 'Wins from two new accounts', at: ban.at });
      expect(await ns.rest(`${leaderboardPath(SEASON)}/ann1`)).toEqual({ r: 1480, n: 'Ann' }); // the row stays
      await shots(page, 't100-banned');

      await page.fill('#t100-why', 'A friend, not an alt');
      await press(page, '#btn-t100-lift');
      await until('lifted', () => text(page, '#t100-ban-result'), (now) => now === 'The ban is lifted.');
      expect(await text(page, '#t100-ban-state')).toMatch(/^An earlier ranked ban ended .+\. Reason: A friend, not an alt$/);
      const lifted = await ns.rest<{ until: number; at: number; log: string }>(rankedBanPath('ann1'));
      expect([lifted.until === lifted.at, lifted.log !== ban.log]).toEqual([true, true]);
      expect(await ns.rest(modLogPath(lifted.log))).toEqual({ by: me.uid, act: 'rban', tgt: 'ann1', until: lifted.at, why: 'A friend, not an alt', at: lifted.at });

      // The role goes while the tab is open: the tab closes.
      await ns.rest(adminPath(me.uid), 'DELETE');
      await until('the tab closed', () => text(page, '#admin-gone'), (now) => now === 'This tab is for admins, and your admin role has been taken away.');

      assertConsole(me.captures);
    }));
});
