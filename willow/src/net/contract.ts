// Online-play contract: Realtime Database paths, value
// shapes, limits, multi-path updates and a few pure helpers shared by the game,
// the net layer, the rules generator and the tests. Matches, accounts, ranked
// play and /config live here; chat, friends and moderation live in
// social-contract.ts (docs/multiplayer/SOCIAL.md).
//
// The prose spec is docs/multiplayer/CONTRACT.md. A test keeps its constants,
// vocabulary, path and /config tables equal to the code.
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
export const PROTOCOL_VERSION = 10;

// ---------------------------------------------------------------------------
// Limits: the protocol's timings and bounds. They are built-in constants, never
// /config values: the timers are part of every game's digest and of the rules,
// so a live edit would desync running matches. Economy values (caps, chat
// limits, SP, the Elo table) are in /config (ScapeConfig below).

export interface Limits {
  /**
   * Time in a game (game/clock.ts, the rules of MTG Arena). From the moment the game asks a player until
   * their turn clock runs.
   */
  readonly clockDelayMs: number;
  /** The turn clock in one's own turn. */
  readonly turnClockMs: number;
  /** The turn clock in the other player's turn, and the most that some of the added time fills it up to. */
  readonly answerClockMs: number;
  /** The last part of a turn clock, which shows as the rope. */
  readonly ropeMs: number;
  /** One extra time. */
  readonly extraTimeMs: number;
  /** The most extra times a player keeps. */
  readonly extraTimeMax: number;
  /** Turns of one's own without the rope that earn an extra time. */
  readonly quickTurns: number;
  /** One second of the time that moves and steps add. */
  readonly addedSecondMs: number;
  /** Asked for this long without an answer of their own, a player loses when their turn clock runs out ('afk'). */
  readonly idleMs: number;
  /** The game clock: a player's time for the whole game. At its end they lose ('time'). */
  readonly gameClockMs: number;
  /** Network grace before the waiting player may claim a timeout. */
  readonly turnGraceMs: number;
  /** Offline time (match presence) after which the opponent may claim 'abandon'. */
  readonly abandonMs: number;
  /** After meta.at: a player whose opponent never committed may void ('noshow'). */
  readonly noShowMs: number;
  /** After the later commit: a revealed player may claim 'noreveal'. */
  readonly revealMs: number;
  /** After the later reveal: Ancient pick window; then 'noancient' (a void in casual, a forfeit in ranked). */
  readonly ancientMs: number;
  /** After claim.at: a claim nobody disputed is final, whatever presence says. */
  readonly disputeWindowMs: number;
  /** A queue entry this old whose owner is offline may be deleted by anyone. */
  readonly queueStaleMs: number;
  /**
   * A queue entry this old may be deleted by anyone, whatever its owner's presence says
   * (presence rows need no connection, so an owner may only claim to be online).
   */
  readonly queueMaxAgeMs: number;
  /** So long a friend may accept a challenge (chal/{uid}, §4.20). */
  readonly challengeMs: number;
  /** A match this old with no claim may be voided ('stale'). */
  readonly staleMatchMs: number;
  /** Highest action seq; a match at maxSeq may be voided ('maxseq'). */
  readonly maxSeq: number;
  /** Longest canonical action JSON (actions/{key}/a). */
  readonly actionMaxLen: number;
  /**
   * Actions one player may write in a match (head.na, head.nb): maxSeq / 2 - 1.
   * Past it only BUDGET_FREE_ACTIONS are accepted from that player, so nobody
   * can spam a lost game into a 'maxseq' void.
   */
  readonly maxActsPerPlayer: number;
}

/** Production values (the rules hard-code these). */
export const LIMITS: Limits = Object.freeze({
  clockDelayMs: 2_000,
  turnClockMs: 61_000,
  answerClockMs: 45_000,
  ropeMs: 30_000,
  extraTimeMs: 30_000,
  extraTimeMax: 4,
  quickTurns: 3,
  addedSecondMs: 1_000,
  idleMs: 150_000,
  gameClockMs: 900_000,
  turnGraceMs: 15_000,
  abandonMs: 90_000,
  noShowMs: 60_000,
  revealMs: 30_000,
  ancientMs: 60_000,
  disputeWindowMs: 180_000,
  queueStaleMs: 120_000,
  queueMaxAgeMs: 600_000,
  challengeMs: 60_000,
  staleMatchMs: 86_400_000,
  maxSeq: 3_000,
  actionMaxLen: 512,
  maxActsPerPlayer: 1_499,
});

/**
 * Short values for emulator tests (rules, two-client and E2E). The emulator's
 * `now` is real time, so tests really wait; generate the test rules from
 * these and inject the same object into the client.
 */
export const TEST_LIMITS: Limits = Object.freeze({
  clockDelayMs: 200,
  turnClockMs: 2_000,
  answerClockMs: 2_000,
  ropeMs: 1_000,
  extraTimeMs: 1_000,
  extraTimeMax: 4,
  quickTurns: 3,
  addedSecondMs: 20,
  idleMs: 5_000,
  gameClockMs: 60_000,
  turnGraceMs: 1_000,
  abandonMs: 3_000,
  noShowMs: 2_000,
  revealMs: 2_000,
  ancientMs: 2_000,
  disputeWindowMs: 2_000,
  queueStaleMs: 3_000,
  queueMaxAgeMs: 10_000,
  challengeMs: 3_000,
  staleMatchMs: 10_000,
  maxSeq: 60,
  actionMaxLen: 512,
  maxActsPerPlayer: 29,
});

/**
 * The shortest time between two writes that leave a lobby presence row online. Each one reaches
 * everybody in the lobby, and every searcher. An honest player
 * changes its status some eight times an hour.
 */
export const PRESENCE_GAP_MS = 2_000;
/**
 * The shortest time between two writes of a casual queue entry by one player: each one changes
 * what every searcher reads. A leave deletes the entry, so its stamp rate/{uid}/q keeps the time.
 */
export const QUEUE_JOIN_GAP_MS = 2_000;

// ---------------------------------------------------------------------------
// Action schema bounds (fixed by PROTOCOL_VERSION, never in /config).

/** Most ids in any id list of an action (cardIds, pairs, sacrificeIds). */
export const ACTION_MAX_IDS = 52;
/** Largest `wp` an evolve action may carry (the engine checks the real bound). */
export const EVOLVE_MAX_WP = 99;
/** Longest `why` text in a dispute. */
export const DISPUTE_WHY_MAX_LEN = 64;

/** Longest `note` of an admin's ruling or dispute review. */
export const RULING_NOTE_MAX_LEN = 200;
/** Longest `d` (detail), `ua` (user agent) and `cv` (client build) in a dispute's diagnostics. */
export const DISPUTE_DETAIL_MAX_LEN = 200;
export const DISPUTE_UA_MAX_LEN = 160;
export const DISPUTE_BUILD_MAX_LEN = 40;

/** One UTC day in ms: daily caps, SP and utcDay() count these. */
export const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Query caps: the largest limitToFirst(n) or limitToLast(n) the rules allow on
// the list reads.

/** The lobby's online query on presence: orderByChild('on').equalTo(true).limitToFirst(n). */
export const LOBBY_QUERY_MAX = 200;
/** The matchmaking query on mm/q: orderByChild('at').limitToFirst(n). */
export const QUEUE_QUERY_MAX = 100;
/** The ranked matchmaking query on mm/r: orderByChild('at').limitToFirst(n). */
export const RANKED_QUEUE_QUERY_MAX = 100;
/** The challenges to one player, on chal: orderByChild('to').equalTo(me).limitToFirst(n). */
export const CHALLENGES_QUERY_MAX = 20;
/** The leaderboard query on lb/{season}: orderByChild('r').limitToLast(n). */
export const LB_QUERY_MAX = 100;
/** A player's games, on history/{uid}: orderByChild('at').limitToLast(n). */
export const HISTORY_QUERY_MAX = 50;
/** The admins' dispute list, on mod/disputes: orderByChild('at').limitToLast(n). */
export const DISPUTES_QUERY_MAX = 100;
/** A cup's table, on cup/{k}/s: orderByChild('p').limitToLast(n). */
export const CUP_QUERY_MAX = 50;
/** A player's last games, past/{uid}: slots k0 … k19, read whole. Compiled into the rules: fixed once live. */
export const PAST_RING = 20;

// ---------------------------------------------------------------------------
// Willow's lineage, lineage/{uid} (§4.19): what she has learned from one player, for that player's
// own Willow. Compiled into the rules: fixed once live. game/lineage/store.ts keeps lessons in them.

/** Most lessons a lineage holds, in slots e000 … e249 (the owner, 24 Dec 2026: "i would say 250"). */
export const LINEAGE_MAX = 250;
/** Longest situation (`k`, game/lineage/situation.ts) and move (`m`, gist.ts) of a lesson, in characters. */
export const LINEAGE_KEY_MAX = 120;
export const LINEAGE_MOVE_MAX = 48;
/** Most confirmations of a lesson (`n`), its largest average gain (`g`) and most uses by Willow (`u`). */
export const LINEAGE_N_MAX = 999;
export const LINEAGE_GAIN_MAX = 1_000;
export const LINEAGE_USES_MAX = 99_999;
/** Shortest time between two writes of a lineage that keep it; a delete (Forget) may come at any time. */
export const LINEAGE_GAP_MS = 5_000;

// ---------------------------------------------------------------------------
// Identifier and value formats. The rules use the same formats.

/** Firebase Auth uids: 1-128 ASCII letters or digits (test uids such as 'p1' fit). */
export const UID_RE = /^[A-Za-z0-9]{1,128}$/;
/** Match ids are RTDB push ids, push(ref(db, 'matches')).key: 20 chars. */
export const MATCH_ID_RE = /^[-0-9A-Za-z_]{20}$/;
/** Card instance ids made by the deterministic engine: c<n>. */
export const CARD_ID_RE = /^c[0-9]{1,6}$/;
/**
 * Two other forms of a card id, ci_<uuid> and ci_<ms>_<base36>. Accepted in
 * actions; no game makes them.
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
/** Display names of guests (anonymous players). */
export const GUEST_NAME_RE = /^Guest-[0-9]{1,6}$/;

/** Display names of accounts: 3-16 ASCII letters, digits or '_', unique by usernameKey(). */
export const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;
/**
 * Username claim keys, usernames/{key} with key = usernameKey(name). Folding
 * removes every 0, 1 and i and can turn two letters into one, so a key is
 * sometimes shorter than its name.
 */
export const USERNAME_KEY_RE = /^[2-9a-hj-z_]{2,16}$/;
/**
 * The lookalike folds of usernameKey(): after lowercasing, each pair replaces
 * every occurrence, in this order. The rules build the same chain from this list.
 */
export const USERNAME_FOLDS = [
  ['0', 'o'],
  ['1', 'l'],
  ['i', 'l'],
  ['rn', 'm'],
  ['vv', 'w'],
] as const;
/** No username may have a key that starts like this: guests are Guest-NNNN. */
export const USERNAME_GUEST_PREFIX = 'guest';
/** The value of usernames/{key} for a name nobody may claim. It is not a uid, so nobody owns it. */
export const USERNAME_RESERVED = '-';
/** The reserved names. The /config seed claims the key of each with USERNAME_RESERVED. */
export const RESERVED_USERNAMES = [
  'admin',
  'administrator',
  'mod',
  'moderator',
  'staff',
  'system',
  'support',
  'help',
  'official',
  'owner',
  'root',
  'server',
  'scape',
  'scapebot',
  'willow',
  'player',
  'null',
  'undefined',
  'everyone',
  'here',
  'dev',
  // Words the game itself shows in place of a player's name: the player's own ("You", the
  // lobby's "Me", whose key "rne" also folds to), the fallbacks for a name not known yet
  // ("Opponent", "Friend") and Willow's on the board ("WILLOW").
  'you',
  'me',
  'opponent',
  'friend',
  'bot',
] as const;
/**
 * Pictures (profiles/{uid}/i, presence/{uid}/i): which being, then which frame (ui/portrait.ts).
 * Everybody may use every one, so the rules look at the form alone.
 */
export const PICTURE_RE = /^[a-f][0-6]$/;

/**
 * The only addresses that can claim an inbox, after lowercasing: ASCII letters,
 * digits, '.', '_' and '-' before the '@'. Everything else is refused, such as a
 * '+', an apostrophe or a letter outside a-z, so tell the player the address has
 * a character we can't use.
 */
export const PLAIN_EMAIL_RE = /^[a-z0-9._-]+@[a-z0-9.-]+$/;
/** Inbox keys, em/{ekey} with ekey = emailKey(email). Database keys can't hold a '.'. */
export const EMAIL_KEY_RE = /^[a-z0-9,_-]+@[a-z0-9,-]+$/;

/** Season keys (config/season/k, lb/{season}). Never a bare number: those keys read back as arrays. */
export const SEASON_KEY_RE = /^S[0-9]{1,4}$/;
/**
 * Keys of the Elo table's rows (config/elo/rows, meta.qa, meta.qb): r00 ... r32.
 * The rules check qa and qb against it before they build a path from them: a key
 * with a slash would walk to another node.
 */
export const ELO_ROW_RE = /^r[0-9]{2}$/;
/** Keys of config/cups and cup: the UTC day on which the cup's hours begin, 2026-12-26. */
export const CUP_KEY_RE = /^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/;
/** Keys of mod/disputes: the match id, '_', the disputer's uid. */
export const DISPUTE_RECORD_KEY_RE = /^[-0-9A-Za-z_]{20}_[A-Za-z0-9]{1,128}$/;
/** Slots of a lineage's lessons, lineage/{uid}/e/{slot}: e000 … e249 (LINEAGE_MAX, lineageSlot(i)). */
export const LINEAGE_SLOT_RE = /^e([01][0-9]{2}|2[0-4][0-9])$/;
/** What a lesson's situation and move are written in: lowercase card codes, digits and a few marks. */
export const LINEAGE_CODE_RE = /^[a-z0-9_:;,.|>=+-]+$/;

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
export function isPicture(v: unknown): v is string {
  return typeof v === 'string' && PICTURE_RE.test(v);
}
export function isSkin(v: unknown): v is string {
  return typeof v === 'string' && SKIN_RE.test(v);
}
export function isCupKey(v: unknown): v is string {
  return typeof v === 'string' && CUP_KEY_RE.test(v);
}
/** A name an account may claim. Whether it is free (or reserved) only the database knows. */
export function isUsername(v: unknown): v is string {
  return typeof v === 'string' && USERNAME_RE.test(v) && !usernameKey(v).startsWith(USERNAME_GUEST_PREFIX);
}
/** What a player can be called: a username, or a guest's name. */
export function isPlayerName(v: unknown): v is string {
  return isUsername(v) || isGuestName(v);
}
/** An address that can claim an inbox (PLAIN_EMAIL_RE), in any letter case. */
export function isPlainEmail(v: unknown): v is string {
  return typeof v === 'string' && PLAIN_EMAIL_RE.test(v.toLowerCase());
}

/**
 * The key that makes a username unique: lowercase, then USERNAME_FOLDS, so
 * lookalikes such as "WiIlow" and "Willow" share one key. The same string
 * operations as the rules' fold(); a test keeps them equal.
 */
export function usernameKey(name: string): string {
  let key = name.toLowerCase();
  for (const [from, to] of USERNAME_FOLDS) key = key.replaceAll(from, to);
  return key;
}

/**
 * The key of the inbox behind an address: lowercase; googlemail.com is
 * gmail.com, where dots in the name don't count; every remaining '.' becomes
 * ','. The same string operations as the rules' EKEY. Only a plain address
 * (isPlainEmail) may be claimed.
 */
export function emailKey(email: string): string {
  const e = email.toLowerCase().replaceAll('@googlemail.com', '@gmail.com');
  return e.endsWith('@gmail.com')
    ? `${e.replaceAll('@gmail.com', '').replaceAll('.', '')}@gmail,com`
    : e.replaceAll('.', ',');
}

/** The UTC day number of a server time: the rules' DAY, (now - now % 86400000) / 86400000. */
export function utcDay(ms: number): number {
  return Math.floor(ms / DAY_MS);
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

/** The action types of actions/types.ts, in its order. */
export const ACTION_TYPES = [
  'selectAncient',
  'reselectAncient',
  'advancePhase',
  'endTurn',
  'passPriority',
  'playCard',
  'declareAttackers',
  'declareBlockers',
  'withdrawBlockers',
  'finishBlocks',
  'chooseDamageMode',
  'useAncient',
  'recycle',
  'exileCancel',
  'sacrificeLandscape',
  'discardThree',
  'ritualAdd',
  'ritualRemove',
  'ritualDraw',
  'ritualForm',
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
export type MatchMode = 'casual' | 'ranked';
export const MATCH_MODES = ['casual', 'ranked'] as const satisfies readonly MatchMode[];

/** Optional lobby status in presence/{uid}/st. */
export type PresenceStatus = 'lobby' | 'queue' | 'match' | 'willow';
export const PRESENCE_STATUSES = ['lobby', 'queue', 'match', 'willow'] as const satisfies readonly PresenceStatus[];

/** How a game that its log decides can end, as its claim says it. */
export type LogWhy = 'game' | 'concede' | 'afk' | 'time' | 'abandon';
/**
 * Why a claim names a winner. Log-based: game, concede, afk, time, abandon. Setup:
 * noreveal, and noancient in ranked only (casual voids a missing pick instead).
 */
export type ClaimWhy = LogWhy | 'noreveal' | 'noancient';
export const CLAIM_WHYS = ['game', 'concede', 'afk', 'time', 'abandon', 'noreveal', 'noancient'] as const satisfies readonly ClaimWhy[];
/** Rule-checked forfeits: the rules verify the loser's absence or missed deadline themselves. */
export const FORFEIT_WHYS = ['abandon', 'noreveal', 'noancient'] as const satisfies readonly ClaimWhy[];
/**
 * Claims that are final as soon as they are written: the forfeits, and
 * 'concede', which can hurt only the player who wrote it.
 */
export const FINAL_AT_ONCE_WHYS = ['abandon', 'noreveal', 'noancient', 'concede'] as const satisfies readonly ClaimWhy[];
/** history/{uid}/{mid}/why: the claim's reason, or 'ruled' when an admin's ruling named the winner. */
export type HistoryWhy = ClaimWhy | 'ruled';
export const HISTORY_WHYS = [...CLAIM_WHYS, 'ruled'] as const satisfies readonly HistoryWhy[];
/** past/{uid}/{slot}/r: how the game ended for the player; `none` is a no contest. */
export type PastResult = 'won' | 'lost' | 'none';
export const PAST_RESULTS = ['won', 'lost', 'none'] as const satisfies readonly PastResult[];
/** Moves the action budget never refuses (maxActsPerPlayer): a player can always leave or claim a deadline. */
export const BUDGET_FREE_ACTIONS = ['concede', 'claimTimeout', 'claimAbandon'] as const satisfies readonly ActionType[];

/**
 * GameState.endReason (and the gameOver event's why) as the reducer sets them: the
 * engine's wins, from 'life' to 'finalBlow', concede, afk, time, abandon, and the pregame
 * abort noancient (with aborted set and no winner).
 */
export const END_REASONS = [
  'life',
  'landscapes',
  'imagination',
  'everyKind',
  'deck',
  'noLandscapes',
  'finalBlow',
  'concede',
  'afk',
  'time',
  'abandon',
  'noancient',
] as const;

/**
 * The claim reason for a finished state's endReason: concede, afk, time and abandon
 * map to themselves, the pregame abort (noancient) to null (no claim: no
 * contest), every other win to 'game'.
 */
export function claimWhyFor(endReason: string | undefined): LogWhy | null {
  if (endReason === 'concede' || endReason === 'afk' || endReason === 'time' || endReason === 'abandon') return endReason;
  if (endReason === 'noancient') return null;
  return 'game';
}

/** Why a match ended with no contest through result/void. */
export type VoidWhy = 'noshow' | 'noancient' | 'stale' | 'maxseq' | 'version';
export const VOID_WHYS = ['noshow', 'noancient', 'stale', 'maxseq', 'version'] as const satisfies readonly VoidWhy[];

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

/** What an admin concluded about one player's dispute (mod/disputes/{mid}_{uid}/rv/r). */
export type DisputeVerdict = 'upheld' | 'rejected' | 'engine' | 'unclear';
export const DISPUTE_REVIEWS = ['upheld', 'rejected', 'engine', 'unclear'] as const satisfies readonly DisputeVerdict[];

// ---------------------------------------------------------------------------
// Value shapes, as read back from the database. Every `at` is written with
// serverTimestamp() and must equal the server's `now` (rules check it).

/** A seat of a match: `a` is meta.a's, `b` is meta.b's. */
export type Seat = 'a' | 'b';
/** One value for each seat. */
export interface Seats<T> {
  readonly a: T;
  readonly b: T;
}

/** mm/q/{uid}/claim: written once, by the player who creates the match. */
export interface QueueClaim {
  by: Uid;
  m: MatchId;
}

/**
 * chal/{uid}: this player challenges a friend to a casual match, one friend at a time. Writing it is
 * the challenger's yes. The friend answers once, in `r`: with the match that the same update creates,
 * or with CHALLENGE_NO.
 */
export interface ChallengeRow {
  /** The friend. */
  to: Uid;
  /** The challenger's username, so that the friend's page can name them without another read. */
  n: string;
  at: number;
  v: number;
  r?: MatchId | typeof CHALLENGE_NO;
}
/** The answer "no" to a challenge. It is no match id. */
export const CHALLENGE_NO = '-';

/** matches/{mid}/meta: written once, by `a` (the player who created the match). */
export interface MatchMeta {
  a: Uid;
  b: Uid;
  mode: MatchMode;
  v: number;
  at: number;
}

/** The Elo table rows and gains of a pairing: qa and sa if a wins, qb and sb if b wins. */
export interface RankedStakes {
  qa: string;
  qb: string;
  sa: number;
  sb: number;
}

/**
 * matches/{mid}/meta of a ranked match. Everything a rating change depends on is
 * checked and frozen at pairing: both ratings (ra, rb) and ranked games (ga,
 * gb), the stakes (the winner gains sa or sb, the loser loses the same), and pl,
 * placement: a player still has too few ranked games, so neither rating moves.
 */
export interface RankedMeta extends MatchMeta, RankedStakes {
  mode: 'ranked';
  ra: number;
  rb: number;
  ga: number;
  gb: number;
  pl: boolean;
}

/** matches/{mid}/setup/c/{uid}: h = sha256 hex of the 32 secret bytes; k the player's card back, when it isn't the game's own. */
export interface SetupCommit {
  h: string;
  at: number;
  k?: string;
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
  /** The moves written by a, and by b: what the action budget counts (maxActsPerPlayer). */
  na: number;
  nb: number;
  /** When the match began to wait for toAct. A move after which it goes on waiting for the same player keeps it. */
  ws: number;
  /** When it began to wait for the other player the last time before that: they were asked from pw to ws. */
  pw: number;
  /**
   * The game clocks (gameClockMs): how long a and b were asked in all their waits that are over, the other
   * player's last one (pw to ws) not yet among them. The rules work them out from the head before.
   */
  ta: number;
  tb: number;
}

/**
 * matches/{mid}/actions/{actionKey(n)}: write-once, in the same update as head
 * seq n. One update resolves every serverTimestamp() to the same now, so
 * at === head.at for the newest action. Every reconnecting player reads the whole
 * log, so it says nothing twice: the seq is the key, the kind of move is the
 * beginning of `a`, and `by` is the writer's seat.
 */
export interface ActionEntry {
  by: Seat;
  a: string;
  at: number;
  h: string;
  /**
   * Only with a claimTimeout: from when on its writer may claim it (match/online/moves.ts, claimDue). The rules take
   * it no sooner. They can't work that time out, and the writer's own idea of the time may be ahead.
   */
  due?: number;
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
  /** PROTOCOL_VERSION of the disputer. Not in the disputes of version 8 and older. */
  v?: number;
}
export interface ResultVoid {
  why: VoidWhy;
  by: Uid;
  at: number;
}
/**
 * matches/{mid}/result/applied: the ranked result changed both ratings, once.
 * da and db are the changes before the rating floor (0 in placement).
 */
export interface Applied {
  w: Uid;
  da: number;
  db: number;
  by: Uid;
  at: number;
}
/** matches/{mid}/result/ruling: an admin's decision on a ranked no contest. w '' upholds it. */
export interface Ruling {
  w: Uid | '';
  by: Uid;
  at: number;
  note?: string;
  /** The id of its mod/log entry, written in the same update. */
  log: string;
}
/** matches/{mid}/result. ok/{uid} holds the confirmation time. applied and ruling: ranked only. */
export interface MatchResult {
  claim?: ResultClaim;
  ok?: Record<Uid, number>;
  dispute?: Record<Uid, ResultDispute>;
  void?: ResultVoid;
  applied?: Applied;
  ruling?: Ruling;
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

/** A ranked match's meta (the rules make a ranked meta carry every ranked field). */
export function isRankedMeta(meta: MatchMeta | null | undefined): meta is RankedMeta {
  return !!meta && meta.mode === 'ranked';
}

// Accounts.

/** profiles/{uid}: n the username, k its key in usernames/, at when it was claimed, i the picture and s the card back, when one was chosen. */
export interface Profile {
  n: string;
  k: string;
  at: number;
  i?: string;
  s?: string;
}

// Ranked play. Only an apply (applyUpdate) changes these after they are created.

/**
 * ratings/{uid}: r rating, g ranked games, w wins, l losses, st streak (wins
 * count up from 1, losses down from -1), bs best win streak, best best rating,
 * dn ranked games applied on the UTC day dd, m the last applied match (absent
 * until the first, and after a placement game against Willow). g counts the
 * placement games against Willow too: g - w - l of them (N20.10).
 */
export interface RatingRow {
  r: number;
  g: number;
  w: number;
  l: number;
  st: number;
  bs: number;
  best: number;
  dd: number;
  dn: number;
  at: number;
  m?: MatchId;
}
/** history/{uid}/{mid}: o opponent, n its username, w won, d the rating change made, r the new rating. */
export interface HistoryRow {
  o: Uid;
  n: string;
  w: boolean;
  d: number;
  r: number;
  why: HistoryWhy;
  at: number;
}
/**
 * lineage/{uid}/e/{slot}: one lesson Willow has learned from the player (game/lineage/store.ts): in
 * this situation the player's move beat hers. The player's own word, which changes only the
 * player's own Willow.
 */
export interface LineageLesson {
  /** The situation and the move: LINEAGE_CODE_RE, at most LINEAGE_KEY_MAX and LINEAGE_MOVE_MAX characters. */
  k: string;
  m: string;
  /** Confirmations 1 … LINEAGE_N_MAX, average gain 0 … LINEAGE_GAIN_MAX, Willow's uses 0 … LINEAGE_USES_MAX. */
  n: number;
  g: number;
  u: number;
  at: number;
}
/** lineage/{uid}: whether learning is on, its version (one more at each write) and the lessons by slot. */
export interface LineageRow {
  on: boolean;
  v: number;
  at: number;
  e?: Record<string, LineageLesson>;
}
/**
 * past/{uid}/{slot}: one of the player's last PAST_RING online games, written by the player's own
 * page once the result is settled. The rules check what the match says; `t` and `l` are the
 * page's word.
 */
export interface PastRow {
  /** The player's game number, 1, 2, 3, …: it picks the slot (pastSlot). */
  s: number;
  m: MatchId;
  /** meta/mode of the match. */
  k: MatchMode;
  /** The Saturday Cup whose hours the ranked game was paired in. */
  c?: string;
  /** The opponent, and the name the page knew it by. */
  o: Uid;
  n?: string;
  r: PastResult;
  /** The Ancients the player and the opponent began with (setup/anc), when they picked. */
  a?: AncientId;
  b?: AncientId;
  /** Turns, and seconds from the pairing to the end. */
  t: number;
  l: number;
  /** The rating change of an applied ranked game: history/{uid}/{mid}/d. */
  d?: number;
  at: number;
}
/** lb/{season}/{uid}: the player's rating and username, for placed players only. */
export interface LbRow {
  r: number;
  n: string;
}
/** wallet/{uid}: SP, the UTC day of the last ranked win (0: none yet), the last applied match. */
export interface WalletRow {
  sp: number;
  fw: number;
  m: MatchId;
}
/**
 * rk/pair/{x}/{y} (applied games) and rk/pp/{x}/{y} (pairings): n of them on the
 * UTC day d, the last in match m. Both directions are written together.
 */
export interface PairRow {
  d: number;
  n: number;
  m: MatchId;
}
/** rk/dz/{uid}: n disputed ranked games wait for review; m is the last one; log names an admin edit. */
export interface DzRow {
  n: number;
  m: MatchId;
  log?: string;
}

// Dispute records (mod/disputes/{mid}_{uid}).

/** x: what the disputer's client saw, for the admin replay. Best effort; never part of the dispute. */
export interface DisputeDiagnostics {
  /** PROTOCOL_VERSION of the client. */
  v: number;
  /** Its digests after seq - 1 and after seq. */
  hp?: string;
  hx?: string;
  /** What it found (DISPUTE_DETAIL_MAX_LEN), its user agent and its build. */
  d?: string;
  ua?: string;
  cv?: string;
}
/** rv: an admin's review of one dispute. */
export interface DisputeReview {
  by: Uid;
  r: DisputeVerdict;
  at: number;
  note?: string;
  log: string;
}
/** m the match, u the disputer, k the match's mode; why and seq are the dispute's own. */
export interface DisputeRecord {
  m: MatchId;
  u: Uid;
  k: MatchMode;
  why: DisputeWhy;
  seq: number;
  at: number;
  x?: DisputeDiagnostics;
  rv?: DisputeReview;
}

// ---------------------------------------------------------------------------
// /config: the values the owner can change without a release. Public to read;
// clients write nothing but the admins' flags and news. Built by tools/config
// (CONTRACT.md §4.14). Whatever is missing closes its feature: a rule that reads
// a missing value denies, and the client says "unavailable".

/** config/flags/chatRead: who may read the lobby chat. */
export type ChatReadMode = 'all' | 'accounts' | 'none';
export const CHAT_READ_MODES = ['all', 'accounts', 'none'] as const satisfies readonly ChatReadMode[];
/** config/flags: the switches an admin may flip from the admin screen. */
export interface ConfigFlags {
  ranked: boolean;
  chat: boolean;
  dm: boolean;
  chatRead: ChatReadMode;
  /** Friends may challenge each other. */
  challenge: boolean;
}
export type ConfigFlag = keyof ConfigFlags;
export const CONFIG_FLAGS = ['ranked', 'chat', 'dm', 'chatRead', 'challenge'] as const satisfies readonly ConfigFlag[];
/** One row of the Elo table: for lo <= winner's rating - loser's rating < hi, the winner gains g. */
export interface EloRow {
  lo: number;
  hi: number;
  g: number;
}
export type EloRows = Readonly<Record<string, EloRow>>;
/** config/elo: the first rating, the lowest, the placement games, the table (elo.ts). K is informational. */
export interface ConfigElo {
  start: number;
  floor: number;
  place: number;
  K: number;
  rows: EloRows;
}
/**
 * config/limits. <kind>Ms and <kind>Day are the gap and the UTC day's cap of
 * rate/{uid}/{kind} (SOCIAL.md).
 */
export interface ConfigLimits {
  /** Ranked: the largest rating gap of a pairing; games a day; games and pairings a day with one opponent; the pause. */
  maxGap: number;
  rankedPerDay: number;
  pairPerDay: number;
  pairingsPerDay: number;
  maxOpenDisputes: number;
  /** Lobby chat, per account, and the youngest account that may post. */
  chatMs: number;
  chatDay: number;
  chatMaxLen: number;
  chatMinAgeMs: number;
  /** Lobby chat, everyone together: the gap, the posts that start slow mode, the gap in slow mode. */
  lobbyGapMs: number;
  lobbySoftDay: number;
  lobbySlowGapMs: number;
  /** Private messages; new chats with players who aren't friends. */
  dmMs: number;
  dmDay: number;
  dmMaxLen: number;
  dmnMs: number;
  dmnDay: number;
  /** In-match chat, open this long after meta.at. */
  mchatMs: number;
  mchatDay: number;
  mchatMaxLen: number;
  mchatOpenMs: number;
  /** Friend requests, reports, blocks, casual dispute records. */
  frMs: number;
  frDay: number;
  repMs: number;
  repDay: number;
  blkMs: number;
  blkDay: number;
  dispMs: number;
  dispDay: number;
  /** Challenges to friends, and how long until the same friend may be challenged again. */
  chalMs: number;
  chalDay: number;
  chalAgainMs: number;
}
export interface ConfigSeason {
  k: string;
  name: string;
  start: number;
}
/** config/titles/{key}: the title of every placed player rated at least `min`, up to the next one. */
export interface ConfigTitle {
  min: number;
  name: string;
}
/** config/sp: SP for an applied ranked game, and more for the first ranked win of the UTC day. */
export interface ConfigSp {
  game: number;
  firstWin: number;
}
/** config/cup: points for a win in the Saturday Cup, for one that continues a run (CUP_RUN), and for a loss that was played to its end. */
export interface ConfigCup {
  win: number;
  run: number;
  loss: number;
}
/** config/cups/{k}: a ranked game counts if it was paired from `from` until `to`; its points can be handed in until `end`. */
export interface CupTimes {
  from: number;
  to: number;
  end: number;
}
/** config/news/{slot}: what the lobby's banner says. Five slots, written over again and again. */
export const NEWS_SLOTS = ['n0', 'n1', 'n2', 'n3', 'n4'] as const;
export type NewsSlot = (typeof NEWS_SLOTS)[number];
/** Where a piece of news leads: a place inside the game. Never an address: the desktop app can't open one, and nobody should be sent away. */
export const NEWS_PLACES = ['play', 'cup', 'profile', 'achievements', 'skins', 'leaderboard', 'friends'] as const;
export type NewsPlace = (typeof NEWS_PLACES)[number];
/** Longest title and text: both fit into the banner of a phone. */
export const NEWS_TITLE_MAX = 40;
export const NEWS_TEXT_MAX = 100;
/** t the title, b the text, shown from `from` until `end` (server time); `log` is the mod/log entry of the admin who wrote it. */
export interface NewsRow {
  t: string;
  b: string;
  go?: NewsPlace;
  from: number;
  end: number;
  log: string;
}
/** /config as a whole. */
export interface ScapeConfig {
  /** engine: the PROTOCOL_VERSION a client must have; an older page asks for a reload. */
  version: { engine: number };
  season: ConfigSeason;
  flags: ConfigFlags;
  elo: ConfigElo;
  limits: ConfigLimits;
  titles: Readonly<Record<string, ConfigTitle>>;
  sp: ConfigSp;
  shop: ConfigShop;
  cup: ConfigCup;
  /** The cups' calendar, which tools/config/cups.mjs writes for the next weeks. */
  cups?: Readonly<Record<string, CupTimes>>;
  /** Nothing at first: the admins' News tab fills it. */
  news?: Readonly<Partial<Record<NewsSlot, NewsRow>>>;
}

/** config/titles in production, and the client's fallback when /config can't be read. Rules never read titles. */
export const RANK_TITLES: Readonly<Record<string, ConfigTitle>> = Object.freeze({
  t0: { min: 0, name: 'Novice' },
  t1: { min: 1100, name: 'Apprentice' },
  t2: { min: 1250, name: 'Adept' },
  t3: { min: 1400, name: 'Expert' },
  t4: { min: 1600, name: 'Master' },
  t5: { min: 1800, name: 'Grand Master' },
});

// ---------------------------------------------------------------------------
// Achievements: ach/{uid}/{id} (§4.15). The value of a row is what proves it: a match id where
// one match does, a cup's key where that cup does, else the server's time of the moment it was unlocked.

/**
 * Proven by ratings/{uid}: its field `f` is at least `min`; 'place' stands for config/elo/place. `wl` is w + l: the
 * games against real opponents. Placement games against Willow count in g only, and earn no achievement about ranked
 * games (the owner, 24 Dec 2026: "achievments about ranked games are only from opponent").
 */
export const RATED_ACHIEVEMENTS = {
  first: { f: 'wl', min: 1 },
  win1: { f: 'w', min: 1 },
  win10: { f: 'w', min: 10 },
  win50: { f: 'w', min: 50 },
  run3: { f: 'bs', min: 3 },
  run5: { f: 'bs', min: 5 },
  settled: { f: 'wl', min: 'place' },
  expert: { f: 'best', min: 1400 },
  master: { f: 'best', min: 1600 },
} as const satisfies Readonly<Record<string, { readonly f: 'g' | 'w' | 'bs' | 'best' | 'wl'; readonly min: number | 'place' }>>;
/** The number of a ratings row that a rated achievement looks at (RATED_ACHIEVEMENTS). */
export function ratedCount(row: Pick<RatingRow, 'g' | 'w' | 'l' | 'bs' | 'best'>, f: 'g' | 'w' | 'bs' | 'best' | 'wl'): number {
  return f === 'wl' ? row.w + row.l : row[f];
}
/** `nights`: this many UTC days with a ranked win, counted in ach/{uid}/days. */
export const NIGHTS_NEEDED = 7;
/** `giant`: this many rating points for one win. */
export const GIANT_GAIN = 20;
/** Proven by the cup that the row names: so many points in it. */
export const CUP_BADGES = { bronze: 6, silver: 12, gold: 20 } as const;
/**
 * `champion`, also proven by its cup: first place with at least this many points, which is more than
 * two friends can arrange between them. Whoever has it wears the crown until the next cup is over.
 */
export const CUP_CROWN_MIN = 12;
export const CUP_ACHIEVEMENTS = ['bronze', 'silver', 'gold', 'champion'] as const;
/**
 * Proven by the match that the row names: `first` by any match that was played to a claim, the
 * others by a ranked win. An Ancient's id stands for a win that began with it.
 */
export const MATCH_ACHIEVEMENTS = ['first', 'giant', 'imagine', ...ANCIENT_IDS] as const;
/** The word of the player's own page, about any game, also against Willow. Nothing proves them, so they are good for looks only. */
export const REPORTED_ACHIEVEMENTS = ['willow', 'teacher', 'ritual', 'above', 'times', 'thread', 'untouched'] as const;
export type RatedAchievement = keyof typeof RATED_ACHIEVEMENTS;
export type MatchAchievement = (typeof MATCH_ACHIEVEMENTS)[number];
export type ReportedAchievement = (typeof REPORTED_ACHIEVEMENTS)[number];
export type CupAchievement = (typeof CUP_ACHIEVEMENTS)[number];
export type AchievementId = RatedAchievement | 'nights' | CupAchievement | MatchAchievement | ReportedAchievement;
export const ACHIEVEMENT_IDS: readonly AchievementId[] = [
  ...(Object.keys(RATED_ACHIEVEMENTS) as RatedAchievement[]),
  'nights',
  ...CUP_ACHIEVEMENTS,
  ...MATCH_ACHIEVEMENTS.filter((id) => id !== 'first'),
  ...REPORTED_ACHIEVEMENTS,
];
/** ach/{uid}/days: n UTC days with a ranked win so far, the last of them d. */
export interface WinDays {
  n: number;
  d: number;
}
/** ach/{uid}: what the player has unlocked, each row written once: a time, a match id or a cup's key. */
export type AchievementRows = Partial<Record<AchievementId, number | string>> & { days?: WinDays };

// ---------------------------------------------------------------------------
// Card backs, and what SP buy

/**
 * A card back (profiles/{uid}/s, setup/c/{uid}/k) in five characters: the pattern, the colors of the
 * ground, of the pattern and of the frame, the emblem (ui/skin.ts). No card back means the game's own.
 */
export const SKIN_RE = /^[0-9][0-9a-h]{3}[0-9a-e]$/;
/** Where each part stands in the five characters. */
export const SKIN_PLACES = { pattern: [0], color: [1, 2, 3], emblem: [4] } as const;
export type SkinPart = keyof typeof SKIN_PLACES;

/** What SP buy, once each: shop/{uid}/{item}. */
export const SHOP_ITEMS = ['bone', 'ink'] as const;
export type ShopItem = (typeof SHOP_ITEMS)[number];
/** config/shop: the price of each, in SP. */
export type ConfigShop = Readonly<Record<ShopItem, number>>;
/** shop/{uid}: what the player paid for each. */
export type ShopRows = Partial<Record<ShopItem, number>>;

/** A part that is not free. Its character opens with all these rows of ach/{uid}, or with what the shop sells. */
export type SkinLock = { readonly part: SkinPart; readonly code: string } & ({ readonly rows: readonly AchievementId[] } | { readonly item: ShopItem });
/** Every part that has to be earned or bought; all the others are free for everybody. */
export const SKIN_LOCKS: readonly SkinLock[] = [
  { part: 'pattern', code: '3', rows: ['ritual'] },
  { part: 'pattern', code: '4', rows: ['teacher'] },
  { part: 'pattern', code: '6', rows: ['run5'] },
  { part: 'pattern', code: '7', rows: ['times'] },
  { part: 'pattern', code: '9', rows: ['run3'] },
  { part: 'color', code: '2', rows: ['imagine'] },
  { part: 'color', code: '8', rows: ['settled'] },
  { part: 'color', code: 'a', rows: ['expert'] },
  { part: 'color', code: 'g', item: 'bone' },
  { part: 'color', code: 'h', item: 'ink' },
  { part: 'emblem', code: '1', rows: ['first'] },
  { part: 'emblem', code: '3', rows: ['willow'] },
  { part: 'emblem', code: '5', rows: ['above'] },
  { part: 'emblem', code: '7', rows: ANCIENT_IDS },
  { part: 'emblem', code: 'a', rows: ['giant'] },
  { part: 'emblem', code: 'b', rows: ['thread'] },
  { part: 'emblem', code: 'c', rows: ['nights'] },
  { part: 'emblem', code: 'd', rows: ['master'] },
  { part: 'emblem', code: 'e', rows: ['champion'] },
];
/** The locks on the parts of a card back (SKIN_RE). */
export function locksOf(skin: string): SkinLock[] {
  return SKIN_LOCKS.filter(({ part, code }) => SKIN_PLACES[part].some((place) => skin[place] === code));
}

// ---------------------------------------------------------------------------
// The Saturday Cup: cup/{k} (§4.17). Its hours and points are in /config.

/** From this win in a row on, all of them in the cup, a win brings config/cup/run instead of config/cup/win. */
export const CUP_RUN = 3;
/** The shortest time between two sign-ups of one player: everybody who looks at the cup hears of each. Taking one back is free. */
export const CUP_SIGN_UP_GAP_MS = 60_000;
/**
 * cup/{k}/s/{uid}: n username, p points, w won, l lost. g is the player's count of ranked games
 * (ratings/{uid}/g) with the last one that was handed in, so that none counts twice.
 */
export interface CupRow {
  n: string;
  p: number;
  w: number;
  l: number;
  g: number;
  at: number;
}
/** cup/{k}/top: the first place, who got there first. */
export interface CupTop {
  u: Uid;
  n: string;
  p: number;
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
export const RANKED_QUEUE_ROOT = 'mm/r';
export const ACTIVE_ROOT = 'active';
export const CHALLENGE_ROOT = 'chal';
export const MATCHES_ROOT = 'matches';
export const USERNAMES_ROOT = 'usernames';
export const PROFILES_ROOT = 'profiles';
export const INBOX_ROOT = 'em';
export const RATINGS_ROOT = 'ratings';
export const HISTORY_ROOT = 'history';
export const LB_ROOT = 'lb';
export const WALLET_ROOT = 'wallet';
export const RK_ROOT = 'rk';
export const ACHIEVEMENTS_ROOT = 'ach';
export const SHOP_ROOT = 'shop';
export const CUP_ROOT = 'cup';
export const PAST_ROOT = 'past';
export const LINEAGE_ROOT = 'lineage';
export const DISPUTES_ROOT = 'mod/disputes';
export const CONFIG_ROOT = 'config';

/**
 * Every top-level name of the database (SOCIAL.md owns those this file has no
 * builder for). None is a name the old Scape used. Anything else is denied.
 */
export const TOP_LEVEL_NAMES = [
  'presence',
  'mm',
  'matches',
  'active',
  'chal',
  'usernames',
  'profiles',
  'em',
  'ratings',
  'history',
  'lb',
  'wallet',
  'rk',
  'ach',
  'shop',
  'cup',
  'past',
  'lineage',
  'rate',
  'chat',
  'mchat',
  'dm',
  'dml',
  'friends',
  'freq',
  'blocks',
  'prefs',
  'mod',
  'admins',
  'mods',
  'premium',
  'config',
] as const;

function shown(v: unknown): string {
  return JSON.stringify(String(v).slice(0, 40));
}
function uidSeg(uid: Uid): string {
  if (!isUid(uid)) throw new Error(`contract: bad uid ${shown(uid)}`);
  return uid;
}
function midSeg(mid: MatchId): string {
  if (!isMatchId(mid)) throw new Error(`contract: bad match id ${shown(mid)}`);
  return mid;
}
/** A path segment in one of this file's formats, or an error naming what it should have been. */
function seg(what: string, re: RegExp, v: string): string {
  if (typeof v !== 'string' || !re.test(v)) throw new Error(`contract: bad ${what} ${shown(v)}`);
  return v;
}
/** {x}/{y}: two different players, x's side of a pair. */
function pairSeg(x: Uid, y: Uid): string {
  if (x === y) throw new Error('contract: a pair needs two different players');
  return `${uidSeg(x)}/${uidSeg(y)}`;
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
/** The one challenge that a player has out. */
export function challengePath(from: Uid): string {
  return `${CHALLENGE_ROOT}/${uidSeg(from)}`;
}
/** The friend's answer to it. */
export function challengeAnswerPath(from: Uid): string {
  return `${challengePath(from)}/r`;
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
/** Ranked only: the one record that the ratings were changed. */
export function appliedPath(mid: MatchId): string {
  return `${resultPath(mid)}/applied`;
}
/** Ranked only: an admin's decision on a no contest. */
export function rulingPath(mid: MatchId): string {
  return `${resultPath(mid)}/ruling`;
}

/** key = usernameKey(name). */
export function usernamePath(key: string): string {
  return `${USERNAMES_ROOT}/${seg('username key', USERNAME_KEY_RE, key)}`;
}
export function profilePath(uid: Uid): string {
  return `${PROFILES_ROOT}/${uidSeg(uid)}`;
}
/** ekey = emailKey(email). */
export function inboxPath(ekey: string): string {
  return `${INBOX_ROOT}/${seg('inbox key', EMAIL_KEY_RE, ekey)}`;
}

export function rankedQueueEntryPath(uid: Uid): string {
  return `${RANKED_QUEUE_ROOT}/${uidSeg(uid)}`;
}
export function rankedQueueClaimPath(uid: Uid): string {
  return `${rankedQueueEntryPath(uid)}/claim`;
}
export function ratingPath(uid: Uid): string {
  return `${RATINGS_ROOT}/${uidSeg(uid)}`;
}
/** A player's games: read it as orderByChild('at').limitToLast(n), n <= HISTORY_QUERY_MAX. */
export function historyPath(uid: Uid): string {
  return `${HISTORY_ROOT}/${uidSeg(uid)}`;
}
export function historyRowPath(uid: Uid, mid: MatchId): string {
  return `${historyPath(uid)}/${midSeg(mid)}`;
}
/** A season's board: read it as orderByChild('r').limitToLast(n), n <= LB_QUERY_MAX. */
export function leaderboardPath(season: string): string {
  return `${LB_ROOT}/${seg('season key', SEASON_KEY_RE, season)}`;
}
export function leaderboardRowPath(season: string, uid: Uid): string {
  return `${leaderboardPath(season)}/${uidSeg(uid)}`;
}
export function walletPath(uid: Uid): string {
  return `${WALLET_ROOT}/${uidSeg(uid)}`;
}
/** The ranked match whose result is not settled yet. */
export function rkPendPath(uid: Uid): string {
  return `${RK_ROOT}/pend/${uidSeg(uid)}`;
}
/** x's count of ranked pairings with y on one day (PairRow). */
export function rkPpPath(x: Uid, y: Uid): string {
  return `${RK_ROOT}/pp/${pairSeg(x, y)}`;
}
/** x's count of applied ranked games with y on one day (PairRow). */
export function rkPairPath(x: Uid, y: Uid): string {
  return `${RK_ROOT}/pair/${pairSeg(x, y)}`;
}
/** A player's disputed ranked games that wait for review (DzRow). */
export function rkDzPath(uid: Uid): string {
  return `${RK_ROOT}/dz/${uidSeg(uid)}`;
}
/** The pair marker: x and y can't meet in ranked until this match's dispute is ruled. */
export function rkPzPath(x: Uid, y: Uid): string {
  return `${RK_ROOT}/pz/${pairSeg(x, y)}`;
}
/** The ticket of a placement game against Willow (WillowTicket), from its start until it is counted or dropped. */
export function rkWtPath(uid: Uid): string {
  return `${RK_ROOT}/wt/${uidSeg(uid)}`;
}

export function achievementsPath(uid: Uid): string {
  return `${ACHIEVEMENTS_ROOT}/${uidSeg(uid)}`;
}
export function achievementPath(uid: Uid, id: AchievementId): string {
  if (!(ACHIEVEMENT_IDS as readonly string[]).includes(id)) throw new Error(`contract: bad achievement ${shown(id)}`);
  return `${achievementsPath(uid)}/${id}`;
}
/** The player's count of days with a ranked win (WinDays). */
export function winDaysPath(uid: Uid): string {
  return `${achievementsPath(uid)}/days`;
}

export function shopPath(uid: Uid): string {
  return `${SHOP_ROOT}/${uidSeg(uid)}`;
}
export function shopItemPath(uid: Uid, item: ShopItem): string {
  if (!(SHOP_ITEMS as readonly string[]).includes(item)) throw new Error(`contract: bad shop item ${shown(item)}`);
  return `${shopPath(uid)}/${item}`;
}

/** Everybody's points in cup k. The table is the query orderByChild('p').limitToLast(n), n <= CUP_QUERY_MAX. */
export function cupRowsPath(k: string): string {
  return `${CUP_ROOT}/${seg('cup key', CUP_KEY_RE, k)}/s`;
}
export function cupRowPath(k: string, uid: Uid): string {
  return `${cupRowsPath(k)}/${uidSeg(uid)}`;
}
/** Its first place. */
export function cupTopPath(k: string): string {
  return `${CUP_ROOT}/${seg('cup key', CUP_KEY_RE, k)}/top`;
}
/** When the player signed up for it. Only the player reads it. */
export function cupEntryPath(k: string, uid: Uid): string {
  return `${CUP_ROOT}/${seg('cup key', CUP_KEY_RE, k)}/in/${uidSeg(uid)}`;
}
/** How many have. */
export function cupCountPath(k: string): string {
  return `${CUP_ROOT}/${seg('cup key', CUP_KEY_RE, k)}/n`;
}
/** When the player last signed up for a cup: {at}, for CUP_SIGN_UP_GAP_MS. */
export function cupStampPath(uid: Uid): string {
  return `rate/${uidSeg(uid)}/cup`;
}

/** The slot of the player's game number n in past/{uid}: k{n % PAST_RING}. */
export function pastSlot(n: number): string {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`contract: bad game number ${shown(n)}`);
  return `k${n % PAST_RING}`;
}
/** A player's last games: read it whole, only by the player. */
export function pastPath(uid: Uid): string {
  return `${PAST_ROOT}/${uidSeg(uid)}`;
}
export function pastRowPath(uid: Uid, n: number): string {
  return `${pastPath(uid)}/${pastSlot(n)}`;
}

/** The slot of a lineage's lesson i, 0 … LINEAGE_MAX - 1: e000 … e249. */
export function lineageSlot(i: number): string {
  if (!Number.isSafeInteger(i) || i < 0 || i >= LINEAGE_MAX) throw new Error(`contract: bad lineage slot ${shown(i)}`);
  return `e${String(i).padStart(3, '0')}`;
}
/** Willow's lineage of one player: read whole or by `v`, and written, by that player alone (§4.19). */
export function lineagePath(uid: Uid): string {
  return `${LINEAGE_ROOT}/${uidSeg(uid)}`;
}

/** The key of uid's dispute record in match mid. */
export function disputeRecordKey(mid: MatchId, uid: Uid): string {
  return `${midSeg(mid)}_${uidSeg(uid)}`;
}
export function disputeRecordPath(mid: MatchId, uid: Uid): string {
  return `${DISPUTES_ROOT}/${disputeRecordKey(mid, uid)}`;
}
export function disputeDiagnosticsPath(mid: MatchId, uid: Uid): string {
  return `${disputeRecordPath(mid, uid)}/x`;
}
export function disputeReviewPath(mid: MatchId, uid: Uid): string {
  return `${disputeRecordPath(mid, uid)}/rv`;
}

export function configPath(): string {
  return CONFIG_ROOT;
}
/** A switch an admin may flip. */
export function configFlagPath(flag: ConfigFlag): string {
  if (!(CONFIG_FLAGS as readonly string[]).includes(flag)) throw new Error(`contract: bad config flag ${shown(flag)}`);
  return `${CONFIG_ROOT}/flags/${flag}`;
}
/** One slot of the banner's news. */
export function newsPath(slot: NewsSlot): string {
  if (!(NEWS_SLOTS as readonly string[]).includes(slot)) throw new Error(`contract: bad news slot ${shown(slot)}`);
  return `${CONFIG_ROOT}/news/${slot}`;
}

// Written together with the paths above, but owned by SOCIAL.md, so not exported here.
/** A fresh mod/log entry: its id is a push id, and never starts with g, which marks a deleted lobby message. */
function modLogPath(id: string): string {
  return `mod/log/${seg('log id', LOG_ID_RE, id)}`;
}
const LOG_ID_RE = /^[-0-9A-Za-fh-z_][-0-9A-Za-z_]{19}$/;
/** The stamp that limits casual dispute records. */
function disputeRatePath(uid: Uid): string {
  return `rate/${uidSeg(uid)}/disp`;
}
/** The stamp that limits challenges. */
function challengeRatePath(uid: Uid): string {
  return `rate/${uidSeg(uid)}/chal`;
}
/** What the next act of a limited kind counts as on its UTC day; `row` is the kind's row as just read. */
function countOfDay(row: { readonly d: number; readonly n: number } | null, day: number): number {
  return row && row.d === day ? row.n + 1 : 1;
}

// ---------------------------------------------------------------------------
// Multi-path updates. Pass the result to update(ref(db), ...) as ONE update;
// `ts` is firebase's serverTimestamp(). Merge two of them with object spread.
// Every builder is pure: it works only on what the caller has just read, and it
// computes exactly the values the rules check. After a refusal, read again and
// rebuild. One refused path refuses the whole update.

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

export interface ChallengeInput {
  /** The challenger, and its username exactly as in profiles/{from}/n. */
  from: Uid;
  n: string;
  /** The friend. */
  to: Uid;
  /** utcDay(serverNow()). */
  day: number;
  /** rate/{from}/chal as just read, null when there is none. */
  rate: { readonly d: number; readonly n: number } | null;
}

/**
 * A challenge to a friend, in place of the one before it, with the stamp that limits them. Whoever
 * challenges waits in no queue: an entry left there goes in the same update.
 */
export function challengeUpdate(c: ChallengeInput, ts: ServerStamp): Record<string, unknown> {
  if (c.from === c.to) throw new Error('contract: nobody can challenge themselves');
  const row: Stamped<ChallengeRow> = { to: uidSeg(c.to), n: c.n, at: ts, v: PROTOCOL_VERSION };
  return {
    [challengePath(c.from)]: row,
    [challengeRatePath(c.from)]: { at: ts, d: c.day, n: countOfDay(c.rate, c.day), x: c.to },
    [queueEntryPath(c.from)]: null,
    [rankedQueueEntryPath(c.from)]: null,
  };
}

/**
 * `me` accepts the challenge of `from`: the casual match of the two, both locks and the answer, which
 * uses the challenge up. A challenge of their own and a place in a queue go in the same update.
 */
export function acceptChallengeUpdate(mid: MatchId, me: Uid, from: Uid, ts: ServerStamp): Record<string, unknown> {
  if (me === from) throw new Error('contract: a player cannot be paired with themselves');
  const meta: Stamped<MatchMeta> = { a: me, b: from, mode: 'casual', v: PROTOCOL_VERSION, at: ts };
  return {
    [metaPath(mid)]: meta,
    [challengeAnswerPath(from)]: mid,
    [activePath(me)]: mid,
    [activePath(from)]: mid,
    [challengePath(me)]: null,
    [queueEntryPath(me)]: null,
    [rankedQueueEntryPath(me)]: null,
  };
}

/** The friend says no. The challenger reads that in its row, and takes the row away. */
export function declineChallengeUpdate(from: Uid): Record<string, unknown> {
  return { [challengeAnswerPath(from)]: CHALLENGE_NO };
}

/** An Ancient pick. The second pick usually carries startUpdate() in the same update. */
export function pickUpdate(mid: MatchId, uid: Uid, d: AncientId, ts: ServerStamp): Record<string, unknown> {
  const pick: Stamped<SetupPick> = { d, at: ts };
  return { [pickPath(mid, uid)]: pick };
}

/** What a head counts on from: the two players, and the head that the move follows. */
export interface HeadBefore {
  meta: Pick<MatchMeta, 'a' | 'b'>;
  /** Its times to the millisecond as the server has them, never the SDK's guess for an unanswered update. */
  head: Pick<MatchHead, 'seq' | 'toAct' | 'na' | 'nb' | 'ws' | 'pw' | 'ta' | 'tb'>;
}

/** A head whose move happened `at`: a time, or the server's own stamp while it is being written. */
export type HeadAt<At> = Omit<MatchHead, 'at' | 'ws' | 'pw'> & { at: At; ws: number | At; pw: number | At };

/**
 * The head that a move leaves behind it. Everything in it follows from the head before and the
 * move, so its writer stores it, and whoever reads the log works it out with the entry's own time
 * and need not be sent it.
 *
 * The mover's count goes up by one. While toAct stays the same, so do the times. When the match begins to
 * wait for the other player, ws is the move's own time and pw the ws before, and that player's last wait,
 * which ended with the ws before, joins their game clock. The wait that ends now joins the mover's when the
 * match comes back to them: its length isn't known before the server has stamped this move. The rules
 * refuse any other number.
 */
export function headAfter<At>(before: HeadBefore, m: Pick<MoveWrite, 'seq' | 'by' | 'toAct' | 'h'>, at: At): HeadAt<At> {
  const { meta, head } = before;
  if (m.seq !== head.seq + 1) throw new Error(`contract: move ${m.seq} does not follow head ${head.seq}`);
  if (otherPlayer(meta, m.by) === '') throw new Error(`contract: ${shown(m.by)} is not in this match`);
  const { na, nb, ws, pw, ta, tb } = head;
  if (![na, nb, ws, pw, ta, tb].every(Number.isFinite)) throw new Error('contract: the head before this move has no counters');
  const passes = m.toAct !== head.toAct;
  const asked = (uid: Uid, before: number): number => before + (passes && m.toAct === uid ? ws - pw : 0);
  return {
    seq: m.seq,
    by: m.by,
    at,
    toAct: m.toAct,
    h: m.h,
    na: na + (m.by === meta.a ? 1 : 0),
    nb: nb + (m.by === meta.b ? 1 : 0),
    ws: passes ? at : ws,
    pw: passes ? ws : pw,
    ta: asked(meta.a, ta),
    tb: asked(meta.b, tb),
  };
}

/**
 * The start marker: head seq 0, written once both picks exist. Nobody has moved or was asked yet. The first wait
 * began with the later pick, `since`: its time as the server has it, or the stamp when that pick is in this update.
 */
export function startUpdate(mid: MatchId, by: Uid, toAct: Uid, h: string, ts: ServerStamp, since: number | ServerStamp = ts): Record<string, unknown> {
  if (toAct === '') throw new Error('contract: the start marker needs a player to act');
  return { [headPath(mid)]: headAtStart(by, toAct, h, ts, since) };
}

/** The head of the start marker. Who wrote it and when follows from nothing in the log; the rest does. */
export function headAtStart<At>(by: Uid, toAct: Uid, h: string, at: At, since: number | At): HeadAt<At> {
  return { seq: 0, by, at, toAct, h, na: 0, nb: 0, ws: since, pw: since, ta: 0, tb: 0 };
}

/** A move: write-once actions/{seq} plus head seq, and the claim when the move ends the game. */
export interface MoveWrite {
  mid: MatchId;
  /** The new head seq (previous head seq + 1). */
  seq: number;
  by: Uid;
  /** encodeAction(action): canonical JSON, at most LIMITS.actionMaxLen chars. */
  a: string;
  /** Digest of the state after the action. */
  h: string;
  /** Next actor, or '' when the action ended the game (then claim is required). */
  toAct: Uid | '';
  claim?: { w: Uid; why: LogWhy };
  /** ActionEntry.due. */
  due?: number;
}

/** One move on top of `before`, the head it follows: the new head counts on from that one. */
export function moveUpdate(m: MoveWrite, ts: ServerStamp, before: HeadBefore): Record<string, unknown> {
  if ((m.toAct === '') !== (m.claim !== undefined)) {
    throw new Error('contract: a move ends the game (toAct "") exactly when it carries a claim');
  }
  const head = headAfter(before, m, ts);
  const entry: Stamped<ActionEntry> = { by: m.by === before.meta.a ? 'a' : 'b', a: m.a, at: ts, h: m.h, ...(m.due !== undefined && { due: m.due }) };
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

// Accounts.

/**
 * Claims `name` for an account and creates its profile. Once per account.
 * Write presence with the new name only after this has succeeded: its
 * rule reads the profile as it was before the write, so one update for both is
 * refused.
 */
export function claimUsernameUpdate(uid: Uid, name: string, ts: ServerStamp, picture?: string): Record<string, unknown> {
  if (!isUsername(name)) throw new Error(`contract: bad username ${shown(name)}`);
  const k = usernameKey(name);
  const profile: Stamped<Profile> = { n: name, k, at: ts };
  if (picture !== undefined) profile.i = seg('picture', PICTURE_RE, picture);
  return { [usernamePath(k)]: uid, [profilePath(uid)]: profile };
}

/** Claims the inbox behind the account's verified address, which chat and ranked need. */
export function inboxClaimUpdate(uid: Uid, email: string): Record<string, unknown> {
  if (!isPlainEmail(email)) throw new Error('contract: only a plain email address can claim an inbox');
  return { [inboxPath(emailKey(email))]: uidSeg(uid) };
}

// Ranked play.

/** A player's first ratings row: `start` is config/elo/start, every counter 0, no last match. */
export function initRatingUpdate(uid: Uid, start: number, ts: ServerStamp): Record<string, unknown> {
  const row: Stamped<RatingRow> = { r: start, g: 0, w: 0, l: 0, st: 0, bs: 0, best: start, dd: 0, dn: 0, at: ts };
  return { [ratingPath(uid)]: row };
}

/** What a ranked pairing needs, all read just before it. */
export interface RankedPairInput {
  mid: MatchId;
  /** The caller, who creates the match. */
  a: Uid;
  b: Uid;
  ratings: Seats<Pick<RatingRow, 'r' | 'g'>>;
  /** rankedStakes(config.elo.rows, ratings.a.r, ratings.b.r) of elo.ts. */
  stakes: RankedStakes;
  /** config/elo/place. */
  place: number;
  /** utcDay(serverNow()). */
  day: number;
  /** a: rk/pp/{a}/{b}, b: rk/pp/{b}/{a}; null when there is none. */
  pairings: Seats<PairRow | null>;
}

/** Ranked pairing: `a` (the caller, in the ranked queue) creates match `mid` with `b`, both locked until it is settled. */
export function rankedPairUpdate(p: RankedPairInput, ts: ServerStamp): Record<string, unknown> {
  const { mid, a, b, ratings, stakes } = p;
  if (a === b) throw new Error('contract: a player cannot be paired with themselves');
  const meta: Stamped<RankedMeta> = {
    a,
    b,
    mode: 'ranked',
    v: PROTOCOL_VERSION,
    at: ts,
    ra: ratings.a.r,
    rb: ratings.b.r,
    ga: ratings.a.g,
    gb: ratings.b.g,
    qa: seg('Elo row', ELO_ROW_RE, stakes.qa),
    qb: seg('Elo row', ELO_ROW_RE, stakes.qb),
    sa: stakes.sa,
    sb: stakes.sb,
    pl: ratings.a.g < p.place || ratings.b.g < p.place,
  };
  const claim: QueueClaim = { by: a, m: mid };
  return {
    [metaPath(mid)]: meta,
    [rankedQueueClaimPath(a)]: claim,
    [rankedQueueClaimPath(b)]: { ...claim },
    [activePath(a)]: mid,
    [activePath(b)]: mid,
    [rkPendPath(a)]: mid,
    [rkPendPath(b)]: mid,
    [rkPpPath(a, b)]: newPairRow(p.pairings.a, p.day, mid),
    [rkPpPath(b, a)]: newPairRow(p.pairings.b, p.day, mid),
  };
}

/**
 * The locks a ranked update deletes along with its writes. Deleting a lock that
 * names a newer match makes the rules refuse the whole update (one that is gone
 * already may be deleted), so every caller has to say what it knows.
 */
export interface LockClears {
  /**
   * Delete rk/pend of both players. True on a first try: both still name this
   * match then, because pairing sets both and they can only go together with
   * applied, a void or a dispute. (A player can read only its own, so there is
   * nothing to check.) False to try again after a refusal: each player's own
   * client clears its lock once it sees how the match ended. Where an earlier
   * dispute or void let both go already (an apply after a ruling, a match's second
   * dispute), neither is deleted, whatever this says.
   */
  clearPend: boolean;
  /** active/{by} as just read, null when there is none. It is deleted only when it names this match. */
  active: MatchId | null;
}

/** `pendSet`: both rk/pend rows must still name the match. */
function lockDeletes(
  d: LockClears & { mid: MatchId; by: Uid; meta: Pick<MatchMeta, 'a' | 'b'> },
  pendSet: boolean,
): Record<string, null> {
  const out: Record<string, null> = {};
  if (pendSet && d.clearPend) {
    out[rkPendPath(d.meta.a)] = null;
    out[rkPendPath(d.meta.b)] = null;
  }
  if (d.active === d.mid) out[activePath(d.by)] = null;
  return out;
}

/** What an apply needs, all read just before it. */
export interface ApplyInputs extends LockClears {
  mid: MatchId;
  /** The writer: either player, or an admin. */
  by: Uid;
  meta: RankedMeta;
  /** The match's result node. rankedWinner() picks the winner from it. */
  result: Pick<MatchResult, 'claim' | 'dispute' | 'void'> & { ruling?: Pick<Ruling, 'w'> };
  ratings: Seats<RatingRow>;
  /** profiles/{uid}/n. */
  names: Seats<string>;
  /** a: rk/pair/{a}/{b}, b: rk/pair/{b}/{a}; null when there is none. */
  pairs: Seats<PairRow | null>;
  wallets: Seats<WalletRow | null>;
  /** The /config values it uses (pass the whole ScapeConfig). */
  config: {
    readonly elo: Pick<ConfigElo, 'floor' | 'place'>;
    readonly season: Pick<ConfigSeason, 'k'>;
    readonly sp: ConfigSp;
  };
  /** utcDay(serverNow()). */
  day: number;
  /** Ranked-banned right now: that player gets no leaderboard row. Only the player itself and staff can read a ban. */
  banned?: Partial<Seats<boolean>>;
}

/**
 * Who an apply names as the winner, and why: an admin's ruling that names a
 * player, else the claim. Null while nothing decides it: no claim, or a dispute
 * or void without such a ruling. It says nothing about time: check
 * matchOutcome() for a claim.
 */
export function rankedWinner(result: ApplyInputs['result']): { w: Uid; why: HistoryWhy } | null {
  if (result.ruling && result.ruling.w !== '') return { w: result.ruling.w, why: 'ruled' };
  if (!result.claim || result.void || isDisputed(result)) return null;
  return { w: result.claim.w, why: result.claim.why };
}

/** The rating changes of a and b if `w` wins, before the floor: the stakes frozen in the meta, or 0 in placement. */
export function applyDeltas(
  meta: Pick<RankedMeta, 'a' | 'b' | 'sa' | 'sb' | 'pl'>,
  w: Uid,
): { da: number; db: number } {
  if (otherPlayer(meta, w) === '') throw new Error(`contract: the winner ${shown(w)} is not in this match`);
  if (meta.pl) return { da: 0, db: 0 };
  return w === meta.a ? { da: meta.sa, db: 0 - meta.sa } : { da: 0 - meta.sb, db: meta.sb };
}

/** The numbers of a ratings row: all of it but the stamp and the match. */
export type RatingNumbers = Omit<RatingRow, 'at' | 'm'>;

/** A ratings row after one more game: `delta` from applyDeltas(), `floor` from config/elo, `day` the UTC day. */
export function newRatingRow(old: RatingNumbers, delta: number, won: boolean, floor: number, day: number): RatingNumbers {
  const r = Math.max(floor, old.r + delta);
  const st = won ? (old.st > 0 ? old.st + 1 : 1) : old.st < 0 ? old.st - 1 : -1;
  return {
    r,
    g: old.g + 1,
    w: old.w + (won ? 1 : 0),
    l: old.l + (won ? 0 : 1),
    st,
    bs: Math.max(old.bs, st),
    best: Math.max(old.best, r),
    dd: day,
    dn: old.dd === day ? old.dn + 1 : 1,
  };
}

/** A wallet after one more applied game: SP for the game, and the bonus for the first win of the UTC day. */
export function newWalletRow(old: WalletRow | null, won: boolean, day: number, sp: ConfigSp, mid: MatchId): WalletRow {
  const { sp: had, fw } = old ?? { sp: 0, fw: 0 };
  return { sp: had + sp.game + (won && fw !== day ? sp.firstWin : 0), fw: won ? day : fw, m: mid };
}

/** A pair counter (rk/pair or rk/pp) after one more: it starts again at 1 on a new UTC day. */
export function newPairRow(old: PairRow | null, day: number, mid: MatchId): PairRow {
  return { d: day, n: old && old.d === day ? old.n + 1 : 1, m: mid };
}

/** rk/wt/{uid}: a placement game against Willow began at `at`, when its ranked search ended (N20.10). */
export interface WillowTicket {
  at: number;
}

/**
 * A placement game against Willow begins (N20.10; the owner, 24 Dec 2026: "you may play willow for your first 10
 * ranking matches if no opponents are available"): the ranked search ends and the ticket is made, in one update. The
 * rules take it only while nobody has paired the search, the player is in placement and may play ranked today.
 */
export function willowTicketUpdate(uid: Uid, ts: ServerStamp): Record<string, unknown> {
  const ticket: Stamped<WillowTicket> = { at: ts };
  return { [rankedQueueEntryPath(uid)]: null, [rkWtPath(uid)]: ticket };
}

/**
 * A placement game against Willow, played to its end, counts: one game more and the day's count (`day`, the UTC day),
 * nothing else: no rating, win, loss or streak, and the row names no match. The ticket goes with it. A player placed
 * by it goes on the board at the rating it has: `board` names the season and the username, null for a banned player.
 */
export function willowPlacementUpdate(
  uid: Uid,
  old: RatingNumbers,
  day: number,
  ts: ServerStamp,
  { place, board }: { readonly place: number; readonly board: { readonly season: string; readonly name: string } | null },
): Record<string, unknown> {
  const { r, g, w, l, st, bs, best, dd, dn } = old;
  const rating: Stamped<RatingRow> = { r, g: g + 1, w, l, st, bs, best, dd: day, dn: dd === day ? dn + 1 : 1, at: ts };
  const out: Record<string, unknown> = { [ratingPath(uid)]: rating, [rkWtPath(uid)]: null };
  if (rating.g >= place && board) {
    const row: LbRow = { r, n: board.name };
    out[leaderboardRowPath(board.season, uid)] = row;
  }
  return out;
}

/**
 * The apply: changes both ratings for a final ranked result, exactly once. It
 * writes result/applied, both ratings, both history rows, both pair counters,
 * both wallets and the leaderboard rows of placed players who are not banned.
 * The rules accept it only whole, and only with these values.
 */
export function applyUpdate(i: ApplyInputs, ts: ServerStamp): Record<string, unknown> {
  const { mid, meta, config, day } = i;
  const win = rankedWinner(i.result);
  if (!win) throw new Error('contract: nothing to apply: no claim, or a no contest without a ruling that names a winner');
  const { da, db } = applyDeltas(meta, win.w);
  const applied: Stamped<Applied> = { w: win.w, da, db, by: uidSeg(i.by), at: ts };
  const out: Record<string, unknown> = { [appliedPath(mid)]: applied };
  const sides = [
    { seat: 'a', self: meta.a, other: 'b', opponent: meta.b, delta: da },
    { seat: 'b', self: meta.b, other: 'a', opponent: meta.a, delta: db },
  ] as const;
  for (const { seat, self, other, opponent, delta } of sides) {
    const won = win.w === self;
    const old = i.ratings[seat];
    const next = newRatingRow(old, delta, won, config.elo.floor, day);
    const rating: Stamped<RatingRow> = { ...next, at: ts, m: mid };
    const game: Stamped<HistoryRow> = {
      o: opponent,
      n: i.names[other],
      w: won,
      d: next.r - old.r,
      r: next.r,
      why: win.why,
      at: ts,
    };
    out[ratingPath(self)] = rating;
    out[historyRowPath(self, mid)] = game;
    out[rkPairPath(self, opponent)] = newPairRow(i.pairs[seat], day, mid);
    out[walletPath(self)] = newWalletRow(i.wallets[seat], won, day, config.sp, mid);
    if (next.g >= config.elo.place && !i.banned?.[seat]) {
      const row: LbRow = { r: next.r, n: i.names[seat] };
      out[leaderboardRowPath(config.season.k, self)] = row;
    }
  }
  return { ...out, ...lockDeletes(i, win.why !== 'ruled') };
}

/**
 * The claimer's opponent agrees and applies in one update: its ok makes the
 * claim final for the rules of the same update. If it is refused, write the ok
 * alone and then applyUpdate() without the pending locks (clearPend false).
 */
export function okAndApplyUpdate(i: ApplyInputs, ts: ServerStamp): Record<string, unknown> {
  const claim = i.result.claim;
  if (!claim || otherPlayer(i.meta, claim.by) !== i.by) {
    throw new Error("contract: only the claimer's opponent may write ok");
  }
  return { [okPath(i.mid, i.by)]: ts, ...applyUpdate(i, ts) };
}

// The Saturday Cup.

/** A cup row after one more game. `rating` is the player's after that game: its run says who won, and how many in a row. */
export function newCupRow(old: CupRow | null, rating: Pick<RatingRow, 'g' | 'st'>, points: ConfigCup): Omit<CupRow, 'n' | 'at'> {
  const { p, w, l } = old ?? { p: 0, w: 0, l: 0 };
  const { g, st } = rating;
  if (st < 0) return { p: p + points.loss, w, l: l + 1, g };
  return { p: p + (st >= CUP_RUN && w >= CUP_RUN - 1 ? points.run : points.win), w: w + 1, l, g };
}

/** What handing in a game needs, all read just before it. */
export interface CupScoreInput {
  k: string;
  uid: Uid;
  name: string;
  /** The player's row and the first place of the cup so far. */
  row: CupRow | null;
  top: CupTop | null;
  /** The player has signed up. If not, the game does it. */
  signedUp: boolean;
  rating: Pick<RatingRow, 'g' | 'st'>;
  points: ConfigCup;
}

/** Hands in the player's last ranked game, and takes the first place when that makes more points than it has. */
export function cupScoreUpdate(i: CupScoreInput, ts: ServerStamp): Record<string, unknown> {
  const row: Stamped<CupRow> = { n: i.name, ...newCupRow(i.row, i.rating, i.points), at: ts };
  const out: Record<string, unknown> = { [cupRowPath(i.k, i.uid)]: row };
  if (i.top === null || row.p > i.top.p) {
    const top: CupTop = { u: i.uid, n: i.name, p: row.p };
    out[cupTopPath(i.k)] = top;
  }
  return i.signedUp ? out : { ...out, ...cupEntry(i.k, i.uid, ts) };
}

/** The player's row and the number go together. The server counts, so of two players at the same moment both are in. */
const cupEntry = (k: string, uid: Uid, ts: ServerStamp) => ({ [cupEntryPath(k, uid)]: ts, [cupCountPath(k)]: PLUS_ONE });

/** Signs the player up for a cup, which only says that they are coming: every ranked game in its hours counts. */
export function cupSignUpUpdate(k: string, uid: Uid, ts: ServerStamp): Record<string, unknown> {
  return { ...cupEntry(k, uid, ts), [cupStampPath(uid)]: { at: ts } };
}
/** Takes that back. Nobody can who has points in the cup. */
export function cupTakeBackUpdate(k: string, uid: Uid): Record<string, unknown> {
  return { [cupEntryPath(k, uid)]: null, [cupCountPath(k)]: MINUS_ONE };
}

// Willow's lineage.

/** One write of a lineage (§4.19), made from what the device last read or wrote. */
export interface LineageWrite {
  /** The version the device is in step with; 0 where there is no row. The write makes it one more. */
  v: number;
  on: boolean;
  /** The slots that changed: the lesson as it is now, or null where it was dropped. */
  slots: Readonly<Record<string, Omit<LineageLesson, 'at'> | null>>;
}

/** The switch, the next version, the time, and each changed lesson with the same time. */
export function lineageUpdate(uid: Uid, w: LineageWrite, ts: ServerStamp): Record<string, unknown> {
  if (!Number.isSafeInteger(w.v) || w.v < 0) throw new Error(`contract: bad lineage version ${shown(w.v)}`);
  const row = lineagePath(uid);
  const out: Record<string, unknown> = { [`${row}/on`]: w.on, [`${row}/v`]: w.v + 1, [`${row}/at`]: ts };
  for (const [slot, l] of Object.entries(w.slots)) {
    out[`${row}/e/${seg('lineage slot', LINEAGE_SLOT_RE, slot)}`] = l === null ? null : { k: l.k, m: l.m, n: l.n, g: l.g, u: l.u, at: ts };
  }
  return out;
}

// Disputes.

export interface RankedDisputeInput extends LockClears {
  mid: MatchId;
  meta: Pick<MatchMeta, 'a' | 'b'>;
  /** The disputer. */
  by: Uid;
  seq: number;
  why: DisputeWhy;
  /**
   * True when the match has no dispute yet: it then counts against both players.
   * False when the opponent has disputed already: only the dispute and its
   * record are written.
   */
  first: boolean;
}

/**
 * firebase's increment(1) and increment(-1), spelled out because this file imports
 * nothing at runtime (a test keeps them equal). The rules see the resulting number.
 */
const PLUS_ONE: ServerStamp = Object.freeze({ '.sv': Object.freeze({ increment: 1 }) });
const MINUS_ONE: ServerStamp = Object.freeze({ '.sv': Object.freeze({ increment: -1 }) });

/**
 * What a player writes at disputePath(). It names the version that replayed the match: an older app
 * that the same player has still open somewhere finds a mismatch in every game of this version, and
 * the rules don't let that one end it.
 */
export function resultDispute(d: { seq: number; why: DisputeWhy }, ts: ServerStamp): Stamped<ResultDispute> {
  return { seq: d.seq, why: d.why, at: ts, v: PROTOCOL_VERSION };
}

/**
 * A ranked dispute: the dispute itself and its record for the admins, and, for
 * the match's first one, +1 open dispute for both players and the marker that
 * keeps this pair apart until a ruling. Never rate-limited. The counts go up on
 * the server, because a player can't read its opponent's.
 */
export function rankedDisputeUpdate(d: RankedDisputeInput, ts: ServerStamp): Record<string, unknown> {
  const { a, b } = d.meta;
  if (otherPlayer(d.meta, d.by) === '') throw new Error(`contract: ${shown(d.by)} is not in this match`);
  const out: Record<string, unknown> = {
    [disputePath(d.mid, d.by)]: resultDispute(d, ts),
    [disputeRecordPath(d.mid, d.by)]: disputeRecord(d, 'ranked', ts),
  };
  if (d.first) {
    out[rkDzPath(a)] = { n: PLUS_ONE, m: d.mid };
    out[rkDzPath(b)] = { n: PLUS_ONE, m: d.mid };
    out[rkPzPath(a, b)] = d.mid;
    out[rkPzPath(b, a)] = d.mid;
  }
  return { ...out, ...lockDeletes(d, d.first) };
}

/** The record carries only what the dispute carries, so nothing optional can ever block a dispute. */
function disputeRecord(
  d: { mid: MatchId; by: Uid; seq: number; why: DisputeWhy },
  k: MatchMode,
  ts: ServerStamp,
): Stamped<Omit<DisputeRecord, 'x' | 'rv'>> {
  return { m: d.mid, u: d.by, k, why: d.why, seq: d.seq, at: ts };
}

export interface DisputeRecordInput {
  mid: MatchId;
  /** The disputer; its dispute is already written, with this seq and why. */
  by: Uid;
  seq: number;
  why: DisputeWhy;
  /** utcDay(serverNow()). */
  day: number;
  /** rate/{by}/disp as just read, null when there is none. */
  rate: { readonly d: number; readonly n: number } | null;
}

/**
 * The record of a casual dispute, with the stamp that limits such records. Write
 * it after the dispute, which it can never block, and only when an account is
 * involved (the rules refuse a record of two guests).
 */
export function disputeRecordUpdate(d: DisputeRecordInput, ts: ServerStamp): Record<string, unknown> {
  return {
    [disputeRecordPath(d.mid, d.by)]: disputeRecord(d, 'casual', ts),
    [disputeRatePath(d.by)]: { at: ts, d: d.day, n: countOfDay(d.rate, d.day), x: d.mid },
  };
}

export interface DisputeReviewInput {
  mid: MatchId;
  /** Whose dispute. */
  uid: Uid;
  /** The admin. */
  by: Uid;
  r: DisputeVerdict;
  note?: string;
  /** A fresh push id for the mod/log entry. */
  log: string;
}

function checkedNote(note: string): string {
  if (note.length > RULING_NOTE_MAX_LEN) throw new Error(`contract: a note is at most ${RULING_NOTE_MAX_LEN} characters`);
  return note;
}

/** An admin's review of one dispute record, with its log entry. All a casual dispute ever gets. */
export function disputeReviewUpdate(d: DisputeReviewInput, ts: ServerStamp): Record<string, unknown> {
  const review: Stamped<DisputeReview> = { by: uidSeg(d.by), r: d.r, at: ts, log: d.log };
  if (d.note !== undefined) review.note = checkedNote(d.note);
  return {
    [disputeReviewPath(d.mid, d.uid)]: review,
    [modLogPath(d.log)]: { by: d.by, act: 'review', tgt: disputeRecordKey(d.mid, d.uid), at: ts },
  };
}

export interface RulingInput {
  mid: MatchId;
  meta: RankedMeta;
  /** The admin. */
  by: Uid;
  /** The winner, or '' to uphold the no contest. On a match the admin played itself the rules take only '', and not on a dispute it raised itself. */
  w: Uid | '';
  note?: string;
  /** A fresh push id for the ruling's mod/log entry. */
  log: string;
  /**
   * A disputed match: both rk/dz rows as just read, and a fresh push id for the
   * log entry of each. Both counts go down by one and the pair marker goes. Null
   * for a maxseq or stale void, which counted nothing and marked nobody.
   */
  disputed: { readonly dz: Seats<DzRow>; readonly logs: Seats<string> } | null;
  /** Reviews of this match's dispute records. */
  reviews?: ReadonlyArray<Omit<DisputeReviewInput, 'mid' | 'by'>>;
  /**
   * Apply the rating change in the same update; needs a winner. Without it the
   * admin must send applyUpdate() next: no player's client will, because their
   * rk/pend locks went with the dispute or void.
   */
  apply?: Omit<ApplyInputs, 'mid' | 'by' | 'meta' | 'result' | keyof LockClears>;
}

/**
 * An admin's ruling on a ranked no contest: a disputed match, or a maxseq or
 * stale void after the start marker. The ruling, each changed count and each
 * review have their own mod/log entry, which the rules require in the same
 * update.
 */
export function rulingUpdate(r: RulingInput, ts: ServerStamp): Record<string, unknown> {
  const { mid, meta, by, w } = r;
  if (w !== '' && otherPlayer(meta, w) === '') throw new Error(`contract: the winner ${shown(w)} is not in this match`);
  const logIds = [r.log, ...(r.disputed ? [r.disputed.logs.a, r.disputed.logs.b] : []), ...(r.reviews ?? []).map((v) => v.log)];
  if (new Set(logIds).size !== logIds.length) throw new Error('contract: every log entry of a ruling needs its own id');
  const ruling: Stamped<Ruling> = { w, by: uidSeg(by), at: ts, log: r.log };
  if (r.note !== undefined) ruling.note = checkedNote(r.note);
  const out: Record<string, unknown> = {
    [rulingPath(mid)]: ruling,
    [modLogPath(r.log)]: { by, act: 'ruling', tgt: mid, w, at: ts },
  };
  if (r.disputed) {
    for (const seat of ['a', 'b'] as const) {
      const uid = meta[seat];
      const old = r.disputed.dz[seat];
      const log = r.disputed.logs[seat];
      // The admin's own count names this match: the rules let it go one lower only in the ruling of the match it names.
      const row: DzRow = { n: Math.max(0, old.n - 1), m: uid === by ? mid : old.m, log };
      out[rkDzPath(uid)] = row;
      out[modLogPath(log)] = { by, act: 'dz', tgt: uid, n: row.n, at: ts };
    }
    out[rkPzPath(meta.a, meta.b)] = null;
    out[rkPzPath(meta.b, meta.a)] = null;
  }
  for (const v of r.reviews ?? []) Object.assign(out, disputeReviewUpdate({ ...v, mid, by }, ts));
  if (r.apply) {
    Object.assign(out, applyUpdate({ ...r.apply, mid, by, meta, result: { ruling: { w } }, clearPend: false, active: null }, ts));
  }
  return out;
}

// /config.

/** An admin flips a switch, with its mod/log entry. */
export function configFlagUpdate<F extends ConfigFlag>(
  flag: F,
  value: ConfigFlags[F],
  by: Uid,
  log: string,
  ts: ServerStamp,
): Record<string, unknown> {
  return {
    [configFlagPath(flag)]: value,
    [modLogPath(log)]: { by: uidSeg(by), act: 'flag', tgt: flag, v: value, at: ts },
  };
}

/** An admin writes a slot of the news, with its mod/log entry. Taking one down is writing it with an `end` that has passed. */
export function newsUpdate(slot: NewsSlot, row: Omit<NewsRow, 'log'>, by: Uid, log: string, ts: ServerStamp): Record<string, unknown> {
  const { t, b, go, from, end } = row;
  return {
    [newsPath(slot)]: { t, b, ...(go === undefined ? {} : { go }), from, end, log } satisfies NewsRow,
    [modLogPath(log)]: { by: uidSeg(by), act: 'news', tgt: slot, t, end, at: ts },
  };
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
 * this value, because it is part of the state and of its digest.
 */
export function onlineGameConfig(limits: Limits = LIMITS): GameConfig {
  return {
    pregameMs: limits.ancientMs,
    clock: {
      delayMs: limits.clockDelayMs,
      turnMs: limits.turnClockMs,
      answerMs: limits.answerClockMs,
      ropeMs: limits.ropeMs,
      extraMs: limits.extraTimeMs,
      extraMax: limits.extraTimeMax,
      quickTurns: limits.quickTurns,
      addedMs: limits.addedSecondMs,
      idleMs: limits.idleMs,
      gameMs: limits.gameClockMs,
    },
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

/** A player has disputed the match: nothing in it counts unless an admin rules so. */
export function isDisputed(result: Pick<MatchResult, 'dispute'> | null | undefined): boolean {
  return !!result?.dispute;
}

/** Its players have nothing left to do about the ratings: applied, void or disputed. From then on rk/pend lets them go. */
export function isSettled(result: MatchResult | null | undefined): boolean {
  return !!result?.applied || !!result?.void || isDisputed(result);
}

/** The server time from which a claim is final without anybody's ok. Until then it can be disputed. */
export function finalAt(claim: Pick<ResultClaim, 'at'>, limits: Pick<Limits, 'disputeWindowMs'> = LIMITS): number {
  return claim.at + limits.disputeWindowMs;
}

/**
 * Decides the outcome from the result node (FINAL v2). A claim is final when no
 * dispute exists and one of: its reason is final at once (a forfeit, or a
 * concede); the claimer's opponent wrote ok; or finalAt() has come. Each of
 * these is write-once or grows with time, and a dispute may only come before
 * them, so a result that is final stays final.
 */
export function matchOutcome(
  meta: Pick<MatchMeta, 'a' | 'b'>,
  result: MatchResult | null | undefined,
  now: number,
  limits: Pick<Limits, 'disputeWindowMs'> = LIMITS,
): Outcome {
  if (!result) return { kind: 'open' };
  if (isDisputed(result)) return { kind: 'nocontest', why: 'dispute' };
  if (result.void) return { kind: 'nocontest', why: result.void.why };
  const claim = result.claim;
  if (!claim) return { kind: 'open' };
  const decided = { w: claim.w, why: claim.why };
  if ((FINAL_AT_ONCE_WHYS as readonly ClaimWhy[]).includes(claim.why)) return { kind: 'final', ...decided };
  const other = otherPlayer(meta, claim.by);
  if (other !== '' && result.ok?.[other] !== undefined) return { kind: 'final', ...decided };
  if (now >= finalAt(claim, limits)) return { kind: 'final', ...decided };
  return { kind: 'claimed', ...decided };
}
