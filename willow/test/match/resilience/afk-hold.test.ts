// A player who stays must not lose by their own timeout to an opponent who left
// (finding C1 of the 2026-12-03 resilience review; the owner's rule: both
// clocks run). Production LIMITS: turnShownMs 30 s × afkLimit 3 = abandonMs
// 90 s, so a viewer idle from before the opponent left reaches the third
// counted timeout before the abandon claim falls due, where three waits in a
// row are theirs. Both watchers, as attachResilience runs them, on a session
// that plays every submit through the real reducer:
//  - the opponent stays away: the viewer's first two strikes still go out, the
//    third (which would end the match by AFK) is held, and the abandon claim
//    ends the match when the away banner says it will;
//  - the opponent comes back first: the held strike goes out at once on the
//    same head (no fresh window), and the match ends by AFK;
//  - in a step that the opponent has to pass too, the match waits for them after
//    the viewer's strike, and the abandon claim comes before the viewer's second.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { getPending } from '../../../src/game/pending';
import { LIMITS, matchOutcome } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS } from '../../../src/match/online/times';
import { buildStartState } from '../../../src/match/online/replay';
import { attachResilience } from '../../../src/match/online/resilience';
import { A, AutoSession, B, MID, T0, headOf, play, quietLog, turnPlan } from './fixtures';

/** How long after a submit the session stamps the move. */
const LATENCY = 120;

/** S0 of a fixed match under production LIMITS. */
function startProd(): { s0: GameState; first: Uid; second: Uid } {
  const s = buildStartState({
    mid: MID,
    meta: { a: A, b: B, at: T0 - 60_000 },
    seed: '00112233445566778899aabbccddeeff',
    picks: { [A]: { d: 'misty_isle', at: T0 - 1_000 }, [B]: { d: 'nest_of_swarm', at: T0 - 900 } },
    limits: LIMITS,
  });
  if (!s.ok) throw new Error(s.reason);
  return { s0: s.state, first: s.toAct, second: s.toAct === A ? B : A };
}

const PASS: GameAction = { t: 'passPriority' };
const ANCIENT: GameAction = { t: 'useAncient' };
/**
 * From play1 to three waits in a row of the viewer's: before the attackers, at the
 * attackers and in play2. Their Nest of Swarm gives them two Insects that could attack.
 * The opponent answers their pass before the attackers with its own Ancient and passes,
 * so that step ends with the viewer's next pass.
 */
const TO_THREE_WAITS: ReadonlyArray<readonly ['viewer' | 'opponent', GameAction]> = [
  ['viewer', ANCIENT], ['viewer', PASS], ['opponent', PASS], ['viewer', PASS], ['opponent', ANCIENT], ['opponent', PASS],
];

/**
 * The first player as the viewer, both watchers attached, the opponent
 * present: idle since T0, the time of the last of `moves` (none: idle in play1,
 * the first wait of the match). The match is at `seq`.
 */
function idleAfter(moves: typeof TO_THREE_WAITS) {
  expect(LIMITS.afkLimit * LIMITS.turnShownMs).toBeGreaterThanOrEqual(LIMITS.abandonMs);
  const { s0, first: viewer, second: opponent } = startProd();
  const state = moves.reduce((s, [who, action]) => play(s, who === 'viewer' ? viewer : opponent, action, T0), s0);
  const seq = moves.length;
  const session = new AutoSession(viewer, LATENCY);
  session.limits = LIMITS;
  session.setPresence({ on: true, at: T0 - 5_000 });
  session.tip(state, seq, headOf(state, seq, T0, opponent));
  const r = attachResilience(session, { visibility: null, clockChanges: null, logger: quietLog() });
  // Before the attackers the turn player only answers; in play1 they decide.
  expect(getPending(state)).toEqual({ kind: moves === TO_THREE_WAITS ? 'respond' : 'main', actors: [viewer] });
  return { session, r, viewer, opponent, seq };
}

describe("the viewer's own AFK-ending claim while the opponent is away (production LIMITS, both watchers)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  for (const gapMs of [10_000, 2_000, 500]) {
    it(`the opponent leaves ${gapMs} ms into the first of the viewer's three idle waits: two strikes go out, the third is held, the abandon claim wins`, async () => {
      const { session, r, viewer, seq } = idleAfter(TO_THREE_WAITS);
      await vi.advanceTimersByTimeAsync(gapMs);
      const P = Date.now();
      session.setPresence({ on: false, at: P });
      const banner = r.view().abandon;
      expect(banner).toMatchObject({ opponentOff: true, willClaim: true, claimAt: P + LIMITS.abandonMs + DEADLINE_MARGIN_MS });

      // Both clocks run: the viewer's first two counted timeouts still go out at the shown deadline.
      await vi.advanceTimersByTimeAsync(T0 + 2 * (LIMITS.turnShownMs + LATENCY) + 1_000 - Date.now());
      expect(session.landed.map((l) => [l.t, l.timeouts])).toEqual([['claimTimeout', 1], ['claimTimeout', 2]]);
      // The third would end the match by AFK in the absent opponent's favour, before the abandon claim: held.
      expect(turnPlan(session)).toMatchObject({ seq: seq + 2, mine: true, kind: 'main', afkHeld: true, autoClaimAt: null });
      expect(session.head()!.at + LIMITS.turnShownMs).toBeLessThan(banner.claimAt!);

      await vi.advanceTimersByTimeAsync(120_000);
      // The abandon claim ended the match, when the banner said it would.
      expect(session.result()?.claim).toMatchObject({ w: viewer, why: 'abandon', by: viewer });
      const last = session.landed.at(-1)!;
      expect(last).toMatchObject({ t: 'claimAbandon', seq: seq + 3, winner: viewer, timeouts: LIMITS.afkLimit - 1 });
      expect(last.at - banner.claimAt!).toBeGreaterThanOrEqual(0);
      expect(last.at - banner.claimAt!).toBeLessThanOrEqual(LATENCY);
      // The held strike was never sent.
      expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([['claimTimeout', seq], ['claimTimeout', seq + 1], ['claimAbandon', seq + 2]]);
      expect(matchOutcome({ a: A, b: B }, session.result(), last.at, LIMITS))
        .toEqual({ kind: 'final', w: viewer, why: 'abandon' });
      r.dispose();
    });
  }

  it('the opponent comes back before the abandon claim: the held strike goes out at once on the same head, and the match ends by AFK', async () => {
    const { session, r, viewer, opponent, seq } = idleAfter(TO_THREE_WAITS);
    await vi.advanceTimersByTimeAsync(10_000);
    session.setPresence({ on: false, at: Date.now() });
    const claimAt = r.view().abandon.claimAt!;

    // Two strikes, then the third waits, overdue, for as long as the opponent is away.
    await vi.advanceTimersByTimeAsync(claimAt - 5_000 - Date.now());
    const held = session.head()!;
    expect(held.seq).toBe(seq + 2);
    expect(Date.now()).toBeGreaterThan(held.at + LIMITS.turnShownMs);
    expect(turnPlan(session)).toMatchObject({ seq: held.seq, afkHeld: true, autoClaimAt: null });
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([['claimTimeout', seq], ['claimTimeout', seq + 1]]);

    // Back in time: the AFK clock applies as normal, from head.at (no fresh window).
    const back = Date.now();
    session.setPresence({ on: true, at: back });
    expect(r.view().abandon.opponentOff).toBe(false);
    expect(turnPlan(session)).toMatchObject({ seq: held.seq, afkHeld: false, autoClaim: 'own', autoClaimAt: held.at + LIMITS.turnShownMs });
    expect(session.calls.at(-1)).toMatchObject({ action: { t: 'claimTimeout' }, opts: { ifSeq: held.seq }, at: back });
    await vi.advanceTimersByTimeAsync(LATENCY);
    expect(session.result()?.claim).toMatchObject({ w: opponent, why: 'afk', by: viewer });
    expect(session.landed.at(-1)).toMatchObject({ t: 'claimTimeout', seq: held.seq + 1, timeouts: LIMITS.afkLimit, winner: opponent });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(session.callsOf('claimAbandon')).toEqual([]);
    r.dispose();
  });

  it("in play1 the absent opponent has to pass too: the viewer's strike goes out, then the opponent's, and the abandon claim comes before the viewer's second", async () => {
    const { session, r, viewer, opponent } = idleAfter([]);
    await vi.advanceTimersByTimeAsync(2_000);
    session.setPresence({ on: false, at: Date.now() });
    const claimAt = r.view().abandon.claimAt!;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([['claimTimeout', 0], ['claimTimeout', 1], ['claimAbandon', 2]]);
    expect(session.calls.at(-1)!.at).toBe(claimAt);
    expect(session.state()).toMatchObject({ phase: 'play2', timeouts: { [viewer]: 1, [opponent]: 1 } });
    expect(session.result()?.claim).toMatchObject({ w: viewer, why: 'abandon', by: viewer });
    r.dispose();
  });
});
