// The striker's own claim in its final-blow window while the opponent is away
// (the owner's 0 WP rules, Thu 3 Dec 2026; plan §4.3 O2, critique B8 and E3).
// In a window on an empty stack the game waits on the striker (pending kind
// 'finalBlow'), and its claimed timeout applies the decline, which ends the game
// in the opponent's favour. So while this client's abandon claim is pending, the
// striker's own 'finalBlow' claim is held however their clocks stand, as every
// claim is by which the viewer would lose on time (afk-hold.test.ts), and the
// abandon claim ends the match for the player who stayed. Only that claim: a claim
// on the window's stack passes, and loses nothing unless the viewer's game clock is
// over, and the waiting player's claim is never held (the "guard" tests).
//
// The windows are set by hand on real online states (state.finalBlow, the striker
// at 0 WP with priority), so these tests do not depend on how the engine opens
// one. What the decline does when it lands is the reducer's (test/reducer); here:
// which claims go out and when, and that the abandon claim ends the match.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState, StackEntry } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { timeUp } from '../../../src/game/clock';
import { freshRound } from '../../../src/game/engine';
import { getPending, opponentOf } from '../../../src/game/pending';
import { LIMITS, matchOutcome } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS } from '../../../src/match/online/times';
import { buildStartState } from '../../../src/match/online/replay';
import { planTurnDeadline } from '../../../src/match/online/deadlines';
import { attachResilience } from '../../../src/match/online/resilience';
import { playsOf } from '../../lib/stack';
import { timed, type Stand } from '../../lib/timed';
import { P1, P2, card, cid, combatState, patchPlayer } from '../../reducer/fixtures';
import { A, AutoSession, B, FakeSession, MID, T0, headOf, play, quietLog, turnPlan } from './fixtures';

/** How long after a submit the AutoSession stamps the move. */
const LATENCY = 120;
/** The seq of the head the window opened on (any seq after the start marker). */
const SEQ = 3;

/** S0 of a fixed match under production LIMITS: the first player's play1. */
function prodPlay1(): { play1: GameState; first: Uid; second: Uid } {
  const s = buildStartState({
    mid: MID,
    meta: { a: A, b: B, at: T0 - 60_000 },
    seed: '00112233445566778899aabbccddeeff',
    picks: { [A]: { d: 'misty_isle', at: T0 - 1_000 }, [B]: { d: 'nest_of_swarm', at: T0 - 900 } },
    limits: LIMITS,
  });
  if (!s.ok) throw new Error(s.reason);
  return { play1: s.state, first: s.toAct, second: opponentOf(s.state, s.toAct) };
}

const seatOf = (state: GameState, uid: Uid) => (state.player1 === uid ? 'p1State' : 'p2State');

/** The turn clock of `uid` in `state`, whole. */
const clockOf = (state: GameState, uid: Uid) => (uid === state.currentTurn ? LIMITS.turnClockMs : LIMITS.answerClockMs);
/** `state` as it begins to wait at T0: whole clocks for both players, but for what `stand` says of the one who is asked. */
function waitingFrom(state: GameState, stand: Partial<Stand> = {}): GameState {
  const whole = (uid: Uid): Stand => ({ turn: clockOf(state, uid) / 1_000, game: LIMITS.gameClockMs / 1_000 });
  const [asked] = getPending(state)!.actors;
  const other = opponentOf(state, asked);
  return timed(state, T0, { [asked]: { ...whole(asked), ...stand }, [other]: whole(other) });
}
/** Clocks with which the player who is asked loses at their end, outside a final-blow window: asked for too long without an answer, or no time left for the game. */
const AFK = { idle: LIMITS.idleMs / 1_000 - 1 } as const;
const TIME = { game: 10 } as const;

/**
 * `striker`'s final-blow window opened on `state`: the striker at 0 WP, holding
 * priority, nobody having passed (plan E4), asked since T0 with the clocks of `stand`.
 */
function openWindow(state: GameState, striker: Uid, stand: Partial<Stand> = {}): GameState {
  const seat = seatOf(state, striker);
  return waitingFrom(freshRound({
    ...state,
    [seat]: { ...state[seat], willPower: 0 },
    finalBlow: { uid: striker, both: false },
  }, striker), stand);
}

/** The window's stack: the striker's Ignite at the opponent on it, priority with `holder`, who is asked since T0 with the clocks of `stand`. */
function withBlow(open: GameState, holder: Uid, stand: Partial<Stand> = {}): GameState {
  const striker = open.finalBlow!.uid;
  const seat = seatOf(open, striker);
  const ignite = card('c900', 'ignite');
  const blow: StackEntry = { id: 'c901', cardInstanceId: ignite.id, cardDefId: ignite.defId, playerId: striker, paid: 0, target: 'opponent' };
  return waitingFrom(freshRound({
    ...open,
    [seat]: { ...open[seat], limbo: [...open[seat].limbo, ignite] },
    stack: [blow],
    stackHistoryPlays: [...open.stackHistoryPlays, ...playsOf([blow])],
  }, holder), stand);
}

const { play1, first, second } = prodPlay1();
/** The window on the striker's own turn, and on the opponent's turn. */
const CASES = [
  { label: "on the striker's own turn", striker: first, other: second },
  { label: "on the opponent's turn", striker: second, other: first },
] as const;

describe("planTurnDeadline in a final-blow window, production LIMITS (pure)", () => {
  const plan = (viewer: Uid, state: GameState, abandonPending?: boolean) => planTurnDeadline({
    viewer, limits: LIMITS, phase: 'playing', result: null, state, head: headOf(state, SEQ, T0), abandonPending,
  })!;

  for (const { label, striker, other } of CASES) {
    /** When the striker's time in the window is over, as far as it depends on the turn clock. */
    const end = T0 + LIMITS.clockDelayMs + clockOf(play1, striker);

    it(`holds the striker's own finalBlow claim while the abandon claim is pending, however their clocks stand (${label})`, () => {
      for (const [stand, up, at] of [[{}, 'answer', end], [AFK, 'answer', end], [TIME, 'time', T0 + 10_000]] as const) {
        const w = openWindow(play1, striker, stand);
        expect([getPending(w), timeUp(w, true)]).toEqual([{ kind: 'finalBlow', actors: [striker] }, up]);
        const held = plan(striker, w, true);
        expect(held).toEqual({
          seq: SEQ, pending: striker, kind: 'finalBlow', mine: true, shownAt: at, claimAt: at + LIMITS.turnGraceMs,
          autoClaimAt: null, autoClaim: null, held: true, key: expect.any(String),
        });
        // The same head's decision: once the hold ends, this claim goes out on this head.
        expect(held.key).toBe(plan(striker, w, false).key);
      }
    });

    it(`guard: without a pending abandon claim the striker's own finalBlow claim goes out at the deadline (${label})`, () => {
      const w = openWindow(play1, striker);
      for (const abandonPending of [false, undefined]) {
        expect(plan(striker, w, abandonPending)).toMatchObject({ kind: 'finalBlow', mine: true, held: false, autoClaim: 'own', autoClaimAt: end });
      }
    });

    it(`guard: the waiting player's claim on the striker's window is never held (${label})`, () => {
      // The striker is the one away: its decline would hand the win to the viewer who stayed.
      for (const [stand, at] of [[{}, end], [AFK, end], [TIME, T0 + 10_000]] as const) {
        expect(plan(other, openWindow(play1, striker, stand), true)).toMatchObject({
          pending: striker, kind: 'finalBlow', mine: false, held: false,
          autoClaim: 'waiting', autoClaimAt: at + LIMITS.turnGraceMs + DEADLINE_MARGIN_MS,
        });
      }
    });

    it(`guard: a claim on the window's stack is a pass, held only when the viewer's game clock is over (${label})`, () => {
      // The striker holds priority over its own blow (plan E6), then, after the striker's pass, the opponent.
      for (const holder of [striker, other]) {
        for (const [stand, up] of [[{}, 'answer'], [AFK, 'answer'], [TIME, 'time']] as const) {
          const s = withBlow(openWindow(play1, striker), holder, stand);
          expect([getPending(s), timeUp(s, true)]).toEqual([{ kind: 'stack', actors: [holder] }, up]);
          expect(plan(holder, s, true)).toMatchObject({ kind: 'stack', mine: true, held: up === 'time', autoClaim: up === 'time' ? null : 'own' });
        }
      }
    });
  }

  it("guard: outside a window the viewer's own claims are held only when they would lose by them", () => {
    for (const [stand, up] of [[{}, 'answer'], [AFK, 'afk'], [TIME, 'time']] as const) {
      const s = waitingFrom(play1, stand);
      expect([getPending(s), timeUp(s, true)]).toEqual([{ kind: 'main', actors: [first] }, up]);
      expect(plan(first, s, true)).toMatchObject({ kind: 'main', held: up !== 'answer', autoClaim: up === 'answer' ? 'own' : null });
    }
  });

  it("coverage: a claim whose default opens the absent opponent's window goes out, and one by which the viewer would lose opens none", () => {
    // The viewer's merfolk (power 2) attacks unblocked. After the viewer's pass before the
    // damage the opponent uses its Nest of Swarm and passes, so the viewer's next pass deals
    // the damage. It brings the opponent from 2 WP to 0 while the opponent holds Ignites and
    // landscapes, a lethal blow at the viewer's 2 WP, so the reducer opens the opponent's window.
    for (const viewer of [P1, P2]) {
      let s = combatState(viewer, 'pre-damage');
      const away = opponentOf(s, viewer);
      s = patchPlayer(patchPlayer(s, viewer, { willPower: 2 }), away, { willPower: 2, ancient: card(cid(away, 'anc'), 'nest_of_swarm') });
      s = play(s, viewer, { t: 'passPriority' }, T0 - 2_000);
      s = play(s, away, { t: 'useAncient' }, T0 - 1_000);
      s = play(s, away, { t: 'passPriority' }, T0);
      expect(getPending(s)).toEqual({ kind: 'predamage', actors: [viewer] });
      for (const [stand, up] of [[{}, 'answer'], [AFK, 'afk'], [TIME, 'time']] as const) {
        const w = waitingFrom(s, stand);
        const lost = up !== 'answer';
        const claimed = play(w, viewer, { t: 'claimTimeout' }, w.deadline!.at);
        expect([claimed.finalBlow?.uid, claimed.winner, claimed.endReason]).toEqual(lost ? [undefined, away, up] : [away, undefined, undefined]);
        expect(plan(viewer, w, true)).toMatchObject({ kind: 'predamage', mine: true, held: lost });
      }
    }
  });
});

describe("the striker's own finalBlow claim while the opponent is away (production LIMITS, both watchers)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  for (const { label, striker, other } of CASES) {
    it(`the opponent leaves while the striker decides: its own claim is held, and the abandon claim ends the match for it, no hang (${label})`, async () => {
      const w = openWindow(play1, striker);
      const deadline = w.deadline!.at;
      expect(deadline).toBeLessThan(T0 + LIMITS.abandonMs);
      // A session that plays every submit through the real reducer (fixtures.ts).
      const session = new AutoSession(striker, LATENCY);
      session.limits = LIMITS;
      session.setPresence({ on: true, at: T0 - 5_000 });
      session.tip(w, SEQ, headOf(w, SEQ, T0, other));
      const r = attachResilience(session, { visibility: null, clockChanges: null, logger: quietLog() });
      expect(turnPlan(session)).toMatchObject({ seq: SEQ, kind: 'finalBlow', mine: true, autoClaim: 'own', held: false });

      // The opponent leaves two seconds into the striker's decision.
      await vi.advanceTimersByTimeAsync(2_000);
      const P = Date.now();
      session.setPresence({ on: false, at: P });
      const banner = r.view().abandon;
      expect(banner).toMatchObject({ opponentOff: true, willClaim: true, claimAt: P + LIMITS.abandonMs + DEADLINE_MARGIN_MS });
      expect(turnPlan(session)).toMatchObject({ seq: SEQ, kind: 'finalBlow', held: true, autoClaimAt: null, autoClaim: null });

      // Well past the deadline: the decline, which would hand the absent opponent the win, is not sent.
      await vi.advanceTimersByTimeAsync(deadline + 5_000 - Date.now());
      expect(session.calls).toEqual([]);

      await vi.advanceTimersByTimeAsync(120_000);
      // The abandon claim, accepted in the window, ended the match when the banner said it would.
      expect(session.result()?.claim).toMatchObject({ w: striker, why: 'abandon', by: striker });
      expect(session.landed).toEqual([
        { t: 'claimAbandon', seq: SEQ + 1, at: expect.any(Number), timeouts: 0, winner: striker },
      ]);
      const last = session.landed[0];
      expect(last.at - banner.claimAt!).toBeGreaterThanOrEqual(0);
      expect(last.at - banner.claimAt!).toBeLessThanOrEqual(LATENCY);
      expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([['claimAbandon', SEQ]]);
      expect(matchOutcome({ a: A, b: B }, session.result(), last.at, LIMITS))
        .toEqual({ kind: 'final', w: striker, why: 'abandon' });
      r.dispose();
    });
  }

  it('the opponent comes back before the abandon claim: the held claim goes out at once on the same head', async () => {
    const { striker, other } = CASES[0];
    const w = openWindow(play1, striker);
    const deadline = w.deadline!.at;
    // Replies stay pending: what the decline does is the reducer's, not in question here.
    const session = new FakeSession(striker);
    session.limits = LIMITS;
    session.tip(w, SEQ, headOf(w, SEQ, T0, other));
    session.setPresence({ on: false, at: T0 });
    const r = attachResilience(session, { visibility: null, clockChanges: null, logger: quietLog() });
    expect(turnPlan(session)).toMatchObject({ seq: SEQ, kind: 'finalBlow', held: true, autoClaimAt: null });

    // Overdue and held for as long as the opponent is away.
    await vi.advanceTimersByTimeAsync(deadline + 10_000 - Date.now());
    expect(session.calls).toEqual([]);

    // Back in time: the claim was due long ago, so it goes out at once, with no time given.
    const back = Date.now();
    session.setPresence({ on: true, at: back });
    expect(turnPlan(session)).toMatchObject({ seq: SEQ, held: false, autoClaim: 'own', autoClaimAt: deadline });
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq, c.at])).toEqual([['claimTimeout', SEQ, back]]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(session.callsOf('claimAbandon')).toEqual([]);
    r.dispose();
  });

  it("guard: with the opponent present, the striker's own finalBlow claim goes out at the deadline", async () => {
    const { striker, other } = CASES[1];
    const w = openWindow(play1, striker);
    const wait = LIMITS.clockDelayMs + LIMITS.answerClockMs; // on the opponent's turn
    const session = new FakeSession(striker);
    session.limits = LIMITS;
    session.tip(w, SEQ, headOf(w, SEQ, T0, other));
    session.setPresence({ on: true, at: T0 - 5_000 });
    const r = attachResilience(session, { visibility: null, clockChanges: null, logger: quietLog() });
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(session.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq, c.at])).toEqual([['claimTimeout', SEQ, T0 + wait]]);
    r.dispose();
  });
});
