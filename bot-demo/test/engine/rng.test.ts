import { describe, expect, it } from 'vitest';
import {
  MAX_INT_RANGE, SEED_WARMUP_ROUNDS, isRngState, nextInt, nextU32, seedFrom128, shuffleWith,
  type RngState,
} from '../../src/game/rng';
import { deepFreeze } from './helpers';

// Known-answer vectors. They were produced by a C program that runs PractRand's sfc32
// step verbatim and seeds it the way rng.ts documents (16 bytes as big-endian words
// a, b, c, counter, then 15 discarded outputs), and they match this implementation:
//
//   uint32_t raw32(sfc32 *s) {               /* BARREL_SHIFT 21, RSHIFT 9, LSHIFT 3 */
//     uint32_t tmp = s->a + s->b + s->counter++;
//     s->a = s->b ^ (s->b >> 9);
//     s->b = s->c + (s->c << 3);
//     s->c = ((s->c << 21) | (s->c >> 11)) + tmp;
//     return tmp;
//   }
//   nextInt(n) = (uint32_t)(((uint64_t)raw32(s) * n) >> 32)
const VECTORS: Array<{ seed: string; state: RngState; u32: number[]; after8: RngState }> = [
  {
    seed: '00000000000000000000000000000000',
    state: [2074803547, 3028918209, 131413618, 15],
    u32: [808754475, 4216505632, 947923937, 2491578854, 3964400089, 2091952393, 4208506024, 1017427976],
    after8: [1953812720, 3282887614, 1719918987, 23],
  },
  {
    seed: '000102030405060708090a0b0c0d0e0f',
    state: [2292849056, 3304009613, 4206385176, 202182174],
    u32: [1504073547, 2702540561, 521360506, 432618669, 2910913722, 2051486712, 2643416685, 1550713779],
    after8: [1454065462, 1895094741, 707062439, 202182182],
  },
  {
    seed: '0123456789abcdeffedcba9876543210',
    state: [701186558, 1435175069, 750689863, 1985229343],
    u32: [4121590970, 1588170680, 3160388813, 2634666581, 2069222561, 2797726142, 3130154071, 1483018166],
    after8: [1023120450, 1705827272, 1231685489, 1985229351],
  },
  {
    // The counter starts at 0xffffffff and wraps to 14 during the warm-up.
    seed: 'ffffffffffffffffffffffffffffffff',
    state: [3440023130, 2944871838, 2763711724, 14],
    u32: [2089927686, 2053306979, 3058727884, 117756824, 2574100927, 1659126310, 3028377073, 762330931],
    after8: [1578052180, 2721583488, 3716666703, 22],
  },
];

function draw(rng: RngState, count: number): [number[], RngState] {
  const out: number[] = [];
  let s = rng;
  for (let i = 0; i < count; i++) {
    const [u, next] = nextU32(s);
    out.push(u);
    s = next;
  }
  return [out, s];
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g)!.map(h => parseInt(h, 16)));
}

describe('sfc32 known-answer vectors', () => {
  for (const v of VECTORS) {
    it(`seed ${v.seed}`, () => {
      const rng = seedFrom128(v.seed);
      expect(rng).toEqual(v.state);
      const [out, after] = draw(rng, 8);
      expect(out).toEqual(v.u32);
      expect(after).toEqual(v.after8);
    });
  }

  it('nextInt over a run of ranges', () => {
    let s = seedFrom128('0123456789abcdeffedcba9876543210');
    const got: number[] = [];
    for (const n of [1, 2, 3, 6, 52, 64, 1000, MAX_INT_RANGE, 2, 2]) {
      const [v, next] = nextInt(s, n);
      got.push(v);
      s = next;
    }
    expect(got).toEqual([0, 0, 2, 3, 25, 41, 728, 724129, 0, 0]);
  });

  it('Fisher–Yates over 64 items', () => {
    const items = Array.from({ length: 64 }, (_, i) => i);
    const [a, after] = shuffleWith(seedFrom128('5eed5eed5eed5eed5eed5eed5eed5eed'), items);
    expect(a).toEqual([
      49, 26, 6, 56, 3, 8, 35, 11, 44, 36, 2, 50, 34, 30, 24, 41, 55, 19, 37, 43, 17, 60, 22, 59, 31, 39, 33, 28,
      15, 1, 62, 14, 10, 9, 32, 16, 51, 61, 38, 21, 45, 0, 54, 25, 46, 18, 4, 58, 52, 48, 23, 29, 27, 12, 13, 42,
      20, 57, 40, 47, 7, 63, 53, 5,
    ]);
    expect(after).toEqual([50132237, 3056189165, 2762751144, 1592614715]);
  });
});

describe('seedFrom128', () => {
  it('takes 16 bytes or the same bytes as hex, in either case', () => {
    for (const v of VECTORS) {
      expect(seedFrom128(hexToBytes(v.seed))).toEqual(v.state);
      expect(seedFrom128(v.seed.toUpperCase())).toEqual(v.state);
    }
  });

  it('discards SEED_WARMUP_ROUNDS outputs', () => {
    expect(SEED_WARMUP_ROUNDS).toBe(15);
    // With an all-zero seed only the counter moves at first, so it shows the rounds.
    expect(seedFrom128('00000000000000000000000000000000')[3]).toBe(SEED_WARMUP_ROUNDS);
  });

  it('rejects malformed seeds', () => {
    for (const bad of ['', '0'.repeat(31), '0'.repeat(33), 'g'.repeat(32), ' '.repeat(32), '0x' + '0'.repeat(30)]) {
      expect(() => seedFrom128(bad), JSON.stringify(bad)).toThrow(RangeError);
    }
    expect(() => seedFrom128(new Uint8Array(15))).toThrow(RangeError);
    expect(() => seedFrom128(new Uint8Array(17))).toThrow(RangeError);
    expect(() => seedFrom128([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 256] as unknown as Uint8Array))
      .toThrow(RangeError);
  });

  it('does not change a byte seed', () => {
    const bytes = hexToBytes(VECTORS[2].seed);
    const copy = bytes.slice();
    seedFrom128(bytes);
    expect(bytes).toEqual(copy);
  });
});

describe('purity', () => {
  it('nextU32, nextInt and shuffleWith never change their inputs', () => {
    const rng = deepFreeze(seedFrom128(VECTORS[1].seed));
    const items = deepFreeze(['a', 'b', 'c', 'd', 'e']);
    const [u1, r1] = nextU32(rng);
    const [u2, r2] = nextU32(rng);
    expect(u1).toBe(u2);
    expect(r1).toEqual(r2);
    expect(r1).not.toBe(rng);
    expect(rng).toEqual(VECTORS[1].state);
    const [i1, s1] = nextInt(rng, 6);
    expect(nextInt(rng, 6)).toEqual([i1, s1]);
    const [a1, t1] = shuffleWith(rng, items);
    expect(shuffleWith(rng, items)).toEqual([a1, t1]);
    expect(items).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(a1).not.toBe(items);
    expect([...a1].sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('nextInt', () => {
  it('equals Math.floor((u / 2^32) * n), the expression the old engine used with Math.random', () => {
    let s = seedFrom128(VECTORS[3].seed);
    for (let k = 0; k < 5000; k++) {
      const n = 1 + (k % 130);
      const [u] = nextU32(s);
      const [v, next] = nextInt(s, n);
      expect(v).toBe(Math.floor((u / 4294967296) * n));
      s = next;
    }
  });

  it('nextInt(2) is 0 exactly when u < 2^31', () => {
    let s = seedFrom128(VECTORS[0].seed);
    for (let k = 0; k < 2000; k++) {
      const [u] = nextU32(s);
      const [v, next] = nextInt(s, 2);
      expect(v).toBe(u < 2147483648 ? 0 : 1);
      s = next;
    }
  });

  it('is exact at the edges of the range', () => {
    // u = 2^32 - 1 and the largest n: u * n is still below 2^53.
    expect(Math.floor(((2 ** 32 - 1) * MAX_INT_RANGE) / 2 ** 32)).toBe(MAX_INT_RANGE - 1);
    expect(Number.isSafeInteger((2 ** 32 - 1) * MAX_INT_RANGE)).toBe(true);
  });

  it('stays in range and is roughly uniform', () => {
    let s = seedFrom128('7a1e7a1e7a1e7a1e7a1e7a1e7a1e7a1e');
    const counts = new Array<number>(6).fill(0);
    for (let k = 0; k < 60000; k++) {
      const [v, next] = nextInt(s, 6);
      expect(v >= 0 && v < 6).toBe(true);
      counts[v]++;
      s = next;
    }
    for (const c of counts) expect(Math.abs(c - 10000)).toBeLessThan(500);
  });

  it('rejects a range that is not an integer from 1 to 2^21', () => {
    const s = seedFrom128(VECTORS[0].seed);
    for (const n of [0, -1, 1.5, Number.NaN, Infinity, MAX_INT_RANGE + 1]) {
      expect(() => nextInt(s, n), String(n)).toThrow(RangeError);
    }
  });
});

describe('shuffleWith', () => {
  it('draws items.length - 1 numbers', () => {
    const s = seedFrom128(VECTORS[2].seed);
    for (const len of [0, 1, 2, 7, 64]) {
      const [, after] = shuffleWith(s, Array.from({ length: len }, (_, i) => i));
      expect(after).toEqual(draw(s, Math.max(0, len - 1))[1]);
    }
  });

  it('returns a permutation', () => {
    const items = Array.from({ length: 100 }, (_, i) => `x${i}`);
    const [a] = shuffleWith(seedFrom128(VECTORS[1].seed), items);
    expect(a).toHaveLength(100);
    expect([...a].sort()).toEqual([...items].sort());
    expect(a).not.toEqual(items);
  });
});

describe('isRngState', () => {
  it('accepts four unsigned 32-bit integers only', () => {
    expect(isRngState([0, 1, 2, 4294967295])).toBe(true);
    expect(isRngState(seedFrom128(VECTORS[0].seed))).toBe(true);
    for (const bad of [
      undefined, null, 'x', {}, [0, 1, 2], [0, 1, 2, 3, 4], [0, 1, 2, -1], [0, 1, 2, 4294967296],
      [0, 1, 2, 1.5], [0, 1, 2, '3'], [0, 1, 2, Number.NaN], { 0: 0, 1: 1, 2: 2, 3: 3, length: 4 },
    ]) {
      expect(isRngState(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});
