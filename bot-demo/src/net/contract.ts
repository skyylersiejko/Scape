// Phase 0 online-play contract, protocol version 1: Realtime Database paths,
// value shapes, limits and a few pure helpers shared by the game, the net
// layer, the rules generator and the tests.
//
// The prose spec is docs/multiplayer/CONTRACT.md. A test keeps its constants
// table equal to LIMITS, TEST_LIMITS and the schema constants below.
// Owner during Phase 0: `contract`. Add exports; never rename them.
//
// This file has no runtime imports (the one import is type-only), so plain
// Node 24 can import it directly through type stripping, e.g. from
// tools/rules/. Keep it that way: no enums, namespaces, parameter properties,
// value imports or import.meta.env here.
import type { ActionType, AncientId, Uid } from '../game/actions/types';
import type { GameConfig } from '../types';

// ---------------------------------------------------------------------------
// Versions

/**
 * Wire-protocol version. Queue entries and match meta carry it as `v`, and the
 * rules accept only this value. Bump it on any incompatible change to paths,
 * shapes, action encoding, rules, or anything that changes how a log replays
 * (engine rules, RNG consumption order, id scheme, digest).
 */
export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------------------
// Limits. Phase 0 hard-codes these (no /config reads). The names are D2 §2.3's
// /config/limits names, so P1 can move them to /config/limits/<name> as is.

export interface Limits {
  /** Turn and priority deadline shown to players (engine timers use it). */
  readonly turnShownMs: number;
  /** Network grace before the waiting player may claim a timeout. */
  readonly turnGraceMs: number;
  /** Rule-enforced claim window: turnShownMs + turnGraceMs after head.at. */
  readonly turnMs: number;
  /** Deadline of the replenish and draw steps (pending kind 'early'). */
  readonly earlyMs: number;
  /** Consecutive timeouts that lose the match ('afk'). */
  readonly afkLimit: number;
  /** Offline time (match presence) after which the opponent may claim 'abandon'. */
  readonly abandonMs: number;
  /** After meta.at: a player whose opponent never committed may void ('noshow'). */
  readonly noShowMs: number;
  /** After the later commit: a revealed player may claim 'noreveal'. */
  readonly revealMs: number;
  /** After the later reveal: Ancient pick window; then 'noancient' (no contest). */
  readonly ancientMs: number;
  /** Claim confirmation window while the opponent is online. */
  readonly confirmMs: number;
  /** A queue entry this old whose owner is offline may be deleted by anyone. */
  readonly queueStaleMs: number;
  /**
   * A queue entry this old may be deleted by anyone, whatever its owner's presence says
   * (presence rows need no connection, so an owner may only claim to be online).
   */
  readonly queueMaxAgeMs: number;
  /** A match this old with no claim may be voided ('stale'). */
  readonly staleMatchMs: number;
  /** Highest action seq; a match at maxSeq may be voided ('maxseq'). */
  readonly maxSeq: number;
  /** Longest canonical action JSON (actions/{key}/a). */
  readonly actionMaxLen: number;
}

/** Production values (Phase 0 rules hard-code these). */
export const LIMITS: Limits = Object.freeze({
  turnShownMs: 30_000,
  turnGraceMs: 15_000,
  turnMs: 45_000,
  earlyMs: 10_000,
  afkLimit: 3,
  abandonMs: 90_000,
  noShowMs: 60_000,
  revealMs: 30_000,
  ancientMs: 60_000,
  confirmMs: 60_000,
  queueStaleMs: 120_000,
  queueMaxAgeMs: 600_000,
  staleMatchMs: 86_400_000,
  maxSeq: 3_000,
  actionMaxLen: 512,
});

/**
 * Short values for emulator tests (rules, two-client and E2E). The emulator's
 * `now` is real time, so tests really wait; generate the test rules from
 * these and inject the same object into the client.
 */
export const TEST_LIMITS: Limits = Object.freeze({
  turnShownMs: 2_000,
  turnGraceMs: 1_000,
  turnMs: 3_000,
  earlyMs: 1_000,
  afkLimit: 3,
  abandonMs: 3_000,
  noShowMs: 2_000,
  revealMs: 2_000,
  ancientMs: 2_000,
  confirmMs: 2_000,
  queueStaleMs: 3_000,
  queueMaxAgeMs: 10_000,
  staleMatchMs: 10_000,
  maxSeq: 60,
  actionMaxLen: 512,
});

// ---------------------------------------------------------------------------
// Action schema bounds (fixed by PROTOCOL_VERSION, never in /config).

/** Most ids in any id list of an action (cardIds, pairs, sacrificeIds). */
export const ACTION_MAX_IDS = 52;
/** Largest `wp` an evolve action may carry (the engine checks the real bound). */
export const EVOLVE_MAX_WP = 99;
/** Longest `why` text in a dispute. */
export const DISPUTE_WHY_MAX_LEN = 64;

// ---------------------------------------------------------------------------
// Query caps: the largest limitToFirst(n) the rules allow on the two list reads.

/** The lobby's online query on presence: orderByChild('on').equalTo(true).limitToFirst(n). */
export const LOBBY_QUERY_MAX = 200;
/** The matchmaking query on mm/q: orderByChild('at').limitToFirst(n). */
export const QUEUE_QUERY_MAX = 100;

// ---------------------------------------------------------------------------
// Identifier and value formats. The rules use the same formats.

/** Firebase Auth uids: 1-128 ASCII letters or digits (test uids such as 'p1' fit). */
export const UID_RE = /^[A-Za-z0-9]{1,128}$/;
/** Match ids are RTDB push ids, push(ref(db, 'matches')).key: 20 chars. */
export const MATCH_ID_RE = /^[-0-9A-Za-z_]{20}$/;
/** Card instance ids made by the deterministic engine: c<n>. */
export const CARD_ID_RE = /^c[0-9]{1,6}$/;
/**
 * Ids made by today's makeId (engine.ts): ci_<uuid> or, without
 * crypto.randomUUID (plain-http LAN pages), ci_<ms>_<base36>. Accepted in
 * actions so local games keep working; online games never produce them.
 */
export const LEGACY_CARD_ID_RE =
  /^ci_(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9]{1,16}_[0-9a-z]{0,32})$/;
/** 32 bytes as lowercase hex: commit hashes and reveal secrets. */
export const HEX64_RE = /^[0-9a-f]{64}$/;
/** State digests (head.h and actions/{key}/h): 1-16 lowercase letters or digits. */
export const DIGEST_RE = /^[0-9a-z]{1,16}$/;
/**
 * Action-log keys: 's' + the seq as 6 zero-padded digits (s000001). Integer
 * keys would come back from val(), REST and range reads as arrays with holes;
 * fixed-width string keys never do, and they sort in seq order.
 */
export const ACTION_KEY_RE = /^s[0-9]{6}$/;
/** The largest seq an action key can hold. */
export const ACTION_KEY_MAX_SEQ = 999_999;
/** Phase 0 display names: every player is an anonymous guest. */
export const GUEST_NAME_RE = /^Guest-[0-9]{1,6}$/;

export function isUid(v: unknown): v is Uid {
  return typeof v === 'string' && UID_RE.test(v);
}
export function isMatchId(v: unknown): v is MatchId {
  return typeof v === 'string' && MATCH_ID_RE.test(v);
}
export function isHex64(v: unknown): v is string {
  return typeof v === 'string' && HEX64_RE.test(v);
}
export function isDigest(v: unknown): v is string {
  return typeof v === 'string' && DIGEST_RE.test(v);
}
export function isGuestName(v: unknown): v is string {
  return typeof v === 'string' && GUEST_NAME_RE.test(v);
}

// ---------------------------------------------------------------------------
// Vocabularies. A test checks these against the game's own lists.

/** The five Ancients (a copy of constants.ts ANCIENTS for code that can't load it). */
export const ANCIENT_IDS = [
  'nest_of_swarm',
  'misty_isle',
  'smoldering_volcano',
  'cavern_of_the_see',
  'field_of_imagination',
] as const satisfies readonly AncientId[];

/** The 27 action types of actions/types.ts, in its order. */
export const ACTION_TYPES = [
  'selectAncient',
  'reselectAncient',
  'advancePhase',
  'endTurn',
  'passPriority',
  'playCard',
  'declareAttackers',
  'declareBlockers',
  'finishBlocks',
  'chooseDamageMode',
  'useAncient',
  'sacrificeAncient',
  'sacrificeLandscape',
  'ritualAdd',
  'ritualRemove',
  'resolveRitualTarget',
  'cancelRitualTarget',
  'cultivate',
  'study',
  'evolve',
  'nourish',
  'lastBreath',
  'sacAncientAndLandscapes',
  'discard',
  'concede',
  'claimTimeout',
  'claimAbandon',
] as const satisfies readonly ActionType[];
type UnlistedAction = Exclude<ActionType, (typeof ACTION_TYPES)[number]>;
/** Compile-time check that ACTION_TYPES lists every ActionType. */
export const ACTION_TYPES_COMPLETE: [UnlistedAction] extends [never] ? true : never = true;

export type MatchId = string;
export type MatchMode = 'casual';
export const MATCH_MODES = ['casual'] as const satisfies readonly MatchMode[];

/** Optional lobby status in presence/{uid}/st. */
export type PresenceStatus = 'lobby' | 'queue' | 'match' | 'willow';
export const PRESENCE_STATUSES = ['lobby', 'queue', 'match', 'willow'] as const satisfies readonly PresenceStatus[];

/** Why a claim names a winner. Log-based: game, concede, afk, abandon. Setup: noreveal. */
export type ClaimWhy = 'game' | 'concede' | 'afk' | 'abandon' | 'noreveal';
export const CLAIM_WHYS = ['game', 'concede', 'afk', 'abandon', 'noreveal'] as const satisfies readonly ClaimWhy[];
/** Claims that are final as soon as they are written (rule-checked forfeits). */
export const FORFEIT_WHYS = ['abandon', 'noreveal'] as const satisfies readonly ClaimWhy[];

/**
 * GameState.endReason (and the gameOver event's why) as the reducer sets them:
 * engine wins (life, landscapes, imagination, finalBlow; 'win' if none
 * matched), concede, afk, abandon, and the pregame abort noancient (with
 * aborted set and no winner).
 */
export const END_REASONS = [
  'life',
  'landscapes',
  'imagination',
  'finalBlow',
  'concede',
  'afk',
  'abandon',
  'noancient',
  'win',
] as const;
export type EndReason = (typeof END_REASONS)[number];

/**
 * The claim reason for a finished state's endReason: concede, afk and abandon
 * map to themselves, the pregame abort (noancient) to null (no claim: no
 * contest), every other win to 'game'.
 */
export function claimWhyFor(endReason: string | undefined): 'game' | 'concede' | 'afk' | 'abandon' | null {
  if (endReason === 'concede' || endReason === 'afk' || endReason === 'abandon') return endReason;
  if (endReason === 'noancient') return null;
  return 'game';
}

/** Why a match ended with no contest through result/void. */
export type VoidWhy = 'noshow' | 'noancient' | 'stale' | 'maxseq';
export const VOID_WHYS = ['noshow', 'noancient', 'stale', 'maxseq'] as const satisfies readonly VoidWhy[];

/** What a peer found wrong when it disputes (result/dispute/{uid}/why). */
export type DisputeWhy = 'parse' | 'illegal' | 'digest' | 'toAct' | 'claim' | 'reveal' | 'start';
export const DISPUTE_WHYS = [
  'parse',
  'illegal',
  'digest',
  'toAct',
  'claim',
  'reveal',
  'start',
] as const satisfies readonly DisputeWhy[];

// ---------------------------------------------------------------------------
// Value shapes, as read back from the database. Every `at` is written with
// serverTimestamp() and must equal the server's `now` (rules check it).

/** presence/{uid}: lobby presence. onDisconnect().update({on:false, at}) keeps n and st. */
export interface PresenceValue {
  on: boolean;
  at: number;
  n: string;
  st?: PresenceStatus;
}

/** mm/q/{uid}/claim: written once, by the player who creates the match. */
export interface QueueClaim {
  by: Uid;
  m: MatchId;
}

/** mm/q/{uid}: the casual quick-match queue entry. */
export interface QueueEntry {
  at: number;
  v: number;
  claim?: QueueClaim;
}

/** active/{uid}: the player's current match id. */
export type ActiveValue = MatchId;

/** matches/{mid}/meta: written once, by `a` (the player who created the match). */
export interface MatchMeta {
  a: Uid;
  b: Uid;
  mode: MatchMode;
  v: number;
  at: number;
}

/** matches/{mid}/setup/c/{uid}: h = sha256 hex of the 32 secret bytes. */
export interface SetupCommit {
  h: string;
  at: number;
}
/** matches/{mid}/setup/r/{uid}: s = the 32 secret bytes as 64 lowercase hex. */
export interface SetupReveal {
  s: string;
  at: number;
}
/** matches/{mid}/setup/anc/{uid}: d = the picked Ancient's defId. */
export interface SetupPick {
  d: AncientId;
  at: number;
}
export interface MatchSetup {
  c?: Record<Uid, SetupCommit>;
  r?: Record<Uid, SetupReveal>;
  anc?: Record<Uid, SetupPick>;
}

/**
 * matches/{mid}/head. seq 0 is the start marker (written once both Ancients are
 * picked); seq n >= 1 points at actions/{actionKey(n)}. toAct is the only player who may
 * act next, or '' once the game is over (then result/claim exists).
 */
export interface MatchHead {
  seq: number;
  by: Uid;
  at: number;
  toAct: Uid | '';
  h: string;
}

/**
 * matches/{mid}/actions/{actionKey(n)}: write-once, in the same update as head
 * seq n. One update resolves every serverTimestamp() to the same now, so
 * at === head.at for the newest action.
 */
export interface ActionEntry {
  n: number;
  by: Uid;
  t: ActionType;
  a: string;
  at: number;
  h: string;
}

/** matches/{mid}/presence/{uid}: match presence. onDisconnect().set({on:false, at}). */
export interface MatchPresenceValue {
  on: boolean;
  at: number;
}

/** matches/{mid}/result/claim. seq and h are present for log-based claims only. */
export interface ResultClaim {
  w: Uid;
  why: ClaimWhy;
  by: Uid;
  at: number;
  seq?: number;
  h?: string;
}
export interface ResultDispute {
  seq: number;
  why: DisputeWhy;
  at: number;
}
export interface ResultVoid {
  why: VoidWhy;
  by: Uid;
  at: number;
}
/** matches/{mid}/result. ok/{uid} holds the confirmation time. */
export interface MatchResult {
  claim?: ResultClaim;
  ok?: Record<Uid, number>;
  dispute?: Record<Uid, ResultDispute>;
  void?: ResultVoid;
}

/** matches/{mid} as a whole. `actions` is keyed by actionKey(n); see actionEntries(). */
export interface MatchNode {
  meta: MatchMeta;
  setup?: MatchSetup;
  head?: MatchHead;
  actions?: Record<string, ActionEntry>;
  presence?: Record<Uid, MatchPresenceValue>;
  result?: MatchResult;
}

// ---------------------------------------------------------------------------
// Client storage (localStorage). The handshake and rejoin code share these.

/** + mid: this player's commit secret (64 hex), written before the commit. */
export const SECRET_STORAGE_PREFIX = 'scape.mp.secret.';
/** + mid: the debug log saved when a match ends as no contest. */
export const DEBUG_STORAGE_PREFIX = 'scape.mp.debug.';
/** Debug logs kept; older ones are deleted. */
export const DEBUG_LOGS_KEPT = 5;

/** The write-side stand-in for firebase's serverTimestamp() return value. */
export type ServerStamp = object;
/** A value shape as written: `at` holds serverTimestamp(). */
export type Stamped<T> = { [K in keyof T]: K extends 'at' ? ServerStamp : T[K] };

// ---------------------------------------------------------------------------
// Paths. Every builder returns a path from the database root and throws on a
// malformed uid, match id or seq, so bad data can never address another node.

export const PRESENCE_ROOT = 'presence';
export const QUEUE_ROOT = 'mm/q';
export const ACTIVE_ROOT = 'active';
export const MATCHES_ROOT = 'matches';

function uidSeg(uid: Uid): string {
  if (!isUid(uid)) throw new Error(`contract: bad uid ${JSON.stringify(String(uid).slice(0, 40))}`);
  return uid;
}
function midSeg(mid: MatchId): string {
  if (!isMatchId(mid)) throw new Error(`contract: bad match id ${JSON.stringify(String(mid).slice(0, 40))}`);
  return mid;
}
/**
 * The action-log key for seq n (1 <= n <= ACTION_KEY_MAX_SEQ): 's' + 6
 * zero-padded digits, e.g. actionKey(7) === 's000007'. Use it everywhere a
 * log key is built (paths, catch-up queries such as startAt(actionKey(n))).
 */
export function actionKey(n: number): string {
  if (!Number.isSafeInteger(n) || n < 1 || n > ACTION_KEY_MAX_SEQ) {
    throw new Error(`contract: bad action seq ${String(n)}`);
  }
  return `s${String(n).padStart(6, '0')}`;
}

/** The seq of an action-log key, or null if the key is not one. */
export function parseActionKey(key: unknown): number | null {
  if (typeof key !== 'string' || !ACTION_KEY_RE.test(key)) return null;
  const n = Number(key.slice(1));
  return n >= 1 ? n : null;
}

export function presencePath(uid: Uid): string {
  return `${PRESENCE_ROOT}/${uidSeg(uid)}`;
}
export function queueEntryPath(uid: Uid): string {
  return `${QUEUE_ROOT}/${uidSeg(uid)}`;
}
export function queueClaimPath(uid: Uid): string {
  return `${queueEntryPath(uid)}/claim`;
}
export function activePath(uid: Uid): string {
  return `${ACTIVE_ROOT}/${uidSeg(uid)}`;
}
export function matchPath(mid: MatchId): string {
  return `${MATCHES_ROOT}/${midSeg(mid)}`;
}
export function metaPath(mid: MatchId): string {
  return `${matchPath(mid)}/meta`;
}
export function setupPath(mid: MatchId): string {
  return `${matchPath(mid)}/setup`;
}
export function commitPath(mid: MatchId, uid: Uid): string {
  return `${setupPath(mid)}/c/${uidSeg(uid)}`;
}
export function revealPath(mid: MatchId, uid: Uid): string {
  return `${setupPath(mid)}/r/${uidSeg(uid)}`;
}
export function pickPath(mid: MatchId, uid: Uid): string {
  return `${setupPath(mid)}/anc/${uidSeg(uid)}`;
}
export function headPath(mid: MatchId): string {
  return `${matchPath(mid)}/head`;
}
export function actionsPath(mid: MatchId): string {
  return `${matchPath(mid)}/actions`;
}
/** actions/{actionKey(n)}, n >= 1 (seq 0 is the start marker and has no action). */
export function actionPath(mid: MatchId, n: number): string {
  return `${actionsPath(mid)}/${actionKey(n)}`;
}
export function matchPresencePath(mid: MatchId, uid: Uid): string {
  return `${matchPath(mid)}/presence/${uidSeg(uid)}`;
}
export function resultPath(mid: MatchId): string {
  return `${matchPath(mid)}/result`;
}
export function claimPath(mid: MatchId): string {
  return `${resultPath(mid)}/claim`;
}
export function okPath(mid: MatchId, uid: Uid): string {
  return `${resultPath(mid)}/ok/${uidSeg(uid)}`;
}
export function disputePath(mid: MatchId, uid: Uid): string {
  return `${resultPath(mid)}/dispute/${uidSeg(uid)}`;
}
export function voidPath(mid: MatchId): string {
  return `${resultPath(mid)}/void`;
}

// ---------------------------------------------------------------------------
// Multi-path updates. Pass the result to update(ref(db), ...) as ONE update;
// `ts` is firebase's serverTimestamp(). Merge two of them with object spread.

/** Pairing: `a` (the caller, queued) creates match `mid` with queued player `b`. */
export function pairUpdate(mid: MatchId, a: Uid, b: Uid, ts: ServerStamp): Record<string, unknown> {
  if (a === b) throw new Error('contract: a player cannot be paired with themselves');
  const meta: Stamped<MatchMeta> = { a, b, mode: 'casual', v: PROTOCOL_VERSION, at: ts };
  const claim: QueueClaim = { by: a, m: mid };
  return {
    [metaPath(mid)]: meta,
    [queueClaimPath(a)]: claim,
    [queueClaimPath(b)]: { ...claim },
    [activePath(a)]: mid,
    [activePath(b)]: mid,
  };
}

/** An Ancient pick. The second pick usually carries startUpdate() in the same update. */
export function pickUpdate(mid: MatchId, uid: Uid, d: AncientId, ts: ServerStamp): Record<string, unknown> {
  const pick: Stamped<SetupPick> = { d, at: ts };
  return { [pickPath(mid, uid)]: pick };
}

/** The start marker: head seq 0, written once both picks exist. */
export function startUpdate(mid: MatchId, by: Uid, toAct: Uid, h: string, ts: ServerStamp): Record<string, unknown> {
  if (toAct === '') throw new Error('contract: the start marker needs a player to act');
  const head: Stamped<MatchHead> = { seq: 0, by, at: ts, toAct, h };
  return { [headPath(mid)]: head };
}

/** A move: write-once actions/{seq} plus head seq, and the claim when the move ends the game. */
export interface MoveWrite {
  mid: MatchId;
  /** The new head seq (previous head seq + 1). */
  seq: number;
  by: Uid;
  t: ActionType;
  /** encodeAction(action): canonical JSON, at most LIMITS.actionMaxLen chars. */
  a: string;
  /** Digest of the state after the action. */
  h: string;
  /** Next actor, or '' when the action ended the game (then claim is required). */
  toAct: Uid | '';
  claim?: { w: Uid; why: 'game' | 'concede' | 'afk' | 'abandon' };
}

export function moveUpdate(m: MoveWrite, ts: ServerStamp): Record<string, unknown> {
  if ((m.toAct === '') !== (m.claim !== undefined)) {
    throw new Error('contract: a move ends the game (toAct "") exactly when it carries a claim');
  }
  const entry: Stamped<ActionEntry> = { n: m.seq, by: m.by, t: m.t, a: m.a, at: ts, h: m.h };
  const head: Stamped<MatchHead> = { seq: m.seq, by: m.by, at: ts, toAct: m.toAct, h: m.h };
  const out: Record<string, unknown> = {
    [actionPath(m.mid, m.seq)]: entry,
    [headPath(m.mid)]: head,
  };
  if (m.claim) {
    const claim: Stamped<ResultClaim> = {
      w: m.claim.w,
      why: m.claim.why,
      by: m.by,
      at: ts,
      seq: m.seq,
      h: m.h,
    };
    out[claimPath(m.mid)] = claim;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pure helpers.

/** The other participant, or '' when uid is not a participant. */
export function otherPlayer(meta: Pick<MatchMeta, 'a' | 'b'>, uid: Uid): Uid | '' {
  if (uid === meta.a) return meta.b;
  if (uid === meta.b) return meta.a;
  return '';
}

/**
 * The online GameState.cfg. Both peers must build the genesis with exactly
 * this value, because it is part of the state and of its digest. With LIMITS
 * it equals reduce-a's defaultGameConfig(true) (game/pending.ts); with
 * TEST_LIMITS every timer shrinks with the rules' windows.
 */
export function onlineGameConfig(limits: Limits = LIMITS): GameConfig {
  return {
    afkLimit: limits.afkLimit,
    strictWasp: true,
    timers: {
      priority: limits.turnShownMs,
      blocks: limits.turnShownMs,
      early: limits.earlyMs,
      pregame: limits.ancientMs,
    },
    abandonMs: limits.abandonMs,
  };
}

/**
 * Turns matches/{mid}/actions (or a range of it) read with val() into
 * [n, entry] pairs sorted by n, keeping only action keys (s000001 …). Entries
 * are not validated here; replay checks each one, including that the seqs
 * have no gaps.
 */
export function actionEntries(raw: unknown): Array<[number, unknown]> {
  const out: Array<[number, unknown]> = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of Object.keys(raw)) {
    const n = parseActionKey(key);
    if (n === null) continue;
    const value = (raw as Record<string, unknown>)[key];
    if (value === null || value === undefined) continue;
    out.push([n, value]);
  }
  return out.sort((x, y) => x[0] - y[0]);
}

/** What a match's result node means right now (mirrors the FINAL rule). */
export type Outcome =
  | { kind: 'open' }
  | { kind: 'claimed'; w: Uid; why: ClaimWhy }
  | { kind: 'final'; w: Uid; why: ClaimWhy }
  | { kind: 'nocontest'; why: VoidWhy | 'dispute' };

/**
 * Decides the outcome from the result node. A claim is final when no dispute
 * exists and one of: it is a forfeit (abandon, noreveal); the opponent of the
 * claimer wrote ok; that opponent's match presence has been off for abandonMs;
 * or that opponent has been online for confirmMs since the claim.
 */
export function matchOutcome(
  meta: Pick<MatchMeta, 'a' | 'b'>,
  result: MatchResult | null | undefined,
  presence: Record<Uid, MatchPresenceValue> | null | undefined,
  now: number,
  limits: Pick<Limits, 'abandonMs' | 'confirmMs'> = LIMITS,
): Outcome {
  if (!result) return { kind: 'open' };
  if (result.dispute && Object.keys(result.dispute).length > 0) return { kind: 'nocontest', why: 'dispute' };
  if (result.void) return { kind: 'nocontest', why: result.void.why };
  const claim = result.claim;
  if (!claim) return { kind: 'open' };
  const decided = { w: claim.w, why: claim.why };
  if ((FORFEIT_WHYS as readonly ClaimWhy[]).includes(claim.why)) return { kind: 'final', ...decided };
  const other = otherPlayer(meta, claim.by);
  if (other === '') return { kind: 'claimed', ...decided };
  if (result.ok && result.ok[other] !== undefined) return { kind: 'final', ...decided };
  const p = presence ? presence[other] : undefined;
  if (p && p.on === false && now - p.at >= limits.abandonMs) return { kind: 'final', ...decided };
  if (p && p.on === true && now - claim.at >= limits.confirmMs && now - p.at >= limits.confirmMs) {
    return { kind: 'final', ...decided };
  }
  return { kind: 'claimed', ...decided };
}
