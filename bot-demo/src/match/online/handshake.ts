// The handshake's cryptography and setup deadlines (CONTRACT.md §6.4, §4.9).
// Owner during Phase 0: `match-core`.
//
// Commit: h = hex(SHA-256(secret)), the 32 secret bytes (not their hex text).
// Reveal: s = the secret as 64 lowercase hex. Seed: the first 16 bytes of
// SHA-256(bytes(s_a) ‖ bytes(s_b) ‖ UTF-8(mid)), a and b from the match meta.
import type { Uid } from '../../game/actions/types';
import { isHex64, type Limits, type MatchId, type MatchMeta, type MatchSetup } from '../../net/contract';
import { bytesToHex, concatBytes, hexToBytes, sha256, utf8Bytes, type DigestProvider, webCryptoDigest } from './sha256';

/** Secret size in bytes (64 hex characters). */
export const SECRET_BYTES = 32;

/** Random bytes; crypto.getRandomValues works on plain-http pages too. */
export type RandomBytes = (n: number) => Uint8Array;

export const cryptoRandomBytes: RandomBytes = (n) => {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (!c || typeof c.getRandomValues !== 'function') throw new Error('handshake: crypto.getRandomValues is missing');
  return c.getRandomValues(new Uint8Array(n));
};

/** A fresh commit secret: 32 random bytes as 64 lowercase hex characters. */
export function newSecret(random: RandomBytes = cryptoRandomBytes): string {
  const bytes = random(SECRET_BYTES);
  if (!(bytes instanceof Uint8Array) || bytes.length !== SECRET_BYTES) throw new Error('handshake: need 32 random bytes');
  return bytesToHex(bytes);
}

/** The commit for a secret: lowercase hex of SHA-256 over its 32 bytes. */
export async function commitFor(secret: string, provider: DigestProvider | null = webCryptoDigest()): Promise<string> {
  if (!isHex64(secret)) throw new Error('handshake: a secret is 64 lowercase hex characters');
  return bytesToHex(await sha256(hexToBytes(secret), provider));
}

/** True when `secret` is well formed and hashes to `commit` (§6.4 step 3). */
export async function revealMatchesCommit(
  secret: unknown,
  commit: unknown,
  provider: DigestProvider | null = webCryptoDigest(),
): Promise<boolean> {
  if (!isHex64(secret) || !isHex64(commit)) return false;
  return (await commitFor(secret, provider)) === commit;
}

/**
 * The joint seed (§6.4 step 4): the first 16 bytes of
 * SHA-256(bytes(sA) ‖ bytes(sB) ‖ UTF-8(mid)) as 32 lowercase hex characters,
 * the form createInitialGameState accepts. `sA` and `sB` are the reveals of
 * meta.a and meta.b, in that order.
 */
export async function deriveSeed(
  sA: string,
  sB: string,
  mid: MatchId,
  provider: DigestProvider | null = webCryptoDigest(),
): Promise<string> {
  if (!isHex64(sA) || !isHex64(sB)) throw new Error('handshake: reveals are 64 lowercase hex characters');
  const digest = await sha256(concatBytes(hexToBytes(sA), hexToBytes(sB), utf8Bytes(mid)), provider);
  return bytesToHex(digest.subarray(0, 16));
}

// ── Setup deadlines (rule-checked, CONTRACT.md §4.9) ──────────────────────────

/**
 * A setup forfeit or void this player may write now, per the rules' windows. noancient
 * is a void in a casual match and a forfeit claim in a ranked one (§4.9).
 */
export type SetupDeadline =
  | { readonly kind: 'void'; readonly why: 'noshow' | 'noancient' }
  | { readonly kind: 'claim'; readonly why: 'noreveal' | 'noancient' };

export interface SetupDeadlinePlan {
  /** What may be written at `at` (server time), if the opponent still has not acted by then. */
  readonly deadline: SetupDeadline;
  readonly at: number;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * The next setup deadline that can work in this player's favour, from the
 * match as it is now (pure; `limits` are the rules' windows):
 * - `noshow` void: I committed, the opponent has not, from meta.at + noShowMs;
 * - `noreveal` claim: both committed, I revealed and the opponent has not, from
 *   the later commit + revealMs (only before the start marker);
 * - `noancient`: both revealed, I picked and the opponent has not, from the
 *   later reveal + ancientMs. A void in a casual match; in a ranked one
 *   (meta.mode) a claim that I win: both hands can be worked out by then, so a
 *   free way out would be a way to dodge a bad hand.
 * Null when none applies. The caller writes it once serverNow() >= at, and
 * treats a refusal as "not yet" (the server's clock decides).
 */
export function nextSetupDeadline(
  meta: Pick<MatchMeta, 'a' | 'b' | 'at'> & { readonly mode?: MatchMeta['mode'] },
  setup: MatchSetup | null | undefined,
  me: Uid,
  limits: Pick<Limits, 'noShowMs' | 'revealMs' | 'ancientMs'>,
  hasHead: boolean,
): SetupDeadlinePlan | null {
  if (hasHead) return null;
  const other = me === meta.a ? meta.b : meta.a;
  const c = setup?.c ?? {};
  const r = setup?.r ?? {};
  const anc = setup?.anc ?? {};
  if (c[me] && !c[other]) {
    const at = num(meta.at);
    return at === null ? null : { deadline: { kind: 'void', why: 'noshow' }, at: at + limits.noShowMs };
  }
  if (c[me] && c[other] && r[me] && !r[other]) {
    const ca = num(c[meta.a]?.at);
    const cb = num(c[meta.b]?.at);
    if (ca === null || cb === null) return null;
    return { deadline: { kind: 'claim', why: 'noreveal' }, at: Math.max(ca, cb) + limits.revealMs };
  }
  if (r[me] && r[other] && anc[me] && !anc[other]) {
    const ra = num(r[meta.a]?.at);
    const rb = num(r[meta.b]?.at);
    if (ra === null || rb === null) return null;
    const deadline: SetupDeadline = meta.mode === 'ranked' ? { kind: 'claim', why: 'noancient' } : { kind: 'void', why: 'noancient' };
    return { deadline, at: Math.max(ra, rb) + limits.ancientMs };
  }
  return null;
}
