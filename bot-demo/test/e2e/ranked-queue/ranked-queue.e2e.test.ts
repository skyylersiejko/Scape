import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { deleteUsers, verifyByMail } from '../../net/account-emulator.ts';
import { launchChrome } from '../lib/browser.ts';
import {
  Namespace, assertConsole, lobbyPhase, matchRoute, openLobby, press, projectFromEnv, suiteEnabled, text, until, withPlayers,
  type Player,
} from '../mp/harness.ts';

/**
 * Ranked from the lobby, in real browsers with real accounts and the production rules
 * (CONTRACT.md §6.12). Two guests make their accounts in the app; with the ratings of the
 * contract's worked example (Alice 1250 after 14 games, Bob 1180 after 30), both press Play Ranked
 * and get one match, and each screen says what is at stake for its own player: Alice "win +13 /
 * lose −19", Bob "win +19 / lose −13". Then what the panel says while the match runs, while its
 * result is not settled, and when ranked is switched off.
 *
 * Alice's window is 1280x800 and Bob's 390x844. At both sizes every state is checked for what can
 * be pressed (44 px at least), the panel's own text (11 px at least; its heading is styled like
 * every lobby heading) and nothing cut off at the sides, and, when RANKED_QUEUE_SHOTS names a
 * folder, photographed as <n>-<state>-<width>x<height>.png.
 *
 * It clears the database namespace of its project, demo-scape-ranked-e2e unless
 * E2E_RANKED_PROJECT names another one, and deletes the Auth users it made, by uid. From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-ranked-e2e VITE_FB_LIMITS= E2E_VITE_MODE=emulator E2E_PORT=5650 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/ranked-queue
 */

const PROJECT = projectFromEnv('E2E_RANKED_PROJECT', 'demo-scape-ranked-e2e');
const SHOTS = process.env.RANKED_QUEUE_SHOTS ?? '';
const PASSWORD = 'not-a-real-password';
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../../tools/config/${file}`, import.meta.url), 'utf8'));
const WIDE = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const MID = '-NabcdefghijklmnopqZ';

describe.skipIf(!suiteEnabled(PROJECT, 'production'))(`ranked from the lobby (${PROJECT})`, () => {
  const url = inject('e2eBaseURL');
  const ns = new Namespace(PROJECT);
  const uids = new Set<string>();
  const run = `${Date.now() % 100_000_000}`;
  let browser: Browser;
  let shots = 0;

  beforeAll(async () => {
    await ns.prepare('production');
    await ns.rest('', 'PATCH', JSON.stringify({ ...tool('seed.json'), config: tool('config.test.json') }));
    browser = await launchChrome();
  });
  afterAll(async () => {
    await browser?.close();
    await ns.restore();
    await deleteUsers(uids);
  });

  /** '' while the page loads. */
  const read = (page: Page, selector: string) => text(page, selector).catch(() => '');
  const panel = (page: Page, button: string) =>
    until(`the button "${button}"`, () => read(page, '#btn-lobby-ranked'), (now) => now === button, 20_000);

  /** A guest in the lobby makes an account in the app, verifies it and comes back. */
  async function makeAccount(player: Player, username: string): Promise<void> {
    const { page } = player;
    const email = `ranked-queue-${run}-${username.toLowerCase()}@test.invalid`;
    const view = () => page.evaluate(() => document.getElementById('account-screen')?.dataset.view ?? '').catch(() => '');
    const at = (wanted: string) => until(`the account page: ${wanted}`, view, (now) => now === wanted, 30_000);
    await press(page, '#btn-lobby-account');
    await at('create');
    for (const [id, value] of Object.entries({ username, email, password: PASSWORD })) await page.fill(`#account-${id}`, value);
    await until('the name to be free', () => read(page, '#account-username-hint'), (now) => now === `${username} is free.`);
    await press(page, '#btn-account-create-go');
    await at('verify');
    await verifyByMail(email);
    await press(page, '#btn-account-verified');
    await at('ready');
    await press(page, '#btn-account-back');
    await until('the lobby', () => read(page, '#lobby-you'), (now) => now === `You are ${username}`, 30_000);
  }

  /**
   * The Ranked panel at this size: buttons 44 px high at least, no text under 11 px, nothing cut
   * off at the sides. Photographed when RANKED_QUEUE_SHOTS is set.
   */
  async function look(page: Page, name: string, size = page.viewportSize()!): Promise<void> {
    const before = page.viewportSize()!;
    if (size.width !== before.width || size.height !== before.height) await page.setViewportSize(size);
    await page.evaluate(() => document.getElementById('lobby-ranked')!.scrollIntoView({ block: 'center' }));
    // Two frames, so that the picture is of the new size: one may still show the old one in part.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const problems = await page.evaluate(() => {
      const root = document.getElementById('lobby-ranked')!;
      const out: string[] = [];
      const box = root.getBoundingClientRect();
      if (box.left < 0 || box.right > window.innerWidth + 0.5) out.push(`the panel sticks out: ${box.left}..${box.right}`);
      for (const node of root.querySelectorAll<HTMLElement>('*')) {
        const rect = node.getBoundingClientRect();
        if (rect.width === 0 || node.closest('[hidden]')) continue;
        const name = node.id || node.className;
        if (node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX !== 'visible') out.push(`${name} is cut`);
        if (rect.left < box.left - 0.5 || rect.right > box.right + 0.5) out.push(`${name} is outside the panel`);
        const own = [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent!.trim() !== '');
        // The heading has the lobby's style for every panel heading (lobby.css: 9 px of the pixel font).
        const lobbys = node.classList.contains('lobby-panel-header');
        if (own && !lobbys && parseFloat(getComputedStyle(node).fontSize) < 11) out.push(`${name}: text of ${getComputedStyle(node).fontSize}`);
        if (node.tagName === 'BUTTON' && rect.height < 44) out.push(`${name}: a button ${rect.height} px high`);
      }
      return out;
    });
    expect(problems, `${name} at ${size.width}x${size.height}`).toEqual([]);
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, `${name}-${size.width}x${size.height}.png`) });
    }
    if (size.width !== before.width || size.height !== before.height) await page.setViewportSize(before);
  }
  /** At both sizes. */
  const lookBoth = async (page: Page, state: string) => {
    shots += 1;
    const name = `${String(shots).padStart(2, '0')}-${state}`;
    await look(page, name, WIDE);
    await look(page, name, PHONE);
  };

  /** The card's lines that are shown. */
  const card = (page: Page) => page.$$eval('#lobby-ranked-card .ranked-card-top > *, #lobby-ranked-card .ranked-line:not([hidden])',
    (nodes) => nodes.map((node) => node.textContent ?? ''));

  /** Every text that the panel's note and the lobby's "Opponent found" showed, each in order. */
  async function recordNotes(page: Page): Promise<() => Promise<Record<string, string[]>>> {
    await page.evaluate(() => {
      const seen: Record<string, string[]> = { 'lobby-ranked-note': [], 'lobby-opponent': [] };
      (window as unknown as { notes: typeof seen }).notes = seen;
      const look = () => {
        for (const [id, texts] of Object.entries(seen)) {
          const shown = document.getElementById(id)?.textContent?.trim();
          if (shown && texts.at(-1) !== shown) texts.push(shown);
        }
      };
      new MutationObserver(look).observe(document.body, { childList: true, subtree: true, characterData: true });
      look();
    });
    return () => page.evaluate(() => (window as unknown as { notes: Record<string, string[]> }).notes);
  }

  it('two accounts press Play Ranked: one match, and each screen says what is at stake for its player', () =>
    withPlayers(browser, 'ranked-queue', ['alice', 'bob'], async (alice, bob) => {
      await alice.page.setViewportSize(WIDE);
      await bob.page.setViewportSize(PHONE);
      await openLobby(alice, url);
      await openLobby(bob, url);
      for (const { uid } of [alice, bob]) uids.add(uid);
      await panel(alice.page, 'Create an account to play ranked');
      await lookBoth(alice.page, 'guest');

      await makeAccount(alice, 'Alice');
      await makeAccount(bob, 'Bob');
      await ns.rest('', 'PATCH', JSON.stringify({
        [`ratings/${alice.uid}`]: { r: 1250, g: 14, w: 9, l: 5, st: 2, bs: 4, best: 1262, dd: 0, dn: 0, at: 1 },
        [`ratings/${bob.uid}`]: { r: 1180, g: 30, w: 14, l: 16, st: -1, bs: 3, best: 1240, dd: 0, dn: 0, at: 1 },
      }));
      await panel(alice.page, 'Play Ranked');
      await panel(bob.page, 'Play Ranked');
      expect(await card(alice.page)).toEqual(['1250', 'Adept', '14 games: 9 won, 5 lost', '2 wins in a row']);
      expect(await card(bob.page)).toEqual(['1180', 'Apprentice', '30 games: 14 won, 16 lost', 'Lost the last game']);
      await lookBoth(alice.page, 'ready');

      const notes = [await recordNotes(alice.page), await recordNotes(bob.page)];
      await press(alice.page, '#btn-lobby-ranked');
      await until('Alice searching', () => lobbyPhase(alice.page), (phase) => phase === 'searching');
      expect(await ns.rest(`mm/r/${alice.uid}`)).toMatchObject({ r: 1250 });
      await panel(alice.page, 'Searching…');
      await lookBoth(alice.page, 'searching');

      await press(bob.page, '#btn-lobby-ranked');
      // "Opponent found" shows for 1.5 s: each player photographed at its own size, at once.
      const found = (page: Page) => until('the stakes', () => read(page, '#lobby-ranked-note'), (now) => now.startsWith('Opponent found'), 20_000);
      await Promise.all([found(alice.page), found(bob.page)]);
      if (SHOTS) {
        await Promise.all([
          alice.page.screenshot({ path: join(SHOTS, `${String(++shots).padStart(2, '0')}-found-1280x800.png`) }),
          bob.page.screenshot({ path: join(SHOTS, `${String(shots).padStart(2, '0')}-found-390x844.png`) }),
        ]);
      }

      const mid = (await until('Alice in the match', () => matchRoute(alice.page), (m) => m !== null, 30_000))!;
      expect(await until('Bob in the match', () => matchRoute(bob.page), (m) => m !== null, 30_000)).toBe(mid);
      const looking = ['You meet players within 400 points of your rating.', 'Looking for an opponent within 400 points of your rating.'];
      expect(await notes[0]()).toEqual({ 'lobby-ranked-note': [...looking, 'Opponent found: win +13 / lose −19'], 'lobby-opponent': ['Opponent found: Bob'] });
      expect(await notes[1]()).toEqual({ 'lobby-ranked-note': [...looking, 'Opponent found: win +19 / lose −13'], 'lobby-opponent': ['Opponent found: Alice'] });
      const now = await ns.rest<Record<string, any>>('');
      expect(Object.keys(now.matches)).toEqual([mid]);
      expect(now.matches[mid].meta).toMatchObject({ a: alice.uid, b: bob.uid, mode: 'ranked', ra: 1250, rb: 1180, sa: 13, sb: 19, pl: false });
      expect(now.mm ?? null).toBeNull();

      // Back in the lobby while the match runs, after it, and with ranked switched off.
      await alice.page.evaluate(() => { location.hash = '#/lobby'; });
      await until('the lobby', () => read(alice.page, '#lobby-connection'), (state) => state === 'Connected', 30_000);
      await until('the way back', () => read(alice.page, '#lobby-ranked-note'), (note) => note === 'Return to your match first.');
      await lookBoth(alice.page, 'match-running');
      await ns.rest('', 'PATCH', JSON.stringify({ [`active/${alice.uid}`]: null, [`active/${bob.uid}`]: null }));
      await panel(alice.page, 'Your last ranked match is still being settled');
      await lookBoth(alice.page, 'settling');
      await ns.rest('', 'PATCH', JSON.stringify({ [`rk/pend/${alice.uid}`]: null, 'config/flags/ranked': false }));
      await panel(alice.page, 'Ranked is unavailable right now');
      await lookBoth(alice.page, 'closed');

      assertConsole([...alice.captures, ...bob.captures]);
    }));

  it('a long reason from staff stays inside the panel at both sizes', () =>
    withPlayers(browser, 'ranked-queue-ban', ['carol', 'dave'], async (carol) => {
      await carol.page.setViewportSize(WIDE);
      await ns.rest('config/flags/ranked', 'PUT', 'true');
      await openLobby(carol, url);
      uids.add(carol.uid);
      await makeAccount(carol, 'Carol');
      const why = 'Several reports of the same thing over three days, reviewed by two moderators';
      await ns.rest(`mod/rb/${carol.uid}`, 'PUT', JSON.stringify({ until: Date.now() + 26 * 3_600_000, why, at: Date.now(), log: MID }));
      await until('the reason', () => read(carol.page, '#btn-lobby-ranked'), (now) => now.endsWith(`(${why})`), 20_000);
      await lookBoth(carol.page, 'ban');
      assertConsole(carol.captures);
    }));
});
