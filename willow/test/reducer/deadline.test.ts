// getPending, computeDeadline, how long a wait lasts against Willow and online, and when
// the reducer recomputes the deadline. What the clocks of an online game do is in
// test/engine/clock.test.ts.
import { describe, expect, it } from 'vitest';
import type { GameState, PendingKind } from '../../src/types';
import { computeDeadline } from '../../src/game/clock';
import { WILLOW_TIMERS, deadlineMatches, getPending, isMissed, timerFor } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import {
  ONLINE_CFG, P1, P2, STRANGER, T0, accepted, baseState, cid, combatState, local, online, pregameState, rejected, run, turnState,
  waiting, withStack,
} from './fixtures';

/** A game against Willow that began to wait at T0. An online one: `waiting`. */
const timed = (s: GameState): GameState => ({ ...s, deadline: computeDeadline(s, local(T0)) });

/** `s` with a new Ancient to choose for each of `uids`. */
const chooses = (s: GameState, ...uids: string[]): GameState => ({
  ...s,
  p1State: { ...s.p1State, needsNewAncient: uids.includes(P1) },
  p2State: { ...s.p2State, needsNewAncient: uids.includes(P2) },
});

describe('getPending', () => {
  const cases: Array<[string, GameState, ReturnType<typeof getPending>]> = [
    ['before the picks', pregameState(), { kind: 'pregame', actors: [P1, P2] }],
    ['a forced discard', turnState(P1, P1, { pendingDiscard: { uid: P2, n: 1 } }), { kind: 'discard', actors: [P2] }],
    // A new Ancient to choose, after a Grow or for a Cancel: before anything else, whoever has priority.
    ['a new Ancient on one\'s own turn', chooses(turnState(P1), P1), { kind: 'newAncient', actors: [P1] }],
    ['a new Ancient on the other player\'s turn', chooses(turnState(P1), P2), { kind: 'newAncient', actors: [P2] }],
    ['a new Ancient over the cards that are left on the stack', chooses(withStack(turnState(P1), P1, P1), P2), { kind: 'newAncient', actors: [P2] }],
    ['a new Ancient in a step of combat', chooses(combatState(P1, 'pre-damage', P1), P2), { kind: 'newAncient', actors: [P2] }],
    ['a new Ancient of each player: the turn player first', chooses(turnState(P2, P1), P1, P2), { kind: 'newAncient', actors: [P2] }],
    ['a discard comes before a new Ancient', chooses(turnState(P1, P1, { pendingDiscard: { uid: P2, n: 1 } }), P1), { kind: 'discard', actors: [P2] }],
    ['a final-blow window ends the game: nobody chooses a new Ancient in it', chooses(turnState(P1, P2, { finalBlow: { uid: P2, both: false } }), P1, P2),
      { kind: 'finalBlow', actors: [P2] }],
    ['guard: a stack comes before a damage choice', { ...withStack(combatState(P1, 'pre-damage'), P1, P2), pendingDamageChoice: true },
      { kind: 'stack', actors: [P2] }],
    ['the damage choice', { ...combatState(P2, 'pre-damage'), pendingDamageChoice: true }, { kind: 'damageChoice', actors: [P2] }],
    ['the blocks step', combatState(P1, 'blocks', P1), { kind: 'blocks', actors: [P2] }],
    ['a stack once the attack is declared', withStack(combatState(P1, 'attacked'), P2, P1), { kind: 'stack', actors: [P1] }],
    ['pre-damage', combatState(P1, 'pre-damage', P2), { kind: 'predamage', actors: [P2] }],
    ['the opponent holding priority', turnState(P1, P2), { kind: 'respond', actors: [P2] }],
    ['the opponent holding priority once the attack is declared', combatState(P1, 'attacked', P2), { kind: 'respond', actors: [P2] }],
    ['the opponent holding priority in the end step', turnState(P1, P2, { phase: 'end' }), { kind: 'respond', actors: [P2] }],
    ['replenish', turnState(P2, P2, { phase: 'replenish' }), { kind: 'early', actors: [P2] }],
    // The turn player too only answers in these: a pass, or a card.
    ['draw', turnState(P1, P1, { phase: 'draw' }), { kind: 'respond', actors: [P1] }],
    ['end', turnState(P1, P1, { phase: 'end' }), { kind: 'respond', actors: [P1] }],
    ['attacked', combatState(P2, 'attacked'), { kind: 'respond', actors: [P2] }],
    ['after the damage', combatState(P1, 'after'), { kind: 'respond', actors: [P1] }],
    ['play1', turnState(P1), { kind: 'main', actors: [P1] }],
    ['before the attackers', combatState(P1, 'pre'), { kind: 'respond', actors: [P1] }],
    ['attackers', combatState(P2, 'attackers'), { kind: 'main', actors: [P2] }],
    ['play2', turnState(P2, P2, { phase: 'play2' }), { kind: 'main', actors: [P2] }],
    ['a finished game', turnState(P1, P1, { winner: P1 }), null],
    ['an aborted game', turnState(P1, P1, { aborted: { why: 'desync' } }), null],
    // A final-blow window: its striker decides while the stack is empty.
    ['a final-blow window on the opponent\'s turn', turnState(P1, P2, { finalBlow: { uid: P2, both: false } }),
      { kind: 'finalBlow', actors: [P2] }],
    ['a final-blow window while the other player holds priority', turnState(P1, P1, { finalBlow: { uid: P2, both: true } }),
      { kind: 'finalBlow', actors: [P2] }],
    ['a final-blow window on the striker\'s own turn', turnState(P2, P2, { finalBlow: { uid: P2, both: false } }),
      { kind: 'finalBlow', actors: [P2] }],
    ['a final-blow window during a damage choice',
      { ...combatState(P1, 'pre-damage'), pendingDamageChoice: true, finalBlow: { uid: P2, both: false } },
      { kind: 'finalBlow', actors: [P2] }],
    ['a final-blow window at blocks', { ...combatState(P1, 'blocks', P1), finalBlow: { uid: P1, both: false } },
      { kind: 'finalBlow', actors: [P1] }],
    ['a final-blow window at pre-damage', { ...combatState(P1, 'pre-damage', P2), finalBlow: { uid: P1, both: false } },
      { kind: 'finalBlow', actors: [P1] }],
    ['guard: a final-blow window with blows on the stack is the stack, for the priority holder',
      { ...withStack(turnState(P1), P1, P2), finalBlow: { uid: P1, both: false } }, { kind: 'stack', actors: [P2] }],
    ['guard: a forced discard comes before a final-blow window',
      turnState(P1, P1, { finalBlow: { uid: P1, both: false }, pendingDiscard: { uid: P2, n: 1 } }),
      { kind: 'discard', actors: [P2] }],
    ['guard: a final-blow window that names no player is no window',
      turnState(P1, P1, { finalBlow: { uid: STRANGER, both: false } }), { kind: 'main', actors: [P1] }],
    ['guard: a finished game with a final-blow window', turnState(P1, P1, { winner: P1, finalBlow: { uid: P2, both: false } }), null],
  ];
  it.each(cases)('%s', (_name, state, expected) => {
    expect(getPending(state)).toEqual(expected);
  });

  it('a started game whose Ancient was used is not pregame again', () => {
    const s = turnState(P1);
    expect(getPending({ ...s, p1State: { ...s.p1State, ancient: null } })).toEqual({ kind: 'main', actors: [P1] });
  });
});

describe('every pending kind', () => {
  /** Whether a player whose time runs out in a wait of this kind has missed a deadline (`state.timeouts`). */
  const MISSED: Record<PendingKind, boolean> = {
    pregame: false, discard: true, recycle: true, newAncient: true, finalBlow: true, damageChoice: true, blocks: true, stack: true,
    predamage: true, early: false, respond: true, main: true,
  };
  const kinds = Object.keys(MISSED) as PendingKind[];

  it('counts as a missed deadline, but for the choice of the Ancients and a step that nobody decides', () => {
    expect(Object.fromEntries(kinds.map(k => [k, isMissed(k)]))).toEqual(MISSED);
  });

  it('has 30 s where no clock runs, the choice of the Ancients 60 s or what the config says', () => {
    expect(WILLOW_TIMERS).toEqual({ answer: 30_000, pregame: 60_000 });
    for (const [state, pregame] of [[baseState(), 60_000], [baseState({ cfg: { ...ONLINE_CFG, pregameMs: 2_000 } }), 2_000]] as const) {
      for (const kind of kinds) expect(timerFor(state, kind), kind).toBe(kind === 'pregame' ? pregame : 30_000);
    }
  });
});

describe('computeDeadline', () => {
  // The kind of the wait, the state, and for how long the game waits: against Willow 30 s; online 2 s, and then the
  // 61 s of the turn player or the 45 s of the other one, whoever is asked.
  const ROWS: ReadonlyArray<readonly [PendingKind, string, GameState, number]> = [
    ['main', P1, turnState(P1), 63_000],
    ['respond', P1, turnState(P1, P1, { phase: 'draw' }), 63_000],
    ['respond', P2, turnState(P1, P2), 47_000],
    ['stack', P1, withStack(turnState(P1), P1, P1), 63_000],
    ['stack', P2, withStack(turnState(P1), P1, P2), 47_000],
    ['blocks', P2, combatState(P1, 'blocks', P2), 47_000],
    ['damageChoice', P1, { ...combatState(P1, 'pre-damage'), pendingDamageChoice: true }, 63_000],
    ['predamage', P2, combatState(P1, 'pre-damage', P2), 47_000],
    ['discard', P1, turnState(P1, P1, { pendingDiscard: { uid: P1, n: 1 } }), 63_000],
    ['recycle', P2, turnState(P1, P1, { pendingRecycle: { uid: P2 } }), 47_000],
    ['newAncient', P1, chooses(withStack(turnState(P1), P1, P1), P1), 63_000],
    ['newAncient', P2, chooses(withStack(turnState(P1), P1, P1), P2), 47_000],
    ['finalBlow', P1, turnState(P1, P1, { finalBlow: { uid: P1, both: false } }), 63_000],
    ['finalBlow', P2, turnState(P1, P1, { finalBlow: { uid: P2, both: false } }), 47_000],
  ];
  it.each(ROWS)('%s of %s', (kind, uid, state, ms) => {
    const willow = computeDeadline(state, local(T0));
    expect(willow).toEqual({ actors: [uid], kind, at: T0 + 30_000 });
    const clocked = waiting(state).deadline;
    expect(clocked).toEqual({ actors: [uid], kind, at: T0 + ms, since: T0, from: T0 + 2_000 });
    for (const d of [willow, clocked]) expect(deadlineMatches(d, getPending(state))).toBe(true);
  });

  it('replenish, which only a game against Willow stops at', () => {
    expect(computeDeadline(turnState(P1, P1, { phase: 'replenish' }), local(T0))).toEqual({ actors: [P1], kind: 'early', at: T0 + 30_000 });
  });

  it('the choice of the Ancients: no clock runs yet, online either', () => {
    for (const ctx of [local(T0), online(T0)]) {
      expect(computeDeadline(pregameState(), ctx)).toEqual({ actors: [P1, P2], kind: 'pregame', at: T0 + 60_000 });
      const cfg = { ...ONLINE_CFG, pregameMs: 2_000 };
      expect(computeDeadline(pregameState({ cfg }), ctx)).toEqual({ actors: [P1, P2], kind: 'pregame', at: T0 + 2_000 });
    }
  });

  it('is null when nothing is pending', () => {
    for (const ctx of [local(T0), online(T0)]) expect(computeDeadline(turnState(P1, P1, { winner: P2 }), ctx)).toBeNull();
    expect(waiting(turnState(P1, P1, { winner: P2 })).deadline).toBeNull();
  });

  it('matches only the same kind and the same actors', () => {
    const d = { actors: [P1], kind: 'main' as const, at: 1 };
    expect(deadlineMatches(d, { kind: 'main', actors: [P1] })).toBe(true);
    expect(deadlineMatches(d, { kind: 'main', actors: [P2] })).toBe(false);
    expect(deadlineMatches(d, { kind: 'early', actors: [P1] })).toBe(false);
    expect(deadlineMatches(null, { kind: 'main', actors: [P1] })).toBe(false);
  });
});

describe('the reducer recomputes the deadline', () => {
  const sacrifice = (uid: string) => ({ t: 'sacrificeLandscape', cardId: cid(uid, 'l1') });

  it('when the pending actor changes', () => {
    const s = combatState(P1, 'pre-damage');
    const willow = accepted(run(applyAction, timed(s), P1, { t: 'passPriority' }, local(T0 + 100)));
    expect(willow.deadline).toEqual({ actors: [P2], kind: 'predamage', at: T0 + 100 + 30_000 });
    const clocked = accepted(run(applyAction, waiting(s), P1, { t: 'passPriority' }, online(T0 + 100)));
    expect(clocked.deadline).toEqual({ actors: [P2], kind: 'predamage', at: T0 + 100 + 47_000, since: T0 + 100, from: T0 + 2_100 });
  });

  it('when the pending actor acts, even if the wait stays the same', () => {
    const willow = accepted(run(applyAction, timed(turnState(P1)), P1, sacrifice(P1), local(T0 + 100)));
    expect(willow.deadline).toEqual({ actors: [P1], kind: 'main', at: T0 + 100 + 30_000 });
    // Online the same clock goes on, with the 7 s that the landscape adds.
    const clocked = accepted(run(applyAction, waiting(turnState(P1)), P1, sacrifice(P1), online(T0 + 100)));
    expect(clocked.deadline).toEqual({ actors: [P1], kind: 'main', at: T0 + 70_000, since: T0 + 100, from: T0 + 2_000 });
  });

  it('not when the other player acts and the wait stays the same (locally; online only the pending player acts)', () => {
    const s = timed(turnState(P1));
    const next = accepted(run(applyAction, s, P2, sacrifice(P2), local(T0 + 100)));
    expect(next.deadline).toBe(s.deadline);
    expect(rejected(run(applyAction, waiting(turnState(P1)), P2, sacrifice(P2), online(T0 + 100)))).toBe('it is not your turn');
  });

  it('when the state had no deadline yet', () => {
    const next = accepted(run(applyAction, turnState(P1), P2, sacrifice(P2), local(T0)));
    expect(next.deadline).toEqual({ actors: [P1], kind: 'main', at: T0 + 30_000 });
  });

  it('to null when the game ends', () => {
    for (const [s, ctx] of [[timed(turnState(P1)), local()], [waiting(turnState(P1)), online()]] as const) {
      expect(accepted(run(applyAction, s, P2, { t: 'concede' }, ctx)).deadline).toBeNull();
    }
  });
});

describe.each([['online', waiting, online], ['local', timed, local]] as const)('a claimed timeout in a final-blow window, %s', (_mode, begun, ctx) => {
  it('is the striker\'s decline, and counts as a deadline missed', () => {
    const s = begun(turnState(P1, P1, { finalBlow: { uid: P2, both: false } }));
    const next = accepted(run(applyAction, s, P1, { t: 'claimTimeout' }, ctx(s.deadline!.at)));
    expect([next.winner, next.endReason, next.finalBlow, next.timeouts]).toEqual([P1, 'life', undefined, { [P2]: 1 }]);
  });

  it('the timeout event names the finalBlow wait', () => {
    const s = begun(turnState(P2, P2, { finalBlow: { uid: P2, both: false } }));
    const r = run(applyAction, s, P1, { t: 'claimTimeout' }, ctx(s.deadline!.at));
    if (!r.ok) throw new Error(r.reason);
    expect(r.events.filter(e => e.k === 'timeout')).toEqual([{ k: 'timeout', uid: P2, kind: 'finalBlow' }]);
  });
});
