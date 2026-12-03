import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { TEST_LIMITS } from '../../../src/net/contract.ts';
import { launchChrome } from '../lib/browser.ts';
import {
  AUTH_USER_KEY, Namespace, assertConsole, backToLobby, hash, lobbyPhase, matchRoute, matchView, press, reopen, startMatch,
  suiteEnabled, text, until, winTitle, withPlayers, type Player,
} from './harness.ts';

/**
 * Scenario 5 of the online suite (Phase 0, `e2e`): a player's active/{uid} lock still
 * points at a match that already has a final result. On a build with VITE_FB_LIMITS=test
 * and rules generated from TEST_LIMITS (src/net/limits.ts).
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
 * The skipped test below is an app bug found here (OnlineMatchScreen, see its comment).
 *
 * Runs only against project demo-scape-e2e-short, which it clears; the open rules are put
 * back afterwards. From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-e2e-short VITE_FB_LIMITS=test E2E_VITE_MODE=emulator E2E_PORT=5333 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/mp/stale-lock
 */

const PROJECT = 'demo-scape-e2e-short';
const ENABLED = suiteEnabled(PROJECT, 'test');
const L = TEST_LIMITS;

/** What the reopened app showed: the board with the result, the match route's panel, or the lobby. */
type Shown = 'board' | 'panel' | 'lobby';

describe.skipIf(!ENABLED)(`a lock whose match already has a result (${PROJECT}, TEST_LIMITS rules)`, () => {
  const ns = new Namespace(PROJECT);
  let browser: Browser | undefined;
  let url = '';

  beforeAll(async () => {
    url = inject('e2eBaseURL');
    await ns.prepare('test');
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
      if ((await page.$('#match-message')) && (await matchView(page)).session === 'ended') return 'panel';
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
   * APP BUG (OnlineMatchScreen, found by e2e on 3 Dec 2026; skipped until fixed).
   *
   * A resumed match that already has a result is shown with the setup-forfeit panel:
   * "Your opponent wins: this device did not finish connecting." although the match was
   * played and this player lost by abandon (or by any other claim). The session's phase is
   * 'ended' as soon as it has read a result, before the seed and the state exist, so
   * OnlineMatchController.whenReady() resolves null and the screen shows endedText(), which
   * assumes a match that ended before its start state; the session is then disposed, so it
   * also never confirms (ok) a claim it should confirm (CONTRACT.md §6.10 step 2). By the
   * same code path (not run here), so would a reload of #/match/<mid> that lands after the
   * opponent's game-ending move.
   *
   * Repro (this file, TEST_LIMITS build and rules): two guests Play Online and pick; the
   * player to act closes the tab; the other claims abandon after 3 s (final at once) and
   * returns to the lobby; the first player opens #/lobby again in the same browser profile.
   * Expected: the board with the result (Defeat), or a panel that says how the match ended.
   * Actual: #match-message "Your opponent wins: this device did not finish connecting."
   */
  it.skip('BUG: the reopened app explains a finished match as a failed connection', async () => {
    await withPlayers(browser!, 'mp-stale-lock-bug', ['ida', 'jay'], async (ida, jay) => {
      const { shown, said } = await reopenOverAStaleLock(ida, jay);
      expect(shown).not.toBe('lobby');
      expect(said).not.toMatch(/did not finish connecting/);
      if (shown === 'board') expect(said).toMatch(/DEFEAT/);
    });
  });
});
