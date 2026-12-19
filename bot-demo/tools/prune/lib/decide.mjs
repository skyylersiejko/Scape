// What the prune command does with one match. Pure: no database, no clock of its own.
// tools/prune/lib/run.mjs reads the few small parts of a match that the decision needs and
// asks here. The rules it follows are PLAN D8 and CONTRACT.md §4.9 (FINAL), §4.12
// (rk/pend) and §4.13 (disputes, rulings):
//
//   A match goes only when its newest stamp is at least 14 days old and nothing holds it:
//   - a player's rk/pend names it (the apply or the lock still needs it);
//   - it is still running (no result yet, or a claim that is not final). A casual match
//     with no result is not held once its meta is older than staleMatchMs: by then its own
//     players could only void it as stale, and nothing else waits for it;
//   - it has a dispute nobody reviewed: a dispute whose record has no review (rv), or has
//     no record at all, and, in a ranked match, any dispute while no ruling exists;
//   - it is ranked, decided (FINAL, or ruled for a player), and not applied;
//   - its meta is missing or malformed, so nobody can say what it is;
//   - an open report about a player (kind player, no `done`) names it: the match is that
//     report's only evidence, and the rules take no report about a match that is gone.
//
// Plain Node 24 loads the two TypeScript files through type stripping.
import { LIMITS, isMatchId, isRankedMeta, matchOutcome } from '../../../src/net/contract.ts';
import { MCHAT_RING } from '../../../src/net/social-contract.ts';

export const DAY_MS = 86_400_000;
/** Days a match is kept after its newest stamp, at least (PLAN D8). */
export const KEEP_DAYS = 14;

/**
 * Why an old match stays, in the order the summary lists them.
 * broken: no usable meta. pend: a player's rk/pend names it. running: no final result yet.
 * unreviewed: a dispute nobody reviewed. unapplied: a decided ranked result without its apply.
 * reported: nothing but an open report about a player holds it.
 */
export const HOLDS = /** @type {const} */ (['broken', 'pend', 'running', 'unreviewed', 'unapplied', 'reported']);

/** Words for the summary. */
export const HOLD_TEXT = Object.freeze({
  broken: 'no usable meta (look at it in the console)',
  pend: "named by a player's rk/pend",
  running: 'still running (no final result)',
  unreviewed: 'a dispute nobody reviewed',
  unapplied: 'ranked, decided, not applied',
  reported: 'named by an open report about a player',
});

/** No match is reported. */
const NONE = Object.freeze(new Set());

/**
 * Sizes used when a match is not read whole: bytes as stored, per part. The action, the setup
 * and the presence rows are the byte probe's (three whole casual matches in the browser,
 * tools/budget/measured.json); the chat's are estimates. --exact reads each match instead.
 */
export const ESTIMATE = Object.freeze({
  /** One entry of actions/, key included (measured: 155 on average). */
  actionBytes: 155,
  /** setup/ of a started match: two commits, two reveals, two picks (measured: 657). */
  setupBytes: 660,
  /** presence/ of a match: two rows (measured: 127). */
  presenceBytes: 130,
  /** One in-match chat message, slot key included. */
  chatMessageBytes: 120,
  /** The chat's head. */
  chatHeadBytes: 70,
});

/**
 * @typedef {object} MatchFacts What run.mjs read of one match.
 * @property {string} mid
 * @property {any} meta matches/{mid}/meta, or null.
 * @property {any} [result] matches/{mid}/result, or null. Absent when the match was young by its meta alone.
 * @property {any} [head] matches/{mid}/head, or null.
 * @property {any} [chat] mchat/{mid}/h, or null.
 * @property {Record<string, any>} [reviews] For each disputer uid, mod/disputes/{mid}_{uid}/rv, or null.
 */

/**
 * @typedef {object} Verdict
 * @property {boolean} old The newest stamp is at least `keepMs` old.
 * @property {(typeof HOLDS)[number] | null} hold Why it must stay whatever its age, or null.
 * @property {boolean} go It may be deleted: old, and nothing holds it.
 * @property {number} last The newest stamp found (ms), 0 when there is none.
 */

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const obj = (x) => (x !== null && typeof x === 'object' && !Array.isArray(x) ? x : null);

/** A meta the decision can trust: both players and a stamp. */
export function usableMeta(meta) {
  const m = obj(meta);
  return !!m && typeof m.a === 'string' && typeof m.b === 'string' && m.a !== '' && m.b !== '' && typeof m.at === 'number';
}

/**
 * The newest stamp of a match: its creation, the last move, and every part of its result,
 * reviews included. A match is as old as the last thing that happened to it, so a ruling
 * written today keeps a match of last month for another 14 days.
 * @param {MatchFacts} f
 */
export function lastActivity(f) {
  let last = num(obj(f.meta)?.at);
  const bump = (x) => {
    last = Math.max(last, num(x));
  };
  bump(obj(f.head)?.at);
  const r = obj(f.result);
  if (r) {
    bump(obj(r.claim)?.at);
    bump(obj(r.void)?.at);
    bump(obj(r.applied)?.at);
    bump(obj(r.ruling)?.at);
    for (const v of Object.values(obj(r.ok) ?? {})) bump(v);
    for (const d of Object.values(obj(r.dispute) ?? {})) bump(obj(d)?.at);
  }
  for (const rv of Object.values(obj(f.reviews) ?? {})) bump(obj(rv)?.at);
  bump(obj(f.chat)?.at);
  return last;
}

/**
 * The matches that open reports about a player name: mod/reports read whole, as stored.
 * Open means without `done`. Other kinds carry their evidence in the report itself.
 * @param {unknown} reports
 * @returns {Set<string>}
 */
export function reportedMatches(reports) {
  const out = new Set();
  for (const report of Object.values(obj(reports) ?? {})) {
    const r = obj(report);
    if (r && r.k === 'player' && (r.done === undefined || r.done === null) && isMatchId(r.mid)) out.add(r.mid);
  }
  return out;
}

/**
 * Why this match must stay whatever its age, or null.
 * @param {MatchFacts} f
 * @param {ReadonlySet<string>} pend every mid that some rk/pend/{uid} names
 * @param {number} now ms
 * @param {{ disputeWindowMs: number, staleMatchMs: number }} limits
 * @param {ReadonlySet<string>} reported every mid that an open report about a player names
 * @returns {(typeof HOLDS)[number] | null}
 */
export function holdOf(f, pend, now, limits = LIMITS, reported = NONE) {
  if (!isMatchId(f.mid) || !usableMeta(f.meta)) return 'broken';
  if (pend.has(f.mid)) return 'pend';
  // Last, so that it counts the matches that nothing else holds: those go once their reports are closed.
  return stateHold(f, now, limits) ?? (reported.has(f.mid) ? 'reported' : null);
}

/** What the match's own state holds it for: running, unreviewed, unapplied, or null. */
function stateHold(f, now, limits) {
  const r = obj(f.result);
  const ranked = isRankedMeta(f.meta);
  // A ruling that names a player is a result the ratings must follow (CONTRACT §4.13).
  if (ranked && r && obj(r.ruling) && r.ruling.w !== '' && !r.applied) return 'unapplied';
  const disputers = Object.keys(obj(r?.dispute) ?? {});
  if (disputers.length > 0) {
    // Every dispute needs its review; a ranked one also the admin's ruling, which takes the
    // pair's rk/pz marker and both rk/dz counts back. Without the match nobody could write it.
    if (disputers.some((uid) => !obj(f.reviews?.[uid]))) return 'unreviewed';
    if (ranked && !obj(r.ruling)) return 'unreviewed';
    return null;
  }
  const outcome = matchOutcome(f.meta, r, null, now, limits);
  // An abandoned casual match: no result, and its own players could only void it as stale by now.
  // A ranked one stays: its players' locks and ratings wait for it.
  if (outcome.kind === 'open' && f.meta.mode === 'casual' && now - f.meta.at >= limits.staleMatchMs) return null;
  if (outcome.kind === 'open' || outcome.kind === 'claimed') return 'running';
  if (ranked && outcome.kind === 'final' && !r.applied) return 'unapplied';
  return null;
}

/**
 * The prune's decision on one match.
 * @param {MatchFacts} f
 * @param {{ pend: ReadonlySet<string>, now: number, keepMs: number, limits?: { disputeWindowMs: number, staleMatchMs: number }, reported?: ReadonlySet<string> }} ctx
 * @returns {Verdict}
 */
export function verdict(f, ctx) {
  const last = lastActivity(f);
  const old = last > 0 && ctx.now - last >= ctx.keepMs;
  const hold = holdOf(f, ctx.pend, ctx.now, ctx.limits ?? LIMITS, ctx.reported ?? NONE);
  return { old, hold, go: old && hold === null, last };
}

/** Bytes of a value as the database stores it in JSON. */
export function jsonBytes(value) {
  return value === null || value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value));
}

/**
 * About how many bytes deleting this match and its chat frees, from the parts that were read
 * and its move count (head.seq). --exact reads the whole match instead.
 * @param {MatchFacts} f
 */
export function estimateBytes(f) {
  const head = obj(f.head);
  let bytes = jsonBytes(f.meta) + jsonBytes(f.result) + jsonBytes(head);
  if (head) bytes += Math.max(0, num(head.seq)) * ESTIMATE.actionBytes + ESTIMATE.setupBytes + ESTIMATE.presenceBytes;
  else bytes += ESTIMATE.setupBytes / 2;
  const chat = obj(f.chat);
  if (chat) bytes += Math.min(Math.max(0, num(chat.s)), MCHAT_RING) * ESTIMATE.chatMessageBytes + ESTIMATE.chatHeadBytes;
  return Math.round(bytes);
}
