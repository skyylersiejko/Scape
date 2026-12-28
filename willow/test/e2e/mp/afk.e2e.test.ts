import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { DEADLINE_MARGIN_MS } from '../../../src/match/online/times.ts';
import { E2E_LIMITS } from '../../../src/net/limits.ts';
import { movesOf } from '../../lib/log.ts';
import { launchChrome } from '../lib/browser.ts';
import {
  Namespace, assertConsole, backToLobby, matchView, mpProject, passWhereAsked, press, startMatch, suiteEnabled, until, views, winTitle, withPlayers,
} from './harness.ts';
import { eventsOf, rebuild } from './replay.ts';

/**
 * Scenario 3 of the online suite: AFK, in two browsers, on a build with
 * VITE_FB_LIMITS=e2e and rules generated from E2E_LIMITS (a turn clock of 4 s, 10 s without
 * an answer lose the match, and the waiting player's claim comes 3 s after the idle player's
 * own; src/net/limits.ts).
 *
 * Two guests meet in the lobby and pick their Ancients; then the player to act touches
 * nothing any more, and the other one plays on. Each time the idle player's turn clock runs
 * out, the game answers for them, and goes on to do so until the turn ends. The timeout after
 * their tenth second ends the match: the claim names the other player (afk) and is confirmed.
 * Both pages show it (Defeat for the idle player, Victory for the other), both locks are
 * cleared and both players go back to the lobby.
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

  it('the player to act stops acting: the game answers for them, and after ten seconds of it they lose the match (afk); both pages show it', async () => {
    await withPlayers(browser!, 'mp-afk', ['erin', 'frank'], async (erin, frank) => {
      const { mid, first: idle, second: other, setup } = await startMatch(ns, erin, frank, url, L);
      console.log(`afk: ${setup}`);

      // One of them does nothing, the other one ends their turns. Defeat for the idle player, Victory for the other.
      await until('defeat for the idle player', async () => {
        await passWhereAsked(other.page);
        const v = await matchView(other.page);
        if (v.turn === other.uid && v.phase === 'play1' && !(await other.page.$('#turn-popup-overlay'))) await press(other.page, '#btn-end-turn').catch(() => {});
        return winTitle(idle.page);
      }, (t) => t.includes('DEFEAT'), 60_000);
      await until('victory for the other', () => winTitle(other.page), (t) => t.includes('VICTORY'), 10_000);
      await until('the claim final', () => ns.outcome(mid, L), (o) => o.kind === 'final', 10_000);

      // The log: from their first timeout on the idle player's side is timeouts only, the last of which ends the match. (Before
      // it their client may have passed a window in which they could do nothing.)
      const m = await ns.match(mid);
      const log = movesOf(m.meta, m.actions);
      const last = log.length;
      const claims = log.filter((e) => e.t === 'claimTimeout');
      expect(log.at(-1)!.t).toBe('claimTimeout');
      expect(log.filter((e) => e.by === idle.uid && e.n > claims[0].n).every((e) => e.t === 'claimTimeout'), 'nothing of their own any more').toBe(true);
      expect(m.result?.claim).toMatchObject({ w: other.uid, why: 'afk', seq: last, h: m.head!.h });
      expect(m.head).toMatchObject({ seq: last, toAct: '' });
      expect(m.result?.dispute).toBeUndefined();
      const { start, replayed } = await rebuild(mid, m, L);
      expect(replayed.finding).toBeNull();
      const timeouts = eventsOf(replayed, 'timeout');
      expect(timeouts.map((t) => t.uid)).toEqual(claims.map(() => idle.uid));
      expect(replayed.state).toMatchObject({ winner: other.uid, endReason: 'afk' });
      // They were asked for ten seconds in all, a little more with the ways of the claims, and in at least two turns.
      const before = replayed.states.at(-2)!;
      const wait = before.deadline!;
      const without = before.clocks![idle.uid].idle + wait.at - Math.max(wait.since!, wait.from!);
      expect(without).toBeGreaterThanOrEqual(L.idleMs);
      expect(without).toBeLessThan(L.idleMs + L.turnClockMs + L.turnGraceMs);
      expect(new Set(claims.map((e) => replayed.states[e.n - 1].turnNumber)).size).toBeGreaterThan(1);
      const own = claims.filter((e) => e.by === idle.uid).length;
      console.log(`afk: ${own} of ${claims.length} timeouts claimed by the idle player's own client, ${claims.length - own} by the waiting player's`);
      // When each claim landed after the head it ends (server time; the first after the later pick). The waiting player's
      // comes turnGraceMs + DEADLINE_MARGIN_MS after the idle player's own. Both on one head: a refused write.
      const timing = claims.map((e) => `${e.by === idle.uid ? 'own' : 'waiting'} +${e.at - (log.find((x) => x.n === e.n - 1)?.at ?? start.at)}`);
      console.log(`afk: claims ${timing.join(', ')} ms after the previous head; the waiting player waits ${L.turnGraceMs + DEADLINE_MARGIN_MS} ms longer`);

      // Both screens stay on the result; each session clears its own lock.
      expect(await views(idle.page, other.page)()).toEqual([
        expect.objectContaining({ session: 'ended', seq: String(last) }), expect.objectContaining({ session: 'ended', seq: String(last) }),
      ]);
      for (const p of [idle, other]) {
        await until(`${p.name} lock cleared`, () => ns.rest(`active/${p.uid}`), (lock) => lock === null);
      }
      for (const p of [idle, other]) await backToLobby(p);
      assertConsole([erin.console, frank.console]);
    });
  });
});
