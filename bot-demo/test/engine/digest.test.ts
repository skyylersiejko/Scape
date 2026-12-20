import { describe, expect, it } from 'vitest';
import { digest, fnv1a64 } from '../../src/game/digest';
import { canonicalJson } from '../../src/game/codec';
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

  it('the timeless variant drops startedAt and the deadline\'s times (at, since, windowAt) only', () => {
    const s = sample();
    const later = {
      ...s, startedAt: 1800000000000, deadline: { ...s.deadline!, at: 1800000030000, since: 1800000000000, windowAt: 1799999990000 },
    };
    expect(digest(s)).not.toBe(digest(later));
    expect(digest(s, { timeless: true })).toBe(digest(later, { timeless: true }));
    expect(digest(s, { timeless: true })).toBe(
      fnv1a64(canonicalJson({ id: 'room', seq: 3, deadline: { actors: ['a'], kind: 'main' } })),
    );
    const otherActor = { ...s, deadline: { ...s.deadline!, actors: ['b'] } };
    expect(digest(s, { timeless: true })).not.toBe(digest(otherActor, { timeless: true }));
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
