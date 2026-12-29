// The social contract: Realtime Database paths, value shapes, ring sizes,
// vocabularies and multi-path updates for chat, friends, direct messages,
// blocks, reports and moderation.
//
// The prose spec is docs/multiplayer/SOCIAL.md; a test keeps its tables equal
// to this file. Accounts, ranked play, matches, disputes (mod/disputes) and
// /config are in contract.ts.
//
// This file has no runtime imports (the imports below are type-only), so plain
// Node 24 loads it through type stripping, e.g. from tools/rules/. Keep it that
// way: no enums, namespaces, parameter properties, value imports or
// import.meta.env here.
import type { Uid } from '../game/actions/types';
import type { ConfigLimits, MatchId, NewsSlot, ServerStamp, Stamped } from './contract';

// ---------------------------------------------------------------------------
// Rings. A chat is a head `<base>/h`, which counts its messages, and a ring of
// slots `<base>/m/k0` … `k{size - 1}`. Message s (1, 2, 3, …) goes into slot
// k{s % size}, so message s + size overwrites message s: history is bounded and
// nothing has to clean it up.

/**
 * Slots per ring. The rules compute slot keys from these, so they are compiled
 * into the rules, never read from /config. Treat them as fixed once live.
 */
export interface Rings {
  /** chat/g/m: the lobby. */
  readonly lobby: number;
  /** dm/{lo}/{hi}/m: one pair's direct messages. */
  readonly dm: number;
  /** mchat/{mid}/m: one match's chat. */
  readonly mchat: number;
}

export const LOBBY_RING = 500;
export const DM_RING = 100;
export const MCHAT_RING = 32;
/** Production ring sizes. */
export const RINGS: Rings = Object.freeze({ lobby: LOBBY_RING, dm: DM_RING, mchat: MCHAT_RING });
/**
 * Small rings for emulator tests, so a test wraps one in a few writes. Build
 * the test rules from these and pass the same object to the update builders.
 */
export const TEST_RINGS: Rings = Object.freeze({ lobby: 8, dm: 4, mchat: 4 });

// ---------------------------------------------------------------------------
// Query caps: the largest limitToLast(n) the rules allow on each list.

/** Lobby messages, on chat/g/m: orderByChild('s').limitToLast(n). */
export const LOBBY_WINDOW_MAX = 50;
/** One thread's messages, on dm/{lo}/{hi}/m: orderByChild('s').limitToLast(n). */
export const DM_WINDOW_MAX = 50;
/** A player's chats with players who aren't friends, on dml/{uid}: orderByChild('at').limitToLast(n). */
export const DM_LIST_QUERY_MAX = 50;
/** Incoming friend requests, on freq/{me}: orderByChild('at').limitToLast(n). */
export const FREQ_QUERY_MAX = 50;
/** Reports, on mod/reports: orderByChild('at').limitToLast(n). */
export const REPORTS_QUERY_MAX = 100;
/** Mod-log entries, on mod/log: orderByChild('at').limitToLast(n). */
export const MODLOG_QUERY_MAX = 200;

// ---------------------------------------------------------------------------
// Fixed bounds. The tunable ones are /config keys (FEATURE_LIMITS below).

/** No message is longer than this, whatever /config/limits says. */
export const TEXT_HARD_MAX = 500;
/** Longest `why` of a mute, ranked ban or premium, and longest `note` of a report. */
export const NOTE_MAX_LEN = 200;
/** Longest `x` in a rate row: every uid, match id and report id fits. */
export const RATE_TARGET_MAX_LEN = 128;
/** The end time of a mute, ranked ban or premium that never ends: 9999-12-31 23:59:59 UTC. */
export const SANCTION_FOREVER = 253_402_300_799_000;
/** The mute lengths staff can pick; the fourth choice is SANCTION_FOREVER. */
export const MUTE_MS = Object.freeze({ h1: 3_600_000, h24: 86_400_000, d7: 604_800_000 });
/** Clients hide friend requests older than this (30 days); the recipient's client deletes them. */
export const REQUEST_MAX_AGE_MS = 2_592_000_000;

// ---------------------------------------------------------------------------
// Formats. The rules use the same formats.

/** contract.ts UID_RE, repeated because this file imports nothing at runtime (a test keeps them equal). */
export const SOCIAL_UID_RE = /^[A-Za-z0-9]{1,128}$/;
/** RTDB push ids: match ids (contract.ts MATCH_ID_RE, kept equal by a test), report ids and mod-log ids. */
export const PUSH_ID_RE = /^[-0-9A-Za-z_]{20}$/;
/** A ring slot key, k0 … k999. Never an integer key, which val() would turn into an array. */
export const SLOT_RE = /^k[0-9]{1,3}$/;
/** UTF-16 code units from `first` to `last`, both included. */
export type CodeRange = readonly [first: number, last: number];
/**
 * What a message never contains: the C0 controls (line breaks, tab, NUL,
 * escape), DEL and the C1 controls, and U+2027-202F, which holds the line and
 * paragraph separators, the direction overrides and the narrow space that
 * browsers put into formatted times (clients turn that one into a plain space
 * before they check the text).
 */
export const TEXT_NEVER_RANGES: readonly CodeRange[] = Object.freeze([
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x2027, 0x202f],
] as const);
/** What is not enough on its own: all of the above, and every space and zero-width character. */
export const TEXT_BLANK_RANGES: readonly CodeRange[] = Object.freeze([
  [0x0000, 0x0020],
  [0x007f, 0x00a0],
  [0x1680, 0x1680],
  [0x2000, 0x2010],
  [0x2027, 0x202f],
  [0x205f, 0x2070],
  [0x3000, 0x3000],
  [0xfefe, 0xff00],
] as const);
/**
 * The inside of a regex class, with the characters themselves instead of
 * escapes. A rules regex reads \n, \x1f and \u0000 as the plain letters and has
 * no \s, so an escape would silently open the rules (VERDICT-P1 A13). Nor can its
 * ranges begin or end with a line end or an invisible format character, which is
 * why some of the ranges above reach one character past the group they are for.
 */
function classOf(ranges: readonly CodeRange[]): string {
  const ch = String.fromCharCode;
  return ranges.map(([first, last]) => (first === last ? ch(first) : `${ch(first)}-${ch(last)}`)).join('');
}
/**
 * Message text: one line with at least one visible character. Its length is
 * checked apart. The source has no escapes, so a rule can use it as it is.
 */
export const TEXT_RE = new RegExp(`^[^${classOf(TEXT_NEVER_RANGES)}]*[^${classOf(TEXT_BLANK_RANGES)}][^${classOf(TEXT_NEVER_RANGES)}]*$`);

// ---------------------------------------------------------------------------
// Vocabularies.

/**
 * What rate/{uid}/{kind} counts: lobby posts, in-match messages, direct
 * messages, new chats with players who aren't friends, friend requests,
 * reports, blocks, casual dispute records and challenges to friends
 * (disputeRecordUpdate and challengeUpdate of contract.ts write `disp` and `chal`).
 */
export const RATE_KINDS = ['chat', 'mchat', 'dm', 'dmn', 'fr', 'rep', 'blk', 'disp', 'chal'] as const;
export type RateKind = (typeof RATE_KINDS)[number];

/** The preset in-match messages. Stored as ':gg:' (emoteText); guests and muted players may send only these. */
export const EMOTES = ['gg', 'gl', 'hf', 'wp', 'hi', 'ty', 'sorry', 'oops', 'nice', 'wow', 'hmm', 'ouch'] as const;
export type Emote = (typeof EMOTES)[number];
/** The stored form of an emote. */
export const EMOTE_RE = new RegExp(`^:(${EMOTES.join('|')}):$`);

/** What a report is about: a lobby message, a direct message, an in-match message, a username, or a player's conduct in a match. */
export const REPORT_KINDS = ['lobby', 'dm', 'mchat', 'name', 'player'] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];
export const REPORT_WHYS = ['spam', 'abuse', 'cheat', 'name', 'other'] as const;
export type ReportWhy = (typeof REPORT_WHYS)[number];
/** How staff closed a report (done.r). */
export const REPORT_RESULTS = ['acted', 'dismissed'] as const;
export type ReportResult = (typeof REPORT_RESULTS)[number];
/**
 * The evidence each kind of report carries, next to by, k, tgt, why, at and the
 * optional note. The rules check it against the stored data and refuse every
 * other evidence field, so a quote nobody checked can never look checked.
 */
export const REPORT_FIELDS = Object.freeze({
  lobby: ['slot', 's', 'q'],
  dm: ['lo', 'hi', 'slot', 's', 'q'],
  mchat: ['mid', 'slot', 's', 'q'],
  name: ['q'],
  player: ['mid'],
} as const satisfies Record<ReportKind, readonly string[]>);

/**
 * What a mod/log entry records: a mute, its end, a deleted lobby message, a
 * ranked ruling, a dispute review, an edited dispute count, a ranked ban (and
 * its early end), a flipped switch, a piece of news, and premium given or ended.
 * contract.ts writes ruling, review, dz, flag and news.
 */
export const MOD_ACTS = ['mute', 'unmute', 'del', 'ruling', 'review', 'dz', 'rban', 'flag', 'news', 'prem'] as const;
export type ModAct = (typeof MOD_ACTS)[number];
/** What each act's entry carries next to by, act, tgt and at. Exactly these: the rules refuse any other field. */
export const MOD_ACT_FIELDS = Object.freeze({
  mute: ['mu', 'why'],
  unmute: ['mu', 'why'],
  del: ['s', 'slot', 'q'],
  ruling: ['w'],
  review: [],
  dz: ['n'],
  rban: ['until', 'why'],
  flag: ['v'],
  news: ['t', 'end'],
  prem: ['until', 'why'],
} as const satisfies Record<ModAct, readonly string[]>);

/**
 * The limits in /config that each feature needs: ranked matches, and the acts of each rate kind,
 * whose first two are the shortest time between two acts and the most acts on one UTC day. For the
 * rules and for the client a feature with a missing limit is closed; a test compares this with what
 * the rules read. The values live in the /config seed, never here.
 */
export const FEATURE_LIMITS = Object.freeze({
  ranked: ['maxGap', 'rankedPerDay', 'pairPerDay', 'pairingsPerDay', 'maxOpenDisputes'],
  chat: ['chatMs', 'chatDay', 'chatMaxLen', 'chatMinAgeMs', 'lobbyGapMs', 'lobbySoftDay', 'lobbySlowGapMs'],
  mchat: ['mchatMs', 'mchatDay', 'mchatMaxLen', 'mchatOpenMs'],
  dm: ['dmMs', 'dmDay', 'dmMaxLen'],
  dmn: ['dmnMs', 'dmnDay'],
  fr: ['frMs', 'frDay'],
  rep: ['repMs', 'repDay'],
  blk: ['blkMs', 'blkDay'],
  disp: ['dispMs', 'dispDay'],
  chal: ['chalMs', 'chalDay', 'chalAgainMs'],
} as const satisfies Record<RateKind | 'ranked', readonly (keyof ConfigLimits)[]>);

// ---------------------------------------------------------------------------
// Value shapes, as read back from the database. Every `at` is written with
// serverTimestamp() and must equal the server's `now` (rules check it).

/** rate/{uid}/{kind}: the player's last act of one kind and how many there were that day. */
export interface RateRow {
  at: number;
  /** UTC day number of `at` (contract.ts utcDay). */
  d: number;
  /** Acts of this kind on day d, the last one included. */
  n: number;
  /** The act's one target: the partner (dm, dmn), match (mchat, disp), recipient (fr), report id (rep), blocked player (blk) or challenged friend (chal). */
  x?: string;
}
/** rate/{uid} as a whole: one row per kind used so far. */
export type RateRows = Partial<Record<RateKind, RateRow>>;

/** chat/g/h: the lobby's head. */
export interface LobbyHead {
  /** Sequence number of the newest post; 0 before the first. Never reset. */
  s: number;
  at: number;
  /** UTC day number of the newest post. */
  d: number;
  /** Posts on day d, by everyone. */
  dn: number;
}
/** The first value of chat/g/h, written once from the console. Until then nobody can post. */
export const LOBBY_HEAD_SEED: LobbyHead = Object.freeze({ s: 0, at: 0, d: 0, dn: 0 });

/** chat/g/m/{slot}: a lobby message. */
export interface LobbyMessage {
  s: number;
  by: Uid;
  /** The author's username when it was posted (profiles/{by}/n). */
  n: string;
  t: string;
  at: number;
  /** The staff badge; the rules accept it only from staff. */
  st?: true;
}

/** mchat/{mid}/h and dm/{lo}/{hi}/h: the head of a match's chat or of a DM thread. */
export interface ThreadHead {
  s: number;
  /** Who wrote message s. */
  by: Uid;
  at: number;
}
/** mchat/{mid}/m/{slot} and dm/{lo}/{hi}/m/{slot}: one message. */
export interface ThreadMessage {
  s: number;
  by: Uid;
  /** Text, or in a match an emote (parseEmote). */
  t: string;
  at: number;
}

/** friends/{u}/{f}: f is u's friend since `at`. Always written and deleted in both directions. */
export interface FriendValue {
  at: number;
}
/** freq/{to}/{from}: a pending friend request. */
export interface RequestValue {
  at: number;
  /** The sender's username. */
  n: string;
}
/** blocks/{u}/{b}: u blocks b. */
export interface BlockValue {
  at: number;
}
/**
 * prefs/{u}: frOff true means nobody may send u friend requests; onlyFriends true means that only
 * friends write to u, and u only to friends. A missing row means both false.
 */
export interface PrefsValue {
  frOff: boolean;
  onlyFriends: boolean;
}

/**
 * dml/{u}/{o}: u's chat with o, a player who isn't u's friend, as of its newest message. The
 * writer of a message between the two writes both rows, so each row equals the thread's head.
 */
export interface DmListRow {
  s: number;
  /** Who wrote message s. */
  by: Uid;
  /** o's username when message s was written (profiles/{o}/n). */
  n: string;
  at: number;
}

/** mod/s/{uid}: the player's mute. It is over once `mu` is at or before now. */
export interface MuteValue {
  /** End time in ms; SANCTION_FOREVER for a permanent mute. */
  mu: number;
  /** The reason, shown to the player. */
  why: string;
  at: number;
  /** The mod/log entry of the act that wrote this. */
  log: string;
}
/** mod/rb/{uid}: the player's ranked ban. It is over once `until` is at or before now. */
export interface RankedBanValue {
  until: number;
  why: string;
  at: number;
  log: string;
}
/** premium/{uid}: the player's premium membership. It is over once `until` is at or before now. */
export interface PremiumValue {
  /** End time in ms; SANCTION_FOREVER for good. Ended early, it is the moment it was ended. */
  until: number;
  /** The admin who gave it or ended it. */
  by: Uid;
  /** Why it was given or ended. */
  why: string;
  at: number;
  /** The mod/log entry of the act that wrote this. */
  log: string;
}

/** mod/reports/{id}/done: how staff closed the report. Written once. */
export interface ReportDone {
  by: Uid;
  r: ReportResult;
  at: number;
}
interface ReportBase {
  by: Uid;
  /** The reported player. */
  tgt: Uid;
  why: ReportWhy;
  /** The reporter's own words; nothing checks them. */
  note?: string;
  at: number;
  done?: ReportDone;
}
/** mod/reports/{id}. `q` is the quoted text (for `name`, the username), which the rules compared with the stored one. */
export type ReportValue = ReportBase &
  (
    | { k: 'lobby'; slot: string; s: number; q: string }
    | { k: 'dm'; lo: Uid; hi: Uid; slot: string; s: number; q: string }
    | { k: 'mchat'; mid: MatchId; slot: string; s: number; q: string }
    | { k: 'name'; q: string }
    | { k: 'player'; mid: MatchId }
  );

interface LogBase {
  by: Uid;
  at: number;
}
/**
 * mod/log/{id}: create-only. `tgt` is a uid, except for ruling (a match id),
 * review (a dispute record's key, `{mid}_{uid}`), flag (the switch's name) and
 * news (its slot).
 */
export type ModLogEntry = LogBase &
  (
    | { act: 'mute' | 'unmute'; tgt: Uid; mu: number; why: string }
    | { act: 'del'; tgt: Uid; s: number; slot: string; q: string }
    | { act: 'ruling'; tgt: MatchId; w: Uid | '' }
    | { act: 'review'; tgt: string }
    | { act: 'dz'; tgt: Uid; n: number }
    | { act: 'rban'; tgt: Uid; until: number; why: string }
    | { act: 'flag'; tgt: string; v: boolean | string }
    | { act: 'news'; tgt: NewsSlot; t: string; end: number }
    | { act: 'prem'; tgt: Uid; until: number; why: string }
  );

// ---------------------------------------------------------------------------
// Checks. Every path and update builder throws on a malformed id, so bad data
// can never address another node.

function show(v: unknown): string {
  return JSON.stringify(String(v).slice(0, 40));
}
function uidSeg(uid: Uid): Uid {
  if (typeof uid !== 'string' || !SOCIAL_UID_RE.test(uid)) throw new Error(`social: bad uid ${show(uid)}`);
  return uid;
}
function pushSeg(id: string, what: string): string {
  if (typeof id !== 'string' || !PUSH_ID_RE.test(id)) throw new Error(`social: bad ${what} ${show(id)}`);
  return id;
}
function isSeq(s: unknown): s is number {
  return typeof s === 'number' && Number.isSafeInteger(s) && s >= 1;
}
function seqOf(s: number): number {
  if (!isSeq(s)) throw new Error(`social: bad message number ${show(s)}`);
  return s;
}
/** A UTC day number. A time in ms or s passed by mistake is far out of range. */
function dayOf(day: number): number {
  if (!Number.isSafeInteger(day) || day < 1 || day >= 1_000_000) throw new Error(`social: bad day number ${show(day)}`);
  return day;
}
function notSelf(me: Uid, other: Uid): void {
  if (uidSeg(me) === uidSeg(other)) throw new Error('social: the other player must not be yourself');
}

// ---------------------------------------------------------------------------
// Pure helpers.

/** The slot of message s in a ring of `size` slots: k{s % size}, the rules' `'k' + (s % size)`. */
export function ringSlot(s: number, size: number): string {
  if (!Number.isSafeInteger(size) || size < 1 || size > 1000) throw new Error(`social: bad ring size ${show(size)}`);
  return `k${seqOf(s) % size}`;
}

/**
 * True while message s has not been overwritten in a ring of `size` slots whose
 * newest message is `headS`. (Staff may still have deleted it.)
 */
export function ringHolds(s: number, headS: number, size: number): boolean {
  return isSeq(s) && s <= headS && s > headS - size;
}

/**
 * The messages in ring slots read with val() ({k0: …, k7: …}), oldest first.
 * val() lists slots by key, which is not their order. Keys that are not slots
 * and values without a message number are dropped; the other fields are not
 * checked again, because the rules checked them when they were written.
 */
export function ringMessages<T extends { s: number }>(raw: unknown): T[] {
  if (raw === null || typeof raw !== 'object') return [];
  const out: T[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (!SLOT_RE.test(key) || value === null || typeof value !== 'object') continue;
    if (isSeq((value as { s?: unknown }).s)) out.push(value as T);
  }
  return out.sort((x, y) => x.s - y.s);
}

/** The two ids of a DM thread in path order: lo < hi as JavaScript compares strings (digits, A-Z, a-z). */
export function dmPair(u: Uid, v: Uid): { lo: Uid; hi: Uid } {
  notSelf(u, v);
  return u < v ? { lo: u, hi: v } : { lo: v, hi: u };
}

/**
 * True for text the rules accept as a message: 1 to maxLen UTF-16 units (never
 * more than TEXT_HARD_MAX), on one line, with something visible in it. Pass the
 * /config limit (chatMaxLen, mchatMaxLen or dmMaxLen).
 */
export function isMessageText(v: unknown, maxLen: number = TEXT_HARD_MAX): v is string {
  return typeof v === 'string' && v.length <= Math.min(maxLen, TEXT_HARD_MAX) && TEXT_RE.test(v);
}

/** An emote as stored: ':gg:'. */
export function emoteText(emote: Emote): string {
  if (!EMOTES.includes(emote)) throw new Error(`social: bad emote ${show(emote)}`);
  return `:${emote}:`;
}
/** The emote a message holds, or null when it is text. */
export function parseEmote(t: unknown): Emote | null {
  const m = typeof t === 'string' ? EMOTE_RE.exec(t) : null;
  return m ? (m[1] as Emote) : null;
}

/**
 * The rate row to write for the next act: one more on the same UTC day, or the
 * day's first. `prev` is the stored row of the same kind, or null.
 */
export function rateStamp(prev: RateRow | null | undefined, day: number, ts: ServerStamp, x?: string): Stamped<RateRow> {
  const row: Stamped<RateRow> = { at: ts, d: dayOf(day), n: prev && prev.d === day ? prev.n + 1 : 1 };
  if (x !== undefined) row.x = x;
  return row;
}

/**
 * True when the lobby's next post must wait limits/lobbySlowGapMs instead of
 * limits/lobbyGapMs after the last one: the day already has `softDay`
 * (limits/lobbySoftDay) posts. The head rule computes the same from `dn`.
 */
export function isSlowMode(head: Pick<LobbyHead, 'd' | 'dn'>, day: number, softDay: number): boolean {
  return head.d === day && head.dn >= softDay;
}

/** The mod-log id of lobby message s's deletion: g{s}. One message is deleted at most once, because s is never reused. */
export function delLogId(s: number): string {
  return `g${seqOf(s)}`;
}

// ---------------------------------------------------------------------------
// Paths, from the database root.

export const RATE_ROOT = 'rate';
export const LOBBY_CHAT_ROOT = 'chat/g';
export const MCHAT_ROOT = 'mchat';
export const DM_ROOT = 'dm';
export const DM_LIST_ROOT = 'dml';
export const FRIENDS_ROOT = 'friends';
export const FREQ_ROOT = 'freq';
export const BLOCKS_ROOT = 'blocks';
export const PREFS_ROOT = 'prefs';
export const MUTES_ROOT = 'mod/s';
export const RANKED_BANS_ROOT = 'mod/rb';
export const REPORTS_ROOT = 'mod/reports';
export const MODLOG_ROOT = 'mod/log';
export const ADMINS_ROOT = 'admins';
export const MODS_ROOT = 'mods';
export const PREMIUM_ROOT = 'premium';

export function ratesPath(uid: Uid): string {
  return `${RATE_ROOT}/${uidSeg(uid)}`;
}
export function ratePath(uid: Uid, kind: RateKind): string {
  if (!RATE_KINDS.includes(kind)) throw new Error(`social: bad rate kind ${show(kind)}`);
  return `${ratesPath(uid)}/${kind}`;
}

export function lobbyHeadPath(): string {
  return `${LOBBY_CHAT_ROOT}/h`;
}
export function lobbyMessagesPath(): string {
  return `${LOBBY_CHAT_ROOT}/m`;
}
/** The slot that message s takes. */
export function lobbyMessagePath(s: number, rings: Rings = RINGS): string {
  return `${lobbyMessagesPath()}/${ringSlot(s, rings.lobby)}`;
}

export function mchatPath(mid: MatchId): string {
  return `${MCHAT_ROOT}/${pushSeg(mid, 'match id')}`;
}
export function mchatHeadPath(mid: MatchId): string {
  return `${mchatPath(mid)}/h`;
}
export function mchatMessagesPath(mid: MatchId): string {
  return `${mchatPath(mid)}/m`;
}
export function mchatMessagePath(mid: MatchId, s: number, rings: Rings = RINGS): string {
  return `${mchatMessagesPath(mid)}/${ringSlot(s, rings.mchat)}`;
}

/** The pair's one thread. The two uids may come in either order. */
export function dmPath(u: Uid, v: Uid): string {
  const { lo, hi } = dmPair(u, v);
  return `${DM_ROOT}/${lo}/${hi}`;
}
export function dmHeadPath(u: Uid, v: Uid): string {
  return `${dmPath(u, v)}/h`;
}
export function dmMessagesPath(u: Uid, v: Uid): string {
  return `${dmPath(u, v)}/m`;
}
export function dmMessagePath(u: Uid, v: Uid, s: number, rings: Rings = RINGS): string {
  return `${dmMessagesPath(u, v)}/${ringSlot(s, rings.dm)}`;
}
/** A player's chats with players who aren't friends: read it as orderByChild('at').limitToLast(n), n <= DM_LIST_QUERY_MAX. */
export function dmListPath(uid: Uid): string {
  return `${DM_LIST_ROOT}/${uidSeg(uid)}`;
}
export function dmListRowPath(uid: Uid, other: Uid): string {
  notSelf(uid, other);
  return `${dmListPath(uid)}/${other}`;
}

export function friendsPath(uid: Uid): string {
  return `${FRIENDS_ROOT}/${uidSeg(uid)}`;
}
export function friendPath(uid: Uid, friend: Uid): string {
  return `${friendsPath(uid)}/${uidSeg(friend)}`;
}
/** The player's incoming requests. */
export function requestsPath(to: Uid): string {
  return `${FREQ_ROOT}/${uidSeg(to)}`;
}
export function requestPath(to: Uid, from: Uid): string {
  return `${requestsPath(to)}/${uidSeg(from)}`;
}
export function blocksPath(uid: Uid): string {
  return `${BLOCKS_ROOT}/${uidSeg(uid)}`;
}
export function blockPath(uid: Uid, blocked: Uid): string {
  return `${blocksPath(uid)}/${uidSeg(blocked)}`;
}
export function prefsPath(uid: Uid): string {
  return `${PREFS_ROOT}/${uidSeg(uid)}`;
}

export function mutePath(uid: Uid): string {
  return `${MUTES_ROOT}/${uidSeg(uid)}`;
}
export function rankedBanPath(uid: Uid): string {
  return `${RANKED_BANS_ROOT}/${uidSeg(uid)}`;
}
export function reportPath(id: string): string {
  return `${REPORTS_ROOT}/${pushSeg(id, 'report id')}`;
}
export function reportDonePath(id: string): string {
  return `${reportPath(id)}/done`;
}
/** mod/log/{id}: a push id, or delLogId(s) for a deleted lobby message. Push ids that begin with g are refused. */
export function modLogPath(id: string): string {
  if (typeof id === 'string' && /^g[1-9][0-9]{0,15}$/.test(id)) return `${MODLOG_ROOT}/${id}`;
  return `${MODLOG_ROOT}/${actLogId(id)}`;
}
export function adminPath(uid: Uid): string {
  return `${ADMINS_ROOT}/${uidSeg(uid)}`;
}
export function modPath(uid: Uid): string {
  return `${MODS_ROOT}/${uidSeg(uid)}`;
}
export function premiumPath(uid: Uid): string {
  return `${PREMIUM_ROOT}/${uidSeg(uid)}`;
}

/** A log id for any act but `del`: a push id that can't be taken for a deletion's g{s}. */
function actLogId(id: string): string {
  if (typeof id === 'string' && id.startsWith('g')) throw new Error(`social: bad log id ${show(id)}`);
  return pushSeg(id, 'log id');
}

// ---------------------------------------------------------------------------
// Multi-path updates. Pass each result to update(ref(db), …) as ONE update;
// `ts` is firebase's serverTimestamp(). Each map is complete: the rate row or
// log entry that the rules demand with the act is always in it. Each value is a
// whole row: never split one into paths to its fields, because a field left out
// keeps its old value and the rules judge the finished row.

/** What every rate-limited update needs. */
export interface RateInput {
  /** The writer: the signed-in player, auth.uid. */
  by: Uid;
  /** The whole rate/{by} node as last read (null before the first stamp); the builder picks its own kind. */
  rates: RateRows | null;
  /** Today's UTC day number by the server's clock: utcDay(serverNow()). */
  day: number;
}

function stamp(p: RateInput, kind: RateKind, ts: ServerStamp, x?: string): Record<string, unknown> {
  return { [ratePath(p.by, kind)]: rateStamp(p.rates?.[kind], p.day, ts, x) };
}
function textOf(t: string): string {
  if (!isMessageText(t)) throw new Error(`social: a message is one line of 1 to ${TEXT_HARD_MAX} characters with something visible in it`);
  return t;
}
/** Quoted text equals the stored one, so a later, stricter TEXT_RE must not stop anyone from reporting or deleting it. */
function quoteOf(q: string): string {
  if (typeof q !== 'string' || q === '' || q.length > TEXT_HARD_MAX) throw new Error(`social: a quote is the stored text, 1 to ${TEXT_HARD_MAX} characters`);
  return q;
}
function nameOf(n: string): string {
  if (typeof n !== 'string' || n === '') throw new Error('social: a username is needed');
  return n;
}
function nextSeq(head: { s: number } | null): number {
  if (head === null) return 1;
  return head.s === 0 ? 1 : seqOf(head.s) + 1;
}

export interface LobbyPostInput extends RateInput {
  /** Your username, exactly as in profiles/{by}/n. */
  n: string;
  t: string;
  /** chat/g/h as just read. While it is missing the lobby is closed. */
  head: Pick<LobbyHead, 's' | 'd' | 'dn'>;
  /** Show the staff badge (staff only). */
  st?: boolean;
}

/** A lobby post: the head moves to the next number, the message takes its slot, and rate/{by}/chat is stamped. */
export function lobbyPostUpdate(p: LobbyPostInput, ts: ServerStamp, rings: Rings = RINGS): Record<string, unknown> {
  if (!p.head) throw new Error('social: the lobby has no head yet (LOBBY_HEAD_SEED)');
  const s = nextSeq(p.head);
  const d = dayOf(p.day);
  const head: Stamped<LobbyHead> = { s, at: ts, d, dn: p.head.d === d ? p.head.dn + 1 : 1 };
  const message: Stamped<LobbyMessage> = { s, by: uidSeg(p.by), n: nameOf(p.n), t: textOf(p.t), at: ts };
  if (p.st) message.st = true;
  return {
    [lobbyHeadPath()]: head,
    [lobbyMessagePath(s, rings)]: message,
    ...stamp(p, 'chat', ts),
  };
}

export interface DmInput extends RateInput {
  /** The player it goes to. */
  to: Uid;
  t: string;
  /** dm/{lo}/{hi}/h as last read; null when the pair has no messages yet. */
  head: Pick<ThreadHead, 's'> | null;
}

/** A direct message to a friend: the thread's head, its slot, and rate/{by}/dm stamped for this partner. */
export function dmUpdate(p: DmInput, ts: ServerStamp, rings: Rings = RINGS): Record<string, unknown> {
  const s = nextSeq(p.head);
  const head: Stamped<ThreadHead> = { s, by: uidSeg(p.by), at: ts };
  const message: Stamped<ThreadMessage> = { s, by: p.by, t: textOf(p.t), at: ts };
  return {
    [dmHeadPath(p.by, p.to)]: head,
    [dmMessagePath(p.by, p.to, s, rings)]: message,
    ...stamp(p, 'dm', ts, p.to),
  };
}

export interface DmChatInput extends DmInput {
  /** Your username, exactly as in profiles/{by}/n. */
  n: string;
  /** The other player's username, exactly as in profiles/{to}/n. */
  toName: string;
}

/**
 * A direct message to a player who isn't a friend, in a chat that the writer's list already has
 * (dml/{by}/{to} exists): dmUpdate() and both rows of the list, each with the other one's name.
 */
export function dmListedUpdate(p: DmChatInput, ts: ServerStamp, rings: Rings = RINGS): Record<string, unknown> {
  const s = nextSeq(p.head);
  const mine: Stamped<DmListRow> = { s, by: uidSeg(p.by), n: nameOf(p.toName), at: ts };
  const theirs: Stamped<DmListRow> = { s, by: p.by, n: nameOf(p.n), at: ts };
  return {
    ...dmUpdate(p, ts, rings),
    [dmListRowPath(p.by, p.to)]: mine,
    [dmListRowPath(p.to, p.by)]: theirs,
  };
}

/** The first message of a new chat with a player who isn't a friend: dmListedUpdate() and rate/{by}/dmn stamped for this partner. */
export function dmFirstUpdate(p: DmChatInput, ts: ServerStamp, rings: Rings = RINGS): Record<string, unknown> {
  return { ...dmListedUpdate(p, ts, rings), ...stamp(p, 'dmn', ts, p.to) };
}

export interface MchatInput extends RateInput {
  mid: MatchId;
  /** Typed text, or an emote as emoteText() gives it. */
  t: string;
  /** mchat/{mid}/h as last read; null when the match has no messages yet. */
  head: Pick<ThreadHead, 's'> | null;
}

/** An in-match message: the chat's head, its slot, and rate/{by}/mchat stamped for this match. */
export function mchatUpdate(p: MchatInput, ts: ServerStamp, rings: Rings = RINGS): Record<string, unknown> {
  const s = nextSeq(p.head);
  const head: Stamped<ThreadHead> = { s, by: uidSeg(p.by), at: ts };
  const message: Stamped<ThreadMessage> = { s, by: p.by, t: textOf(p.t), at: ts };
  return {
    [mchatHeadPath(p.mid)]: head,
    [mchatMessagePath(p.mid, s, rings)]: message,
    ...stamp(p, 'mchat', ts, p.mid),
  };
}

export interface RequestInput extends RateInput {
  to: Uid;
  /** Your username, exactly as in profiles/{by}/n. */
  n: string;
}

/** A friend request, with rate/{by}/fr stamped for its recipient. */
export function requestUpdate(p: RequestInput, ts: ServerStamp): Record<string, unknown> {
  notSelf(p.by, p.to);
  const request: Stamped<RequestValue> = { at: ts, n: nameOf(p.n) };
  return { [requestPath(p.to, p.by)]: request, ...stamp(p, 'fr', ts, p.to) };
}

/** Accepts `from`'s request: both friends entries appear, and both requests go (the second clears a crossing one). */
export function acceptUpdate(by: Uid, from: Uid, ts: ServerStamp): Record<string, unknown> {
  notSelf(by, from);
  const friend: Stamped<FriendValue> = { at: ts };
  return {
    [friendPath(by, from)]: friend,
    [friendPath(from, by)]: { ...friend },
    [requestPath(by, from)]: null,
    [requestPath(from, by)]: null,
  };
}

/** Declines `from`'s request. */
export function declineUpdate(by: Uid, from: Uid): Record<string, unknown> {
  notSelf(by, from);
  return { [requestPath(by, from)]: null };
}

/** Takes back your request to `to`. */
export function cancelUpdate(by: Uid, to: Uid): Record<string, unknown> {
  notSelf(by, to);
  return { [requestPath(to, by)]: null };
}

/** Ends a friendship, in both directions. */
export function removeUpdate(by: Uid, friend: Uid): Record<string, unknown> {
  notSelf(by, friend);
  return { [friendPath(by, friend)]: null, [friendPath(friend, by)]: null };
}

export interface BlockInput extends RateInput {
  /** The player to block. */
  uid: Uid;
}

/** Blocks a player: also ends the friendship and deletes requests both ways. Deleting what is not there is allowed. */
export function blockUpdate(p: BlockInput, ts: ServerStamp): Record<string, unknown> {
  notSelf(p.by, p.uid);
  const block: Stamped<BlockValue> = { at: ts };
  return {
    [blockPath(p.by, p.uid)]: block,
    ...removeUpdate(p.by, p.uid),
    [requestPath(p.by, p.uid)]: null,
    [requestPath(p.uid, p.by)]: null,
    ...stamp(p, 'blk', ts, p.uid),
  };
}

/** Lifts a block. The friendship does not come back by itself. */
export function unblockUpdate(by: Uid, uid: Uid): Record<string, unknown> {
  notSelf(by, uid);
  return { [blockPath(by, uid)]: null };
}

/**
 * Your two switches, both at once: incoming friend requests off (frOff true), and messages with
 * players who aren't friends off (onlyFriends true).
 */
export function prefsUpdate(by: Uid, frOff: boolean, onlyFriends: boolean): Record<string, unknown> {
  if (typeof frOff !== 'boolean' || typeof onlyFriends !== 'boolean') throw new Error('social: frOff and onlyFriends are true or false');
  const prefs: PrefsValue = { frOff, onlyFriends };
  return { [prefsPath(by)]: prefs };
}

/** A report. For a message, `s` and `q` are the message's own `s` and `t`; for a name, `q` is the username. */
export type ReportInput = RateInput & {
  /** push(ref(db, REPORTS_ROOT)).key. */
  id: string;
  /** The reported player: the message's author, the name's owner or your opponent. */
  tgt: Uid;
  why: ReportWhy;
  note?: string;
} & (
    | { k: 'lobby' | 'dm'; s: number; q: string }
    | { k: 'mchat'; mid: MatchId; s: number; q: string }
    | { k: 'name'; q: string }
    | { k: 'player'; mid: MatchId }
  );

/** Files a report with its evidence, and rate/{by}/rep stamped for this report id. */
export function reportUpdate(p: ReportInput, ts: ServerStamp, rings: Rings = RINGS): Record<string, unknown> {
  notSelf(p.by, p.tgt);
  if (!REPORT_WHYS.includes(p.why)) throw new Error(`social: bad report reason ${show(p.why)}`);
  const base: Stamped<ReportBase> = { by: p.by, tgt: p.tgt, why: p.why, at: ts };
  if (p.note !== undefined && p.note !== '') base.note = noteOf(p.note, 'note');
  let report: Stamped<ReportValue>;
  switch (p.k) {
    case 'lobby':
      report = { ...base, k: 'lobby', slot: ringSlot(p.s, rings.lobby), s: p.s, q: quoteOf(p.q) };
      break;
    case 'dm':
      report = { ...base, k: 'dm', ...dmPair(p.by, p.tgt), slot: ringSlot(p.s, rings.dm), s: p.s, q: quoteOf(p.q) };
      break;
    case 'mchat':
      report = { ...base, k: 'mchat', mid: pushSeg(p.mid, 'match id'), slot: ringSlot(p.s, rings.mchat), s: p.s, q: quoteOf(p.q) };
      break;
    case 'name':
      report = { ...base, k: 'name', q: nameOf(p.q) };
      break;
    case 'player':
      report = { ...base, k: 'player', mid: pushSeg(p.mid, 'match id') };
      break;
    default:
      throw new Error(`social: bad report kind ${show((p as { k?: unknown }).k)}`);
  }
  return { [reportPath(p.id)]: report, ...stamp(p, 'rep', ts, p.id) };
}

/** Closes a report (staff). Written once. */
export function reportDoneUpdate(id: string, by: Uid, r: ReportResult, ts: ServerStamp): Record<string, unknown> {
  if (!REPORT_RESULTS.includes(r)) throw new Error(`social: bad report result ${show(r)}`);
  const done: Stamped<ReportDone> = { by: uidSeg(by), r, at: ts };
  return { [reportDonePath(id)]: done };
}

function noteOf(v: string, what: string): string {
  if (typeof v !== 'string' || v.length > NOTE_MAX_LEN) throw new Error(`social: ${what} is at most ${NOTE_MAX_LEN} characters`);
  return v;
}
/** The reason of a new sanction. The player reads it, so it can't be blank. */
function reasonOf(why: string): string {
  if (typeof why !== 'string' || why.trim() === '') throw new Error('social: a sanction needs a reason');
  return noteOf(why, 'the reason');
}
/** The end of a new sanction or premium. A length passed instead of an end time is far too small. */
function endOf(end: number): number {
  if (!Number.isSafeInteger(end) || end < 1_000_000_000_000 || end > SANCTION_FOREVER) {
    throw new Error(`social: an end is a time in ms, at most SANCTION_FOREVER, got ${show(end)}`);
  }
  return end;
}

/** Ends a mute or a ranked ban early. */
export interface LiftInput {
  /** The staff member, auth.uid. */
  by: Uid;
  /** The sanctioned player. */
  uid: Uid;
  /** Optional reason; stored as '' when left out. */
  why?: string;
  /** push(ref(db, MODLOG_ROOT)).key. */
  log: string;
}
export interface MuteInput extends LiftInput {
  /** End time in ms: serverNow() + one of MUTE_MS, or SANCTION_FOREVER. */
  mu: number;
  why: string;
}
export interface RbanInput extends LiftInput {
  /** End time in ms, at most SANCTION_FOREVER. */
  until: number;
  why: string;
}

/** A sanction and its log entry. They name each other: `log` is the entry's id, and both hold the same end and reason. */
function sanctionUpdate(
  path: string,
  act: 'mute' | 'unmute' | 'rban',
  p: LiftInput,
  end: { mu: number | ServerStamp } | { until: number | ServerStamp },
  why: string,
  ts: ServerStamp,
): Record<string, unknown> {
  notSelf(p.by, p.uid);
  const log = actLogId(p.log);
  return {
    [path]: { ...end, why, at: ts, log },
    [modLogPath(log)]: { by: p.by, act, tgt: p.uid, ...end, why, at: ts },
  };
}

/** Mutes a player until `mu` (staff), with its log entry. */
export function muteUpdate(p: MuteInput, ts: ServerStamp): Record<string, unknown> {
  return sanctionUpdate(mutePath(p.uid), 'mute', p, { mu: endOf(p.mu) }, reasonOf(p.why), ts);
}
/** Ends a mute now (staff): `mu` is the server's now, which is how the rules tell it from a mute. */
export function unmuteUpdate(p: LiftInput, ts: ServerStamp): Record<string, unknown> {
  return sanctionUpdate(mutePath(p.uid), 'unmute', p, { mu: ts }, noteOf(p.why ?? '', 'the reason'), ts);
}
/** Bans a player from ranked until `until` (admins), with its log entry. */
export function rbanUpdate(p: RbanInput, ts: ServerStamp): Record<string, unknown> {
  return sanctionUpdate(rankedBanPath(p.uid), 'rban', p, { until: endOf(p.until) }, reasonOf(p.why), ts);
}
/** Ends a ranked ban now (admins): `until` is the server's now. The act is `rban` too. */
export function unrbanUpdate(p: LiftInput, ts: ServerStamp): Record<string, unknown> {
  return sanctionUpdate(rankedBanPath(p.uid), 'rban', p, { until: ts }, noteOf(p.why ?? '', 'the reason'), ts);
}

/** Ends premium early (admins). Unlike a sanction, an admin may do it to itself, and the reason is required: it is in the log. */
export interface EndPremiumInput {
  /** The admin, auth.uid. */
  by: Uid;
  /** The player. */
  uid: Uid;
  why: string;
  /** push(ref(db, MODLOG_ROOT)).key. */
  log: string;
}
export interface PremiumInput extends EndPremiumInput {
  /** End time in ms, at most SANCTION_FOREVER. */
  until: number;
}

/** premium/{uid} and its log entry: `log` is the entry's id, and both hold the same end and reason. */
function premiumRows(p: EndPremiumInput, until: number | ServerStamp, ts: ServerStamp): Record<string, unknown> {
  if (typeof p.why !== 'string' || p.why.trim() === '') throw new Error('social: premium is given and ended with a reason');
  const why = noteOf(p.why, 'the reason');
  const log = actLogId(p.log);
  return {
    [premiumPath(p.uid)]: { until, by: uidSeg(p.by), why, at: ts, log },
    [modLogPath(log)]: { by: p.by, act: 'prem', tgt: p.uid, until, why, at: ts },
  };
}

/** Gives `uid` premium until `until` (admins), with its log entry. A running membership is replaced: that is how it is changed. */
export function premiumUpdate(p: PremiumInput, ts: ServerStamp): Record<string, unknown> {
  return premiumRows(p, endOf(p.until), ts);
}
/** Ends `uid`'s premium now (admins): `until` is the server's now. The act is `prem` too. */
export function endPremiumUpdate(p: EndPremiumInput, ts: ServerStamp): Record<string, unknown> {
  return premiumRows(p, ts, ts);
}

export interface DeleteInput {
  /** The staff member, auth.uid. */
  by: Uid;
  /** The message as stored: the rules compare all three fields with its slot. */
  msg: Pick<LobbyMessage, 's' | 'by' | 't'>;
}

/** Deletes a lobby message (staff). Its log entry keeps the author and the text. */
export function deleteUpdate(p: DeleteInput, ts: ServerStamp, rings: Rings = RINGS): Record<string, unknown> {
  const { s, t } = p.msg;
  const entry: Stamped<ModLogEntry> = {
    by: uidSeg(p.by),
    act: 'del',
    tgt: uidSeg(p.msg.by),
    s,
    slot: ringSlot(s, rings.lobby),
    q: quoteOf(t),
    at: ts,
  };
  return { [lobbyMessagePath(s, rings)]: null, [modLogPath(delLogId(s))]: entry };
}
