import { describe, expect, it } from 'vitest';
import {
  beginPriorityWindow, recordPriorityPass, resetPriority, sanitizeGameState, stripUndefined, takeShuffle,
} from '../../src/game/engine';
import { digest } from '../../src/game/digest';
import { isRngState } from '../../src/game/rng';
import type { GameState } from '../../src/types';
import { deepFreeze, rtdbRoundTrip, seeded } from './helpers';
import { runScript } from './script';

const genesis = () => seeded()();

describe('sanitizeGameState', () => {
  it('leaves every state of the scripted game unchanged, by digest, and is idempotent', () => {
    for (const { label, state } of runScript(seeded())) {
      const once = sanitizeGameState(deepFreeze(state));
      expect(digest(once), label).toBe(digest(state));
      expect(once, label).toEqual(state);
      expect(sanitizeGameState(once), label).toEqual(once);
    }
  });

  it('restores lists, keyed objects and the Ancient that RTDB drops when empty or null', () => {
    const s = genesis();
    const raw = rtdbRoundTrip(stripUndefined(s)) as Record<string, unknown>;
    const p1 = raw.p1State as Record<string, unknown>;
    // What RTDB lost:
    for (const key of ['battlefield', 'limbo', 'yard', 'exile', 'attackers', 'ritualZone', 'blockers', 'ancient']) {
      expect(p1[key], key).toBeUndefined();
    }
    expect(raw.stack).toBeUndefined();
    expect(raw.stackHistoryPlays).toBeUndefined();
    const fixed = sanitizeGameState(raw as unknown as GameState);
    expect(fixed.p1State.battlefield).toEqual([]);
    expect(fixed.p1State.blockers).toEqual({});
    expect(fixed.p1State.ancient).toBeNull();
    expect(fixed.stack).toEqual([]);
    expect(fixed.stackHistoryPlays).toEqual([]);
    expect(digest(fixed)).toBe(digest(s));
  });

  it('undoes RTDB array/object swaps', () => {
    const s = genesis();
    const swapped = {
      ...s,
      // An array with holes read back as an object keyed by index.
      log: { 0: 'Game started!', 2: 'later' },
      // Keyed objects whose keys were all small integers read back as arrays.
      timeouts: [2, undefined, 1],
      stackPassPriority: { stackOrder: ['x'], passOrder: { 0: 1 } },
      p1State: { ...s.p1State, blockers: ['c9'] },
    } as unknown as GameState;
    const fixed = sanitizeGameState(swapped);
    expect(fixed.log).toEqual(['Game started!', 'later']);
    expect(fixed.timeouts).toEqual({ 0: 2, 2: 1 });
    expect(fixed.stackPassPriority).toEqual({ stackOrder: { 0: 'x' }, passOrder: { 0: 1 } });
    expect(fixed.p1State.blockers).toEqual({ 0: 'c9' });
  });

  it('keeps an open priority window whose maps RTDB dropped', () => {
    const s = genesis();
    const passed = recordPriorityPass(beginPriorityWindow(s, s.currentTurn), s.currentTurn).state;
    expect(passed.stackPassPriority).toEqual({ stackOrder: {}, passOrder: { [s.currentTurn]: 1 } });
    const back = sanitizeGameState(rtdbRoundTrip(stripUndefined(passed)) as GameState);
    expect(back.stackPassPriority).toEqual(passed.stackPassPriority);
    expect(digest(back)).toBe(digest(passed));
  });

  it('known RTDB loss: a window over an empty stack with no passes yet comes back as no window', () => {
    const s = genesis();
    const open = beginPriorityWindow(s, s.currentTurn);
    const back = sanitizeGameState(rtdbRoundTrip(stripUndefined(open)) as GameState);
    expect(open.stackPassPriority).toEqual({ stackOrder: {}, passOrder: {} });
    expect(back.stackPassPriority).toBeUndefined();
    expect(digest(back)).toBe(digest(resetPriority(open, s.currentTurn)));
  });

  it('repairs turn and priority holders and seq as before; a missing stackPassedOnce stays missing', () => {
    const s = genesis();
    const broken = { ...s, currentTurn: 'mallory', priorityPlayer: null, seq: Number.NaN, stackPassedOnce: null };
    const fixed = sanitizeGameState(broken as unknown as GameState);
    expect(fixed.currentTurn).toBe('alice');
    expect(fixed.priorityPlayer).toBe('alice');
    expect(fixed.seq).toBe(0);
    expect('stackPassedOnce' in fixed).toBe(false);
    expect('stackPassedOnce' in s).toBe(false);
    expect(sanitizeGameState({ ...s, stackPassedOnce: true }).stackPassedOnce).toBe(true);
    const bobsTurn = sanitizeGameState({ ...s, currentTurn: 'bob', priorityPlayer: 'mallory' } as GameState);
    expect(bobsTurn.priorityPlayer).toBe('bob');
  });

  it('restores deadline.actors and leaves the reducer\'s other fields alone', () => {
    const s = genesis();
    const withDeadline = { ...s, deadline: { kind: 'pregame', at: 5 } } as unknown as GameState;
    expect(sanitizeGameState(withDeadline).deadline).toEqual({ kind: 'pregame', at: 5, actors: [] });
    const fixed = sanitizeGameState(s);
    for (const key of ['started', 'deadline', 'pendingDiscard', 'timeouts', 'endReason', 'aborted', 'cfg', 'v']) {
      expect(key in fixed, key).toBe(false);
    }
    const nulls = sanitizeGameState({ ...s, deadline: null, pendingDiscard: null, aborted: null, timeouts: null } as unknown as GameState);
    expect(nulls.deadline).toBeNull();
    expect('timeouts' in nulls).toBe(false);
    expect(digest(nulls)).toBe(digest(s));
  });

  it('derives a missing rng the same way the engine does, and keeps a valid one', () => {
    const s = genesis();
    const { rng: _r, ...noRng } = s;
    void _r;
    const fixed = sanitizeGameState(noRng as GameState);
    expect(isRngState(fixed.rng)).toBe(true);
    expect(fixed.rng).not.toEqual(s.rng);
    expect(sanitizeGameState(noRng as GameState).rng).toEqual(fixed.rng);
    // The engine draws from the same generator whether or not the state was sanitized.
    expect(takeShuffle(noRng as GameState, [1, 2, 3, 4, 5])[0]).toEqual(takeShuffle(fixed, [1, 2, 3, 4, 5])[0]);
    expect(sanitizeGameState(s).rng).toEqual(s.rng);
    // An rng read back as an object keyed by index is turned back into the tuple.
    const keyed = { ...s, rng: { 0: s.rng![0], 1: s.rng![1], 2: s.rng![2], 3: s.rng![3] } } as unknown as GameState;
    expect(sanitizeGameState(keyed).rng).toEqual(s.rng);
    // A malformed rng is left for validation to reject.
    expect(sanitizeGameState({ ...s, rng: [1, 2, 3] } as unknown as GameState).rng).toEqual([1, 2, 3]);
  });

  it('sets nextId past every c<n> id when it is missing or too low, and keeps a safe one', () => {
    const s = genesis();
    const { nextId: _n, ...noCounter } = s;
    void _n;
    expect(sanitizeGameState(noCounter as GameState).nextId).toBe(128);
    expect(sanitizeGameState({ ...s, nextId: 5 }).nextId).toBe(128);
    expect(sanitizeGameState({ ...s, nextId: 900 }).nextId).toBe(900);
    const stackOnly = { ...s, nextId: undefined, stack: [{ id: 'c4000', cardInstanceId: 'c1', cardDefId: 'ignite', playerId: 'alice' }] };
    expect(sanitizeGameState(stackOnly as unknown as GameState).nextId).toBe(4001);
    // A malformed counter is left for validation to reject.
    expect(sanitizeGameState({ ...s, nextId: -1 }).nextId).toBe(-1);
  });

  it('does not change its input', () => {
    const raw = deepFreeze(rtdbRoundTrip(stripUndefined(genesis())) as GameState);
    expect(() => sanitizeGameState(raw)).not.toThrow();
    expect((raw as unknown as Record<string, unknown>).stack).toBeUndefined();
  });

  it('copes with missing player states, leaving them for validation', () => {
    const s = genesis();
    const fixed = sanitizeGameState({ ...s, p2State: undefined } as unknown as GameState);
    expect(fixed.p2State.hand).toEqual([]);
    expect(fixed.p2State.uid).toBeUndefined();
  });
});

describe('stripUndefined', () => {
  it('removes undefined properties at every depth, and writes undefined in arrays as null', () => {
    const value = { a: 1, b: undefined, c: { d: undefined, e: [1, undefined, { f: undefined, g: null }] } };
    expect(stripUndefined(value)).toEqual({ a: 1, c: { e: [1, null, { g: null }] } });
    expect(Object.keys(stripUndefined(value))).toEqual(['a', 'c']);
    expect(stripUndefined(undefined)).toBeNull();
    expect(stripUndefined([undefined])).toEqual([null]);
    expect(stripUndefined('x')).toBe('x');
  });

  it('makes engine states writable to RTDB', () => {
    const s = genesis();
    const window = resetPriority(beginPriorityWindow(s, 'alice'), 'alice'); // leaves stackPassPriority: undefined
    expect('stackPassPriority' in window).toBe(true);
    expect(() => rtdbRoundTrip(window)).toThrow(/undefined/);
    expect(() => rtdbRoundTrip(stripUndefined(window))).not.toThrow();
  });

  it('returns a copy and does not change its input', () => {
    const value = deepFreeze({ a: { b: [1, 2] }, c: undefined });
    const out = stripUndefined(value);
    expect(out).toEqual({ a: { b: [1, 2] } });
    expect(out.a).not.toBe(value.a);
    expect(out.a.b).not.toBe(value.a.b);
  });
});
