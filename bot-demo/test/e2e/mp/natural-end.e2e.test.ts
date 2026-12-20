import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { DEVICE_ACHIEVEMENTS_KEY, type AchievementRecord } from '../../../src/net/achievements.ts';
import { LIMITS } from '../../../src/net/contract.ts';
import { launchChrome } from '../lib/browser.ts';
import { newSeat, playToTheEnd, PROBE_SCRIPT, snapshot, type Seat } from './duel.ts';
import {
  Namespace, assertConsole, backToLobby, matchView, meetInLobby, mpProject, pageLimits, pickAncients, suiteEnabled,
  text, until, views, winTitle, withPlayers,
} from './harness.ts';
import { eventsOf, rebuild } from './replay.ts';

/**
 * Scenario 1 of the online suite (Phase 0, `e2e`): a whole online match to a natural end,
 * through the UI of two browsers, on the production rules (database.rules.json) and the
 * production limits (maxSeq 3000; each decision inside the 30 s turn window).
 *
 * Two guests meet in the lobby (Play Online), both pick Nest of Swarm, and the Willow
 * suite's scripted player (sp/willow/policy.ts, read through its DOM probe) plays each side
 * from that side's screen only, until the engine names a winner: no concede, timeout or
 * abandon. At the start of the third turn the player to act reloads, resumes from the log
 * and plays on. Then: one Victory and one Defeat; the result final with why 'game'; the
 * replayed log ends with a natural end reason and every timeout in it is an early step's
 * auto-advance (every real decision was made by the players, in time); both locks cleared;
 * "First steps" unlocked in both browsers; both back in the lobby; nothing on the console, and not one write the rules refused. The
 * opponent's guest name shows on both boards, also after the reload.
 *
 * Runs only against project demo-scape-e2e, which it clears; the open rules are put back
 * afterwards. From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-e2e E2E_VITE_MODE=emulator E2E_PORT=5330 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/mp/natural-end
 */

const PROJECT = mpProject('production');
const ENABLED = suiteEnabled(PROJECT, 'production');
const NATURAL_ENDS = ['life', 'landscapes', 'imagination', 'finalBlow', 'win'];

describe.skipIf(!ENABLED)(`online match to a natural end in two browsers (${PROJECT}, production rules)`, () => {
  const ns = new Namespace(PROJECT);
  let browser: Browser | undefined;
  let url = '';
  let base = '';

  beforeAll(async () => {
    url = inject('e2eBaseURL');
    base = new URL(url).pathname;
    await ns.prepare('production');
    browser = await launchChrome();
  });

  afterAll(async () => {
    await browser?.close();
    await ns.restore();
  });

  it('both sides play through the UI until the engine names the winner; one reload on the way; Victory, Defeat, final game claim, back to the lobby', async () => {
    await withPlayers(browser!, 'mp-natural', ['alice', 'bob'], async (alice, bob) => {
      for (const p of [alice, bob]) await p.ctx.context.addInitScript(PROBE_SCRIPT);
      const mid = await meetInLobby(alice, bob, url);
      expect(await pageLimits(alice.page, base), 'the build runs on the production limits').toEqual(LIMITS);
      expect(await ns.rest(`matches/${mid}/meta`)).toMatchObject({ a: alice.uid, b: bob.uid });

      await pickAncients(alice, bob, ['nest_of_swarm', 'nest_of_swarm']);
      await until('both playing', views(alice.page, bob.page),
        ([x, y]) => x.session === 'playing' && y.session === 'playing', 30_000);
      for (const [page, opponent] of [[alice.page, bob], [bob.page, alice]] as const) {
        await until('the board', async () => (await snapshot(page)).screen, (s) => s === 'game', 30_000);
        expect(await text(page, '.wp-label-opp'), 'the opponent\'s name').toBe(opponent.guest);
      }

      // Both sides scripted; at the start of the third turn the player to act reloads.
      const seats: [Seat, Seat] = [newSeat('alice', () => alice.page), newSeat('bob', () => bob.page)];
      let reload: { who: string; seq: string; turn: number } | null = null;
      await playToTheEnd(seats, {
        between: async (shown) => {
          if (reload) return;
          const i = shown.findIndex((g, k) => g !== null && seats[k].turns >= 3 && g.turn === 'you'
            && g.phase === 'PLAY 1' && g.stack.length === 0 && !g.overlays.turnPopup);
          if (i < 0) return;
          const [player, other] = i === 0 ? [alice, bob] : [bob, alice];
          const before = await matchView(player.page);
          reload = { who: player.name, seq: before.seq ?? '', turn: seats[i].turns };
          await player.page.reload();
          // Resumed from the log, in step with the other page, on the board again.
          const [mine, theirs] = await until(`${player.name} resumed after the reload`, views(player.page, other.page),
            ([x, y]) => x.session === 'playing' && x.seq === y.seq && x.turn === y.turn, 30_000);
          expect(Number(mine.seq)).toBeGreaterThanOrEqual(Number(before.seq));
          expect(mine.turn).toBe(player.uid);
          expect(theirs.turn).toBe(player.uid);
          await until(`${player.name}'s board`, async () => (await snapshot(player.page)).game?.turn ?? null, (t) => t === 'you', 30_000);
          expect(await text(player.page, '.wp-label-opp'), 'the opponent\'s name after the reload').toBe(other.guest);
        },
      });
      expect(reload, 'the reload happened').not.toBeNull();

      // One Victory and one Defeat.
      const byUid = new Map([[alice.uid, seats[0]], [bob.uid, seats[1]]]);
      expect(seats.map((s) => s.result).sort()).toEqual(['defeat', 'victory']);
      const winnerSeat = seats.find((s) => s.result === 'victory')!;
      const [winner, loser] = winnerSeat === seats[0] ? [alice, bob] : [bob, alice];
      expect(await winTitle(winner.page)).toContain('VICTORY');
      expect(await winTitle(loser.page)).toContain('DEFEAT');

      // The result: a game claim naming the winner, final (the claimer's opponent confirms it).
      await until('the claim final', () => ns.outcome(mid, LIMITS), (o) => o.kind === 'final', 15_000);
      const m = await ns.match(mid);
      expect(m.result?.claim).toMatchObject({ w: winner.uid, why: 'game', seq: m.head!.seq, h: m.head!.h });
      expect(m.result?.dispute).toBeUndefined();
      expect(m.result?.void).toBeUndefined();
      expect(m.head!.toAct).toBe('');
      expect(byUid.get(m.result!.claim!.w)!.result).toBe('victory');

      // The log, replayed in Node: the engine's own end, and no decision left to a timeout.
      const { replayed } = await rebuild(mid, m, LIMITS);
      expect(replayed.finding).toBeNull();
      expect(replayed.seq).toBe(m.head!.seq);
      const over = eventsOf(replayed, 'gameOver');
      expect(over).toHaveLength(1);
      expect(over[0]).toMatchObject({ winner: winner.uid, seq: m.head!.seq });
      expect(NATURAL_ENDS).toContain(over[0].why);
      const timeouts = eventsOf(replayed, 'timeout');
      expect(timeouts.filter((t) => t.kind !== 'early'), 'timeouts other than the early auto-advance').toEqual([]);
      const moves = replayed.moves;
      expect(moves.length).toBeLessThanOrEqual(LIMITS.maxSeq);
      expect(new Set(moves.map((mv) => mv.action.t)).has('concede')).toBe(false);
      expect(moves.some((mv) => mv.action.t === 'claimAbandon')).toBe(false);
      console.log(`natural end: ${over[0].why} at seq ${m.head!.seq} after ${seats[0].turns} turns; `
        + `inputs alice ${seats[0].inputs} (missed ${seats[0].missed}), bob ${seats[1].inputs} (missed ${seats[1].missed}); `
        + `reload by ${reload!.who} at seq ${reload!.seq} (turn ${reload!.turn})`);

      // Each session cleared its own lock and set its lobby status back.
      for (const p of [alice, bob]) {
        await until(`${p.name} lock cleared`, () => ns.rest(`active/${p.uid}`), (lock) => lock === null);
        await until(`${p.name} st lobby`, () => ns.rest<{ st?: string } | null>(`presence/${p.uid}`), (row) => row?.st === 'lobby');
      }

      // Their first finished online game is an achievement. A guest's stays in the browser, with the match that proves it.
      for (const p of [alice, bob]) {
        const record = await p.page.evaluate((key) => localStorage.getItem(key), DEVICE_ACHIEVEMENTS_KEY);
        expect((JSON.parse(record ?? '{}') as AchievementRecord).got?.first, `${p.name}'s first steps`).toBe(mid);
      }

      // Both back in the lobby.
      for (const p of [alice, bob]) {
        await backToLobby(p);
        expect(await text(p.page, '#lobby-you')).toBe(`You are ${p.guest}`);
      }

      assertConsole([alice.console, bob.console]);
    });
  });
});
