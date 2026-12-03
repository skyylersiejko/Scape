import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { TEST_LIMITS, type ActionEntry } from '../../../src/net/contract.ts';
import { launchChrome } from '../lib/browser.ts';
import {
  Namespace, assertConsole, backToLobby, startMatch, suiteEnabled, until, views, winTitle, withPlayers,
} from './harness.ts';
import { eventsOf, rebuild } from './replay.ts';

/**
 * Scenario 3 of the online suite (Phase 0, `e2e`): AFK, in two browsers, on a build with
 * VITE_FB_LIMITS=test and rules generated from TEST_LIMITS (turnShownMs 2 s, turnMs 3 s,
 * the early steps 1 s, afkLimit 3; src/net/limits.ts).
 *
 * Two guests meet in the lobby and pick their Ancients; then nobody touches anything.
 * The player to act stops acting, so their timeouts are claimed: by their own client at
 * the shown deadline (the replenish and draw steps after 1 s, which never count), or by
 * the waiting player's client once turnMs has passed. The third counted timeout ends the
 * match: the claim names the other player (afk) and is confirmed. Both pages show it
 * (Defeat for the idle player, Victory for the other), both locks are cleared and both
 * players go back to the lobby.
 *
 * Runs only against project demo-scape-e2e-short, which it clears; the open rules are put
 * back afterwards. From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-e2e-short VITE_FB_LIMITS=test E2E_VITE_MODE=emulator E2E_PORT=5333 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/mp/afk
 */

const PROJECT = 'demo-scape-e2e-short';
const ENABLED = suiteEnabled(PROJECT, 'test');
const L = TEST_LIMITS;

describe.skipIf(!ENABLED)(`AFK in two browsers (${PROJECT}, TEST_LIMITS rules)`, () => {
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

  it('the player to act stops acting: each timeout is claimed, the third counted one loses the match (afk); both pages show it', async () => {
    await withPlayers(browser!, 'mp-afk', ['erin', 'frank'], async (erin, frank) => {
      const { mid, first: idle, second: other, started, setup } = await startMatch(ns, erin, frank, url, L);
      console.log(`afk: ${setup}`);

      // Nobody acts. Defeat for the idle player, Victory for the other.
      await until('defeat for the idle player', () => winTitle(idle.page), (t) => t.includes('DEFEAT'), 30_000);
      await until('victory for the other', () => winTitle(other.page), (t) => t.includes('VICTORY'), 10_000);
      await until('the claim final', () => ns.outcome(mid, L), (o) => o.kind === 'final', 10_000);

      // The log: nothing but claimed timeouts. Replenish and draw are early steps (never
      // counted); then play1, play2 and end each count, and the third ends the match.
      const m = await ns.match(mid);
      const log = Object.keys(m.actions ?? {}).sort().map((k) => m.actions![k] as ActionEntry);
      expect(log.map((e) => e.t)).toEqual(Array.from({ length: 5 }, () => 'claimTimeout'));
      for (const e of log) expect([idle.uid, other.uid]).toContain(e.by);
      expect(m.result?.claim).toMatchObject({ w: other.uid, why: 'afk', seq: 5, h: m.head!.h });
      expect(m.head).toMatchObject({ seq: 5, toAct: '' });
      expect(m.result?.dispute).toBeUndefined();
      const { replayed } = await rebuild(mid, m, L);
      expect(replayed.finding).toBeNull();
      expect(eventsOf(replayed, 'timeout').map((t) => [t.uid, t.kind])).toEqual([
        [idle.uid, 'early'], [idle.uid, 'early'], [idle.uid, 'main'], [idle.uid, 'main'], [idle.uid, 'main'],
      ]);
      expect(replayed.state).toMatchObject({ winner: other.uid, endReason: 'afk' });
      expect(replayed.state.timeouts?.[idle.uid]).toBe(L.afkLimit);
      const own = log.filter((e) => e.by === idle.uid).length;
      console.log(`afk: ${own} of 5 timeouts claimed by the idle player's own client, ${5 - own} by the waiting player's`);

      // Both screens stay on the result; each session clears its own lock.
      expect(await views(idle.page, other.page)()).toEqual([
        expect.objectContaining({ session: 'ended', seq: '5' }), expect.objectContaining({ session: 'ended', seq: '5' }),
      ]);
      for (const p of [idle, other]) {
        await until(`${p.name} lock cleared`, () => ns.rest(`active/${p.uid}`), (lock) => lock === null);
      }
      for (const p of [idle, other]) await backToLobby(p);
      assertConsole([erin.console, frank.console], started);
    });
  });
});
