// State digests for lockstep play (Phase 0, design D3 §2.8).
//
// 64-bit FNV-1a over the UTF-8 bytes of canonicalJson(state). Synchronous, no
// dependencies, and computed with 16-bit limbs in exact double arithmetic, so node and
// every browser give the same 16 hex characters. FNV is not cryptographic: the digest
// detects divergence between honest clients, it does not authenticate anything.
import type { GameState } from '../types';
import { canonicalJson } from './codec';

/** FNV-1a 64 of the UTF-8 encoding of `text`, as 16 lowercase hex characters. */
export function fnv1a64(text: string): string {
  // Offset basis 0xcbf29ce484222325 as 16-bit limbs, least significant first.
  let h0 = 0x2325, h1 = 0x8422, h2 = 0x9ce4, h3 = 0xcbf2;
  const absorb = (byte: number): void => {
    h0 ^= byte;
    // h * 0x100000001b3 (mod 2^64) = h * 0x1b3 + (h << 40). Every partial product
    // stays below 2^27, so the arithmetic is exact.
    const t0 = h0 * 0x1b3;
    let t1 = h1 * 0x1b3;
    let t2 = h2 * 0x1b3 + (h0 << 8);
    let t3 = h3 * 0x1b3 + (h1 << 8);
    t1 += t0 >>> 16;
    t2 += t1 >>> 16;
    t3 += t2 >>> 16;
    h0 = t0 & 0xffff;
    h1 = t1 & 0xffff;
    h2 = t2 & 0xffff;
    h3 = t3 & 0xffff;
  };
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp < 0x80) {
      absorb(cp);
      continue;
    }
    if (cp < 0x800) {
      absorb(0xc0 | (cp >> 6));
      absorb(0x80 | (cp & 0x3f));
      continue;
    }
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
        i++;
        absorb(0xf0 | (cp >> 18));
        absorb(0x80 | ((cp >> 12) & 0x3f));
        absorb(0x80 | ((cp >> 6) & 0x3f));
        absorb(0x80 | (cp & 0x3f));
        continue;
      }
    }
    // A lone surrogate is encoded as U+FFFD, as TextEncoder does. canonicalJson never
    // produces one: JSON.stringify escapes lone surrogates.
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
    absorb(0xe0 | (cp >> 12));
    absorb(0x80 | ((cp >> 6) & 0x3f));
    absorb(0x80 | (cp & 0x3f));
  }
  const hex = (limb: number): string => limb.toString(16).padStart(4, '0');
  return hex(h3) + hex(h2) + hex(h1) + hex(h0);
}

export interface DigestOptions {
  /**
   * Leave out the wall-clock fields, `startedAt` and the deadline's times (`at`,
   * `since`, `windowAt`), so a local game replayed at another time gives the same
   * digest (golden tests). Online clients compare timeless digests too,
   * `digest(state, {timeless: true})` (CONTRACT.md §7): the writer computes `h` before
   * the server stamps the move's `at`, so its deadline, and the start of a turn window
   * that the move opens, differ from what peers get by replaying with that `at`.
   */
  timeless?: boolean;
}

/** The digest of a state: fnv1a64(canonicalJson(state)). Does not change `state`. */
export function digest(state: GameState, opts: DigestOptions = {}): string {
  return fnv1a64(canonicalJson(opts.timeless ? withoutClock(state) : state));
}

function withoutClock(state: GameState): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...state };
  delete copy.startedAt;
  const deadline = copy.deadline;
  if (deadline !== null && typeof deadline === 'object') {
    const d: Record<string, unknown> = { ...(deadline as object) };
    for (const time of ['at', 'since', 'windowAt']) delete d[time];
    copy.deadline = d;
  }
  return copy;
}
