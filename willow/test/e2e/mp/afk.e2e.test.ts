import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { DEADLINE_MARGIN_MS } from '../../../src/match/online/times.ts';
import { E2E_LIMITS } from '../../../src/net/limits.ts';
import { movesOf } from '../../lib/log.ts';
import { launchChrome } from '../lib/browser.ts';
import {
  Namespace, assertConsole, backToLobby, mpProject, startMatch, suiteEnabled, until, views, winTitle, withPlayers,
} from './harness.ts';
import { eventsOf, rebuild } from './replay.ts';

/**
 * Scenario 3 of the online suite: AFK, in two browsers, on a build with
 * VITE_FB_LIMITS=e2e and rules generated from E2E_LIMITS (turnShownMs 2 s, afkLimit 3, as
 * in TEST_LIMITS; turnMs 5 s instead of 3 s, so the waiting player's claim comes 3 s after
 * the idle player's own; src/net/limits.ts).
 *
 * Two guests meet in the lobby and pick their Ancients; then nobody touches anything.
 * The player to act stops acting, so their timeouts are claimed: by their own client at
 * the shown deadline, or by the waiting player's client once turnMs has passed. The third
 * one ends the match: the claim names the other player (afk) and is confirmed. Both pages
 * show it (Defeat for the idle player, Victory for the other), both locks are cleared and
 * both players go back to the lobby.
 *
 * Runs only against project demo-scape-e2e-short, which it clears; the open rules are put
 * back afterwards. From willow/:
 *   VITE_FB_PROJECT_ID=demo-scape-e2e-short VITE_FB_LIMITS=e2e E2E_VITE_MODE=emulator E2E_PORT=5333 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/mp/afk
 */

const PROJECT = mpProject('e2e');
const ENABLED = suiteEnabled(PROJECT, 'e2e');
const L = E2E_LIMITS;

describe.skipIf(!ENABLED)(`AFK in two browsers (${PROJECT}, E2E_LIMITS rules)`, () => {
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

  it('the player to act stops acting: each timeout is claimed, the third one loses the match (afk); both pages show it', async () => {
    await withPlayers(browser!, 'mp-afk', ['erin', 'frank'], async (erin, frank) => {
      const { mid, first: idle, second: other, setup } = await startMatch(ns, erin, frank, url, L);
      console.log(`afk: ${setup}`);

      // Nobody acts. Defeat for the idle player, Victory for the other.
      await until('defeat for the idle player', () => winTitle(idle.page), (t) => t.includes('DEFEAT'), 30_000);
      await until('victory for the other', () => winTitle(other.page), (t) => t.includes('VICTORY'), 10_000);
      await until('the claim final', () => ns.outcome(mid, L), (o) => o.kind === 'final', 10_000);

      // The log: claimed timeouts for play1, play2 and end (an answer before the turn ends, as the other player's in
      // it), the third ends the match; between them the other player's client passes the end of each step on its own.
      const m = await ns.match(mid);
      const log = movesOf(m.meta, m.actions);
      expect(log.map((e) => e.t)).toEqual(['claimTimeout', 'passPriority', 'claimTimeout', 'passPriority', 'claimTimeout']);
      expect(log.filter((e) => e.t === 'passPriority').map((e) => e.by)).toEqual([other.uid, other.uid]);
      const claims = log.filter((e) => e.t === 'claimTimeout');
      for (const e of claims) expect([idle.uid, other.uid]).toContain(e.by);
      expect(m.result?.claim).toMatchObject({ w: other.uid, why: 'afk', seq: 5, h: m.head!.h });
      expect(m.head).toMatchObject({ seq: 5, toAct: '' });
      expect(m.result?.dispute).toBeUndefined();
      const { start, replayed } = await rebuild(mid, m, L);
      expect(replayed.finding).toBeNull();
      const timeouts = eventsOf(replayed, 'timeout');
      expect(timeouts.map((t) => [t.uid, t.kind])).toEqual([[idle.uid, 'main'], [idle.uid, 'main'], [idle.uid, 'respond']]);
      expect(replayed.state).toMatchObject({ winner: other.uid, endReason: 'afk' });
      expect(replayed.state.timeouts?.[idle.uid]).toBe(L.afkLimit);
      const own = claims.filter((e) => e.by === idle.uid).length;
      console.log(`afk: ${own} of 3 timeouts claimed by the idle player's own client, ${3 - own} by the waiting player's`);
      // When each claim landed after the head it ends (server time; the first after the later
      // pick): the idle player's own client claims at +turnShownMs, the waiting player's not
      // before +turnMs + DEADLINE_MARGIN_MS. Both on one head: a refused write.
      const timing = claims.map((e) => `${e.by === idle.uid ? 'own' : 'waiting'} +${e.at - (log.find((x) => x.n === e.n - 1)?.at ?? start.at)}`);
      console.log(`afk: claims ${timing.join(', ')} ms after the previous head; `
        + `the waiting player claims from +${L.turnMs + DEADLINE_MARGIN_MS}`);

      // Both screens stay on the result; each session clears its own lock.
      expect(await views(idle.page, other.page)()).toEqual([
        expect.objectContaining({ session: 'ended', seq: '5' }), expect.objectContaining({ session: 'ended', seq: '5' }),
      ]);
      for (const p of [idle, other]) {
        await until(`${p.name} lock cleared`, () => ns.rest(`active/${p.uid}`), (lock) => lock === null);
      }
      for (const p of [idle, other]) await backToLobby(p);
      assertConsole([erin.console, frank.console]);
    });
  });
});
