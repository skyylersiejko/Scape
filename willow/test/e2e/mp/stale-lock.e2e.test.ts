import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { E2E_LIMITS } from '../../../src/net/limits.ts';
import { launchChrome } from '../lib/browser.ts';
import {
  AUTH_USER_KEY, Namespace, assertConsole, backToLobby, hash, lobbyPhase, matchRoute, matchView, mpProject, press,
  reopen, startMatch, suiteEnabled, text, until, winTitle, withPlayers, type Player,
} from './harness.ts';

/**
 * Scenario 5 of the online suite: a player's active/{uid} lock still
 * points at a match that already has a final result. On a build with VITE_FB_LIMITS=e2e
 * and rules generated from E2E_LIMITS (src/net/limits.ts).
 *
 * The state is made through the app: two guests meet and pick; the player to act closes
 * the page mid-match (a crash: nothing of theirs runs any more); after abandonMs the other
 * player's client claims abandon, which is final at once, and goes back to the lobby. The
 * closed page never saw the result, so its lock still names the finished match.
 *
 * The player then opens the app again (same browser storage, so the same guest) on
 * #/lobby: the first lobby mount after sign-in resumes the locked match. The app must show
 * the outcome or just the lobby, never hang; the lock is cleared; and the lobby works: Play
 * Online pairs the two players again in a new match.
 *
 * The last test below pins an app bug found here (fixed; see its comment).
 *
 * Runs only against project demo-scape-e2e-short, which it clears; the open rules are put
 * back afterwards. From willow/:
 *   VITE_FB_PROJECT_ID=demo-scape-e2e-short VITE_FB_LIMITS=e2e E2E_VITE_MODE=emulator E2E_PORT=5333 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/mp/stale-lock
 */

const PROJECT = mpProject('e2e');
const ENABLED = suiteEnabled(PROJECT, 'e2e');
const L = E2E_LIMITS;

/** What the reopened app showed: the board with the result, the match route's panel, or the lobby. */
type Shown = 'board' | 'panel' | 'lobby';
const OUTCOME = /^(You win|Your opponent wins|No contest|The match ended)/;

describe.skipIf(!ENABLED)(`a lock whose match already has a result (${PROJECT}, E2E_LIMITS rules)`, () => {
  const ns = new Namespace(PROJECT);
  let browser: Browser | undefined;
  let url = '';

  beforeAll(async () => {
    url = inject('e2eBaseURL');
    await ns.prepare('e2e');
    browser = await launchChrome();
  });

  afterAll(async () => {
    await browser?.close();
    await ns.restore();
  });

  /**
   * A crash mid-match, an abandon claim (final at once), a lock left behind; then the crashed
   * player opens the app again on #/lobby. Returns what it showed, once it showed something.
   */
  async function reopenOverAStaleLock(gina: Player, hal: Player) {
    const { mid, first: crashed, second: winner, setup } = await startMatch(ns, gina, hal, url, L);
    console.log(`stale lock: ${setup}`);
    await crashed.page.close();
    await until('victory for the other player', () => winTitle(winner.page), (t) => t.includes('VICTORY'), 20_000);
    await until('the claim final', () => ns.outcome(mid, L), (o) => o.kind === 'final', 10_000);
    expect((await ns.match(mid)).result?.claim).toMatchObject({ w: winner.uid, why: 'abandon', by: winner.uid });
    await until('the winner\'s lock cleared', () => ns.rest(`active/${winner.uid}`), (lock) => lock === null);
    await backToLobby(winner);
    expect(await ns.rest(`active/${crashed.uid}`), 'the crashed player\'s lock outlived its match').toBe(mid);

    // The crashed player opens the app again: same storage, so the same guest.
    const page: Page = await reopen(crashed);
    await page.goto(`${url}#/lobby`);
    // Never hangs: the outcome, or just the lobby.
    const shown = await until<Shown | null>('the outcome or the lobby', async () => {
      if (await page.$('#win-overlay')) return 'board';
      // Before the board of a match that had begun, the panel stands there for a moment too: only one that says how it ended counts.
      if (OUTCOME.test(await text(page, '#match-message'))) return 'panel';
      if ((await lobbyPhase(page)) === 'idle' && (await text(page, '#lobby-connection')) === 'Connected') return 'lobby';
      return null;
    }, (s) => s !== null, 30_000);
    expect(JSON.parse(await page.evaluate((key) => localStorage.getItem(key) ?? 'null', AUTH_USER_KEY)))
      .toMatchObject({ uid: crashed.uid });
    const said = shown === 'board' ? await winTitle(page) : shown === 'panel' ? await text(page, '#match-message') : '';
    console.log(`stale lock: the app showed ${shown === 'lobby' ? 'the lobby' : `the outcome (${shown}): "${said}"`}`);
    return { mid, crashed, winner, page, shown: shown!, said };
  }

  it('the app opened again over a lock to a finished match shows the outcome, clears the lock, and Play Online works', async () => {
    await withPlayers(browser!, 'mp-stale-lock', ['gina', 'hal'], async (gina, hal) => {
      const { mid, crashed, winner, page, shown, said } = await reopenOverAStaleLock(gina, hal);
      if (shown !== 'lobby') {
        expect(await matchRoute(page)).toBe(mid);
        // The outcome: the other player won. (Its wording is the skipped test's bug.)
        expect(said).toMatch(shown === 'board' ? /DEFEAT/ : /^Your opponent wins\b/);
      }
      await until('the lock cleared', () => ns.rest(`active/${crashed.uid}`), (lock) => lock === null, 10_000);
      const ok = await ns.rest(`matches/${mid}/result/ok/${crashed.uid}`);
      console.log(`stale lock: the returning player ${ok === null ? 'did not confirm' : 'confirmed'} the claim (ok)`);

      // Back to the lobby (from the outcome), where Play Online works: the two meet again.
      if (shown === 'board') await press(page, '#btn-back-lobby');
      if (shown === 'panel') await press(page, '#btn-match-lobby');
      await until('the lobby, connected', () => text(page, '#lobby-connection'), (t) => t === 'Connected', 30_000);
      await until('the lobby idle (Play Online, not Return to match)', () => lobbyPhase(page), (p) => p === 'idle');
      expect(await hash(page)).toBe('#/lobby');
      await press(winner.page, '#btn-lobby-play');
      await until('the winner searching', () => lobbyPhase(winner.page), (p) => p === 'searching');
      await press(page, '#btn-lobby-play');
      const next = (await until('a new match', () => matchRoute(page), (m) => m !== null, 30_000))!;
      expect(next).not.toBe(mid);
      expect(await until('the other on it too', () => matchRoute(winner.page), (m) => m !== null, 30_000)).toBe(next);
      expect(await ns.rest(`matches/${next}/meta`)).toMatchObject({ a: winner.uid, b: crashed.uid });
      for (const p of [crashed, winner]) {
        await until(`${p.name} at the Ancient picker`, () => matchView(p.page), (m) => m.session === 'picking', 30_000);
      }

      assertConsole([...gina.captures, ...hal.captures]);
    });
  });

  /**
   * Was an app bug (found by e2e on 3 Dec 2026, fixed in match-core the same day).
   *
   * A resumed match that already had a result was shown with the setup-forfeit panel:
   * "Your opponent wins: this device did not finish connecting." although the match was
   * played and this player lost by abandon (or by any other claim). The session's phase is
   * 'ended' as soon as it has read a result, before the seed and the state exist, so
   * OnlineMatchController.whenReady() resolved null and the screen showed endedText(), which
   * assumes a match that ended before its start state; the session was then disposed, so it
   * also never confirmed (ok) a claim it should confirm (CONTRACT.md §6.10 step 2). Now
   * whenReady() waits while the session rebuilds a started match (session.rebuilding), so
   * the board shows the result.
   *
   * Repro (this file, E2E_LIMITS build and rules): two guests Play Online and pick; the
   * player to act closes the tab; the other claims abandon after 3 s (final at once) and
   * returns to the lobby; the first player opens #/lobby again in the same browser profile.
   * Expected: the board with the result (Defeat), or a panel that says how the match ended.
   */
  it('the reopened app explains a finished match by its result, not as a failed connection', async () => {
    await withPlayers(browser!, 'mp-stale-lock-bug', ['ida', 'jay'], async (ida, jay) => {
      const { shown, said } = await reopenOverAStaleLock(ida, jay);
      expect(shown).not.toBe('lobby');
      expect(said).not.toMatch(/did not finish connecting/);
      if (shown === 'board') expect(said).toMatch(/DEFEAT/);
    });
  });

  // What a release with another version of the rules leaves: a match in play that neither page can go on with.
  it('a match that began before an update: both players open the app again, read that it has no winner and why, and Play Online works', async () => {
    await withPlayers(browser!, 'mp-old-version', ['kim', 'lou'], async (kim, lou) => {
      const { mid } = await startMatch(ns, kim, lou, url, L);
      for (const p of [kim, lou]) await p.page.close();
      await until('both away', () => ns.rest<Record<string, { on: boolean }>>(`matches/${mid}/presence`), (rows) => Object.values(rows).every((r) => !r.on));
      // As version 8 left it: its heads had no pw, ta and tb.
      await ns.rest('', 'PATCH', JSON.stringify({ [`matches/${mid}/meta/v`]: 8, ...Object.fromEntries(['pw', 'ta', 'tb'].map((f) => [`matches/${mid}/head/${f}`, null])) }));
      for (const p of [lou, kim]) {
        const page = await reopen(p);
        await page.goto(`${url}#/lobby`);
        const said = await until(`${p.name} reads how it ended`, () => text(page, '#match-message').catch(() => ''), (t) => t.startsWith('No contest'), 30_000);
        expect(said).toBe('No contest: the game was updated before the match was over.');
        expect(await matchRoute(page)).toBe(mid);
        await until('the lock cleared', () => ns.rest(`active/${p.uid}`), (lock) => lock === null, 10_000);
        await press(page, '#btn-match-lobby');
        await until('the lobby, connected', () => text(page, '#lobby-connection'), (t) => t === 'Connected', 30_000);
        await until('the lobby idle (Play Online, not Return to match)', () => lobbyPhase(page), (phase) => phase === 'idle');
      }
      expect((await ns.match(mid)).result).toEqual({ void: { why: 'version', by: lou.uid, at: expect.any(Number) } });
      await press(kim.page, '#btn-lobby-play');
      await until('kim searching', () => lobbyPhase(kim.page), (p) => p === 'searching');
      await press(lou.page, '#btn-lobby-play');
      for (const p of [kim, lou]) await until(`${p.name} at the Ancient picker`, () => matchView(p.page), (m) => m.session === 'picking', 30_000);
      assertConsole([...kim.captures, ...lou.captures]);
    });
  });
});
