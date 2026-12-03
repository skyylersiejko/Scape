import { describe, expect, it } from 'vitest';
import { canonicalJson, decodeState, encodeState, stripUndefined, validateGameState } from '../../src/game/codec';
import { digest } from '../../src/game/digest';
import type { GameState } from '../../src/types';
import { deepFreeze, rtdbRoundTrip, seeded } from './helpers';
import { runScript } from './script';

describe('canonicalJson', () => {
  it('sorts keys at every depth', () => {
    expect(canonicalJson({ b: 1, a: { d: [{ z: 1, y: 2 }], c: true } })).toBe('{"a":{"c":true,"d":[{"y":2,"z":1}]},"b":1}');
  });

  it('does not depend on insertion order', () => {
    const a: Record<string, number> = {};
    const b: Record<string, number> = {};
    for (const k of ['m', 'c10', 'c9', 'B', 'a', '10', '9', '_']) a[k] = k.length;
    for (const k of ['_', '9', '10', 'a', 'B', 'c9', 'c10', 'm']) b[k] = k.length;
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    // UTF-16 code-unit order: digits, then upper case, then '_', then lower case. Integer-like
    // keys are ordered as strings too ("10" before "9"), unlike Object.keys.
    expect(canonicalJson(a)).toBe('{"10":2,"9":1,"B":1,"_":1,"a":1,"c10":3,"c9":2,"m":1}');
  });

  it('leaves out undefined and null properties but keeps empty arrays and objects', () => {
    expect(canonicalJson({ a: undefined, b: null, c: [], d: {}, e: 0, f: '', g: false }))
      .toBe('{"c":[],"d":{},"e":0,"f":"","g":false}');
  });

  it('writes undefined, null and holes inside arrays as null, like JSON.stringify', () => {
    const arr = [1, undefined, null, , 5];
    expect(canonicalJson(arr)).toBe('[1,null,null,null,5]');
    expect(canonicalJson(arr)).toBe(JSON.stringify(arr));
  });

  it('writes strings and numbers as JSON.stringify does', () => {
    for (const s of ['', 'plain', 'quote"back\\slash', 'line\nbreak\ttab', '⚔ 🌿 —', '\u0001', '\ud800 lone']) {
      expect(canonicalJson(s)).toBe(JSON.stringify(s));
    }
    for (const n of [0, -0, 1, -1.5, 1e21, 1e-7, 4294967295, Number.MAX_SAFE_INTEGER]) {
      expect(canonicalJson(n)).toBe(JSON.stringify(n));
    }
    expect(canonicalJson(Number.NaN)).toBe('null');
    expect(canonicalJson(Infinity)).toBe('null');
    expect(canonicalJson({ n: -Infinity })).toBe('{"n":null}');
  });

  it('treats functions and symbols as undefined, and a top-level undefined as null', () => {
    expect(canonicalJson({ f: () => 1, s: Symbol('x'), k: 1 })).toBe('{"k":1}');
    expect(canonicalJson([() => 1])).toBe('[null]');
    expect(canonicalJson(undefined)).toBe('null');
    expect(canonicalJson(null)).toBe('null');
  });

  it('rejects bigint', () => {
    expect(() => canonicalJson({ n: 1n })).toThrow(TypeError);
  });

  it('round-trips null-free data through JSON.parse', () => {
    const data = { z: [1, 'two', { three: [3, [], {}] }], a: { b: { c: 'd' } }, n: -12.5, t: true };
    expect(JSON.parse(canonicalJson(data))).toEqual(data);
  });

  it('does not change its input', () => {
    const data = deepFreeze({ b: [{ y: 1, x: undefined }], a: null });
    expect(canonicalJson(data)).toBe('{"b":[{"y":1}]}');
  });
});

// ─── encodeState / decodeState / validateGameState ──────────────────────────

describe('encodeState and decodeState', () => {
  const steps = runScript(seeded());

  it('round-trip every state of the scripted game exactly', () => {
    for (const { label, state } of steps) {
      const text = encodeState(state);
      const back = decodeState(text);
      expect(back.ok, label).toBe(true);
      if (!back.ok) continue;
      expect(digest(back.state), label).toBe(digest(state));
      expect(encodeState(back.state), label).toBe(text);
      expect(back.state, label).toEqual(state);
    }
  });

  it('a game continued from decoded saves at every step is the same game', () => {
    const live = steps.map(s => digest(s.state));
    const resumed = runScript(seeded(), undefined, s => {
      const back = decodeState(encodeState(s));
      if (!back.ok) throw new Error(back.reason);
      return back.state;
    }).map(s => digest(s.state));
    expect(resumed).toEqual(live);
  });

  it('round-trip every state through RTDB (stripUndefined, write, read, decode)', () => {
    for (const { label, state } of steps) {
      const back = decodeState(rtdbRoundTrip(stripUndefined(state)));
      expect(back.ok, `${label}: ${back.ok ? '' : back.reason}`).toBe(true);
      if (back.ok) expect(digest(back.state), label).toBe(digest(state));
    }
    const resumed = runScript(seeded(), undefined, s => {
      const back = decodeState(rtdbRoundTrip(stripUndefined(s)));
      if (!back.ok) throw new Error(back.reason);
      return back.state;
    }).map(s => digest(s.state));
    expect(resumed).toEqual(steps.map(s => digest(s.state)));
  });

  it('encodes as canonical JSON', () => {
    const s = steps[5].state;
    expect(encodeState(s)).toBe(canonicalJson(s));
    expect(encodeState(s)).not.toMatch(/undefined|\n/);
  });

  it('accepts text, a parsed object, or an object with undefined fields', () => {
    const s = steps[8].state;
    for (const input of [encodeState(s), JSON.parse(encodeState(s)), { ...s, winner: undefined }]) {
      const back = decodeState(input);
      expect(back.ok).toBe(true);
      if (back.ok) expect(digest(back.state)).toBe(digest(s));
    }
  });

  it('rejects input that is not a state, without throwing', () => {
    const cases: Array<[unknown, RegExp]> = [
      ['{not json', /not valid JSON/],
      ['[]', /not an object/],
      ['"text"', /not an object/],
      [null, /not an object/],
      [42, /not an object/],
      [[steps[0].state], /not an object/],
      [{}, /^id: not a string/],
      [{ id: 'r' }, /^player1: not a non-empty string/],
      [{ id: 'r', player1: 'a', player2: 'a' }, /^player2: same as player1/],
    ];
    for (const [input, reason] of cases) {
      const r = decodeState(input);
      expect(r.ok, JSON.stringify(input)?.slice(0, 40)).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(reason);
    }
  });

  it('names the first problem in a damaged state', () => {
    const s = steps[12].state;
    const p1 = s.p1State;
    const damaged: Array<[Record<string, unknown>, RegExp]> = [
      [{ phase: 'lunch' }, /^phase: unknown phase "lunch"/],
      [{ combatStep: 'x' }, /^combatStep: /],
      [{ turnNumber: '3' }, /^turnNumber: not a finite number/],
      [{ log: 'Game started!' }, /^log: not a list/],
      [{ stack: [{ id: 'c999', cardInstanceId: 'c1', cardDefId: 'spike', playerId: 'mallory' }] }, /^stack\[0\]\.playerId: not a player/],
      [{ p1State: { ...p1, hand: [{ ...p1.hand[0], defId: 'dragon' }] } }, /^p1State\.hand\[0\]\.defId: unknown card "dragon"/],
      [{ p1State: { ...p1, hand: [p1.hand[0], p1.hand[0]] } }, /^p1State\.hand\[1\]\.id: duplicate id/],
      [{ p1State: { ...p1, uid: 'bob' } }, /^p1State\.uid: not "alice"/],
      [{ p1State: { ...p1, willPower: Infinity } }, /^p1State\.willPower: /],
      [{ rng: [1, 2, 3] }, /^rng: not four unsigned 32-bit integers/],
      [{ rng: [1, 2, 3, -4] }, /^rng: /],
      [{ nextId: 1.5 }, /^nextId: not a whole number/],
      [{ deadline: { actors: ['alice'], kind: 'nap', at: 1 } }, /^deadline\.kind: unknown kind "nap"/],
      [{ deadline: { actors: ['mallory'], kind: 'main', at: 1 } }, /^deadline\.actors\[0\]: not a player/],
      [{ pendingDiscard: { uid: 'alice', n: 0 } }, /^pendingDiscard\.n: not a whole number >= 1/],
      [{ timeouts: { mallory: 1 } }, /^timeouts\.mallory: not a player/],
      [{ started: 'yes' }, /^started: not a boolean/],
      [{ aborted: { why: 3 } }, /^aborted\.why: not a string/],
      [{ cfg: { afkLimit: 4, strictWasp: true, timers: { priority: 1, blocks: 1, early: 1 }, abandonMs: 1 } }, /^cfg\.timers\.pregame: /],
      [{ winner: 'mallory' }, /^winner: not a player/],
    ];
    for (const [patch, reason] of damaged) {
      const r = decodeState({ ...s, ...patch });
      expect(r.ok, JSON.stringify(patch).slice(0, 60)).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(reason);
    }
  });

  it('repairs what sanitize repairs instead of rejecting it', () => {
    const s = steps[12].state;
    const r = decodeState({ ...s, priorityPlayer: 'mallory', seq: null, nextId: 3 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.state.priorityPlayer).toBe(s.currentTurn);
      expect(r.state.seq).toBe(0);
      expect(r.state.nextId).toBe(s.nextId);
    }
  });

  it('accepts the reducer\'s Phase 0 fields when well formed', () => {
    const s = steps[12].state;
    const full = {
      ...s,
      started: true,
      deadline: { actors: ['alice'], kind: 'main', at: 1764770030000 },
      pendingDiscard: { uid: 'bob', n: 1 },
      timeouts: { alice: 0, bob: 2 },
      endReason: 'concede',
      aborted: { why: 'desync' },
      cfg: { afkLimit: 3, strictWasp: true, timers: { priority: 30000, blocks: 30000, early: 10000, pregame: 60000 }, abandonMs: 90000 },
      v: 1,
    } as GameState;
    const r = decodeState(encodeState(full));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.state).toEqual(full);
    const nulls = decodeState({ ...s, deadline: null, pendingDiscard: null, aborted: null });
    expect(nulls.ok).toBe(true);
  });
});

describe('validateGameState', () => {
  it('passes every engine state and never throws', () => {
    for (const { label, state } of runScript(seeded())) expect(validateGameState(state), label).toBeNull();
    for (const junk of [undefined, null, 0, 'x', [], {}, { p1State: 5 }, Object.create(null)]) {
      expect(() => validateGameState(junk)).not.toThrow();
      expect(validateGameState(junk)).toMatch(/: /);
    }
  });

  it('checks nextId against the ids in the state when called on its own', () => {
    const s = runScript(seeded())[3].state;
    expect(validateGameState({ ...s, nextId: 10 })).toMatch(/^nextId: 10 would reuse an id \(the highest is c129\)/);
    expect(validateGameState({ ...s, nextId: undefined })).toBeNull();
  });
});
