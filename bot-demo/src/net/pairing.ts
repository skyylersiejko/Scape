// Who in a queue plays whom, and the one update that pairs them (docs/multiplayer/CONTRACT.md §6.2
// and §6.12). Every client in a queue decides this by itself, from the same rows and in the same
// way, so the decisions fit together; the rules make each pairing safe, whoever sends it first.
// matchmaking.ts, the player's own trip through a queue, goes by it.
import type { Uid } from '../game/actions/types';
import { isPermissionDenied } from './answers';
import {
  MATCHES_ROOT, PROTOCOL_VERSION, isMatchId, isUid, pairUpdate, rankedPairUpdate,
  type MatchId, type RankedPairInput, type ServerStamp,
} from './contract';
import type { FirebaseClient } from './firebase';
import { isObject } from './rows';

/** §6.2: the newer entry of a pair initiates too once it has waited this long unclaimed (server ms). */
export const NEWER_INITIATES_AFTER_MS = 5_000;

/** A queue entry that may be paired. `r` is its owner's rating, in the ranked queue only. */
export interface QueueCandidate {
  readonly uid: Uid;
  readonly at: number;
  readonly r?: number;
}

export interface EligibleOptions {
  /**
   * Whether a row's owner is there (presence on), or undefined while that isn't known. Omitted:
   * everybody is there.
   */
  readonly isOn?: (owner: Uid) => boolean | undefined;
  /** This player's uid: there, whatever `isOn` says. */
  readonly me?: Uid;
  /** Server time now, for `maxAgeMs`. */
  readonly now?: number;
  /**
   * Entries at least this old (server ms) are left out, this player's own too: anyone may delete
   * them (queueMaxAgeMs, §4.2). Omitted: none is too old.
   */
  readonly maxAgeMs?: number;
}

/** Queue order (§6.2): the smaller `at` first, ties by the smaller uid. */
export function compareEntries(x: QueueCandidate, y: QueueCandidate): number {
  if (x.at !== y.at) return x.at - y.at;
  return x.uid < y.uid ? -1 : x.uid > y.uid ? 1 : 0;
}

/**
 * The entries of a queue read (mm/q or mm/r as val()) that may be paired, in queue order: a valid
 * uid key, a numeric `at`, `v === PROTOCOL_VERSION`, no claim, younger than `maxAgeMs`, and an owner
 * whose presence is on. They end before the first one of whose owner that isn't known yet: each
 * entry's partner depends on every entry before it.
 */
export function eligibleEntries(raw: unknown, options: EligibleOptions = {}): QueueCandidate[] {
  if (!isObject(raw)) return [];
  const { now, maxAgeMs } = options;
  const out: QueueCandidate[] = [];
  for (const [uid, value] of Object.entries(raw)) {
    if (!isUid(uid) || !isObject(value)) continue;
    const { at, v, r, claim } = value;
    if (typeof at !== 'number' || !Number.isFinite(at) || v !== PROTOCOL_VERSION) continue;
    if (claim !== undefined && claim !== null) continue;
    if (now !== undefined && maxAgeMs !== undefined && now - at >= maxAgeMs) continue;
    out.push(typeof r === 'number' ? { uid, at, r } : { uid, at });
  }
  out.sort(compareEntries);
  const { isOn, me } = options;
  if (!isOn) return out;
  const there = out.map(({ uid }) => uid === me || isOn(uid));
  const known = there.includes(undefined) ? there.indexOf(undefined) : out.length;
  return out.filter((_, i) => i < known && there[i]);
}

export type PairingPlan =
  /** This player is not among the entries (not written yet, claimed, or outside the read). */
  | { readonly kind: 'absent' }
  /** Nobody to pair with yet. */
  | { readonly kind: 'alone' }
  /** Create the match with `partner` now; `older` is false for the newer entry's fallback. */
  | { readonly kind: 'initiate'; readonly partner: QueueCandidate; readonly older: boolean }
  /** The older `partner` initiates; from server time `until` this player initiates too. */
  | { readonly kind: 'wait'; readonly partner: QueueCandidate; readonly until: number };

/**
 * Who pairs with whom (§6.2's convention; the rules make it safe, not this). `entries` are the
 * eligible entries in queue order. They are paired in order, 1st with 2nd, 3rd with 4th, …, so
 * clients with the same view start disjoint matches in parallel. The older entry of a pair
 * initiates at once, the newer one once it has waited `newerInitiatesAfterMs` (server time).
 */
export function planPairing(
  entries: readonly QueueCandidate[],
  me: Uid,
  now: number,
  newerInitiatesAfterMs: number = NEWER_INITIATES_AFTER_MS,
): PairingPlan {
  const i = entries.findIndex((entry) => entry.uid === me);
  if (i < 0) return { kind: 'absent' };
  const older = i % 2 === 0;
  const j = older ? i + 1 : i - 1;
  if (j >= entries.length) return { kind: 'alone' };
  return turnOf(entries[i], entries[j], older, now, newerInitiatesAfterMs);
}

/**
 * The same for the ranked queue (§6.12), where neighbours may not fit. From the oldest entry on,
 * each one that is still free gets the oldest later one whose rating is at most `maxGap` away. An
 * entry that says no rating fits nobody. The queue, the ratings and who is online are the same for
 * everybody, so clients again start disjoint matches in parallel.
 */
export function planRankedPairing(
  entries: readonly QueueCandidate[],
  me: Uid,
  now: number,
  maxGap: number,
  newerInitiatesAfterMs: number = NEWER_INITIATES_AFTER_MS,
): PairingPlan {
  if (!entries.some((entry) => entry.uid === me)) return { kind: 'absent' };
  const free = [...entries];
  while (free.length > 0) {
    const older = free.shift()!;
    const j = free.findIndex((entry) => Math.abs((entry.r ?? NaN) - (older.r ?? NaN)) <= maxGap);
    if (j < 0) {
      if (older.uid === me) break;
      continue;
    }
    const [newer] = free.splice(j, 1);
    if (older.uid === me) return turnOf(older, newer, true, now, newerInitiatesAfterMs);
    if (newer.uid === me) return turnOf(newer, older, false, now, newerInitiatesAfterMs);
  }
  return { kind: 'alone' };
}

/** Within a pair the older entry initiates at once, the newer one once it has waited `afterMs`. */
function turnOf(mine: QueueCandidate, partner: QueueCandidate, older: boolean, now: number, afterMs: number): PairingPlan {
  if (older) return { kind: 'initiate', partner, older: true };
  const until = mine.at + afterMs;
  return now >= until ? { kind: 'initiate', partner, older: false } : { kind: 'wait', partner, until };
}

export type PairResult =
  | { readonly ok: true; readonly mid: MatchId }
  /** `denied`: the rules refused it, usually because another client won the race. */
  | { readonly ok: false; readonly denied: boolean; readonly error: unknown };

/**
 * One pairing attempt (§6.2 step 4): `mid = push(ref(db, 'matches')).key`, then ONE root
 * update(pairUpdate(mid, me, them, serverTimestamp())), all or nothing. Never a transaction.
 * The write is issued before the first await, so the SDK's local events run during the call.
 */
export function tryPair(client: FirebaseClient, me: Uid, them: Uid): Promise<PairResult> {
  return sendPairing(client, (mid, ts) => pairUpdate(mid, me, them, ts));
}

/** The same for a ranked match (§6.12 step 3). Everything in `input` has just been read. */
export function tryRankedPair(client: FirebaseClient, input: Omit<RankedPairInput, 'mid'>): Promise<PairResult> {
  return sendPairing(client, (mid, ts) => rankedPairUpdate({ ...input, mid }, ts));
}

async function sendPairing(
  client: FirebaseClient,
  updateFor: (mid: MatchId, ts: ServerStamp) => Record<string, unknown>,
): Promise<PairResult> {
  const db = client.sdk.database;
  try {
    const mid = db.push(db.ref(client.db, MATCHES_ROOT)).key;
    if (!isMatchId(mid)) throw new Error(`pairing: unexpected push id ${String(mid)}`);
    await db.update(db.ref(client.db), updateFor(mid, db.serverTimestamp()));
    return { ok: true, mid };
  } catch (error) {
    return { ok: false, denied: isPermissionDenied(error), error };
  }
}
