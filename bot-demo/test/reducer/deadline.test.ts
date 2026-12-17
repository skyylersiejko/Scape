// getPending, computeDeadline, the default config and when the reducer
// recomputes the deadline.
import { describe, expect, it } from 'vitest';
import type { GameConfig, GameState } from '../../src/types';
import {
  computeDeadline, deadlineMatches, defaultGameConfig, gameConfig, getPending, PENDING_RULES,
} from '../../src/game/pending';
import { claimTimeoutVia } from '../../src/game/actions/turn';
import type { GameAction } from '../../src/game/actions/types';
import { applyAction } from '../../src/game/reducer';
import {
  P1, P2, STRANGER, T0, accepted, baseState, cid, combatState, fakeReducer, local, online, pregameState, rejected, run, turnState,
  withStack,
} from './fixtures';

const timed = (s: GameState, now = T0): GameState => ({ ...s, deadline: computeDeadline(s, { now, online: true }) });

describe('getPending', () => {
  const cases: Array<[string, GameState, ReturnType<typeof getPending>]> = [
    ['before the picks', pregameState(), { kind: 'pregame', actors: [P1, P2] }],
    ['a forced discard', turnState(P1, P1, { pendingDiscard: { uid: P2, n: 1 } }), { kind: 'discard', actors: [P2] }],
    ['a stack, before a damage choice', { ...withStack(combatState(P1, 'pre-damage'), P1, P2), pendingDamageChoice: true },
      { kind: 'stack', actors: [P2] }],
    ['the damage choice', { ...combatState(P2, 'pre-damage'), pendingDamageChoice: true }, { kind: 'damageChoice', actors: [P2] }],
    ['the blocks step', combatState(P1, 'blocks', P1), { kind: 'blocks', actors: [P2] }],
    ['a stack during blocks', withStack(combatState(P1, 'blocks'), P2, P1), { kind: 'stack', actors: [P1] }],
    ['pre-damage', combatState(P1, 'pre-damage', P2), { kind: 'predamage', actors: [P2] }],
    ['the opponent holding priority', turnState(P1, P2), { kind: 'respond', actors: [P2] }],
    ['replenish', turnState(P2, P2, { phase: 'replenish' }), { kind: 'early', actors: [P2] }],
    ['draw', turnState(P1, P1, { phase: 'draw' }), { kind: 'early', actors: [P1] }],
    ['play1', turnState(P1), { kind: 'main', actors: [P1] }],
    ['attackers', combatState(P2, 'attackers'), { kind: 'main', actors: [P2] }],
    ['end', turnState(P1, P1, { phase: 'end' }), { kind: 'main', actors: [P1] }],
    ['a finished game', turnState(P1, P1, { winner: P1 }), null],
    ['an aborted game', turnState(P1, P1, { aborted: { why: 'desync' } }), null],
    // A final-blow window (zero-WP plan R3): its striker decides while the stack is empty.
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

  it('a started game whose Ancient was sacrificed is not pregame again', () => {
    const s = turnState(P1);
    expect(getPending({ ...s, p1State: { ...s.p1State, ancient: null } })).toEqual({ kind: 'main', actors: [P1] });
  });
});

describe('config', () => {
  it('defaults: today\'s timings, AFK, strict Wasp and the turn window online only', () => {
    const timers = { priority: 30_000, blocks: 30_000, early: 10_000, pregame: 60_000 };
    expect(defaultGameConfig(true)).toEqual({
      afkLimit: 3, strictWasp: true, timers, abandonMs: 90_000, windowMs: 180_000, windowShownMs: 165_000,
    });
    expect(defaultGameConfig(false)).toEqual({ afkLimit: 0, strictWasp: false, timers, abandonMs: 90_000 });
  });

  it('fills fields missing from the state\'s config', () => {
    const partial = { afkLimit: 5, timers: { priority: 1_234 } } as unknown as GameConfig;
    expect(gameConfig(baseState({ cfg: partial }), true)).toEqual({
      afkLimit: 5, strictWasp: true, timers: { priority: 1_234, blocks: 30_000, early: 10_000, pregame: 60_000 }, abandonMs: 90_000,
    });
  });

  it('every pending kind has a timer and an AFK rule', () => {
    expect(Object.keys(PENDING_RULES).sort()).toEqual(
      ['blocks', 'damageChoice', 'discard', 'early', 'finalBlow', 'main', 'predamage', 'pregame', 'respond', 'stack'],
    );
    expect(Object.entries(PENDING_RULES).filter(([, r]) => !r.countsTowardAfk).map(([k]) => k).sort())
      .toEqual(['early', 'pregame']);
  });
});

describe('computeDeadline', () => {
  const cfg: GameConfig = {
    afkLimit: 3, strictWasp: true, abandonMs: 90_000, timers: { priority: 5_000, blocks: 7_000, early: 1_000, pregame: 2_000 },
  };
  it.each([
    ['main', turnState(P1, P1, { cfg }), 5_000],
    ['blocks', { ...combatState(P1, 'blocks', P2), cfg }, 7_000],
    ['early', turnState(P1, P1, { phase: 'draw', cfg }), 1_000],
    ['pregame', pregameState({ cfg }), 2_000],
    ['main, no config', turnState(P1), 30_000],
  ] as const)('%s uses its timer', (_name, state, ms) => {
    const d = computeDeadline(state, { now: T0, online: true });
    expect(d?.at).toBe(T0 + ms);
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
    const next = accepted(run(fakeReducer, s, P1, { t: 'passPriority' }, online(T0 + 100)));
    expect(next.deadline).toEqual({ actors: [P2], kind: 'predamage', at: T0 + 100 + 30_000 });
  });

  it('when the pending actor acts, even if the wait stays the same', () => {
    const s = timed(turnState(P1));
    const next = accepted(run(fakeReducer, s, P1, { t: 'sacrificeLandscape', cardId: cid(P1, 'l1') }, online(T0 + 100)));
    expect(next.deadline).toEqual({ actors: [P1], kind: 'main', at: T0 + 100 + 30_000 });
  });

  it('not when the other player acts and the wait stays the same (locally; online only the pending player acts)', () => {
    const s = timed(turnState(P1));
    const next = accepted(run(fakeReducer, s, P2, { t: 'sacrificeLandscape', cardId: cid(P2, 'l1') }, local(T0 + 100)));
    expect(next.deadline).toBe(s.deadline);
    expect(rejected(run(fakeReducer, s, P2, { t: 'sacrificeLandscape', cardId: cid(P2, 'l1') }, online(T0 + 100))))
      .toBe('it is not your turn');
  });

  it('when the state had no deadline yet', () => {
    const next = accepted(run(fakeReducer, turnState(P1), P2, { t: 'sacrificeLandscape', cardId: cid(P2, 'l1') }, local(T0)));
    expect(next.deadline).toEqual({ actors: [P1], kind: 'main', at: T0 + 30_000 });
  });

  it('to null when the game ends', () => {
    const next = accepted(run(fakeReducer, timed(turnState(P1)), P2, { t: 'concede' }, online()));
    expect(next.deadline).toBeNull();
  });
});

describe('a claimed timeout in a final-blow window', () => {
  it('applies passPriority for the striker, its decline, and counts toward AFK', () => {
    const s = timed(turnState(P1, P1, { finalBlow: { uid: P2, both: false } }));
    const seen: Array<[string, GameAction]> = [];
    const claim = claimTimeoutVia((state, actor, action) => {
      seen.push([actor, action]);
      return { ...state, log: [...state.log, 'default applied'] };
    });
    const out = claim(s, P1, { t: 'claimTimeout' }, online(s.deadline!.at));
    expect(seen).toEqual([[P2, { t: 'passPriority' }]]);
    expect((out as GameState).timeouts).toEqual({ [P2]: 1 });
  });

  it.each([['online', online], ['local', local]] as const)('%s: the timeout event names the finalBlow wait', (_mode, ctx) => {
    const s = timed(turnState(P2, P2, { finalBlow: { uid: P2, both: false } }));
    const r = run(applyAction, s, P1, { t: 'claimTimeout' }, ctx(s.deadline!.at));
    if (!r.ok) throw new Error(r.reason);
    expect(r.events.filter(e => e.k === 'timeout')).toEqual([{ k: 'timeout', uid: P2, kind: 'finalBlow' }]);
  });
});
