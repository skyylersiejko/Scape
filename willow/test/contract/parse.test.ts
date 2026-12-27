import { describe, expect, it } from 'vitest';
import { decodeAction, encodeAction, isCardId, isTarget, parseAction } from '../../src/game/actions/parse';
import type { ActionType, GameAction } from '../../src/game/actions/types';
import { ACTION_FAMILIES } from '../../src/game/actions/types';
import { ACTION_MAX_IDS, EVOLVE_MAX_WP, LIMITS } from '../../src/net/contract';

// One or more valid examples per action type, written in canonical form
// (t first, other keys sorted), so parseAction must return them unchanged.
const VALID: Record<ActionType, GameAction[]> = {
  selectAncient: [{ t: 'selectAncient', defId: 'misty_isle' }],
  reselectAncient: [{ t: 'reselectAncient', defId: 'field_of_imagination' }],
  advancePhase: [{ t: 'advancePhase' }],
  endTurn: [{ t: 'endTurn' }],
  passPriority: [{ t: 'passPriority' }],
  playCard: [
    { t: 'playCard', cardId: 'c12' },
    { t: 'playCard', cardId: 'c12', target: 'opponent' },
    { t: 'playCard', cardId: 'c12', target: 'c40' },
    { t: 'playCard', cardId: 'c3', pay: { cardId: 'c9', k: 'discard' } },
    { t: 'playCard', cardId: 'c3', pay: { k: 'extraLandscape' } },
    { t: 'playCard', cardId: 'c3', pay: { k: 'sacrificeLandscape' } },
    { t: 'playCard', cardId: 'c3', pay: { k: 'extraLandscape' }, target: 'p2' },
  ],
  declareAttackers: [
    { t: 'declareAttackers', cardIds: ['c1'], on: true },
    { t: 'declareAttackers', cardIds: ['c1', 'c2', 'c3'], on: false },
  ],
  declareBlockers: [
    { t: 'declareBlockers', pairs: [['c5', 'c1']] },
    { t: 'declareBlockers', pairs: [['c5', 'c1'], ['c6', 'c1']] },
  ],
  withdrawBlockers: [
    { t: 'withdrawBlockers', cardIds: ['c5'] },
    { t: 'withdrawBlockers', cardIds: ['c5', 'c6'] },
  ],
  finishBlocks: [{ t: 'finishBlocks' }],
  chooseDamageMode: [
    { t: 'chooseDamageMode', mode: 'additive' },
    { t: 'chooseDamageMode', mode: 'multiplicative' },
  ],
  useAncient: [{ t: 'useAncient' }, { t: 'useAncient', target: 'opponent' }, { t: 'useAncient', target: 'c77' }],
  recycle: [{ t: 'recycle', cardId: 'c60' }],
  exileCancel: [{ t: 'exileCancel', cardId: 'c9' }],
  sacrificeLandscape: [{ t: 'sacrificeLandscape', cardId: 'c8' }],
  ritualAdd: [{ t: 'ritualAdd', cardId: 'c8' }],
  ritualRemove: [{ t: 'ritualRemove', cardId: 'c8' }],
  ritualDraw: [{ t: 'ritualDraw' }],
  ritualForm: [{ t: 'ritualForm' }],
  resolveRitualTarget: [
    { t: 'resolveRitualTarget', target: 'opponent' },
    { t: 'resolveRitualTarget', target: 'c19' },
  ],
  cancelRitualTarget: [{ t: 'cancelRitualTarget' }],
  cultivate: [{ t: 'cultivate', sacrificeIds: ['c2', 'c3'], yardBeingId: 'c30' }],
  study: [
    { t: 'study', sacrificeIds: ['c2', 'c3', 'c4'], yardSpellId: 'c31' },
    { t: 'study', sacrificeIds: ['c2'], target: 'opponent', yardSpellId: 'c31' },
  ],
  evolve: [
    { t: 'evolve', landscapeId: 'c11', wp: 3 },
    { t: 'evolve', landscapeId: 'c11', wp: 0 },
    { t: 'evolve', landscapeId: 'c11', wp: EVOLVE_MAX_WP },
  ],
  nourish: [{ t: 'nourish', beingId: 'c4', yardLandscapeId: 'c21' }],
  lastBreath: [{ t: 'lastBreath' }],
  sacAncientAndLandscapes: [{ t: 'sacAncientAndLandscapes', landscapeIds: ['c10', 'c11'] }],
  discard: [{ t: 'discard', cardId: 'c50' }],
  discardThree: [{ t: 'discardThree', cardIds: ['c50', 'c51', 'c52'] }],
  concede: [{ t: 'concede' }],
  claimTimeout: [{ t: 'claimTimeout' }],
  claimAbandon: [{ t: 'claimAbandon' }],
};

const ALL_VALID: GameAction[] = Object.values(VALID).flat();
const fieldsOf = (a: GameAction): string[] => Object.keys(a).filter((k) => k !== 't');
const withField = (a: GameAction, key: string, value: unknown): unknown => ({ ...a, [key]: value });

const reject = (raw: unknown): string => {
  const r = parseAction(raw);
  expect(r.ok, `expected rejection of ${safeJson(raw)}`).toBe(false);
  return r.ok ? '' : r.reason;
};
function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return '[unserialisable]';
  }
}

// Wrong-typed values per field: each must be rejected.
const WRONG: Record<string, unknown[]> = {
  defId: [1, true, null, ['misty_isle'], {}, 'Misty_Isle', 'grow', ''],
  cardId: [12, null, ['c1'], {}, '', 'x12', 'C12'],
  target: [1, null, [], {}, '', 'willow_opponent', 'a'.repeat(129)],
  pay: ['discard', 1, null, [], { k: 'discard' }, { k: 'other' }, { cardId: 'c9' }, { k: 'extraLandscape', cardId: 'c9' }, { k: 'sacrificeLandscape', cardId: 'c9' }, { k: 'discard', cardId: 'c9', x: 1 }],
  cardIds: ['c1', [], null, {}, [1], ['c1', 'c1'], ['bad']],
  on: [1, 'true', null, 0],
  pairs: ['c1', [], null, [['c1']], [['c1', 'c2', 'c3']], [['c1', 'c1']], [['c5', 'c1'], ['c5', 'c2']], [{ 0: 'c5', 1: 'c1' }], [[1, 2]]],
  mode: ['add', 1, null, 'Additive'],
  sacrificeIds: ['c1', [], null, ['c1', 'c1'], [2]],
  yardBeingId: [1, '', 'x'],
  yardSpellId: [1, '', 'x'],
  wp: [-1, 1.5, EVOLVE_MAX_WP + 1, Number.NaN, Number.POSITIVE_INFINITY, '3', null],
  landscapeId: [1, '', 'land'],
  beingId: [1, '', 'b1'],
  yardLandscapeId: [1, '', 'y1'],
  landscapeIds: [['c1'], ['c1', 'c2', 'c3'], ['c1', 'c1'], 'c1,c2', null],
};

describe('parseAction: valid actions', () => {
  it('covers all 32 action types', () => {
    const covered = Object.keys(VALID).sort();
    expect(covered).toEqual(Object.values(ACTION_FAMILIES).flat().slice().sort());
    expect(covered).toHaveLength(32);
  });

  it.each(ALL_VALID.map((a) => [a.t, a] as const))('accepts %s %#', (_t, a) => {
    const r = parseAction(a);
    expect(r).toEqual({ ok: true, action: a });
    if (r.ok) {
      expect(r.action).not.toBe(a);
      expect(Object.keys(r.action)).toEqual(Object.keys(a));
    }
  });

  it('accepts a JSON round trip of every valid action', () => {
    for (const a of ALL_VALID) expect(parseAction(JSON.parse(JSON.stringify(a)))).toEqual({ ok: true, action: a });
  });

  it('accepts objects with a null prototype', () => {
    const raw = Object.assign(Object.create(null) as object, { t: 'discard', cardId: 'c1' });
    expect(parseAction(raw)).toEqual({ ok: true, action: { t: 'discard', cardId: 'c1' } });
  });

  it('drops optional keys whose value is undefined, and normalises key order', () => {
    expect(parseAction({ target: undefined, cardId: 'c1', t: 'playCard', pay: undefined })).toEqual({
      ok: true,
      action: { t: 'playCard', cardId: 'c1' },
    });
    const r = parseAction({ yardBeingId: 'c30', t: 'cultivate', sacrificeIds: ['c3', 'c2'] });
    expect(r.ok && Object.keys(r.action)).toEqual(['t', 'sacrificeIds', 'yardBeingId']);
    expect(r.ok && (r.action as { sacrificeIds: string[] }).sacrificeIds).toEqual(['c3', 'c2']);
  });

  it('normalises -0 to 0 for wp', () => {
    const r = parseAction({ t: 'evolve', wp: -0, landscapeId: 'c1' });
    expect(r.ok && Object.is((r.action as { wp: number }).wp, 0)).toBe(true);
  });

  it('accepts the two other forms of a card id', () => {
    const uuid = 'ci_3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f';
    const fallback = 'ci_1733212345678_k3j9x0q2ab';
    for (const id of [uuid, fallback, 'ci_1733212345678_']) {
      expect(isCardId(id), id).toBe(true);
      expect(parseAction({ t: 'discard', cardId: id }).ok, id).toBe(true);
    }
    for (const id of ['ci_3F2A9C1E-7B4D-4E8A-9C0F-1A2B3C4D5E6F', 'ci_', 'ci_abc', 'ci_123', 'c', 'c1234567', 'c-1', ' c1', 'c1 ']) {
      expect(isCardId(id), id).toBe(false);
    }
  });

  it('accepts targets: opponent, a uid or a card id', () => {
    for (const t of ['opponent', 'p1', 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7b', 'a'.repeat(128), 'c1', 'ci_1_a']) {
      expect(isTarget(t), t).toBe(true);
    }
    for (const t of ['', 'willow_opponent', 'guest_1733212345678', 'a'.repeat(129), 'p 1', 'a/b', 'a.b']) {
      expect(isTarget(t), t).toBe(false);
    }
  });
});

describe('parseAction: rejections', () => {
  it.each(ALL_VALID.map((a) => [a.t, a] as const))('rejects %s with an extra key %#', (_t, a) => {
    expect(reject({ ...a, extra: 1 })).toMatch(/unexpected key extra/);
    expect(reject({ ...a, by: 'p1' })).toMatch(/unexpected key by/);
    expect(reject({ ...a, __proto__x: 1 })).toMatch(/unexpected key/);
    expect(reject(JSON.parse(`{"__proto__":{"x":1},${JSON.stringify(a).slice(1)}`))).toMatch(/unexpected key __proto__/);
  });

  it.each(ALL_VALID.filter((a) => fieldsOf(a).length > 0).map((a) => [a.t, a] as const))(
    'rejects %s with a wrong-typed or malformed field %#',
    (_t, a) => {
      for (const key of fieldsOf(a)) {
        const wrong = WRONG[key];
        expect(wrong, `WRONG has no entry for ${key}`).toBeDefined();
        for (const value of wrong) reject(withField(a, key, value));
      }
    },
  );

  it.each(ALL_VALID.filter((a) => fieldsOf(a).length > 0).map((a) => [a.t, a] as const))(
    'rejects %s with a missing required key %#',
    (_t, a) => {
      const optional = new Set(['target', 'pay']);
      for (const key of fieldsOf(a).filter((k) => !optional.has(k))) {
        const copy: Record<string, unknown> = { ...a };
        delete copy[key];
        expect(reject(copy)).toBe(`missing ${key}`);
        expect(reject({ ...a, [key]: undefined })).toBe(`missing ${key}`);
      }
    },
  );

  it('rejects null for optional keys', () => {
    reject({ t: 'playCard', cardId: 'c1', target: null });
    reject({ t: 'playCard', cardId: 'c1', pay: null });
    reject({ t: 'useAncient', target: null });
  });

  it('rejects bad card ids in every id slot', () => {
    const bad = ['x1', 'c', 'c1234567', 'ci_bad', '', 'C1', 'c1/', 'c1.2'];
    for (const id of bad) {
      reject({ t: 'discard', cardId: id });
      reject({ t: 'playCard', cardId: id });
      reject({ t: 'playCard', cardId: 'c1', pay: { k: 'discard', cardId: id } });
      reject({ t: 'declareAttackers', cardIds: ['c1', id], on: true });
      reject({ t: 'declareBlockers', pairs: [['c1', id]] });
      reject({ t: 'declareBlockers', pairs: [[id, 'c1']] });
      reject({ t: 'cultivate', yardBeingId: id, sacrificeIds: ['c2'] });
      reject({ t: 'study', yardSpellId: 'c9', sacrificeIds: [id] });
      reject({ t: 'evolve', wp: 1, landscapeId: id });
      reject({ t: 'nourish', beingId: id, yardLandscapeId: 'c3' });
      reject({ t: 'sacAncientAndLandscapes', landscapeIds: [id, 'c3'] });
      reject({ t: 'discardThree', cardIds: ['c1', 'c2', id] });
    }
  });

  it('rejects duplicate and self-referencing ids', () => {
    expect(reject({ t: 'declareAttackers', cardIds: ['c1', 'c1'], on: true })).toMatch(/duplicate/);
    expect(reject({ t: 'cultivate', yardBeingId: 'c9', sacrificeIds: ['c2', 'c2'] })).toMatch(/duplicate/);
    expect(reject({ t: 'sacAncientAndLandscapes', landscapeIds: ['c2', 'c2'] })).toMatch(/duplicate/);
    expect(reject({ t: 'discardThree', cardIds: ['c1', 'c2', 'c1'] })).toMatch(/duplicate/);
    expect(reject({ t: 'declareBlockers', pairs: [['c5', 'c1'], ['c5', 'c2']] })).toMatch(/duplicate/);
    expect(reject({ t: 'declareBlockers', pairs: [['c5', 'c5']] })).toMatch(/bad pairs/);
    expect(reject({ t: 'playCard', cardId: 'c3', pay: { k: 'discard', cardId: 'c3' } })).toMatch(/pay.cardId/);
    expect(reject({ t: 'cultivate', yardBeingId: 'c9', sacrificeIds: ['c2', 'c9'] })).toMatch(/yardBeingId/);
    expect(reject({ t: 'study', yardSpellId: 'c9', sacrificeIds: ['c9'] })).toMatch(/yardSpellId/);
    expect(reject({ t: 'nourish', beingId: 'c4', yardLandscapeId: 'c4' })).toMatch(/beingId/);
  });

  it('enforces id-list lengths of 1 to ACTION_MAX_IDS', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);
    expect(parseAction({ t: 'declareAttackers', cardIds: many(ACTION_MAX_IDS), on: true }).ok).toBe(true);
    expect(reject({ t: 'declareAttackers', cardIds: many(ACTION_MAX_IDS + 1), on: true })).toMatch(/length/);
    expect(reject({ t: 'declareAttackers', cardIds: [], on: true })).toMatch(/length/);
    expect(reject({ t: 'study', yardSpellId: 'c900', sacrificeIds: [] })).toMatch(/length/);
    for (const n of [2, 4]) expect(reject({ t: 'discardThree', cardIds: many(n) })).toMatch(/length/);
    const pairs = many(ACTION_MAX_IDS + 1).map((id, i) => [id, `c${900 + i}`]);
    expect(reject({ t: 'declareBlockers', pairs })).toMatch(/length/);
  });

  it('rejects actions whose canonical JSON is longer than actionMaxLen', () => {
    // 52 ids of seven characters encode to more than 512 characters.
    const long = Array.from({ length: ACTION_MAX_IDS }, (_, i) => `c${100000 + i}`);
    const a = { t: 'declareAttackers', cardIds: long, on: true };
    expect(JSON.stringify(a).length).toBeGreaterThan(LIMITS.actionMaxLen);
    expect(reject(a)).toBe('too long');
    // Legacy uuid ids hit the cap after a dozen ids.
    const uuids = Array.from({ length: 12 }, (_, i) => `ci_00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(reject({ t: 'declareAttackers', cardIds: uuids, on: true })).toBe('too long');
    // The largest action that fits is accepted.
    let n = ACTION_MAX_IDS;
    while (JSON.stringify({ t: 'declareAttackers', cardIds: long.slice(0, n), on: true }).length > LIMITS.actionMaxLen) n--;
    expect(parseAction({ t: 'declareAttackers', cardIds: long.slice(0, n), on: true }).ok).toBe(true);
  });

  it('fits the documented worst cases with four-digit ids', () => {
    const ids = Array.from({ length: ACTION_MAX_IDS }, (_, i) => `c${1000 + i}`);
    const attack = { t: 'declareAttackers', cardIds: ids, on: false } as GameAction;
    expect(encodeAction(attack)).toHaveLength(463);
    expect(parseAction(attack).ok).toBe(true);
    const pairs = Array.from({ length: 26 }, (_, i) => [`c${1000 + i}`, `c${2000 + i}`] as [string, string]);
    const block: GameAction = { t: 'declareBlockers', pairs };
    expect(encodeAction(block)).toHaveLength(501);
    expect(parseAction(block).ok).toBe(true);
    expect(parseAction({ t: 'declareBlockers', pairs: [...pairs, ['c1100', 'c2100']] })).toEqual({ ok: false, reason: 'too long' });
  });

  it('rejects non-actions', () => {
    const inputs: unknown[] = [
      null,
      undefined,
      0,
      'passPriority',
      true,
      [],
      [{ t: 'passPriority' }],
      {},
      { t: 'nope' },
      { t: 'toString' },
      { t: 'constructor' },
      { t: '__proto__' },
      { t: 1 },
      { T: 'passPriority' },
      new Date(),
      new Map([['t', 'passPriority']]),
      Object.create({ t: 'passPriority' }),
      () => ({ t: 'passPriority' }),
    ];
    for (const raw of inputs) reject(raw);
  });

  it('never throws on hostile input', () => {
    const cyclic: Record<string, unknown> = { t: 'declareAttackers', on: true };
    cyclic.cardIds = [cyclic];
    const throwingGetter = { t: 'discard', get cardId(): string { throw new Error('boom'); } };
    const throwingProxy = new Proxy({}, { ownKeys() { throw new Error('boom'); }, getPrototypeOf() { return Object.prototype; } });
    const proxyArray = new Proxy(['c1'], { get(target, p, r) { if (p === 'length') throw new Error('boom'); return Reflect.get(target, p, r); } });
    const sparse: unknown[] = [];
    sparse[3] = 'c1';
    const huge = { t: 'declareAttackers', on: true, cardIds: new Array(1_000_000) };
    const inputs: unknown[] = [
      cyclic,
      throwingGetter,
      throwingProxy,
      { t: 'declareAttackers', on: true, cardIds: proxyArray },
      { t: 'declareAttackers', on: true, cardIds: sparse },
      huge,
      { t: 'evolve', wp: 10n, landscapeId: 'c1' },
      { t: 'discard', cardId: Symbol('c1') },
      { t: 'discard', cardId: 'c1', [Symbol('x')]: 1 },
      Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`k${i}`, i])),
    ];
    for (const raw of inputs) expect(() => parseAction(raw)).not.toThrow();
    for (const raw of inputs.slice(0, 7)) expect(parseAction(raw).ok).toBe(false);
  });

  it('ignores symbol keys (JSON cannot carry them)', () => {
    expect(parseAction({ t: 'discard', cardId: 'c1', [Symbol('x')]: 1 })).toEqual({
      ok: true,
      action: { t: 'discard', cardId: 'c1' },
    });
  });
});

describe('encodeAction', () => {
  it('is canonical: t first, other keys sorted, no whitespace', () => {
    expect(encodeAction({ t: 'playCard', cardId: 'c3', pay: { k: 'discard', cardId: 'c9' }, target: 'opponent' })).toBe(
      '{"t":"playCard","cardId":"c3","pay":{"cardId":"c9","k":"discard"},"target":"opponent"}',
    );
    expect(encodeAction({ t: 'evolve', wp: 2, landscapeId: 'c11' })).toBe('{"t":"evolve","landscapeId":"c11","wp":2}');
    expect(encodeAction({ t: 'declareBlockers', pairs: [['c5', 'c1']] })).toBe('{"t":"declareBlockers","pairs":[["c5","c1"]]}');
    expect(encodeAction({ t: 'passPriority' })).toBe('{"t":"passPriority"}');
  });

  it('is deterministic: insertion order and undefined keys do not matter', () => {
    const a = { t: 'study', yardSpellId: 'c31', sacrificeIds: ['c2'], target: 'opponent' } as GameAction;
    const b = { target: 'opponent', sacrificeIds: ['c2'], t: 'study', yardSpellId: 'c31' } as GameAction;
    const c = { sacrificeIds: ['c2'], yardSpellId: 'c31', target: 'opponent', t: 'study', pay: undefined } as unknown as GameAction;
    expect(encodeAction(b)).toBe(encodeAction(a));
    expect(encodeAction(c)).toBe(encodeAction(a));
    expect(encodeAction(a)).toBe(encodeAction(a));
  });

  it('equals JSON.stringify of the parsed (normalised) action', () => {
    for (const a of ALL_VALID) {
      const r = parseAction(a);
      expect(r.ok && JSON.stringify(r.action)).toBe(encodeAction(a));
    }
  });

  it('fits actionMaxLen for every valid example and round-trips through decodeAction', () => {
    for (const a of ALL_VALID) {
      const s = encodeAction(a);
      expect(s.length).toBeLessThanOrEqual(LIMITS.actionMaxLen);
      expect(s.startsWith(`{"t":"${a.t}"`)).toBe(true);
      expect(decodeAction(s)).toEqual({ ok: true, action: a });
    }
  });

  it('never throws', () => {
    const cyclic: Record<string, unknown> = { t: 'discard' };
    cyclic.self = cyclic;
    const getter = { t: 'discard', get cardId(): string { throw new Error('boom'); } };
    expect(() => encodeAction(cyclic as unknown as GameAction)).not.toThrow();
    expect(encodeAction(getter as unknown as GameAction)).toBe('');
    expect(() => encodeAction({ t: 'evolve', wp: 10n, landscapeId: 'c1' } as unknown as GameAction)).not.toThrow();
  });
});

describe('decodeAction', () => {
  it('accepts canonical JSON only', () => {
    expect(decodeAction('{"t":"discard","cardId":"c1"}')).toEqual({ ok: true, action: { t: 'discard', cardId: 'c1' } });
    expect(decodeAction('{"cardId":"c1","t":"discard"}')).toEqual({ ok: false, reason: 'not canonical' });
    expect(decodeAction('{"t": "discard", "cardId": "c1"}')).toEqual({ ok: false, reason: 'not canonical' });
    expect(decodeAction('{"t":"discard","cardId":"c\\u0031"}')).toEqual({ ok: false, reason: 'not canonical' });
    expect(decodeAction('{"t":"discard","cardId":"c1","cardId":"c2"}')).toEqual({ ok: false, reason: 'not canonical' });
  });

  it('rejects non-strings, bad JSON, invalid actions and oversize strings', () => {
    expect(decodeAction({ t: 'discard', cardId: 'c1' })).toEqual({ ok: false, reason: 'not a string' });
    expect(decodeAction(undefined)).toEqual({ ok: false, reason: 'not a string' });
    expect(decodeAction('{"t":')).toEqual({ ok: false, reason: 'bad JSON' });
    expect(decodeAction('')).toEqual({ ok: false, reason: 'bad JSON' });
    expect(decodeAction('{"t":"discard"}')).toEqual({ ok: false, reason: 'missing cardId' });
    expect(decodeAction('x'.repeat(LIMITS.actionMaxLen + 1))).toEqual({ ok: false, reason: 'too long' });
    const padded = `{"t":"discard","cardId":"c1"}${' '.repeat(LIMITS.actionMaxLen)}`;
    expect(decodeAction(padded)).toEqual({ ok: false, reason: 'too long' });
  });
});
