// The admins' side of disputes (CONTRACT.md §4.13, §6.12; PLAN §3.6): the list of dispute
// records, what a review reads, the review of one dispute, and the ruling on a ranked no contest.
// The Disputes tab (admin/disputes) shows it; match/replay/ReplayModel judges the match.
//
// Every act is one update with its mod/log entries, made by a builder of contract.ts, and goes
// out only while there is a connection, as the moderation acts do (net/mod.ts). A ruling that
// names a winner carries the rating change in the same update: no player's client applies it,
// because their rk/pend locks went with the dispute.
//
// The rules decide what is allowed. A disputer's words (why, seq, its diagnostics) are evidence,
// not truth: the verdict comes from the replay.

import type { Uid } from '../game/actions/types';
import { applyRanked } from '../match/online/ranked';
import { applyConfigOf, configOf, limitsOf, readConfig } from './config';
import {
  DISPUTES_QUERY_MAX,
  DISPUTES_ROOT,
  DISPUTE_REVIEWS,
  DISPUTE_WHYS,
  MATCH_MODES,
  RULING_NOTE_MAX_LEN,
  configPath,
  disputeRecordKey,
  disputeRecordPath,
  disputeReviewUpdate,
  isMatchId,
  isRankedMeta,
  isUid,
  matchPath,
  profilePath,
  ratingPath,
  rkDzPath,
  rkPairPath,
  rkPzPath,
  rulingUpdate,
  utcDay,
  walletPath,
  type DisputeDiagnostics,
  type DisputeReview,
  type DisputeVerdict,
  type DisputeWhy,
  type DzRow,
  type MatchId,
  type MatchMeta,
  type MatchMode,
  type MatchResult,
  type PairRow,
  type RankedMeta,
  type RatingRow,
  type RulingInput,
  type Seats,
  type WalletRow,
} from './contract';
import { isPermissionDenied } from './matchmaking';
import { MOD_TEXT, READ_TIMEOUT_MS, type ListSource, type ModContext, type ModResult } from './mod';
import { MODLOG_ROOT, rankedBanPath } from './social-contract';

/** Every sentence of this file that somebody can see. */
export const DISPUTES_TEXT = {
  noteLong: `A note has at most ${RULING_NOTE_MAX_LEN} characters.`,
  reviewed: 'The review is saved.',
  reviewedAlready: 'Somebody has reviewed this dispute already.',
  reviewRefused: 'That was refused. Your admin role may have been taken away.',
  notRanked: 'Only a ranked match gets a ruling. A casual dispute gets a review.',
  notRulable: 'Nothing here waits for a ruling: this match has no dispute, and no void a ruling can decide.',
  gone: 'This match is gone: it can no longer be ruled on.',
  ruledAlready: 'Somebody has ruled on this match already.',
  ruleRefused: 'That was refused. Your admin role may have been taken away. Read the match again.',
  upheld: 'The ruling is saved: the no contest stands.',
  ruled: (name: string) => `The ruling is saved: ${name} wins, and the ratings have changed.`,
  ruledLater: (name: string) => `The ruling is saved: ${name} wins. The ratings have changed too, in a second update.`,
  ruledNoApply: (name: string, why: string) =>
    `The ruling is saved: ${name} wins. The ratings have not changed yet (${why}). No player's game will change them: use "Apply the rating change" later.`,
  applied: 'The ratings have changed.',
  appliedAlready: 'The ratings had changed already.',
  applyNothing: 'There is no rating change to make: the ruling does not name a winner.',
  applyFailed: "The ratings could not be changed. Try again later.",
  /** An admin's own ranked match: the rules give it no winner to name (CONTRACT §4.13). */
  own: 'This is your own match: another admin can name a winner.',
  /** …and no ruling at all once it disputed the match itself. */
  ownDisputed: 'You disputed this game yourself: another admin must rule on it.',
} as const;

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (row: Raw, key: string): string | null => (typeof row[key] === 'string' ? (row[key] as string) : null);
const num = (row: Raw, key: string): number | null => (typeof row[key] === 'number' && Number.isFinite(row[key]) ? (row[key] as number) : null);

// ── The list ──────────────────────────────────────────────────────────────────

/** mod/disputes/{mid}_{uid}, as an admin reads it. */
export interface DisputeRow {
  /** {mid}_{uid}: the record's key, and the `tgt` of its review's log entry. */
  readonly key: string;
  readonly mid: MatchId;
  /** The disputer. */
  readonly uid: Uid;
  readonly mode: MatchMode;
  /** What the disputer's client says failed, and at which move: its words, not a verdict. */
  readonly why: DisputeWhy;
  readonly seq: number;
  /** When the dispute was written: it waits for a review from then on. */
  readonly at: number;
  /** What the disputer's client saw, when it sent it. */
  readonly x: DisputeDiagnostics | null;
  /** The review; null while the dispute is open. */
  readonly rv: DisputeReview | null;
}

function recordOf(key: string, row: unknown): DisputeRow | null {
  if (!isObject(row)) return null;
  const [m, u, k, why, seq, at] = [str(row, 'm'), str(row, 'u'), str(row, 'k'), str(row, 'why'), num(row, 'seq'), num(row, 'at')];
  if (!isMatchId(m) || !isUid(u) || key !== disputeRecordKey(m, u) || seq === null || at === null) return null;
  if (!(MATCH_MODES as readonly unknown[]).includes(k) || !(DISPUTE_WHYS as readonly unknown[]).includes(why)) return null;
  const x = isObject(row.x) && typeof row.x.v === 'number' ? (row.x as unknown as DisputeDiagnostics) : null;
  const rv = isObject(row.rv) ? row.rv : null;
  const review = rv && str(rv, 'by') !== null && num(rv, 'at') !== null && (DISPUTE_REVIEWS as readonly unknown[]).includes(rv.r)
    ? (rv as unknown as DisputeReview)
    : null;
  return { key, mid: m, uid: u, mode: k as MatchMode, why: why as DisputeWhy, seq, at, x, rv: review };
}

/**
 * The records of a query's val(): open ones first, the one that has waited longest first; then
 * reviewed ones, the newest review first. Malformed rows are left out.
 */
export function disputesOf(raw: unknown): DisputeRow[] {
  if (!isObject(raw)) return [];
  const rows: DisputeRow[] = [];
  for (const [key, row] of Object.entries(raw)) {
    const record = recordOf(key, row);
    if (record) rows.push(record);
  }
  const open = rows.filter((r) => !r.rv).sort((x, y) => x.at - y.at || (x.key < y.key ? -1 : 1));
  const done = rows.filter((r) => r.rv).sort((x, y) => y.rv!.at - x.rv!.at || (x.key < y.key ? -1 : 1));
  return [...open, ...done];
}

/**
 * The newest DISPUTES_QUERY_MAX records, and older ones a page at a time: by `at`, at most
 * DISPUTES_QUERY_MAX at once, the only reads of the list the rules allow (admins only).
 */
export const DISPUTES_LIST: ListSource<DisputeRow> = {
  minRole: 'admin',
  query: ({ limitToLast, orderByChild, query, ref }, { client }) => query(ref(client.db, DISPUTES_ROOT), orderByChild('at'), limitToLast(DISPUTES_QUERY_MAX)),
  rows: (raw) => disputesOf(raw),
  older: {
    by: 'at',
    page: DISPUTES_QUERY_MAX,
    query: ({ endAt, limitToLast, orderByChild, query, ref }, { client }, { at, key }, size) =>
      query(ref(client.db, DISPUTES_ROOT), orderByChild('at'), endAt(at, key), limitToLast(size)),
  },
};

/** One player's disputes in the list. */
export interface Disputer {
  readonly uid: Uid;
  readonly total: number;
  readonly open: number;
  /** Reviewed, and the review found the replay did not support it. */
  readonly rejected: number;
  readonly ranked: number;
  /** The newest. */
  readonly last: number;
}

/** Who disputes often: every disputer of `rows`, the most disputes first. */
export function disputersOf(rows: readonly DisputeRow[]): Disputer[] {
  const by = new Map<Uid, { total: number; open: number; rejected: number; ranked: number; last: number }>();
  for (const r of rows) {
    const d = by.get(r.uid) ?? { total: 0, open: 0, rejected: 0, ranked: 0, last: 0 };
    d.total += 1;
    if (!r.rv) d.open += 1;
    if (r.rv?.r === 'rejected') d.rejected += 1;
    if (r.mode === 'ranked') d.ranked += 1;
    d.last = Math.max(d.last, r.at);
    by.set(r.uid, d);
  }
  return [...by.entries()]
    .map(([uid, d]) => ({ uid, ...d }))
    .sort((x, y) => y.total - x.total || y.rejected - x.rejected || y.last - x.last || (x.uid < y.uid ? -1 : 1));
}

// ── Who waits ─────────────────────────────────────────────────────────────────

/** A player of an open ranked dispute. */
export interface WaitingPlayer {
  readonly uid: Uid;
  /** rk/dz/{uid}/n: its ranked games that wait for a ruling; null when it can't be read. */
  readonly open: number | null;
  /** It can't join the ranked queue until a ruling: open >= maxOpenDisputes. */
  readonly paused: boolean;
  /** Its open ranked disputes in the list (as disputer or opponent), the longest waiting first. */
  readonly mids: readonly MatchId[];
  /** When the oldest of them was disputed. */
  readonly since: number;
}

export interface WaitingRead {
  /** config/limits/maxOpenDisputes; null when /config has none (then nobody counts as paused here). */
  readonly max: number | null;
  /** Paused players first, then the others; each group the longest waiting first. */
  readonly players: readonly WaitingPlayer[];
}

/** Rejects after `ms` without an answer, so that nothing waits for ever. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

async function value(ctx: Pick<ModContext, 'client'>, path: string): Promise<unknown> {
  const { get, ref } = ctx.client.sdk.database;
  return (await within(get(ref(ctx.client.db, path)), READ_TIMEOUT_MS)).val();
}

/** `path`'s value, or undefined when it can't be read. */
async function maybe(ctx: Pick<ModContext, 'client'>, path: string): Promise<unknown> {
  try {
    return await value(ctx, path);
  } catch (error) {
    console.warn(`[scape] ${path} could not be read:`, error);
    return undefined;
  }
}

function dzOf(v: unknown): DzRow | null {
  return isObject(v) && typeof v.n === 'number' && typeof v.m === 'string' ? (v as unknown as DzRow) : null;
}

function playersOf(meta: unknown): { readonly a: Uid; readonly b: Uid } | null {
  return isObject(meta) && isUid(meta.a) && isUid(meta.b) && meta.a !== meta.b ? { a: meta.a, b: meta.b } : null;
}

/**
 * Both players of every open ranked dispute in `rows`, with their count of games that wait for a
 * ruling: open disputes close the ranked queue (maxOpenDisputes stop a player), so the tab shows
 * first whom they keep out of ranked. Reads each such match's meta and each player's rk/dz once.
 * Never rejects: what can't be read counts as unknown.
 */
export async function readWaiting(ctx: Pick<ModContext, 'client'>, rows: readonly DisputeRow[]): Promise<WaitingRead> {
  const open = rows.filter((r) => r.mode === 'ranked' && !r.rv);
  const since = new Map<MatchId, number>();
  for (const r of open) since.set(r.mid, Math.min(since.get(r.mid) ?? r.at, r.at));
  const [config, ...metas] = await Promise.all([
    configOf(ctx.client).first(),
    ...[...since.keys()].map(async (mid) => [mid, playersOf(await maybe(ctx, `${matchPath(mid)}/meta`))] as const),
  ]);
  const max = limitsOf(config, 'maxOpenDisputes')?.maxOpenDisputes ?? null;
  const mids = new Map<Uid, MatchId[]>();
  for (const [mid, players] of metas) {
    // A match that is gone still names its disputer in the record.
    const uids = players ? [players.a, players.b] : open.filter((r) => r.mid === mid).map((r) => r.uid);
    for (const uid of uids) mids.set(uid, [...(mids.get(uid) ?? []), mid]);
  }
  const counts = await Promise.all([...mids.keys()].map(async (uid) => [uid, dzOf(await maybe(ctx, rkDzPath(uid)))] as const));
  const players = counts.map(([uid, dz]): WaitingPlayer => {
    const own = (mids.get(uid) ?? []).sort((x, y) => since.get(x)! - since.get(y)!);
    const n = dz?.n ?? null;
    return { uid, open: n, paused: max !== null && n !== null && n >= max, mids: own, since: since.get(own[0])! };
  });
  players.sort((x, y) => Number(y.paused) - Number(x.paused) || x.since - y.since || (x.uid < y.uid ? -1 : 1));
  return { max, players };
}

// ── One case ──────────────────────────────────────────────────────────────────

/** Everything the review of one match reads. */
export interface CaseRead {
  readonly mid: MatchId;
  /** matches/{mid} as read with val() (the whole match, for the replay); null when it is gone. */
  readonly match: unknown;
  readonly meta: MatchMeta | null;
  /** The dispute records of the match, a's first. */
  readonly records: readonly DisputeRow[];
  /** Ranked: rk/dz of each player (null: none), by uid. Empty for a casual match. */
  readonly dz: Readonly<Record<Uid, DzRow | null>>;
  /** Ranked: rk/pz/{uid}/{opponent} of each player (null: none), by uid. Empty for a casual match. */
  readonly pz: Readonly<Record<Uid, string | null>>;
}

/**
 * Reads match `mid` whole, its dispute records, and for a ranked match both players' counts and
 * pair markers. `disputers` are tried for records when the match is gone and its meta can't say
 * who played. Rejects when the match can't be read (for example: the admin role is gone).
 */
export async function readCase(ctx: Pick<ModContext, 'client'>, mid: MatchId, disputers: readonly Uid[] = []): Promise<CaseRead> {
  const match = await value(ctx, matchPath(mid));
  const meta = isObject(match) && playersOf(match.meta) ? (match.meta as unknown as MatchMeta) : null;
  const uids = meta ? [meta.a, meta.b] : [...new Set(disputers)];
  const records = (await Promise.all(uids.map(async (uid) => recordOf(disputeRecordKey(mid, uid), await maybe(ctx, disputeRecordPath(mid, uid))))))
    .filter((r): r is DisputeRow => r !== null);
  const dz: Record<Uid, DzRow | null> = {};
  const pz: Record<Uid, string | null> = {};
  if (meta && isRankedMeta(meta)) {
    const [da, db, pa, pb] = await Promise.all([
      maybe(ctx, rkDzPath(meta.a)), maybe(ctx, rkDzPath(meta.b)), maybe(ctx, rkPzPath(meta.a, meta.b)), maybe(ctx, rkPzPath(meta.b, meta.a)),
    ]);
    dz[meta.a] = dzOf(da);
    dz[meta.b] = dzOf(db);
    pz[meta.a] = typeof pa === 'string' ? pa : null;
    pz[meta.b] = typeof pb === 'string' ? pb : null;
  }
  return { mid, match: isObject(match) ? match : null, meta, records, dz, pz };
}

// ── The acts ──────────────────────────────────────────────────────────────────

/** A fresh mod/log id, made on this page, as push(ref(db, MODLOG_ROOT)).key. */
function logId(ctx: ModContext): string | null {
  const { push, ref } = ctx.client.sdk.database;
  return push(ref(ctx.client.db, MODLOG_ROOT)).key;
}

/** Sends one update. 'refused' when the rules said no; other failures throw. */
async function send(ctx: ModContext, updates: Record<string, unknown>): Promise<'ok' | 'refused'> {
  const { ref, update } = ctx.client.sdk.database;
  try {
    await update(ref(ctx.client.db), updates);
    return 'ok';
  } catch (error) {
    if (isPermissionDenied(error)) return 'refused';
    throw error;
  }
}

/** A note as it will be stored (undefined when empty), or the sentence that says what is wrong with it. */
function noteOf(note: string): { readonly note: string | undefined } | { readonly text: string } {
  const text = note.trim();
  if (text.length > RULING_NOTE_MAX_LEN) return { text: DISPUTES_TEXT.noteLong };
  return { note: text === '' ? undefined : text };
}

/**
 * Reviews one dispute: the admin's verdict on it, an optional note, and the log entry, in one
 * update. Once per dispute, by an admin. All a casual dispute ever gets; a ranked one is reviewed
 * with its ruling (ruleMatch). Never rejects.
 */
export async function reviewDispute(
  ctx: ModContext,
  record: Pick<DisputeRow, 'mid' | 'uid'>,
  r: DisputeVerdict,
  note = '',
): Promise<ModResult> {
  if (!ctx.presence.isConnected()) return { ok: false, text: MOD_TEXT.offline };
  const checked = noteOf(note);
  if ('text' in checked) return { ok: false, text: checked.text };
  const log = logId(ctx);
  if (log === null) return { ok: false, text: MOD_TEXT.failed };
  try {
    const sent = await send(ctx, disputeReviewUpdate({ mid: record.mid, uid: record.uid, by: ctx.uid, r, note: checked.note, log }, ctx.client.sdk.database.serverTimestamp()));
    if (sent === 'ok') return { ok: true, text: DISPUTES_TEXT.reviewed };
  } catch (error) {
    console.warn('[scape] a dispute review could not be written:', error);
    return { ok: false, text: MOD_TEXT.failed };
  }
  const again = recordOf(disputeRecordKey(record.mid, record.uid), await maybe(ctx, disputeRecordPath(record.mid, record.uid)));
  return { ok: false, text: again?.rv ? DISPUTES_TEXT.reviewedAlready : DISPUTES_TEXT.reviewRefused };
}

/** What an admin decides about a ranked no contest. */
export interface RulingChoice {
  readonly mid: MatchId;
  /** The winner, or '' to uphold the no contest. */
  readonly w: Uid | '';
  readonly note?: string;
  /** The verdict on each open dispute record of the match, by disputer; 'unclear' for one not given. */
  readonly reviews?: Readonly<Record<Uid, DisputeVerdict>>;
  /** Players' names, for the sentence that answers. */
  readonly names?: Readonly<Record<Uid, string>>;
}

export type RulingAnswer = ModResult & {
  /** The rating change landed with the ruling or right after it. */
  readonly applied: boolean;
};

/** How often the ruling with its apply is read and sent, before the ruling goes alone. */
export const RULING_TRIES = 2;

/** Everything a ruling reads, just before it is sent. */
interface RulingRead {
  readonly meta: RankedMeta;
  readonly result: MatchResult;
  readonly head: boolean;
  readonly dz: Seats<DzRow | null>;
  /** rk/pz/{a}/{b} and rk/pz/{b}/{a}. */
  readonly pz: Seats<unknown>;
  /** The open records of the match, by disputer. */
  readonly open: readonly Uid[];
}

async function readRuling(ctx: ModContext, mid: MatchId): Promise<RulingRead | ModResult> {
  const [meta, result, head] = await Promise.all([
    value(ctx, `${matchPath(mid)}/meta`),
    value(ctx, `${matchPath(mid)}/result`),
    value(ctx, `${matchPath(mid)}/head/seq`),
  ]);
  if (!isObject(meta) || !playersOf(meta)) return { ok: false, text: DISPUTES_TEXT.gone };
  if (!isRankedMeta(meta as unknown as MatchMeta)) return { ok: false, text: DISPUTES_TEXT.notRanked };
  const ranked = meta as unknown as RankedMeta;
  const res = (isObject(result) ? result : {}) as MatchResult;
  if (res.ruling) return { ok: false, text: DISPUTES_TEXT.ruledAlready };
  const disputers = isObject(res.dispute) ? Object.keys(res.dispute).filter(isUid) : [];
  const voidWhy = res.void?.why;
  if (disputers.length === 0 && !(typeof head === 'number' && (voidWhy === 'maxseq' || voidWhy === 'stale'))) {
    return { ok: false, text: DISPUTES_TEXT.notRulable };
  }
  const [da, db, pa, pb, ...records] = await Promise.all([
    value(ctx, rkDzPath(ranked.a)), value(ctx, rkDzPath(ranked.b)),
    value(ctx, rkPzPath(ranked.a, ranked.b)), value(ctx, rkPzPath(ranked.b, ranked.a)),
    ...disputers.map((uid) => value(ctx, disputeRecordPath(mid, uid))),
  ]);
  const open = disputers.filter((uid, i) => {
    const record = recordOf(disputeRecordKey(mid, uid), records[i]);
    return record !== null && !record.rv;
  });
  return { meta: ranked, result: res, head: typeof head === 'number', dz: { a: dzOf(da), b: dzOf(db) }, pz: { a: pa, b: pb }, open };
}

function ratingOf(v: unknown): RatingRow | null {
  if (!isObject(v)) return null;
  return ['r', 'g', 'w', 'l', 'st', 'bs', 'best', 'dd', 'dn', 'at'].every((k) => typeof v[k] === 'number') ? (v as unknown as RatingRow) : null;
}

function pairOf(v: unknown): PairRow | null {
  return isObject(v) && typeof v.d === 'number' && typeof v.n === 'number' && typeof v.m === 'string' ? (v as unknown as PairRow) : null;
}

function walletOf(v: unknown): WalletRow | null {
  return isObject(v) && typeof v.sp === 'number' && typeof v.fw === 'number' && typeof v.m === 'string' ? (v as unknown as WalletRow) : null;
}

type ApplyPart = NonNullable<RulingInput['apply']>;

/** What the rating change of a ruling reads (§6.12), as an admin, who can read both players' bans; or what is missing. */
async function readApply(ctx: ModContext, meta: RankedMeta): Promise<ApplyPart | string> {
  const now = ctx.serverNow();
  const banned = async (uid: Uid) => {
    const until = await value(ctx, `${rankedBanPath(uid)}/until`);
    return typeof until === 'number' && until > now;
  };
  const [ra, rb, na, nb, pa, pb, wa, wb, config, ba, bb] = await Promise.all([
    value(ctx, ratingPath(meta.a)), value(ctx, ratingPath(meta.b)),
    value(ctx, `${profilePath(meta.a)}/n`), value(ctx, `${profilePath(meta.b)}/n`),
    value(ctx, rkPairPath(meta.a, meta.b)), value(ctx, rkPairPath(meta.b, meta.a)),
    value(ctx, walletPath(meta.a)), value(ctx, walletPath(meta.b)),
    value(ctx, configPath()),
    banned(meta.a), banned(meta.b),
  ]);
  const ratings = { a: ratingOf(ra), b: ratingOf(rb) };
  if (!ratings.a || !ratings.b) return 'a ratings row is missing';
  if (typeof na !== 'string' || typeof nb !== 'string') return 'a username is missing';
  const cfg = applyConfigOf(readConfig(config));
  if (!cfg) return '/config lacks elo, season or sp';
  return {
    ratings: { a: ratings.a, b: ratings.b },
    names: { a: na, b: nb },
    pairs: { a: pairOf(pa), b: pairOf(pb) },
    wallets: { a: walletOf(wa), b: walletOf(wb) },
    config: cfg,
    day: utcDay(now),
    banned: { ...(ba ? { a: true } : {}), ...(bb ? { b: true } : {}) },
  };
}

/**
 * The ruling's update: the ruling and its log entry; for a disputed match both counts one lower,
 * each with its log entry, and the pair marker gone; a review of each open record; and, with
 * `apply`, the rating change. A marker that does not name this match is left alone: the rules
 * would refuse its delete, and with it the whole ruling.
 */
function rulingOf(ctx: ModContext, choice: RulingChoice, read: RulingRead, note: string | undefined, apply: ApplyPart | null): Record<string, unknown> {
  const { meta, result } = read;
  const ids: string[] = [];
  const fresh = (): string => {
    const id = logId(ctx);
    if (id === null) throw new Error('no log id');
    ids.push(id);
    return id;
  };
  const disputed = isObject(result.dispute) && Object.keys(result.dispute).length > 0;
  const input: RulingInput = {
    mid: choice.mid,
    meta,
    by: ctx.uid,
    w: choice.w,
    ...(note !== undefined ? { note } : {}),
    log: fresh(),
    disputed: disputed
      ? {
        // A row that is gone counts as this one dispute.
        dz: { a: read.dz.a ?? { n: 1, m: choice.mid }, b: read.dz.b ?? { n: 1, m: choice.mid } },
        logs: { a: fresh(), b: fresh() },
      }
      : null,
    reviews: read.open.map((uid) => ({ uid, r: choice.reviews?.[uid] ?? 'unclear', log: fresh() })),
    ...(apply ? { apply } : {}),
  };
  const updates = rulingUpdate(input, ctx.client.sdk.database.serverTimestamp());
  if (disputed) {
    if (read.pz.a !== choice.mid) delete updates[rkPzPath(meta.a, meta.b)];
    if (read.pz.b !== choice.mid) delete updates[rkPzPath(meta.b, meta.a)];
  }
  return updates;
}

/**
 * Rules on a ranked no contest: a disputed match, or a maxseq or stale void after the start. Reads
 * the match, both counts and markers, the open records and, when `choice.w` names a winner,
 * everything the rating change needs; then sends it all as one update (rulingUpdate with apply).
 * When that is refused it reads it all again and sends again; after RULING_TRIES refusals a ruling
 * that names a winner goes alone, and applyRanked() sends the rating change after it. Never
 * rejects.
 */
export async function ruleMatch(ctx: ModContext, choice: RulingChoice): Promise<RulingAnswer> {
  const no = (text: string): RulingAnswer => ({ ok: false, text, applied: false });
  if (!ctx.presence.isConnected()) return no(MOD_TEXT.offline);
  const checked = noteOf(choice.note ?? '');
  if ('text' in checked) return no(checked.text);
  const name = (uid: Uid) => choice.names?.[uid] ?? uid;
  try {
    let withApply = false;
    for (let attempt = 0; attempt < RULING_TRIES; attempt += 1) {
      const read = await readRuling(ctx, choice.mid);
      if ('text' in read) return { ...read, applied: false };
      if (choice.w !== '' && choice.w !== read.meta.a && choice.w !== read.meta.b) return no(MOD_TEXT.failed);
      // An admin's own match: the rules refuse every ruling once it disputed the match itself,
      // and a winner always. Said here, before a write that would only be refused.
      if (read.meta.a === ctx.uid || read.meta.b === ctx.uid) {
        if (read.result.dispute?.[ctx.uid] !== undefined) return no(DISPUTES_TEXT.ownDisputed);
        if (choice.w !== '') return no(DISPUTES_TEXT.own);
      }
      const apply = choice.w !== '' && !read.result.applied ? await readApply(ctx, read.meta) : null;
      const missing = typeof apply === 'string' ? apply : null;
      withApply = apply !== null && missing === null;
      if (await send(ctx, rulingOf(ctx, choice, read, checked.note, withApply ? (apply as ApplyPart) : null)) !== 'ok') continue;
      if (choice.w === '') return { ok: true, text: DISPUTES_TEXT.upheld, applied: false };
      if (missing !== null) return { ok: true, text: DISPUTES_TEXT.ruledNoApply(name(choice.w), missing), applied: false };
      return { ok: true, text: DISPUTES_TEXT.ruled(name(choice.w)), applied: withApply };
    }
    if (!withApply) return no(DISPUTES_TEXT.ruleRefused);
    // Refused with the rating change each time: the ruling alone, then the apply after it.
    const read = await readRuling(ctx, choice.mid);
    if ('text' in read) return { ...read, applied: false };
    if (await send(ctx, rulingOf(ctx, choice, read, checked.note, null)) !== 'ok') return no(DISPUTES_TEXT.ruleRefused);
    const applied = await applyRanked(ctx.client, choice.mid, { uid: ctx.uid, serverNow: ctx.serverNow });
    return applied === 'applied' || applied === 'already'
      ? { ok: true, text: DISPUTES_TEXT.ruledLater(name(choice.w)), applied: true }
      : { ok: true, text: DISPUTES_TEXT.ruledNoApply(name(choice.w), 'the update was refused'), applied: false };
  } catch (error) {
    console.warn(`[scape] the ruling on ${choice.mid} failed:`, error);
    return no(MOD_TEXT.failed);
  }
}

/**
 * Makes the rating change of a ruling that named a winner, when it did not go with the ruling:
 * only an admin's page sends it, because the players' rk/pend locks went with the dispute.
 * applyRanked() reads and sends it, and tries again a few times. Never rejects.
 */
export async function applyRuling(ctx: ModContext, mid: MatchId): Promise<RulingAnswer> {
  if (!ctx.presence.isConnected()) return { ok: false, text: MOD_TEXT.offline, applied: false };
  const answer = await applyRanked(ctx.client, mid, { uid: ctx.uid, serverNow: ctx.serverNow });
  if (answer === 'applied') return { ok: true, text: DISPUTES_TEXT.applied, applied: true };
  if (answer === 'already') return { ok: true, text: DISPUTES_TEXT.appliedAlready, applied: true };
  if (answer === 'nocontest') return { ok: false, text: DISPUTES_TEXT.applyNothing, applied: false };
  return { ok: false, text: DISPUTES_TEXT.applyFailed, applied: false };
}
