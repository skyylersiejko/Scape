// A player who stays must not lose by their own timeout to an opponent who left
// (finding C1 of the 2026-12-03 resilience review; the owner's rule: both
// clocks run). Production LIMITS: a turn clock is shorter than abandonMs, so a
// viewer whose time runs out in the wait in which the opponent leaves would lose
// before the abandon claim falls due. They would lose by 'time' (their game clock
// is over) or by 'afk' (asked for too long without an answer). Both watchers, as
// attachResilience runs them, on a session that plays every submit through the
// real reducer:
//  - the opponent stays away: that claim is held, and the abandon claim ends the
//    match when the away banner says it will;
//  - the opponent comes back first: the held claim goes out at once on the same
//    head, with no time given, and the viewer loses;
//  - every other claim of the viewer's goes out at its deadline.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { ADDED, timeUp } from '../../../src/game/clock';
import { getPending } from '../../../src/game/pending';
import { LIMITS, matchOutcome } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS } from '../../../src/match/online/times';
import { buildStartState } from '../../../src/match/online/replay';
import { attachResilience } from '../../../src/match/online/resilience';
import { A, AutoSession, B, MID, T0, headOf, play, quietLog, turnPlan } from './fixtures';

/** How long after a submit the session stamps the move. */
const LATENCY = 120;
const PASS: GameAction = { t: 'passPriority' };
const CLAIM: GameAction = { t: 'claimTimeout' };
const ANCIENT: GameAction = { t: 'useAncient' };

/** S0 of a fixed match under production LIMITS, which began to wait for the first player at T0. The viewer is the first player. */
function startProd(): { s0: GameState; viewer: Uid; opponent: Uid } {
  const s = buildStartState({
    mid: MID,
    meta: { a: A, b: B, at: T0 - 60_000 },
    seed: '00112233445566778899aabbccddeeff',
    picks: { [A]: { d: 'misty_isle', at: T0 - 100 }, [B]: { d: 'nest_of_swarm', at: T0 } },
    limits: LIMITS,
  });
  if (!s.ok) throw new Error(s.reason);
  return { s0: s.state, viewer: s.toAct, opponent: s.toAct === A ? B : A };
}
const { s0, viewer, opponent } = startProd();

/** A state of that match in which the viewer is asked, and its seq. */
interface Wait {
  readonly state: GameState;
  readonly seq: number;
}

/**
 * The first wait of the viewer's at whose end they lose by `up`. The opponent answers after 2 s. By 'afk': the
 * viewer does nothing, and their client claims each of their timeouts. By 'time': they are there, but take all
 * their time in every turn.
 */
function lastWait(up: 'afk' | 'time'): Wait {
  let state = s0;
  for (let seq = 0; seq < 400; seq++) {
    const { actors: [uid], at, since } = state.deadline!;
    if (uid === viewer && timeUp(state, true) === up) return { state, seq };
    const next: GameAction = getPending(state)!.kind === 'main' ? { t: 'advancePhase' } : PASS;
    if (uid === opponent) state = play(state, uid, next, since! + 2_000);
    else if (up === 'afk') state = play(state, uid, CLAIM, at + LATENCY);
    else state = play(state, uid, next, Math.max(since!, at - 1_000));
  }
  throw new Error(`no wait that ends by ${up}`);
}

/**
 * From play1 to three waits in a row of the viewer's: before the attackers, at the
 * attackers and in play2. Their Nest of Swarm gives them two Insects that could attack.
 * The opponent answers their pass before the attackers with its own Ancient and passes,
 * so that step ends with the viewer's next pass.
 */
const TO_THREE_WAITS: ReadonlyArray<readonly [Uid, GameAction]> = [
  [viewer, ANCIENT], [viewer, PASS], [opponent, PASS], [viewer, PASS], [opponent, ANCIENT], [opponent, PASS],
];

/** The viewer's session with both watchers attached and the opponent present, at the moment in which `wait` begins. */
function sessionAt({ state, seq }: Wait) {
  const { since, at: deadline } = state.deadline!;
  vi.setSystemTime(since!);
  const session = new AutoSession(viewer, LATENCY);
  session.limits = LIMITS;
  session.setPresence({ on: true, at: since! - 5_000 });
  session.tip(state, seq, headOf(state, seq, since!, opponent));
  const r = attachResilience(session, { visibility: null, clockChanges: null, logger: quietLog() });
  expect(turnPlan(session)).toMatchObject({ seq, mine: true, held: false, autoClaim: 'own', autoClaimAt: deadline });
  return { session, r, deadline };
}
const sent = (session: AutoSession) => session.calls.map((c) => [c.action.t, c.opts?.ifSeq]);

describe("the viewer's own claim that ends the match while the opponent is away (production LIMITS, both watchers)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe.each(['afk', 'time'] as const)("the viewer would lose by '%s'", (up) => {
    const wait = lastWait(up);

    it.each([10_000, 2_000, 500])('the opponent leaves %i ms into that wait and stays away: the claim is held, the abandon claim wins', async (gapMs) => {
      const { session, r, deadline } = sessionAt(wait);
      await vi.advanceTimersByTimeAsync(gapMs);
      const P = Date.now();
      session.setPresence({ on: false, at: P });
      const banner = r.view().abandon;
      expect(banner).toMatchObject({ opponentOff: true, willClaim: true, claimAt: P + LIMITS.abandonMs + DEADLINE_MARGIN_MS });
      // It would end the match in the absent opponent's favour, before the abandon claim: held.
      expect(turnPlan(session)).toMatchObject({ seq: wait.seq, mine: true, held: true, autoClaimAt: null, autoClaim: null });
      expect(deadline).toBeLessThan(banner.claimAt!);
      await vi.advanceTimersByTimeAsync(banner.claimAt! - 1 - Date.now());
      expect(session.calls).toEqual([]);

      await vi.advanceTimersByTimeAsync(120_000);
      // The abandon claim ended the match, when the banner said it would. The held one was never sent.
      expect(session.result()?.claim).toMatchObject({ w: viewer, why: 'abandon', by: viewer });
      const last = session.landed.at(-1)!;
      expect(last).toMatchObject({ t: 'claimAbandon', seq: wait.seq + 1, at: banner.claimAt! + LATENCY, winner: viewer });
      expect(sent(session)).toEqual([['claimAbandon', wait.seq]]);
      expect(matchOutcome({ a: A, b: B }, session.result(), last.at, LIMITS))
        .toEqual({ kind: 'final', w: viewer, why: 'abandon' });
      r.dispose();
    });

    it('the opponent comes back before the abandon claim: the held claim goes out at once on the same head, and the viewer loses', async () => {
      const { session, r, deadline } = sessionAt(wait);
      await vi.advanceTimersByTimeAsync(10_000);
      session.setPresence({ on: false, at: Date.now() });
      const claimAt = r.view().abandon.claimAt!;

      // Held and overdue, for as long as the opponent is away.
      await vi.advanceTimersByTimeAsync(claimAt - 5_000 - Date.now());
      expect(Date.now()).toBeGreaterThan(deadline);
      expect(turnPlan(session)).toMatchObject({ held: true, autoClaimAt: null });
      expect(session.calls).toEqual([]);

      // Back in time: the clock stands where it stood.
      const back = Date.now();
      session.setPresence({ on: true, at: back });
      expect(r.view().abandon.opponentOff).toBe(false);
      expect(turnPlan(session)).toMatchObject({ seq: wait.seq, held: false, autoClaim: 'own', autoClaimAt: deadline });
      expect(session.calls.at(-1)).toMatchObject({ action: CLAIM, opts: { ifSeq: wait.seq }, at: back });
      await vi.advanceTimersByTimeAsync(LATENCY);
      expect(session.result()?.claim).toMatchObject({ w: opponent, why: up, by: viewer });
      expect(session.landed).toEqual([expect.objectContaining({ t: 'claimTimeout', seq: wait.seq + 1, winner: opponent })]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(session.callsOf('claimAbandon')).toEqual([]);
      r.dispose();
    });

    it('with the opponent present the claim goes out at its deadline', async () => {
      const { session, r, deadline } = sessionAt(wait);
      await vi.advanceTimersByTimeAsync(deadline - 1 - Date.now());
      expect(session.calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1 + LATENCY);
      expect(sent(session)).toEqual([['claimTimeout', wait.seq]]);
      expect(session.result()?.claim).toMatchObject({ w: opponent, why: up, by: viewer });
      r.dispose();
    });
  });

  it("every other claim goes out: three waits of the viewer's in a row, with the opponent away since the first", async () => {
    const seq = TO_THREE_WAITS.length;
    const state = TO_THREE_WAITS.reduce((s, [uid, action]) => play(s, uid, action, T0), s0);
    expect(getPending(state)).toEqual({ kind: 'respond', actors: [viewer] });
    const { session, r, deadline } = sessionAt({ state, seq });
    await vi.advanceTimersByTimeAsync(2_000);
    session.setPresence({ on: false, at: Date.now() });
    const { claimAt } = r.view().abandon;
    await vi.advanceTimersByTimeAsync(120_000);
    // The first at the end of the turn clock, the second when the time for the attackers is over, the third at once.
    const attackers = ADDED.attack * LIMITS.addedSecondMs;
    expect(session.landed.map((l) => [l.t, l.at - deadline, l.timeouts])).toEqual([
      ['claimTimeout', LATENCY, 1],
      ['claimTimeout', attackers + 2 * LATENCY, 2],
      ['claimTimeout', attackers + 3 * LATENCY, 3],
      ['claimAbandon', claimAt! + LATENCY - deadline, 3],
    ]);
    expect(session.result()?.claim).toMatchObject({ w: viewer, why: 'abandon', by: viewer });
    r.dispose();
  });

  it("in play1 the absent opponent has to pass too: the viewer's claim goes out, and the abandon claim comes before that of the opponent's timeout", async () => {
    const { session, r } = sessionAt({ state: s0, seq: 0 });
    await vi.advanceTimersByTimeAsync(2_000);
    session.setPresence({ on: false, at: Date.now() });
    const claimAt = r.view().abandon.claimAt!;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent(session)).toEqual([['claimTimeout', 0], ['claimAbandon', 1]]);
    expect(session.calls.at(-1)!.at).toBe(claimAt);
    expect(session.state()!.timeouts).toEqual({ [viewer]: 1 });
    expect(session.result()?.claim).toMatchObject({ w: viewer, why: 'abandon', by: viewer });
    r.dispose();
  });
});
