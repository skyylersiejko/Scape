// The striker's own claim in its final-blow window while the opponent is away
// (the owner's 0 WP rules, Thu 3 Dec 2026; plan §4.3 O2, critique B8 and E3).
// In a window on an empty stack the game waits on the striker (pending kind
// 'finalBlow'), and its claimed timeout applies the decline, which ends the game
// in the opponent's favour. So while this client's abandon claim is pending, the
// striker's own 'finalBlow' claim is held at any AFK count, as the AFK-ending
// claim is (afk-hold.test.ts), and the abandon claim ends the match for the
// player who stayed. Only that claim: the window's stack claims, the waiting
// player's claim and the viewer's other claims are unchanged (the "guard" tests).
// One coverage test times the case where the AFK hold can favour the opponent: a
// claim whose default opens the absent opponent's window (deadlines.ts).
//
// The windows are set by hand on real online states (state.finalBlow, the striker
// at 0 WP with priority), so these tests do not depend on how the engine opens
// one. What the decline does when it lands is the reducer's (test/reducer); here:
// which claims go out and when, and that the abandon claim ends the match.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState, StackEntry } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { freshRound } from '../../../src/game/engine';
import { computeDeadline, getPending, opponentOf } from '../../../src/game/pending';
import { LIMITS, matchOutcome, type MatchHead } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS } from '../../../src/match/online/times';
import { buildStartState } from '../../../src/match/online/replay';
import { planAbandon } from '../../../src/match/online/abandon';
import { planTurnDeadline } from '../../../src/match/online/deadlines';
import { attachResilience } from '../../../src/match/online/resilience';
import { playsOf } from '../../lib/stack';
import { ONLINE_CFG, P1, P2, card, cid, combatState, patchPlayer } from '../../reducer/fixtures';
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

/**
 * `striker`'s final-blow window opened on `state`: the striker at 0 WP, holding
 * priority, nobody having passed (plan E4), with `timeouts` consecutive
 * timeouts, and the deadline the reducer would compute at T0.
 */
function openWindow(state: GameState, striker: Uid, timeouts = 0): GameState {
  const seat = seatOf(state, striker);
  const w = freshRound({
    ...state,
    [seat]: { ...state[seat], willPower: 0 },
    finalBlow: { uid: striker, both: false },
    timeouts: { ...state.timeouts, [striker]: timeouts },
  }, striker);
  return { ...w, deadline: computeDeadline(w, { now: T0, online: true }) };
}

/** The window's stack: the striker's Ignite at the opponent on it, priority with `holder`. */
function withBlow(open: GameState, holder: Uid): GameState {
  const striker = open.finalBlow!.uid;
  const seat = seatOf(open, striker);
  const ignite = card('c900', 'ignite');
  const blow: StackEntry = { id: 'c901', cardInstanceId: ignite.id, cardDefId: ignite.defId, playerId: striker, paid: 0, target: 'opponent' };
  const s = freshRound({
    ...open,
    [seat]: { ...open[seat], limbo: [...open[seat].limbo, ignite] },
    stack: [blow],
    stackHistoryPlays: [...open.stackHistoryPlays, ...playsOf([blow])],
  }, holder);
  return { ...s, deadline: computeDeadline(s, { now: T0, online: true }) };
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
    it(`holds the striker's own finalBlow claim while the abandon claim is pending, at any AFK count (${label})`, () => {
      for (const n of [0, 1, LIMITS.afkLimit - 1]) {
        const w = openWindow(play1, striker, n);
        expect(getPending(w)).toEqual({ kind: 'finalBlow', actors: [striker] });
        const held = plan(striker, w, true);
        expect(held).toEqual({
          seq: SEQ, pending: striker, kind: 'finalBlow', mine: true, byWindow: false,
          shownAt: T0 + LIMITS.turnShownMs, claimAt: T0 + LIMITS.turnMs,
          autoClaimAt: null, autoClaim: null, afkHeld: true, key: expect.any(String),
        });
        // The same head's decision: once the hold ends, this claim goes out on this head.
        expect(held.key).toBe(plan(striker, w, false).key);
      }
    });

    it(`guard: without a pending abandon claim the striker's own finalBlow claim goes out at the shown deadline (${label})`, () => {
      const w = openWindow(play1, striker);
      for (const abandonPending of [false, undefined]) {
        expect(plan(striker, w, abandonPending)).toMatchObject({
          kind: 'finalBlow', mine: true, afkHeld: false, autoClaim: 'own', autoClaimAt: T0 + LIMITS.turnShownMs,
        });
      }
    });

    it(`guard: the waiting player's claim on the striker's window is never held (${label})`, () => {
      // The striker is the one away: its decline would hand the win to the viewer who stayed.
      expect(plan(other, openWindow(play1, striker), true)).toMatchObject({
        pending: striker, kind: 'finalBlow', mine: false, afkHeld: false,
        autoClaim: 'waiting', autoClaimAt: T0 + LIMITS.turnMs + DEADLINE_MARGIN_MS,
      });
    });

    it(`guard: the window's stack claims are held only at the AFK count, as on any stack (${label})`, () => {
      // The striker holds priority over its own blow (plan E6).
      const mine = withBlow(openWindow(play1, striker), striker);
      expect(getPending(mine)).toEqual({ kind: 'stack', actors: [striker] });
      expect(plan(striker, mine, true)).toMatchObject({ kind: 'stack', afkHeld: false, autoClaim: 'own' });
      // At afkLimit - 1 the count test holds the claim, as on any stack. In a window that
      // claim no longer ends the match by AFK (the reducer's afkForfeit leaves a window to
      // decide, plan R4, CONTRACT §6.8), so here the hold is wider than it needs to be.
      // The count is set by hand: in play a blow resets the striker's count, so its claim
      // reaches afkLimit - 1 in a window only over the opponent's race, where the hold can
      // only favour the player who stayed (ownClaimEndsMatch in deadlines.ts).
      const lastStrike = withBlow(openWindow(play1, striker, LIMITS.afkLimit - 1), striker);
      expect(plan(striker, lastStrike, true)).toMatchObject({ kind: 'stack', afkHeld: true, autoClaimAt: null });
      // The opponent holds priority over the striker's blow (after the striker passed).
      const theirs = withBlow(openWindow(play1, striker), other);
      expect(getPending(theirs)).toEqual({ kind: 'stack', actors: [other] });
      expect(plan(other, theirs, true)).toMatchObject({ kind: 'stack', mine: true, afkHeld: false, autoClaim: 'own' });
    });
  }

  it("guard: outside a window the viewer's own claims are held only when they would end the match by AFK", () => {
    expect(getPending(play1)).toEqual({ kind: 'main', actors: [first] });
    expect(plan(first, play1, true)).toMatchObject({ kind: 'main', afkHeld: false, autoClaim: 'own' });
    const lastStrike = { ...play1, timeouts: { [first]: LIMITS.afkLimit - 1 } };
    expect(plan(first, lastStrike, true)).toMatchObject({ kind: 'main', afkHeld: true, autoClaimAt: null });
  });

  it("coverage: a counted claim at afkLimit - 1 whose default opens the absent opponent's window is held too, though unheld the viewer would win before the abandon claim", () => {
    // ownClaimEndsMatch's one case where the AFK test's wider hold can favour the opponent.
    // The viewer's merfolk (power 2) attacks unblocked. After the viewer's pass before the
    // damage the opponent uses its Nest of Swarm and passes, so the viewer's next pass, the
    // default of a wait at afkLimit - 1, deals the damage. It brings the opponent from 2 WP to
    // 0 while the opponent holds Ignites and landscapes, a lethal blow at the viewer's 2 WP, so
    // the reducer opens the opponent's window and, under R4, does not forfeit. What follows is
    // timed on a window set by hand, as everywhere in this file.
    const viewOf = (viewer: Uid, state: GameState, head: MatchHead, abandonPending: boolean) => planTurnDeadline({
      viewer, limits: LIMITS, phase: 'playing', result: null, state, head, abandonPending,
    })!;
    for (const viewer of [P1, P2]) {
      let s = combatState(viewer, 'pre-damage');
      const away = opponentOf(s, viewer);
      s = patchPlayer(patchPlayer(s, viewer, { willPower: 2 }), away, { willPower: 2, ancient: card(cid(away, 'anc'), 'nest_of_swarm') });
      s = play({ ...s, cfg: ONLINE_CFG, timeouts: { [viewer]: LIMITS.afkLimit - 2 } }, viewer, { t: 'claimTimeout' }, T0 - 2_000);
      s = play(s, away, { t: 'useAncient' }, T0 - 1_000);
      s = play(s, away, { t: 'passPriority' }, T0);
      expect([getPending(s), s.timeouts?.[viewer]]).toEqual([{ kind: 'predamage', actors: [viewer] }, LIMITS.afkLimit - 1]);
      const head = headOf(s, SEQ, T0, away);
      // The opponent leaves a second after its pass.
      const abandonAt = planAbandon({
        limits: LIMITS, phase: 'playing', connected: true, head, result: null, presence: { on: false, at: T0 + 1_000 },
      }).view.claimAt!;
      expect(abandonAt).toBe(T0 + 1_000 + LIMITS.abandonMs + DEADLINE_MARGIN_MS);
      // The AFK test sees only the kind and the count: held.
      expect(viewOf(viewer, s, head, true)).toMatchObject({ kind: 'predamage', mine: true, afkHeld: true, autoClaimAt: null });
      // Unheld, the claim would go out at the shown deadline and open the opponent's window;
      // the viewer's waiting claim on it, the decline that makes the viewer the winner, would
      // fall due turnMs later, before the abandon claim. Held, an opponent back in between
      // gets its window.
      const unheldAt = viewOf(viewer, s, head, false).autoClaimAt!;
      expect(unheldAt).toBe(T0 + LIMITS.turnShownMs);
      expect(play(s, viewer, { t: 'claimTimeout' }, unheldAt)).toMatchObject({ finalBlow: { uid: away }, timeouts: { [viewer]: LIMITS.afkLimit } });
      const opened = openWindow({ ...s, timeouts: { [viewer]: LIMITS.afkLimit } }, away);
      const waiting = viewOf(viewer, opened, headOf(opened, SEQ + 1, unheldAt, viewer), true);
      expect(waiting).toMatchObject({
        pending: away, kind: 'finalBlow', mine: false, afkHeld: false,
        autoClaim: 'waiting', autoClaimAt: unheldAt + LIMITS.turnMs + DEADLINE_MARGIN_MS,
      });
      expect(waiting.autoClaimAt!).toBeLessThan(abandonAt);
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
      expect(LIMITS.turnShownMs).toBeLessThan(LIMITS.abandonMs);
      const w = openWindow(play1, striker);
      // A session that plays every submit through the real reducer (fixtures.ts).
      const session = new AutoSession(striker, LATENCY);
      session.limits = LIMITS;
      session.setPresence({ on: true, at: T0 - 5_000 });
      session.tip(w, SEQ, headOf(w, SEQ, T0, other));
      const r = attachResilience(session, { visibility: null, clockChanges: null, logger: quietLog() });
      expect(turnPlan(session)).toMatchObject({ seq: SEQ, kind: 'finalBlow', mine: true, autoClaim: 'own', afkHeld: false });

      // The opponent leaves two seconds into the striker's decision.
      await vi.advanceTimersByTimeAsync(2_000);
      const P = Date.now();
      session.setPresence({ on: false, at: P });
      const banner = r.view().abandon;
      expect(banner).toMatchObject({ opponentOff: true, willClaim: true, claimAt: P + LIMITS.abandonMs + DEADLINE_MARGIN_MS });
      expect(turnPlan(session)).toMatchObject({ seq: SEQ, kind: 'finalBlow', afkHeld: true, autoClaimAt: null, autoClaim: null });

      // Well past the shown deadline: the decline, which would hand the absent opponent the win, is not sent.
      await vi.advanceTimersByTimeAsync(T0 + LIMITS.turnShownMs + 5_000 - Date.now());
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
    // Replies stay pending: what the decline does is the reducer's, not in question here.
    const session = new FakeSession(striker);
    session.limits = LIMITS;
    session.tip(w, SEQ, headOf(w, SEQ, T0, other));
    session.setPresence({ on: false, at: T0 });
    const r = attachResilience(session, { visibility: null, clockChanges: null, logger: quietLog() });
    expect(turnPlan(session)).toMatchObject({ seq: SEQ, kind: 'finalBlow', afkHeld: true, autoClaimAt: null });

    // Overdue and held for as long as the opponent is away.
    await vi.advanceTimersByTimeAsync(LIMITS.turnShownMs + 10_000);
    expect(session.calls).toEqual([]);

    // Back in time: the claim was due long ago, so it goes out at once, from head.at (no fresh window).
    const back = Date.now();
    session.setPresence({ on: true, at: back });
    expect(turnPlan(session)).toMatchObject({ seq: SEQ, afkHeld: false, autoClaim: 'own', autoClaimAt: T0 + LIMITS.turnShownMs });
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq, c.at])).toEqual([['claimTimeout', SEQ, back]]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(session.callsOf('claimAbandon')).toEqual([]);
    r.dispose();
  });

  it("guard: with the opponent present, the striker's own finalBlow claim goes out at the shown deadline", async () => {
    const { striker, other } = CASES[1];
    const w = openWindow(play1, striker);
    const session = new FakeSession(striker);
    session.limits = LIMITS;
    session.tip(w, SEQ, headOf(w, SEQ, T0, other));
    session.setPresence({ on: true, at: T0 - 5_000 });
    const r = attachResilience(session, { visibility: null, clockChanges: null, logger: quietLog() });
    await vi.advanceTimersByTimeAsync(LIMITS.turnShownMs - 1);
    expect(session.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq, c.at])).toEqual([['claimTimeout', SEQ, T0 + LIMITS.turnShownMs]]);
    r.dispose();
  });
});
