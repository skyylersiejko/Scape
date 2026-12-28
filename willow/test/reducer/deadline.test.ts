// getPending, computeDeadline, the config they go by, and when the reducer
// recomputes the deadline.
import { describe, expect, it } from 'vitest';
import type { GameConfig, GameState } from '../../src/types';
import { WILLOW_TIMERS, computeDeadline, deadlineMatches, gameConfig, getPending, PENDING_RULES } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import {
  ONLINE_CFG, P1, P2, STRANGER, T0, accepted, baseState, cid, combatState, local, online, pregameState, rejected, run, turnState,
  withStack,
} from './fixtures';

const timed = (s: GameState, now = T0): GameState => ({ ...s, deadline: computeDeadline(s, { now, online: true }) });

describe('getPending', () => {
  const cases: Array<[string, GameState, ReturnType<typeof getPending>]> = [
    ['before the picks', pregameState(), { kind: 'pregame', actors: [P1, P2] }],
    ['a forced discard', turnState(P1, P1, { pendingDiscard: { uid: P2, n: 1 } }), { kind: 'discard', actors: [P2] }],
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

describe('config', () => {
  it('is what the state names; a game against Willow names none and has no limit on timeouts', () => {
    expect(gameConfig(baseState({ cfg: ONLINE_CFG }))).toBe(ONLINE_CFG);
    expect(gameConfig(baseState())).toEqual({ afkLimit: 0, timers: WILLOW_TIMERS });
  });

  it('every pending kind has a timer and an AFK rule', () => {
    expect(Object.keys(PENDING_RULES).sort()).toEqual(
      ['blocks', 'damageChoice', 'discard', 'early', 'finalBlow', 'main', 'predamage', 'pregame', 'recycle', 'respond', 'stack'],
    );
    expect(Object.entries(PENDING_RULES).filter(([, r]) => !r.countsTowardAfk).map(([k]) => k).sort())
      .toEqual(['early', 'pregame']);
  });
});

describe('computeDeadline', () => {
  const cfg: GameConfig = { afkLimit: 3, timers: { priority: 5_000, blocks: 7_000, pregame: 2_000 } };
  it.each([
    ['main', turnState(P1, P1, { cfg }), 5_000],
    ['blocks', { ...combatState(P1, 'blocks', P2), cfg }, 7_000],
    ['early', turnState(P1, P1, { phase: 'replenish', cfg }), 5_000],
    ['respond', turnState(P1, P1, { phase: 'draw', cfg }), 5_000],
    ['recycle', turnState(P1, P1, { pendingRecycle: { uid: P1 }, cfg }), 5_000],
    ['pregame', pregameState({ cfg }), 2_000],
    ['main, no config', turnState(P1), 30_000],
  ] as const)('%s uses its timer', (name, state, ms) => {
    const d = computeDeadline(state, { now: T0, online: true });
    expect([d?.kind, d?.at]).toEqual([name.split(',')[0], T0 + ms]);
    expect(deadlineMatches(d, getPending(state))).toBe(true);
  });

  it('a final-blow window: the striker, on the priority timer', () => {
    const s = turnState(P1, P1, { cfg, finalBlow: { uid: P2, both: false } });
    expect(computeDeadline(s, { now: T0, online: true })).toEqual({ actors: [P2], kind: 'finalBlow', at: T0 + 5_000 });
    expect(PENDING_RULES.finalBlow).toEqual({ timer: 'priority', countsTowardAfk: true });
  });

  it('is null when nothing is pending', () => {
    expect(computeDeadline(turnState(P1, P1, { winner: P2 }), { now: T0, online: true })).toBeNull();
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
  it('when the pending actor changes', () => {
    const s = timed(combatState(P1, 'pre-damage'));
    const next = accepted(run(applyAction, s, P1, { t: 'passPriority' }, online(T0 + 100)));
    expect(next.deadline).toEqual({ actors: [P2], kind: 'predamage', at: T0 + 100 + 30_000 });
  });

  it('when the pending actor acts, even if the wait stays the same', () => {
    const s = timed(turnState(P1));
    const next = accepted(run(applyAction, s, P1, { t: 'sacrificeLandscape', cardId: cid(P1, 'l1') }, online(T0 + 100)));
    expect(next.deadline).toEqual({ actors: [P1], kind: 'main', at: T0 + 100 + 30_000 });
  });

  it('not when the other player acts and the wait stays the same (locally; online only the pending player acts)', () => {
    const s = timed(turnState(P1));
    const next = accepted(run(applyAction, s, P2, { t: 'sacrificeLandscape', cardId: cid(P2, 'l1') }, local(T0 + 100)));
    expect(next.deadline).toBe(s.deadline);
    expect(rejected(run(applyAction, s, P2, { t: 'sacrificeLandscape', cardId: cid(P2, 'l1') }, online(T0 + 100))))
      .toBe('it is not your turn');
  });

  it('when the state had no deadline yet', () => {
    const next = accepted(run(applyAction, turnState(P1), P2, { t: 'sacrificeLandscape', cardId: cid(P2, 'l1') }, local(T0)));
    expect(next.deadline).toEqual({ actors: [P1], kind: 'main', at: T0 + 30_000 });
  });

  it('to null when the game ends', () => {
    const next = accepted(run(applyAction, timed(turnState(P1)), P2, { t: 'concede' }, online()));
    expect(next.deadline).toBeNull();
  });
});

describe('a claimed timeout in a final-blow window', () => {
  it('is the striker\'s decline, and counts toward AFK', () => {
    const s = timed(turnState(P1, P1, { finalBlow: { uid: P2, both: false } }));
    const next = accepted(run(applyAction, s, P1, { t: 'claimTimeout' }, online(s.deadline!.at)));
    expect([next.winner, next.finalBlow, next.timeouts]).toEqual([P1, undefined, { [P2]: 1 }]);
  });

  it.each([['online', online], ['local', local]] as const)('%s: the timeout event names the finalBlow wait', (_mode, ctx) => {
    const s = timed(turnState(P2, P2, { finalBlow: { uid: P2, both: false } }));
    const r = run(applyAction, s, P1, { t: 'claimTimeout' }, ctx(s.deadline!.at));
    if (!r.ok) throw new Error(r.reason);
    expect(r.events.filter(e => e.k === 'timeout')).toEqual([{ k: 'timeout', uid: P2, kind: 'finalBlow' }]);
  });
});
