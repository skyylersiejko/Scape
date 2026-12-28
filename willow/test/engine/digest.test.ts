import { describe, expect, it } from 'vitest';
import { canonicalJson, digest, fnv1a64 } from '../../src/game/digest';
import { LIMITS, TEST_LIMITS, onlineGameConfig } from '../../src/net/contract';
import type { GameState } from '../../src/types';
import { deepFreeze } from './helpers';

// Independent reference: BigInt arithmetic over the bytes TextEncoder produces.
function referenceFnv1a64(text: string): string {
  let h = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    h ^= BigInt(byte);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

describe('fnv1a64', () => {
  it('matches the published FNV-1a 64 test values', () => {
    expect(fnv1a64('')).toBe('cbf29ce484222325');
    expect(fnv1a64('a')).toBe('af63dc4c8601ec8c');
    expect(fnv1a64('b')).toBe('af63df4c8601f1a5');
    expect(fnv1a64('foobar')).toBe('85944171f73967e8');
    expect(fnv1a64('chongo was here!\n')).toBe('46810940eff5f915');
  });

  it('hashes UTF-8 bytes like the BigInt reference, including astral and lone surrogates', () => {
    const samples = [
      'Game started!', 'é', 'ÿ€', '—→', '⚔ STACK WAR', '🌿 LANDSCAPE RITUAL', '中文テキスト',
      '\u0000\u007f\u0080߿ࠀ￿', '😀', '\ud800', 'x\udc00y', '\ud83d', '"\\\n\t',
    ];
    for (const s of samples) expect(fnv1a64(s), JSON.stringify(s)).toBe(referenceFnv1a64(s));
  });

  it('agrees with the reference on pseudo-random text', () => {
    let seed = 12345;
    const rand = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed % n;
    };
    const pool = ['a', 'Z', '0', ' ', '"', '\\', 'é', '—', '⚔', '🌿', '\ud800', '\udfff', '{', ':'];
    for (let k = 0; k < 300; k++) {
      let s = '';
      const len = rand(60);
      for (let i = 0; i < len; i++) s += pool[rand(pool.length)];
      expect(fnv1a64(s)).toBe(referenceFnv1a64(s));
    }
  });

  it('returns 16 lowercase hex characters', () => {
    expect(fnv1a64('x'.repeat(10000))).toMatch(/^[0-9a-f]{16}$/);
  });
});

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

const sample = (): GameState => ({
  id: 'room',
  startedAt: 1700000000000,
  deadline: { actors: ['a'], kind: 'main', at: 1700000030000 },
  seq: 3,
} as unknown as GameState);

describe('digest', () => {
  it('is fnv1a64 of the canonical JSON', () => {
    const s = sample();
    expect(digest(s)).toBe(fnv1a64(canonicalJson(s)));
  });

  it('ignores key order, undefined and null fields', () => {
    const a = { seq: 3, id: 'room', startedAt: 1700000000000, deadline: { at: 1700000030000, kind: 'main', actors: ['a'] } };
    const b = { ...sample(), winner: undefined, aborted: null };
    expect(digest(a as unknown as GameState)).toBe(digest(b as unknown as GameState));
  });

  it('the timeless variant drops startedAt, the players\' clocks and the deadline\'s times (at, since, from) only', () => {
    const s = { ...sample(), cfg: onlineGameConfig(LIMITS) };
    const later: GameState = {
      ...s, startedAt: 1800000000000, deadline: { ...s.deadline!, at: 1800000030000, since: 1800000000000, from: 1800000002000 },
      clocks: { a: { used: 1, length: 61000, rope: true, quick: 1, extra: 2, game: 3, idle: 4 } },
    };
    expect(digest(s)).not.toBe(digest(later));
    expect(digest(s, { timeless: true })).toBe(digest(later, { timeless: true }));
    expect(digest(s, { timeless: true })).toBe(
      fnv1a64(canonicalJson({ id: 'room', seq: 3, deadline: { actors: ['a'], kind: 'main' }, cfg: onlineGameConfig(LIMITS) })),
    );
    const other: GameState[] = [
      { ...later, deadline: { ...later.deadline!, actors: ['b'] } },
      { ...later, deadline: { ...later.deadline!, kind: 'respond' } },
      { ...later, cfg: onlineGameConfig(TEST_LIMITS) },
      { ...later, seq: 4 },
    ];
    for (const o of other) expect(digest(o, { timeless: true })).not.toBe(digest(s, { timeless: true }));
  });

  it('handles a missing or null deadline in the timeless variant', () => {
    const { deadline: _unused, ...rest } = sample();
    void _unused;
    expect(digest({ ...rest, deadline: null } as GameState, { timeless: true }))
      .toBe(fnv1a64(canonicalJson({ id: 'room', seq: 3 })));
    expect(digest(rest as GameState, { timeless: true })).toBe(fnv1a64(canonicalJson({ id: 'room', seq: 3 })));
  });

  it('does not change its input', () => {
    const s = deepFreeze(sample());
    expect(() => digest(s, { timeless: true })).not.toThrow();
    expect(s.startedAt).toBe(1700000000000);
    expect(s.deadline!.at).toBe(1700000030000);
  });
});
