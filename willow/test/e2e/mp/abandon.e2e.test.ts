import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { DEADLINE_MARGIN_MS } from '../../../src/match/online/times.ts';
import type { MatchPresenceValue } from '../../../src/net/contract.ts';
import { E2E_LIMITS } from '../../../src/net/limits.ts';
import { movesOf } from '../../lib/log.ts';
import { launchChrome } from '../lib/browser.ts';
import {
  Namespace, assertConsole, awayShown, backToLobby, mpProject, startMatch, suiteEnabled, text, until, winTitle,
  withPlayers,
} from './harness.ts';

/**
 * Scenario 2 of the online suite: disconnect → abandon, in two browsers,
 * on a build with VITE_FB_LIMITS=e2e and rules generated from E2E_LIMITS (abandonMs 3 s
 * instead of 90 s; src/net/limits.ts).
 *
 * Two guests meet in the lobby and pick their Ancients; then the player to act closes the
 * page mid-match. The server turns their match presence off (onDisconnect); the other
 * screen counts down to its claim (#match-opponent-away); after abandonMs that client
 * claims the win (claimAbandon, final at once), shows Victory, clears its own lock and
 * goes back to the lobby. The leaver's lock stays: its page never saw the result
 * (stale-lock.e2e.test.ts picks up from there).
 *
 * Runs only against project demo-scape-e2e-short, which it clears; the open rules are put
 * back afterwards. From willow/:
 *   VITE_FB_PROJECT_ID=demo-scape-e2e-short VITE_FB_LIMITS=e2e E2E_VITE_MODE=emulator E2E_PORT=5333 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/mp/abandon
 */

const PROJECT = mpProject('e2e');
const ENABLED = suiteEnabled(PROJECT, 'e2e');
const L = E2E_LIMITS;
/** Server stamps vs. the claimer's estimate of server time, and the claim's own round trip. */
const SLACK_MS = 2_000;

describe.skipIf(!ENABLED)(`disconnect → abandon in two browsers (${PROJECT}, E2E_LIMITS rules)`, () => {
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

  it('the player to act closes the page: after abandonMs the other claims abandon (final at once), wins and goes back to the lobby', async () => {
    await withPlayers(browser!, 'mp-abandon', ['carol', 'dave'], async (carol, dave) => {
      const { mid, first: leaver, second: stayer, setup } = await startMatch(ns, carol, dave, url, L);
      console.log(`abandon: ${setup}`);

      await leaver.page.close();
      const off = await until('the leaver\'s match presence off', () => ns.rest<MatchPresenceValue | null>(`matches/${mid}/presence/${leaver.uid}`),
        (row) => row?.on === false, 10_000);

      // The stayer's screen counts down to its own claim.
      await until('the away banner', () => awayShown(stayer.page), Boolean, 10_000);
      const away = await text(stayer.page, '#match-opponent-away');
      // The game waits for the one who left, so the stayer's clock stands still.
      expect(away).toMatch(/^.+ left the match\. You win in \d+s unless they come back\.$/);
      expect(Number(/You win in (\d+)s/.exec(away)?.[1])).toBeLessThanOrEqual(Math.ceil((L.abandonMs + DEADLINE_MARGIN_MS) / 1000));

      // abandonMs later the stayer claims the win; a forfeit is final at once.
      await until('victory for the stayer', () => winTitle(stayer.page), (t) => t.includes('VICTORY'), 15_000);
      expect(await awayShown(stayer.page), 'the banner goes with the result').toBe(false);
      const m = await ns.match(mid);
      const log = movesOf(m.meta, m.actions);
      const last = log.at(-1)!;
      expect(last).toMatchObject({ t: 'claimAbandon', by: stayer.uid });
      expect(last.at - off!.at).toBeGreaterThanOrEqual(L.abandonMs);
      expect(last.at - off!.at).toBeLessThan(L.abandonMs + SLACK_MS);
      console.log(`abandon: the claim came ${last.at - off!.at} ms after the leaver went offline (abandonMs ${L.abandonMs})`);
      expect(log.slice(0, -1).every((e) => e.t === 'claimTimeout'), 'nothing but timeouts before it').toBe(true);
      expect(m.result?.claim).toMatchObject({ w: stayer.uid, why: 'abandon', by: stayer.uid, seq: last.n, h: last.h });
      expect(m.head).toMatchObject({ seq: last.n, toAct: '' });
      expect(await ns.outcome(mid, L)).toEqual({ kind: 'final', w: stayer.uid, why: 'abandon' });

      // The stayer's session clears its lock; the leaver's stays (that page never saw the result).
      await until('the stayer\'s lock cleared', () => ns.rest(`active/${stayer.uid}`), (lock) => lock === null);
      expect(await ns.rest(`active/${leaver.uid}`)).toBe(mid);

      await backToLobby(stayer);
      assertConsole([...carol.captures, ...dave.captures]);
    });
  });
});
