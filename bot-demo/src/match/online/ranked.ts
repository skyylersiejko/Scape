// A ranked result counts, exactly once (CONTRACT.md §6.12).
//
//  - applyRanked() reads what an apply needs, sends applyUpdate() and answers
//    applied | already | not-final | nocontest | retry-later. It never throws.
//    On a refusal it reads everything again and sends again, 1, 2, 4, 8 and
//    16 s apart; then it leaves the result to the next start.
//  - confirmRanked(): the claimer's opponent agrees, with its ok and the whole
//    apply in one update; if that is refused, with the ok alone (the apply
//    follows with applyRanked()).
//  - disputeMatch(): a ranked dispute is one update with its record and both
//    counters, sent again until it is in or the claim is final; a casual one
//    goes alone, and its record follows when an account is involved.
//  - clearPending(): deletes rk/pend/{me} once its match lets it go.
//
// Its users are a match's session, the resolver of a result that was left open
// (resolver.ts) and an admin's ruling (net/disputes.ts). A page can hold one match
// in the first two at once: both go through one slot per client and match, so the
// page sends one apply at a time and the session knows when one of these writes is
// in flight.
//
// Firebase is reached only through client.sdk (no static firebase imports).
import type { Uid } from '../../game/actions/types';
import { errorText, isPermissionDenied } from '../../net/answers';
import { applyConfigOf, limitsOf, readConfig } from '../../net/config';
import {
  DIGEST_RE, DISPUTE_DETAIL_MAX_LEN, DISPUTE_UA_MAX_LEN, LIMITS, PROTOCOL_VERSION, activePath, applyUpdate, configPath,
  disputeDiagnosticsPath, disputePath, disputeRecordUpdate, finalAt, isDisputed, isMatchId, isRankedMeta, isUid,
  matchOutcome, okAndApplyUpdate, okPath, otherPlayer, profilePath, rankedDisputeUpdate, ratingPath, rkPairPath,
  rkPendPath, utcDay, walletPath,
  type ApplyInputs, type DisputeDiagnostics, type DisputeWhy, type Limits, type MatchId, type MatchMeta,
  type MatchResult, type PairRow, type RankedMeta, type RatingRow, type RulingInput, type Seats, type WalletRow,
} from '../../net/contract';
import { retainOnline, type FirebaseClient } from '../../net/firebase';
import { fromServer, metaOf } from '../../net/matchRows';
import { isObject } from '../../net/rows';
import { serverNow as pageServerNow } from '../../net/serverTime';
import { rankedBanPath, ratePath } from '../../net/social-contract';
import { DEADLINE_MARGIN_MS } from './times';

/** The waits between the attempts of one apply (§6.12): five more after the first. */
export const APPLY_RETRY_MS: readonly number[] = Object.freeze([1_000, 2_000, 4_000, 8_000, 16_000]);
/** The waits between the attempts of a ranked dispute; the last one repeats until the claim is final. */
export const DISPUTE_RETRY_MS: readonly number[] = Object.freeze([250, 500, 1_000, 2_000]);
/** Attempts at a dispute of a match without a claim (so with no deadline) before giving up. */
export const DISPUTE_MAX_TRIES = 30;
/** How long a dispute waits for active/{me}: a slow read must not cost it the deadline (it deletes nothing then). */
export const ACTIVE_READ_MS = 1_500;
/** The longest a casual dispute's record waits for its rate gap (dispMs); with a longer gap there is none. */
export const RECORD_WAIT_MS = 60_000;
/** After a 'not-final' answer, the soonest the same caller asks again. */
export const NOT_FINAL_AGAIN_MS = 1_000;

/** What applyRanked() came to. */
export type ApplyAnswer =
  /** This client's apply was accepted. */
  | 'applied'
  /** The match was applied already (by the other player, an admin, or this page before). */
  | 'already'
  /** Not decided yet: no claim, or one that can still be disputed. */
  | 'not-final'
  /** It never changes a rating: casual, gone, void, disputed without a ruling that names a winner, or ruled a no contest. */
  | 'nocontest'
  /** Every attempt was refused or failed: the next start tries again (resolvePending()). */
  | 'retry-later';

/** What confirmRanked() came to. */
export type ConfirmAnswer =
  /** The ok and the whole apply, in one update. */
  | 'applied'
  /** The ok alone (or it was there): the claim is final, and applyRanked() applies it. */
  | 'ok'
  /** Applied already. */
  | 'already'
  /** Nothing to agree with: no claim of the opponent's, a dispute or a void, or not ranked. */
  | 'nocontest'
  /** Neither could be written. */
  | 'refused';

/** What disputeMatch() came to. */
export type DisputeAnswer =
  /** This client's dispute is in. */
  | 'disputed'
  /** It was in before this call. */
  | 'already'
  /** The claim is final, or a void or a ruling came first: a dispute can't be written any more. */
  | 'too-late'
  /** No claim gives it a deadline, and DISPUTE_MAX_TRIES attempts were refused. */
  | 'gave-up';

export interface RankedOptions {
  /** The writer (auth.uid). Defaults to the client's signed-in user. */
  readonly uid?: Uid;
  /** Server clock; defaults to net/serverTime's serverNow(). */
  readonly serverNow?: () => number;
  /** disputeWindowMs (and maxSeq): LIMITS unless given. */
  readonly limits?: Pick<Limits, 'disputeWindowMs'>;
  /** A connection hold while it works; defaults to net/firebase's retainOnline(). */
  readonly retain?: () => () => void;
  readonly logger?: Pick<Console, 'warn' | 'info'>;
  /** The waits between apply attempts (tests); APPLY_RETRY_MS unless given. */
  readonly retryMs?: readonly number[];
}

/** RankedOptions with their defaults. */
export interface RankedSettings {
  readonly uid: Uid;
  readonly now: () => number;
  readonly limits: Pick<Limits, 'disputeWindowMs'>;
  readonly retain: () => () => void;
  readonly log: Pick<Console, 'warn' | 'info'>;
  readonly retryMs: readonly number[];
}

/** Null while nobody is signed in. */
export function settingsOf(client: FirebaseClient, o: RankedOptions): RankedSettings | null {
  const uid = o.uid ?? client.auth?.currentUser?.uid;
  if (!isUid(uid)) return null;
  return {
    uid,
    now: o.serverNow ?? pageServerNow,
    limits: o.limits ?? LIMITS,
    retain: o.retain ?? retainOnline,
    log: o.logger ?? console,
    retryMs: o.retryMs ?? APPLY_RETRY_MS,
  };
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, Math.max(0, ms)));

// ── One slot per client and match ─────────────────────────────────────────────

interface Slot {
  /** The apply this page is working on (applyRanked()), or null. */
  run: Promise<ApplyAnswer> | null;
  /** The dispute this page is sending (disputeMatch()), or null. */
  dispute: Promise<DisputeAnswer> | null;
  /** Ranked writes of this page in flight: the result they write is not the server's yet. */
  writing: number;
  /** One of this page's ranked writes was refused: from then on an apply keeps the rk/pend locks (they may be gone). */
  refused: boolean;
  /** How the page's last apply of this match ended. */
  last: ApplyAnswer | null;
}

const slots = new WeakMap<FirebaseClient, Map<MatchId, Slot>>();
const watchers = new WeakMap<FirebaseClient, Set<(mid: MatchId) => void>>();

function slotOf(client: FirebaseClient, mid: MatchId): Slot {
  let all = slots.get(client);
  if (!all) slots.set(client, (all = new Map()));
  let slot = all.get(mid);
  if (!slot) all.set(mid, (slot = { run: null, dispute: null, writing: 0, refused: false, last: null }));
  return slot;
}

function changed(client: FirebaseClient, mid: MatchId): void {
  for (const listener of [...(watchers.get(client) ?? [])]) {
    try {
      listener(mid);
    } catch (e) {
      console.warn('[scape] a ranked listener threw:', errorText(e));
    }
  }
}

/** What this page is doing about one ranked match. */
export interface RankedActivity {
  /** An apply is being worked on (attempts and the waits between them). */
  readonly applying: boolean;
  /** A dispute is being sent. */
  readonly disputing: boolean;
  /** One of this page's ranked writes is in flight (an apply, an ok with it, a dispute or its record). */
  readonly writing: boolean;
  /** How this page's last apply of the match ended; null before one has. */
  readonly last: ApplyAnswer | null;
}

export function rankedActivity(client: FirebaseClient, mid: MatchId): RankedActivity {
  const slot = slots.get(client)?.get(mid);
  if (!slot) return { applying: false, disputing: false, writing: false, last: null };
  return { applying: slot.run !== null, disputing: slot.dispute !== null, writing: slot.writing > 0, last: slot.last };
}

/** Calls `listener` with the match whenever rankedActivity() of one of the client's matches changes. */
export function onRankedActivity(client: FirebaseClient, listener: (mid: MatchId) => void): () => void {
  let all = watchers.get(client);
  if (!all) watchers.set(client, (all = new Set()));
  const entry = (mid: MatchId) => listener(mid);
  all.add(entry);
  return () => void all.delete(entry);
}

/** Sends one update of a ranked write. False when the rules refused it; other errors throw. */
async function send(client: FirebaseClient, mid: MatchId, values: Record<string, unknown>): Promise<boolean> {
  const db = client.sdk.database;
  const slot = slotOf(client, mid);
  slot.writing += 1;
  changed(client, mid);
  try {
    await db.update(db.ref(client.db), values);
    return true;
  } catch (e) {
    if (!isPermissionDenied(e)) throw e;
    slot.refused = true;
    return false;
  } finally {
    slot.writing -= 1;
    changed(client, mid);
  }
}

// ── Reading ───────────────────────────────────────────────────────────────────

function readRating(v: unknown): RatingRow | null {
  if (!isObject(v)) return null;
  const numbers = ['r', 'g', 'w', 'l', 'st', 'bs', 'best', 'dd', 'dn', 'at'].every((k) => typeof v[k] === 'number');
  return numbers ? (v as unknown as RatingRow) : null;
}

function readPair(v: unknown): PairRow | null {
  return isObject(v) && typeof v.d === 'number' && typeof v.n === 'number' && typeof v.m === 'string' ? (v as unknown as PairRow) : null;
}

function readWallet(v: unknown): WalletRow | null {
  return isObject(v) && typeof v.sp === 'number' && typeof v.fw === 'number' && typeof v.m === 'string' ? (v as unknown as WalletRow) : null;
}

async function value(client: FirebaseClient, path: string): Promise<unknown> {
  const db = client.sdk.database;
  return (await db.get(db.ref(client.db, path))).val();
}

interface MatchRead {
  /** Null when the match is gone (its read is refused then too). */
  readonly meta: MatchMeta | null;
  readonly result: MatchResult | null;
}

async function readMatch(client: FirebaseClient, mid: MatchId): Promise<MatchRead> {
  try {
    const [meta, result] = await Promise.all([fromServer(client, mid, 'meta'), fromServer(client, mid, 'result')]);
    return { meta: metaOf(meta), result: isObject(result) ? (result as MatchResult) : null };
  } catch (e) {
    // Only a player (or an admin) may read a match, and nobody one that is gone.
    if (isPermissionDenied(e)) return { meta: null, result: null };
    throw e;
  }
}

/** What a rating change reads besides its match (§6.12); null for a row that is missing or isn't one. */
export interface ApplyRows {
  readonly ratings: Seats<RatingRow | null>;
  readonly names: Seats<string | null>;
  readonly pairs: Seats<PairRow | null>;
  readonly wallets: Seats<WalletRow | null>;
  readonly config: ApplyInputs['config'] | null;
  /** active/{writer}: null for none, and for an admin, who holds none. */
  readonly active: MatchId | null;
  /** The bans this writer can read: its own (an admin's: both). */
  readonly banned: Partial<Seats<boolean>>;
}

/**
 * Reads them, just before the write: for a player of the match, and for an admin whose ruling names
 * a winner. `read` gives the value at a path, or throws.
 */
export async function readApply(read: (path: string) => Promise<unknown>, meta: RankedMeta, me: Uid, now: number): Promise<ApplyRows> {
  const seat = seatOf(meta, me);
  const banOf = async (uid: Uid): Promise<boolean> => {
    try {
      const until = await read(`${rankedBanPath(uid)}/until`);
      return typeof until === 'number' && until > now;
    } catch {
      return false; // only the player itself and staff can read it
    }
  };
  const [ra, rb, na, nb, pa, pb, wa, wb, config, active, banA, banB] = await Promise.all([
    read(ratingPath(meta.a)),
    read(ratingPath(meta.b)),
    read(`${profilePath(meta.a)}/n`),
    read(`${profilePath(meta.b)}/n`),
    read(rkPairPath(meta.a, meta.b)),
    read(rkPairPath(meta.b, meta.a)),
    read(walletPath(meta.a)),
    read(walletPath(meta.b)),
    read(configPath()),
    seat ? read(activePath(me)) : Promise.resolve(null),
    seat !== 'b' ? banOf(meta.a) : Promise.resolve(false),
    seat !== 'a' ? banOf(meta.b) : Promise.resolve(false),
  ]);
  const banned: Partial<Seats<boolean>> = { ...(banA ? { a: true } : {}), ...(banB ? { b: true } : {}) };
  return {
    ratings: { a: readRating(ra), b: readRating(rb) },
    names: { a: typeof na === 'string' ? na : null, b: typeof nb === 'string' ? nb : null },
    pairs: { a: readPair(pa), b: readPair(pb) },
    wallets: { a: readWallet(wa), b: readWallet(wb) },
    config: applyConfigOf(readConfig(config)),
    active: isMatchId(active) ? active : null,
    banned,
  };
}

function seatOf(meta: Pick<MatchMeta, 'a' | 'b'>, uid: Uid): 'a' | 'b' | null {
  return uid === meta.a ? 'a' : uid === meta.b ? 'b' : null;
}

/** What a result means for an apply right now (pure). */
export function applyDecision(
  meta: MatchMeta | null,
  result: MatchResult | null,
  now: number,
  limits: Pick<Limits, 'disputeWindowMs'> = LIMITS,
): 'apply' | 'already' | 'not-final' | 'nocontest' {
  if (!isRankedMeta(meta)) return 'nocontest';
  if (result?.applied) return 'already';
  if (result?.ruling) return result.ruling.w !== '' ? 'apply' : 'nocontest';
  if (!result) return 'not-final';
  const outcome = matchOutcome(meta, result, now, limits);
  if (outcome.kind === 'nocontest') return 'nocontest';
  return outcome.kind === 'final' ? 'apply' : 'not-final';
}

/** A rating change without its match and its locks: what a ruling takes along (RulingInput). */
export type ApplyPart = NonNullable<RulingInput['apply']>;

/** What the rows come to on the UTC day `day`, or what is missing. */
export function applyPartOf(rows: ApplyRows, day: number): ApplyPart | string {
  const { ratings, names, pairs, wallets, config, banned } = rows;
  if (!ratings.a || !ratings.b) return 'a ratings row is missing';
  if (names.a === null || names.b === null) return 'a username is missing';
  if (!config) return '/config lacks elo, season or sp';
  return { ratings: { a: ratings.a, b: ratings.b }, names: { a: names.a, b: names.b }, pairs, wallets, config, day, banned };
}

/** Everything that applyUpdate() takes but clearPend, or what is missing. */
function inputsOf(mid: MatchId, by: Uid, match: MatchRead, rows: ApplyRows, day: number): Omit<ApplyInputs, 'clearPend'> | string {
  const part = applyPartOf(rows, day);
  return typeof part === 'string'
    ? part
    : { mid, by, meta: match.meta as RankedMeta, result: match.result ?? {}, active: rows.active, ...part };
}

// ── The apply ─────────────────────────────────────────────────────────────────

/**
 * Applies a final ranked result (§6.12): reads the match and everything the
 * apply needs, sends applyUpdate(), and answers. On a refusal it reads it all
 * again: `applied` there means the other player was faster; otherwise it sends
 * again without the rk/pend deletes, and when nothing it can read has changed,
 * every other time with the opponent marked as ranked-banned (a ban it can't
 * read keeps that player off the board). Up to five more times, 1, 2, 4, 8 and
 * 16 s apart; then 'retry-later'. Never throws. Calls for the same client and
 * match while one runs share it.
 */
export function applyRanked(client: FirebaseClient, mid: MatchId, options: RankedOptions = {}): Promise<ApplyAnswer> {
  const slot = slotOf(client, mid);
  if (slot.run) return slot.run;
  const o = settingsOf(client, options);
  if (!o) return Promise.resolve('retry-later');
  const run = applyAttempts(client, mid, o, slot)
    .catch((e: unknown): ApplyAnswer => {
      o.log.warn(`[scape] ranked apply of ${mid}:`, errorText(e));
      return 'retry-later';
    })
    .then((answer) => {
      slot.run = null;
      slot.last = answer;
      changed(client, mid);
      return answer;
    });
  slot.run = run;
  changed(client, mid);
  return run;
}

async function applyAttempts(client: FirebaseClient, mid: MatchId, o: RankedSettings, slot: Slot): Promise<ApplyAnswer> {
  const release = o.retain();
  try {
    let bannedOpponent = false;
    let previous: { key: string; clearPend: boolean } | null = null;
    for (let attempt = 0; attempt <= o.retryMs.length; attempt += 1) {
      if (attempt > 0) await sleep(o.retryMs[attempt - 1]);
      let match: MatchRead;
      let rows: ApplyRows;
      try {
        match = await readMatch(client, mid);
        const decision = applyDecision(match.meta, match.result, o.now(), o.limits);
        if (decision !== 'apply') return decision;
        rows = await readApply((path) => value(client, path), match.meta as RankedMeta, o.uid, o.now());
      } catch (e) {
        o.log.warn(`[scape] ranked apply of ${mid}: could not read:`, errorText(e));
        previous = null;
        continue;
      }
      const day = utcDay(o.now());
      const built = inputsOf(mid, o.uid, match, rows, day);
      if (typeof built === 'string') {
        o.log.warn(`[scape] ranked apply of ${mid}: ${built}`);
        previous = null;
        continue;
      }
      const key = JSON.stringify([day, match.result, rows]);
      // A player's first try deletes both rk/pend locks; a retry never does, nor does an
      // admin, who holds neither. When nothing that can be read changed since a refusal
      // without those deletes, the one thing left is a ban of the opponent's that this
      // client can't read.
      const seat = seatOf(match.meta!, o.uid);
      const clearPend = attempt === 0 && !slot.refused && seat !== null;
      if (previous && previous.key === key && !previous.clearPend) bannedOpponent = !bannedOpponent;
      previous = { key, clearPend };
      const theirs = seat === 'a' ? 'b' : seat === 'b' ? 'a' : null;
      const banned = { ...built.banned, ...(bannedOpponent && theirs ? { [theirs]: true } : {}) };
      const db = client.sdk.database;
      if (await send(client, mid, applyUpdate({ ...built, clearPend, banned }, db.serverTimestamp()))) return 'applied';
    }
    return 'retry-later';
  } finally {
    release();
  }
}

/**
 * The claimer's opponent agrees with a claim it has checked (§6.12 step 2): its
 * ok and the whole apply in one update, for the rules read FINAL after the
 * write. If that is refused, the ok alone; the apply then follows through
 * applyRanked() (which keeps the rk/pend locks from then on). Never throws.
 */
export async function confirmRanked(client: FirebaseClient, mid: MatchId, options: RankedOptions = {}): Promise<ConfirmAnswer> {
  const o = settingsOf(client, options);
  if (!o) return 'refused';
  const slot = slotOf(client, mid);
  const release = o.retain();
  try {
    const match = await readMatch(client, mid);
    const { meta, result } = match;
    if (!isRankedMeta(meta)) return 'nocontest';
    if (result?.applied) return 'already';
    const claim = result?.claim;
    if (!claim || claim.by === o.uid || otherPlayer(meta, claim.by) !== o.uid) return 'nocontest';
    if (result.void || isDisputed(result)) return 'nocontest';
    if (result.ok?.[o.uid] !== undefined) return 'ok';
    const db = client.sdk.database;
    if (!slot.run) {
      const rows = await readApply((path) => value(client, path), meta, o.uid, o.now());
      const built = inputsOf(mid, o.uid, match, rows, utcDay(o.now()));
      if (typeof built !== 'string') {
        const values = okAndApplyUpdate({ ...built, clearPend: !slot.refused }, db.serverTimestamp());
        if (await send(client, mid, values)) return 'applied';
      } else {
        o.log.warn(`[scape] ranked ok of ${mid}: ${built}; the ok goes alone`);
      }
    }
    return (await send(client, mid, { [okPath(mid, o.uid)]: db.serverTimestamp() })) ? 'ok' : 'refused';
  } catch (e) {
    o.log.warn(`[scape] ranked ok of ${mid}:`, errorText(e));
    return 'refused';
  } finally {
    release();
  }
}

/**
 * Deletes rk/pend/{me} when it names `mid` (§6.12): the rules let it go once
 * the match is applied, void or disputed, or gone. True when no lock names
 * `mid` any more. Never throws.
 */
export async function clearPending(client: FirebaseClient, mid: MatchId, options: Pick<RankedOptions, 'uid' | 'logger'> = {}): Promise<boolean> {
  const uid = options.uid ?? client.auth?.currentUser?.uid;
  if (!isUid(uid)) return false;
  const db = client.sdk.database;
  try {
    const held: unknown = await value(client, rkPendPath(uid));
    if (held !== mid) return true;
    await db.remove(db.ref(client.db, rkPendPath(uid)));
    return true;
  } catch (e) {
    if (!isPermissionDenied(e)) (options.logger ?? console).warn(`[scape] clearing the ranked lock of ${mid}:`, errorText(e));
    return false;
  }
}

// ── Disputes ──────────────────────────────────────────────────────────────────

export interface DisputeInput {
  readonly mid: MatchId;
  readonly meta: MatchMeta;
  /** Within the rule's range (disputeSeq()). */
  readonly seq: number;
  readonly why: DisputeWhy;
  /** What this client found, and its digests after seq - 1 and after seq: the record's diagnostics. */
  readonly detail?: string;
  readonly hp?: string;
  readonly hx?: string;
}

/**
 * Disputes a match (§4.9, §6.6). Ranked: rankedDisputeUpdate(), its record and,
 * for the match's first dispute, both counters and the pair marker, in one
 * update. It reads the result and active/{me} (for at most ACTIVE_READ_MS)
 * before each attempt: a dispute that came first makes this one `first: false`,
 * a lock it can't read is left alone. Sent again until it is in or the claim is
 * final (never lost to a lock, a missing row or a slow read). Casual: the
 * dispute alone, free; then its record and rate stamp, best effort, only when
 * an account is involved. Either way the diagnostics follow, best effort.
 * Never throws; calls for the same match while one runs share it.
 */
export function disputeMatch(client: FirebaseClient, input: DisputeInput, options: RankedOptions = {}): Promise<DisputeAnswer> {
  const slot = slotOf(client, input.mid);
  if (slot.dispute) return slot.dispute;
  const o = settingsOf(client, options);
  if (!o) return Promise.resolve('gave-up');
  const run = (isRankedMeta(input.meta) ? rankedDispute(client, input, o) : casualDispute(client, input, o))
    .catch((e: unknown): DisputeAnswer => {
      o.log.warn(`[scape] dispute of ${input.mid}:`, errorText(e));
      return 'gave-up';
    })
    .then((answer) => {
      slot.dispute = null;
      changed(client, input.mid);
      return answer;
    });
  slot.dispute = run;
  changed(client, input.mid);
  return run;
}

/** active/{me}, or undefined when it did not come within ACTIVE_READ_MS. */
async function activeWithin(client: FirebaseClient, me: Uid): Promise<MatchId | null | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), ACTIVE_READ_MS);
  });
  try {
    const v = await Promise.race([value(client, activePath(me)), late]);
    return v === undefined ? undefined : isMatchId(v) ? v : null;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function rankedDispute(client: FirebaseClient, input: DisputeInput, o: RankedSettings): Promise<DisputeAnswer> {
  const { mid, meta } = input;
  const release = o.retain();
  try {
    let sent = false;
    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0) await sleep(DISPUTE_RETRY_MS[Math.min(attempt - 1, DISPUTE_RETRY_MS.length - 1)]);
      let result: MatchResult | null;
      try {
        result = (await readMatch(client, mid)).result;
      } catch (e) {
        o.log.warn(`[scape] dispute of ${mid}: could not read:`, errorText(e));
        if (attempt + 1 >= DISPUTE_MAX_TRIES) return 'gave-up';
        continue;
      }
      if (result?.dispute?.[o.uid]) {
        if (sent) void diagnostics(client, input, o);
        return sent ? 'disputed' : 'already';
      }
      const now = o.now();
      if (result?.void || result?.ruling || matchOutcome(meta, result, now, o.limits).kind === 'final') return 'too-late';
      // The claim's window is the deadline, with ten seconds for a clock that runs ahead of the
      // server's; without a claim there is none.
      const claim = result?.claim;
      if (claim && now > finalAt(claim, o.limits) + 10_000) return 'too-late';
      if (!claim && attempt >= DISPUTE_MAX_TRIES) return 'gave-up';
      const first = !isDisputed(result);
      const active = await activeWithin(client, o.uid);
      const db = client.sdk.database;
      const values = rankedDisputeUpdate({
        mid, meta, by: o.uid, seq: input.seq, why: input.why, first,
        // The first try deletes both rk/pend locks (they still name this match); a retry
        // leaves them to each player's own client.
        clearPend: attempt === 0,
        active: active ?? null,
      }, db.serverTimestamp());
      try {
        sent = true;
        if (await send(client, mid, values)) {
          void diagnostics(client, input, o);
          return 'disputed';
        }
      } catch (e) {
        o.log.warn(`[scape] dispute of ${mid}:`, errorText(e));
      }
    }
  } finally {
    release();
  }
}

async function casualDispute(client: FirebaseClient, input: DisputeInput, o: RankedSettings): Promise<DisputeAnswer> {
  const { mid } = input;
  const db = client.sdk.database;
  const dispute = { seq: input.seq, why: input.why, at: db.serverTimestamp() };
  if (!(await send(client, mid, { [disputePath(mid, o.uid)]: dispute }))) {
    const result = (await readMatch(client, mid).catch(() => ({ result: null }))).result;
    return result?.dispute?.[o.uid] ? 'already' : 'too-late';
  }
  await casualRecord(client, input, o);
  return 'disputed';
}

/** The record of a casual dispute and its rate stamp (§4.13), best effort: only when an account is involved. */
async function casualRecord(client: FirebaseClient, input: DisputeInput, o: RankedSettings): Promise<void> {
  const { mid, meta } = input;
  try {
    const opponent = otherPlayer(meta, o.uid);
    const account = client.auth?.currentUser?.isAnonymous === false;
    if (!account && (opponent === '' || typeof (await value(client, `${profilePath(opponent)}/n`)) !== 'string')) return;
    const [rate, raw] = await Promise.all([value(client, ratePath(o.uid, 'disp')), value(client, configPath())]);
    const limits = limitsOf(readConfig(raw), 'dispMs', 'dispDay');
    if (!limits) return;
    const row = isObject(rate) && typeof rate.at === 'number' && typeof rate.d === 'number' && typeof rate.n === 'number'
      ? { at: rate.at, d: rate.d, n: rate.n }
      : null;
    // The server has stamped that row, so its day has come, whatever this clock says.
    const today = Math.max(utcDay(o.now()), row?.d ?? 0);
    if (row && row.d === today && row.n >= limits.dispDay) return;
    const wait = row ? row.at + limits.dispMs + DEADLINE_MARGIN_MS - o.now() : 0;
    if (wait > RECORD_WAIT_MS) return;
    if (wait > 0) await sleep(wait);
    const db = client.sdk.database;
    const values = disputeRecordUpdate({ mid, by: o.uid, seq: input.seq, why: input.why, day: utcDay(o.now()), rate: row }, db.serverTimestamp());
    if (await send(client, mid, values)) await diagnostics(client, input, o);
  } catch (e) {
    o.log.warn(`[scape] the record of a casual dispute of ${mid}:`, errorText(e));
  }
}

/** mod/disputes/{mid}_{me}/x: what this client saw, for the admins' replay. Best effort, after the record. */
async function diagnostics(client: FirebaseClient, input: DisputeInput, o: RankedSettings): Promise<void> {
  const x: DisputeDiagnostics = { v: PROTOCOL_VERSION };
  if (input.hp && DIGEST_RE.test(input.hp)) x.hp = input.hp;
  if (input.hx && DIGEST_RE.test(input.hx)) x.hx = input.hx;
  if (input.detail) x.d = input.detail.slice(0, DISPUTE_DETAIL_MAX_LEN);
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  if (ua) x.ua = ua.slice(0, DISPUTE_UA_MAX_LEN);
  try {
    const db = client.sdk.database;
    await db.set(db.ref(client.db, disputeDiagnosticsPath(input.mid, o.uid)), x);
  } catch (e) {
    if (!isPermissionDenied(e)) o.log.info(`[scape] dispute diagnostics of ${input.mid}:`, errorText(e));
  }
}
