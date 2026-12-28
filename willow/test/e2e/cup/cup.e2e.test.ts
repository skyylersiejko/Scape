import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import {
  CUP_SIGN_UP_GAP_MS, cupCountPath, cupEntryPath, cupRowPath, cupStampPath, historyRowPath, metaPath, ratingPath,
} from '../../../src/net/contract.ts';
import { deleteUsers, verifyByMail } from '../../net/account-emulator.ts';
import { resultsDir } from '../lib/artifacts.ts';
import { launchChrome } from '../lib/browser.ts';
import { DAY, HOUR, cupFrom, cupTable } from '../lib/cups.ts';
import { liesOver } from '../lib/liesOver.ts';
import { Namespace, assertConsole, openLobby, press, projectFromEnv, sleep, suiteEnabled, text, until, withPlayers, type Player } from '../mp/harness.ts';

/**
 * How many players are online and how many have signed up for the Saturday Cup (N27), in two real browsers, on
 * the production rules and /config.
 *
 * Ann makes an account, Guy stays a guest at first. Each sees the other come: "2 players online". Nobody has
 * signed up; Guy reads what he needs for it. Ann signs up in the cup's box on the Play tab, and Guy's number goes up;
 * she takes it back in the Cup tab, and it goes down again. Within the minute she is told to wait, and nothing is
 * sent. Then both sign up. While the cup is on, a ranked game that is handed in signs its player up, and who has points
 * stays in. After its hours it is about the next cup. Guy leaves: "1 player online".
 *
 * The box and the tab are photographed in every state at eight sizes into test-results/cup/, each time after a check that
 * nothing sticks out sideways, no button is lower than 36 px, no text under 12 px, the number of players online is in
 * sight and lies over nothing, and the banner's clock, where there is one, says how many have signed up.
 *
 * It clears the database namespace of its project, demo-scape-cup-e2e unless E2E_CUP_PROJECT names another one, and
 * deletes the Auth users it made, by uid. From willow/: npm run test:e2e:cup
 */

const PROJECT = projectFromEnv('E2E_CUP_PROJECT', 'demo-scape-cup-e2e');
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../../tools/config/${file}`, import.meta.url), 'utf8'));
const PASSWORD = 'not-a-real-password';
const run = `${Date.now() % 100_000_000}`;
const SIZES: ReadonlyArray<readonly [number, number]> = [[1440, 900], [1280, 720], [1024, 800], [960, 572], [768, 1024], [390, 844], [844, 390], [320, 568]];
/** The last cup, the next one, and the one after it. */
const [LAST, NEXT, LATER] = [-6 * DAY, 10 * HOUR, 7 * DAY].map((from) => cupFrom(Date.now() + from));
/** As long as a username can be. */
const ANN = 'A_very_long_name';
const NOBODY = 'Nobody has signed up yet';

describe.skipIf(!suiteEnabled(PROJECT, 'production'))(`the lobby's numbers, two players (${PROJECT})`, () => {
  const url = inject('e2eBaseURL');
  const ns = new Namespace(PROJECT);
  const uids = new Set<string>();
  let browser: Browser;
  let made = 0;

  beforeAll(async () => {
    await ns.prepare('production');
    browser = await launchChrome();
  });
  beforeEach(async () => {
    await ns.rest('', 'DELETE');
    await ns.rest('', 'PATCH', JSON.stringify({
      ...tool('seed.json'), config: {
        ...tool('config.prod.json'), cups: Object.fromEntries([LAST, NEXT, LATER].map(({ k, times }) => [k, times])),
        news: { n0: { t: 'The cup begins at noon', b: 'Three hours, every ranked game counts.', go: 'cup', from: 0, end: LATER.times.from } },
      },
    }));
    await ns.rest('', 'PATCH', JSON.stringify(cupTable(LAST.k, LAST.times.from)));
  });
  afterAll(async () => {
    await browser?.close();
    await ns.restore();
    await deleteUsers(uids);
  });

  const shows = (player: Player, selector: string, wanted: string) => until(`${player.name}: ${selector}: ${wanted}`, () => text(player.page, selector), (now) => now === wanted);
  const seen = (player: Player, selector: string) => player.page.locator(selector).isVisible();
  /** In the box on Play or in the tab, whichever is on screen, and under the banner's clock. */
  const signedUp = async (players: readonly Player[], words: string, onClock = words) => {
    for (const player of players) {
      await shows(player, (await seen(player, '#cup-count')) ? '#cup-count' : '#cup-box-count', words);
      await shows(player, '#btn-banner-cup .lobby-cup-count', onClock);
    }
  };

  /** Makes the guest an account, the way a player does; ends in the lobby. */
  async function becomeAccount(player: Player, username: string): Promise<void> {
    const { page } = player;
    made += 1;
    const email = `cup-${run}${made}@test.invalid`; // can't exist (RFC 2606)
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
  }

  /** In `root`: what sticks out of the window sideways, buttons under 36 px, text under 12 px. */
  const layout = (page: Page, root: string) => page.evaluate((selector) => {
    const all = [...document.querySelector(selector)!.querySelectorAll<HTMLElement>('*')].filter((node) => node.getClientRects().length > 0);
    const label = (node: HTMLElement) => node.id || `${node.tagName.toLowerCase()}.${node.className}`;
    return {
      sticksOut: [document.scrollingElement!.scrollWidth > innerWidth ? 'the page' : '', ...all.filter((node) => {
        const box = node.getBoundingClientRect();
        return box.left < -0.5 || box.right > innerWidth + 0.5 || node.scrollWidth > node.clientWidth + 1 && node.tagName === 'BUTTON';
      }).map(label)].filter(Boolean),
      low: all.filter((node) => node.tagName === 'BUTTON' && node.getBoundingClientRect().height < 35.5).map(label),
      tiny: all.filter((node) => [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent!.trim() !== '')
        && parseFloat(getComputedStyle(node).fontSize) < 12).map(label),
    };
  }, root);
  /**
   * Where the button of `root` stands, and how high all of it is, while the number says this and that: one place, so
   * that it doesn't go from under a player's finger when somebody else signs up.
   */
  const places = (page: Page, root: string) => page.evaluate((selector) => {
    const part = document.querySelector(`${selector} .cup-sign-up`)!;
    const count = part.querySelector('.cup-count')!;
    const button = [...part.querySelectorAll('button')].find((node) => node.getClientRects().length > 0);
    const words = count.textContent;
    const seen = ['…', 'Nobody has signed up yet', '1 player signed up', '348 players signed up', '12345 players signed up'].map((text) => {
      count.textContent = text;
      const at = button?.getBoundingClientRect();
      return [at?.left ?? 0, at?.top ?? 0, at?.width ?? 0, part.getBoundingClientRect().height].map(Math.round).join(' ');
    });
    count.textContent = words;
    return [...new Set(seen)];
  }, root);
  /** Looks at the open tab, then at `root` in it, at every size. */
  async function look(player: Player, name: string, root: string, online: number): Promise<void> {
    const { page } = player;
    const before = page.viewportSize()!;
    for (const [width, height] of SIZES) {
      await page.setViewportSize({ width, height });
      await sleep(250);
      expect(await layout(page, root), `${name} at ${width}x${height}`).toEqual({ sticksOut: [], low: [], tiny: [] });
      expect(await places(page, root), `${name} at ${width}x${height}: the button stays`).toHaveLength(1);
      expect(await page.locator('#lobby-online').evaluate((number) => {
        const { left, right, top, bottom } = number.getBoundingClientRect();
        return [number.textContent, left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight];
      }), `${name} at ${width}x${height}`).toEqual([`${online} ${online === 1 ? 'player' : 'players'} online`, true]);
      expect(await liesOver(page, '#lobby-online'), `${name} at ${width}x${height}`).toEqual([]);
      const shot = async (part: string) => page.screenshot({ path: join(resultsDir('cup'), `${name}${part}-${width}x${height}.png`), animations: 'disabled' });
      await page.locator('.lobby-pages').evaluate((pages) => { pages.scrollTop = 0; });
      await shot('');
      if (!(await page.locator(root).evaluate((part) => part.getBoundingClientRect().bottom <= part.closest('.lobby-pages')!.getBoundingClientRect().bottom))) {
        await page.locator(root).scrollIntoViewIfNeeded();
        await shot('-scrolled');
      }
    }
    await page.setViewportSize(before);
  }

  it('who is online and who has signed up: both see each number go up and down', () =>
    withPlayers(browser, 'cup', ['ann', 'guy'], async (ann, guy) => {
      const both = [ann, guy];
      for (const { ctx } of both) {
        ctx.context.on('response', (res) => {
          if (res.url().includes('accounts:signUp')) void res.json().then(({ localId }: { localId: string }) => uids.add(localId), () => {});
        });
      }
      await openLobby(ann, url);
      await shows(ann, '#lobby-online', '1 player online');
      await openLobby(guy, url);
      for (const player of both) await shows(player, '#lobby-online', '2 players online');
      await signedUp(both, NOBODY);
      expect(await text(guy.page, '#btn-cup-box-gate')).toBe('Create an account to sign up for the cup');
      expect(await seen(guy, '#btn-cup-box-sign-up')).toBe(false);
      await look(guy, 'guest-play', '#lobby-cup-box', 2);
      await press(guy.page, '#btn-lobby-cup');
      expect([await text(guy.page, '#btn-cup-gate'), await seen(guy, '#btn-cup-play'), await seen(guy, '#btn-cup-sign-up')])
        .toEqual(['Create an account to sign up for the cup', false, false]);
      await look(guy, 'guest-cup', '#lobby-cup', 2);
      await press(guy.page, '#lobby-tab-play');

      // Ann signs up, and Guy sees it.
      await becomeAccount(ann, ANN);
      await until('the button', () => ann.page.locator('#btn-cup-box-sign-up').isEnabled(), (enabled) => enabled);
      await look(ann, 'play', '#lobby-cup-box', 2);
      await press(ann.page, '#btn-cup-box-sign-up');
      await signedUp(both, '1 player signed up');
      expect([await text(ann.page, '#cup-box-is-in'), await seen(ann, '#btn-cup-box-sign-up')]).toEqual(["You're in", false]);
      expect([await ns.rest(cupCountPath(NEXT.k)), await ns.rest(cupEntryPath(NEXT.k, ann.uid))]).toEqual([1, expect.any(Number)]);
      await look(ann, 'play-in', '#lobby-cup-box', 2);

      // She takes it back, in the tab.
      await press(guy.page, '#btn-lobby-cup');
      await press(ann.page, '#btn-lobby-cup');
      await signedUp(both, '1 player signed up');
      await look(ann, 'cup-in', '#lobby-cup', 2);
      await press(ann.page, '#btn-cup-take-back');
      await signedUp(both, NOBODY);
      expect([await ns.rest(cupCountPath(NEXT.k)), await ns.rest(cupEntryPath(NEXT.k, ann.uid))]).toEqual([0, null]);
      await until('the button', () => ann.page.locator('#btn-cup-sign-up').isEnabled(), (enabled) => enabled);
      await look(ann, 'cup', '#lobby-cup', 2);
      await press(ann.page, '#btn-cup-sign-up');
      await shows(ann, '#cup-sign-up-note', 'You can sign up again in a minute');
      await signedUp(both, NOBODY);
      await look(ann, 'cup-early', '#lobby-cup', 2);

      // Both, one after the other. (The minute is over: the owner's hand moves her last sign-up back.)
      await ns.rest(`${cupStampPath(ann.uid)}/at`, 'PUT', String(Date.now() - CUP_SIGN_UP_GAP_MS));
      await press(guy.page, '#lobby-tab-play');
      await becomeAccount(guy, 'Guy');
      await until('the button', () => guy.page.locator('#btn-cup-box-sign-up').isEnabled(), (enabled) => enabled);
      await guy.page.locator('#lobby-first-win').waitFor(); // the box beside it, which halves the width of the cup's
      await Promise.all([press(ann.page, '#btn-cup-sign-up'), press(guy.page, '#btn-cup-box-sign-up')]);
      await signedUp(both, '2 players signed up');
      await until('the button', () => ann.page.locator('#btn-cup-take-back').isEnabled(), (enabled) => enabled);
      await press(ann.page, '#btn-cup-take-back');
      await signedUp(both, '1 player signed up');

      // The cup begins. Ann has not signed up: her first game does it, and with points she stays in.
      const begun = Date.now() - HOUR;
      await ns.rest(`config/cups/${NEXT.k}`, 'PUT', JSON.stringify({ from: begun, to: begun + 3 * HOUR, end: begun + 4 * HOUR }));
      await shows(ann, '#cup-heading', 'The Saturday Cup ends in');
      await signedUp(both, '1 player signed up');
      const mid = '-Nmatch0000000000001';
      await ns.rest('', 'PATCH', JSON.stringify({
        [`${metaPath(mid)}/a`]: ann.uid, // only the two players may read it
        [`${metaPath(mid)}/at`]: begun + 60_000,
        [historyRowPath(ann.uid, mid)]: { o: 'x', n: 'Rook', w: true, d: 16, r: 1216, why: 'game', at: Date.now() },
        [ratingPath(ann.uid)]: { r: 1216, g: 12, w: 7, l: 5, st: 1, bs: 3, best: 1262, dd: 0, dn: 0, at: Date.now(), m: mid },
      }));
      await signedUp(both, '2 players signed up');
      await shows(ann, '#cup-is-in', "You're in");
      expect([await seen(ann, '#btn-cup-take-back'), await seen(ann, '#btn-cup-play')]).toEqual([false, true]);
      expect(await ns.rest(cupRowPath(NEXT.k, ann.uid))).toMatchObject({ n: ANN, p: 3, w: 1 });
      // The game was also her first win: the notice of it lies over the bar for a moment.
      for (const state of ['visible', 'detached'] as const) await ann.page.locator('.ach-notice-box').waitFor({ state });
      await look(ann, 'cup-on', '#lobby-cup', 2);
      await look(guy, 'play-on-in', '#lobby-cup-box', 2);

      // Its hours are over: now it is about the next one, for which nobody has signed up.
      await ns.rest(`config/cups/${NEXT.k}`, 'PUT', JSON.stringify({ from: begun, to: Date.now() - 1_000, end: begun + 4 * HOUR }));
      await signedUp(both, NOBODY, ''); // the clock still counts for the last results of the cup before
      expect(await text(ann.page, '#cup-day')).toMatch(/^Next cup: /);
      await look(ann, 'cup-closing', '#lobby-cup', 2);
      await look(guy, 'play-closing', '#lobby-cup-box', 2);
      assertConsole([...ann.captures, ...guy.captures]);

      await guy.page.close();
      await shows(ann, '#lobby-online', '1 player online');
    }));
});
