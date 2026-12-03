// Seeded random numbers for the deterministic engine (Phase 0, design D3 §2.1).
//
// The generator is sfc32, Chris Doty-Humphrey's "small fast counting" generator from
// PractRand. Its whole state is four unsigned 32-bit words [a, b, c, counter], kept in
// `GameState.rng`, so the randomness of a game travels with the game: two clients that
// start from the same seed and apply the same actions draw the same numbers.
//
// Every export is pure. Nothing mutates its input; functions that draw numbers take
// the state first and return `[value, nextState]`. Only 32-bit integer operations and
// exactly representable doubles are used, so every JavaScript engine gives the same
// results.

/** sfc32 state: the words a, b, c and the counter, each an unsigned 32-bit integer. */
export type RngState = [number, number, number, number];

/** Outputs discarded after seeding, so that similar seeds give unrelated streams. */
export const SEED_WARMUP_ROUNDS = 15;

const TWO_POW_32 = 4294967296;
/** Largest `n` for which `u * n` stays below 2^53 for every 32-bit `u`, so `nextInt` is exact. */
export const MAX_INT_RANGE = 2097152; // 2^21

/** One sfc32 step on a private working copy. Returns the output word. */
function step(s: number[]): number {
  const a = s[0], b = s[1], c = s[2], d = s[3];
  const t = (a + b + d) >>> 0;
  s[3] = (d + 1) >>> 0;
  s[0] = (b ^ (b >>> 9)) >>> 0;
  s[1] = (c + (c << 3)) >>> 0;
  s[2] = (((c << 21) | (c >>> 11)) + t) >>> 0;
  return t;
}

function isU32(x: unknown): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < TWO_POW_32;
}

/** True when `x` is a well-formed generator state (four unsigned 32-bit integers). */
export function isRngState(x: unknown): x is RngState {
  return Array.isArray(x) && x.length === 4 && x.every(isU32);
}

function seedBytes(seed: Uint8Array | string): ArrayLike<number> {
  if (typeof seed === 'string') {
    if (!/^[0-9a-fA-F]{32}$/.test(seed)) {
      throw new RangeError('seedFrom128: a string seed must be 32 hexadecimal characters');
    }
    const bytes = new Uint8Array(16);
    for (let i = 0; i < 16; i++) bytes[i] = parseInt(seed.slice(2 * i, 2 * i + 2), 16);
    return bytes;
  }
  const ok = seed != null && seed.length === 16
    && Array.prototype.every.call(seed, (v: unknown) => isU32(v) && (v as number) < 256);
  if (!ok) throw new RangeError('seedFrom128: a byte seed must be exactly 16 bytes');
  return seed;
}

/**
 * Builds a generator state from a 128-bit seed: 16 bytes, or the same bytes as 32
 * hexadecimal characters (either case). The bytes become the words a, b, c and the
 * counter, big-endian, so the hex string reads left to right as a, b, c, counter.
 * The first `SEED_WARMUP_ROUNDS` outputs are then discarded.
 *
 * Throws RangeError for anything else.
 */
export function seedFrom128(seed: Uint8Array | string): RngState {
  const bytes = seedBytes(seed);
  const s: number[] = [0, 0, 0, 0];
  for (let w = 0; w < 4; w++) {
    s[w] = ((bytes[4 * w] << 24) | (bytes[4 * w + 1] << 16) | (bytes[4 * w + 2] << 8) | bytes[4 * w + 3]) >>> 0;
  }
  for (let i = 0; i < SEED_WARMUP_ROUNDS; i++) step(s);
  return [s[0], s[1], s[2], s[3]];
}

/** Next unsigned 32-bit output. */
export function nextU32(rng: Readonly<RngState>): [number, RngState] {
  const s = [rng[0], rng[1], rng[2], rng[3]];
  const u = step(s);
  return [u, [s[0], s[1], s[2], s[3]]];
}

function checkRange(n: number): void {
  if (!Number.isInteger(n) || n < 1 || n > MAX_INT_RANGE) {
    throw new RangeError(`nextInt: n must be an integer from 1 to ${MAX_INT_RANGE}, got ${n}`);
  }
}

/** floor(u * n / 2^32): exact because u * n < 2^53, and a power-of-two division is exact. */
function scale(u: number, n: number): number {
  return Math.floor((u * n) / TWO_POW_32);
}

/**
 * A uniform integer in [0, n), computed as floor(u * n / 2^32) from one 32-bit output u.
 * For n = 2 this is 0 exactly when u < 2^31, the same split as `Math.random() < 0.5`
 * when Math.random() returns u / 2^32. `n` must be an integer from 1 to MAX_INT_RANGE
 * (RangeError otherwise); the engine only asks for small n.
 */
export function nextInt(rng: Readonly<RngState>, n: number): [number, RngState] {
  checkRange(n);
  const [u, next] = nextU32(rng);
  return [scale(u, n), next];
}

/**
 * Fisher–Yates shuffle, the same loop the engine used before (from the last index down,
 * j = nextInt(i + 1)), so with Math.random() = u / 2^32 the old code picked the same j.
 * Returns a new array; `items` is not changed. Draws `items.length - 1` numbers (none
 * for arrays of length 0 or 1).
 */
export function shuffleWith<T>(rng: Readonly<RngState>, items: readonly T[]): [T[], RngState] {
  const a = items.slice();
  const s = [rng[0], rng[1], rng[2], rng[3]];
  for (let i = a.length - 1; i > 0; i--) {
    const j = scale(step(s), i + 1);
    const tmp = a[i];
    a[i] = a[j];
    a[j] = tmp;
  }
  return [a, [s[0], s[1], s[2], s[3]]];
}
