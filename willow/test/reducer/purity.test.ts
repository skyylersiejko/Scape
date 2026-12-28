// applyAction is pure and total: it never throws, never mutates its (deep-frozen)
// inputs, and a rejected action changes nothing. Also the bookkeeping every
// accepted action gets: seq, started, the timeout counts, the popup and the events.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { ApplyCtx } from '../../src/game/actions/types';
import { ACTION_FAMILIES } from '../../src/game/actions/types';
import { appendedLogLines, applyAction } from '../../src/game/reducer';
import { deadlineMatches, getPending } from '../../src/game/pending';
import {
  ONLINE_CFG, P1, P2, STRANGER, T0, accepted, baseState, cid, combatState, deepFreeze, local, online, pregameState, rejected, run,
  turnState, withStack,
} from './fixtures';

/** mulberry32: a small seeded generator so the fuzz is repeatable. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('never throws, whatever the input', () => {
  const good = baseState();
  const states: unknown[] = [null, undefined, 0, 'state', [], {}, { player1: 1 }, { ...good, p1State: null },
    { ...good, stack: null }, { ...good, player2: good.player1 }, { ...good, log: 'x' }, good];
  const actors: unknown[] = [null, undefined, 7, {}, '', STRANGER, P1];
  const actions: unknown[] = [
    null, undefined, 1, 'passPriority', [], {}, { t: 1 }, { t: 'nope' }, { t: 'toString' }, { t: '__proto__' },
    { t: 'constructor' }, { t: 'hasOwnProperty' }, { t: 'declareAttackers', cardIds: 'x', on: true },
    { t: 'declareAttackers', cardIds: [1, null], on: true }, { t: 'declareAttackers', cardIds: [], on: 'yes' },
    { t: 'declareBlockers', pairs: 'x' }, { t: 'declareBlockers', pairs: [[1, 2, 3]] }, { t: 'declareBlockers', pairs: [null] },
    { t: 'chooseDamageMode', mode: { toString: null } }, { t: 'passPriority', extra: { deep: [1, 2] } },
    ...Object.values(ACTION_FAMILIES).flat().map(t => ({ t })),
  ];
  const ctxs: unknown[] = [null, undefined, {}, { now: NaN, online: true }, { now: 1, online: 'yes' },
    { now: Infinity, online: false }, { now: T0, online: true }, { now: T0, online: false }];

  it('returns a result, never an exception, for every combination', () => {
    let calls = 0;
    const frozen = <T>(xs: T[]) => xs.map(x => deepFreeze(x));
    for (const state of frozen(states)) {
      for (const actor of actors) {
        for (const action of frozen(actions)) {
          for (const ctx of frozen(ctxs)) {
            const result = applyAction(state as GameState, actor as string, action, ctx as ApplyCtx);
            calls++;
            expect(typeof result).toBe('object');
            if (!result.ok) expect(typeof result.reason).toBe('string');
            // Only the well-formed game, a player and a valid clock can get past the gates.
            if (result.ok) expect([state === good, actor === P1, ctx !== null && typeof ctx === 'object']).toEqual([true, true, true]);
          }
        }
      }
    }
    expect(calls).toBeGreaterThan(10_000);
  });

  it('a handler that throws becomes a rejection', () => {
    const r = applyAction(baseState({ p1State: { ...baseState().p1State, battlefield: null as never } }), P1,
      { t: 'sacrificeLandscape', cardId: cid(P1, 'l1') }, online());
    expect(rejected(r)).toMatch(/^internal error: /);
  });
});

describe('fuzz: random actions from random players', () => {
  const starts: Array<() => GameState> = [
    () => baseState(),
    () => turnState(P2, P2, { phase: 'replenish' }),
    () => turnState(P1, P1, { phase: 'draw' }),
    () => combatState(P1, 'attackers'),
    () => combatState(P2, 'blocks', P1),
    () => withStack(combatState(P1, 'attacked'), P2, P1),
    () => ({ ...combatState(P2, 'pre-damage'), pendingDamageChoice: true }),
    () => combatState(P1, 'after', P2),
    () => pregameState(),
    () => turnState(P1, P1, { pendingDiscard: { uid: P1, n: 1 } }),
  ];

  function randomAction(s: GameState, rand: () => number): unknown {
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
    const ids = [s.p1State, s.p2State].flatMap(ps => [...ps.hand, ...ps.battlefield].map(c => c.id));
    // 'c999999' is a well-formed card id that names no card.
    const id = () => pick([...ids, 'c999999']);
    return pick([
      { t: 'advancePhase' }, { t: 'endTurn' }, { t: 'passPriority' }, { t: 'passPriority' }, { t: 'passPriority' },
      { t: 'finishBlocks' }, { t: 'claimTimeout' }, { t: 'claimTimeout' }, { t: 'claimAbandon' },
      { t: 'chooseDamageMode', mode: pick(['additive', 'multiplicative']) },
      { t: 'declareAttackers', cardIds: [id(), id()], on: rand() < 0.7 },
      { t: 'declareBlockers', pairs: [[id(), id()]] },
      { t: 'playCard', cardId: id(), target: pick(['opponent', id()]) },
      { t: 'selectAncient', defId: 'misty_isle' }, { t: 'useAncient' },
      { t: 'sacrificeLandscape', cardId: id() }, { t: 'discard', cardId: id() }, { t: 'concede' },
    ]);
  }

  function checkInvariants(s: GameState): void {
    expect([P1, P2]).toContain(s.currentTurn);
    expect([P1, P2]).toContain(s.priorityPlayer);
    if (s.winner !== undefined) expect([P1, P2]).toContain(s.winner);
    const pending = getPending(s);
    if (pending === null) expect(s.deadline ?? null).toBeNull();
    else expect(deadlineMatches(s.deadline, pending)).toBe(true);
    for (const n of Object.values(s.timeouts ?? {})) expect(Number.isInteger(n) && n >= 0).toBe(true);
    const ids = [s.p1State, s.p2State].flatMap(ps =>
      [...ps.hand, ...ps.deck, ...ps.battlefield, ...ps.limbo, ...ps.yard, ...ps.exile, ...ps.ritualZone,
        ...(ps.ancient ? [ps.ancient] : [])].map(c => c.id));
    expect(new Set(ids).size).toBe(ids.length);
  }

  /** A local game has no clocks. Online both players have theirs from the moment that the game waits for one of them. */
  function checkClocks(s: GameState, ctx: ApplyCtx): void {
    if (!ctx.online) expect(s.clocks).toBeUndefined();
    if (!ctx.online || !s.deadline || s.deadline.kind === 'pregame') return;
    expect(Object.keys(s.clocks!).sort()).toEqual([P1, P2]);
    for (const c of Object.values(s.clocks!)) {
      // Nobody uses more than there is, and nothing runs backwards.
      expect([c.used, c.length - c.used, c.game, c.idle].filter(n => !Number.isFinite(n) || n < 0)).toEqual([]);
      expect([[0, 1, 2].includes(c.quick), [0, 1, 2, 3, 4].includes(c.extra), typeof c.rope]).toEqual([true, true, 'boolean']);
    }
    expect(s.deadline.since).toBe(ctx.now);
  }

  it('keeps every invariant over 40 seeded games of 150 actions', () => {
    let acceptedCount = 0;
    const ends = new Set<string | undefined>();
    for (let seed = 1; seed <= 40; seed++) {
      const rand = rng(seed);
      const isOnline = seed % 2 === 0;
      const start = (n: number): GameState => ({ ...starts[n % starts.length](), ...(isOnline && { cfg: ONLINE_CFG }) });
      let s = start(seed);
      let now = T0;
      for (let i = 0; i < 150; i++) {
        now += Math.floor(rand() * 40_000);
        const ctx: ApplyCtx = { now, online: isOnline };
        const actor = rand() < 0.05 ? STRANGER : rand() < 0.5 ? P1 : P2;
        const result = run(applyAction, s, actor, randomAction(s, rand), ctx);
        if (!result.ok) {
          expect(result.reason, `seed ${seed} step ${i}`).not.toMatch(/^internal error/);
          continue;
        }
        acceptedCount++;
        s = result.state;
        checkInvariants(s);
        checkClocks(s, ctx);
        ends.add(s.endReason);
        if (s.winner || s.aborted) s = start(seed + i);
      }
    }
    expect(acceptedCount).toBeGreaterThan(500);
    expect([...ends]).toContain('afk');
  });
});

describe('bookkeeping on every accepted action', () => {
  it('seq goes up by one from the input', () => {
    expect(accepted(run(applyAction, baseState({ seq: 41 }), P1, { t: 'advancePhase' }, local())).seq).toBe(42);
    expect(accepted(run(applyAction, baseState({ seq: NaN }), P1, { t: 'advancePhase' }, local())).seq).toBe(1);
  });

  it('a voluntary action resets only the actor\'s timeout count; a claim resets nobody', () => {
    const s = baseState({ timeouts: { [P1]: 2, [P2]: 1 } });
    expect(accepted(run(applyAction, s, P1, { t: 'advancePhase' }, online())).timeouts).toEqual({ [P1]: 0, [P2]: 1 });
    expect(accepted(run(applyAction, s, P1, { t: 'claimTimeout' }, online())).timeouts).toEqual({ [P1]: 3, [P2]: 1 });
  });

  it('leaves the timeout counts out of the state until there is one', () => {
    expect('timeouts' in accepted(run(applyAction, baseState(), P1, { t: 'advancePhase' }, online()))).toBe(false);
  });

  it('clears the previous popup first, so only a popup raised by this action is reported', () => {
    const r = run(applyAction, baseState({ pendingRitualPopup: 'old news' }), P1, { t: 'advancePhase' }, local());
    if (!r.ok) throw new Error(r.reason);
    expect(r.state.pendingRitualPopup).toBeUndefined();
    expect(r.events.some(e => e.k === 'popup')).toBe(false);
  });

  it('a rejected action leaves even the popup in place', () => {
    const s = baseState({ pendingRitualPopup: 'old news' });
    expect(run(applyAction, s, P2, { t: 'advancePhase' }, local()).ok).toBe(false);
    expect(s.pendingRitualPopup).toBe('old news');
  });

  it('reports log lines appended at the 50-line cap', () => {
    const log = Array.from({ length: 50 }, (_, i) => `line ${i}`);
    const r = run(applyAction, turnState(P1, P1, { phase: 'replenish', log }), P1, { t: 'advancePhase' }, local());
    if (!r.ok) throw new Error(r.reason);
    expect(r.state.log).toHaveLength(50);
    expect(r.events).toEqual([{ k: 'log', lines: [`${P1} drew 1 card(s).`, `${P2} drew 1 card(s).`] }]);
  });
});

describe('appendedLogLines', () => {
  it.each([
    [[], [], []],
    [['a'], ['a', 'b'], ['b']],
    [['a', 'b', 'c'], ['b', 'c', 'd'], ['d']],
    [['a', 'b', 'c'], ['c', 'd', 'e'], ['d', 'e']],
    [['a', 'b'], ['a', 'b'], []],
    [['a'], ['x'], ['x']],
    [['x', 'x', 'x'], ['x', 'x', 'x'], []],
  ])('%j → %j gives %j', (before, after, lines) => {
    expect(appendedLogLines(before, after)).toEqual(lines);
  });
});
