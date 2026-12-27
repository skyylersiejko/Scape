// The player's last games of every kind (docs/multiplayer/CONTRACT.md §4.18 and §9): the online ones
// from past/{uid}, which the player's own page writes once each result is settled
// (screens/match/past.ts), and the ones against Willow from this device's record. The lobby reads
// the ring once each time it opens: about 3 KB.

import type { AncientId, Uid } from '../game/actions/types';
import type { OnlineContext } from '../main';
import type { WillowGame } from './achievementRecord';
import type { Cup } from './config';
import {
  ANCIENT_IDS,
  MATCH_MODES,
  PAST_RESULTS,
  PAST_RING,
  historyRowPath,
  isCupKey,
  isMatchId,
  isPlayerName,
  isUid,
  matchOutcome,
  pastPath,
  pastRowPath,
  resultPath,
  type Limits,
  type MatchId,
  type MatchMeta,
  type MatchResult,
  type MatchSetup,
  type PastResult,
  type PastRow,
} from './contract';
import { field, isCount, isNumber, isObject, textAt } from './rows';

/** How the lists name the kinds: a ranked game paired in a cup's hours is the cup's. */
export type PastKind = 'ranked' | 'quick' | 'cup' | 'willow';

/** One game, online or against Willow, as the lists show it. */
export interface PastGame {
  readonly kind: PastKind;
  readonly result: PastResult;
  /** The opponent's name as the page knew it; null when it didn't. */
  readonly opponent: string | null;
  /** The Ancients the player and the opponent began with. */
  readonly mine: AncientId | null;
  readonly theirs: AncientId | null;
  readonly turns: number;
  readonly seconds: number;
  /** The rating change of an applied ranked game. */
  readonly change: number | null;
  readonly at: number;
}

export interface PastStats {
  readonly games: number;
  readonly wins: number;
  /** Of the games, 0 to 1; null without games. */
  readonly share: number | null;
  /** The same result in a row, from the newest game on; no contests are passed over. */
  readonly streak: { readonly result: 'won' | 'lost'; readonly n: number } | null;
}

// ── Reading ───────────────────────────────────────────────────────────────────

/** The rows of past/{uid} as read, newest first. The rules have checked them; this keeps what can be shown. */
export function pastRowsOf(raw: unknown): PastRow[] {
  if (!isObject(raw)) return [];
  return Object.values(raw).flatMap((row) => pastRowOf(row) ?? []).sort((x, y) => y.s - x.s);
}

function pastRowOf(row: unknown): PastRow | null {
  const [s, m, k, o, r, t, l, at] = ['s', 'm', 'k', 'o', 'r', 't', 'l', 'at'].map((key) => field(row, key));
  if (!isCount(s) || !isMatchId(m) || !isUid(o) || !isCount(t) || !isCount(l) || !isCount(at)) return null;
  if (!(MATCH_MODES as readonly unknown[]).includes(k) || !(PAST_RESULTS as readonly unknown[]).includes(r)) return null;
  const [c, n, a, b, d] = [textAt(row, 'c'), textAt(row, 'n'), ancientOf(field(row, 'a')), ancientOf(field(row, 'b')), field(row, 'd')];
  return {
    s, m, k: k as PastRow['k'], o, r: r as PastResult, t, l, at,
    ...(isCupKey(c) && { c }), ...(isPlayerName(n) && { n }), ...(a && { a }), ...(b && { b }), ...(isNumber(d) && { d }),
  };
}

function ancientOf(v: unknown): AncientId | null {
  return (ANCIENT_IDS as readonly unknown[]).includes(v) ? v as AncientId : null;
}

export function onlineGame(row: PastRow): PastGame {
  return {
    kind: row.k === 'casual' ? 'quick' : row.c ? 'cup' : 'ranked',
    result: row.r,
    opponent: row.n ?? null,
    mine: row.a ?? null,
    theirs: row.b ?? null,
    turns: row.t,
    seconds: row.l,
    change: row.d ?? null,
    at: row.at,
  };
}

export function willowGame(row: WillowGame): PastGame {
  return {
    kind: 'willow', result: row.r, opponent: 'Willow', mine: row.a ?? null, theirs: row.b ?? null,
    turns: row.t, seconds: row.l, change: null, at: row.at,
  };
}

/** The last PAST_RING games of every kind, newest first. */
export function lastGames(online: readonly PastRow[], willow: readonly WillowGame[]): PastGame[] {
  return [...online.map(onlineGame), ...willow.map(willowGame)].sort((x, y) => y.at - x.at).slice(0, PAST_RING);
}

export function pastStats(games: readonly PastGame[]): PastStats {
  const wins = games.filter(({ result }) => result === 'won').length;
  const decided = games.flatMap(({ result }) => (result === 'none' ? [] : [result]));
  const first = decided[0];
  let n = 0;
  while (first && decided[n] === first) n += 1;
  return {
    games: games.length,
    wins,
    share: games.length > 0 ? wins / games.length : null,
    streak: first ? { result: first, n } : null,
  };
}

/** The player's ring, read once. Rejects when it can't be read. */
export async function readPast(ctx: Pick<OnlineContext, 'client' | 'uid'>): Promise<PastRow[]> {
  const { get, ref } = ctx.client.sdk.database;
  return pastRowsOf((await get(ref(ctx.client.db, pastPath(ctx.uid)))).val());
}

// ── Writing ───────────────────────────────────────────────────────────────────

/** What the page writes of a game; the number and the time come with the write. */
export type PastEntry = Omit<PastRow, 's' | 'at'>;

/** What the page knows of a match once it has been played. */
export interface PlayedMatch {
  readonly mid: MatchId;
  readonly me: Uid;
  readonly meta: MatchMeta;
  readonly setup: MatchSetup;
  readonly turns: number;
  /** The opponent's name as the match screen showed it. */
  readonly opponentName: string | null;
}

/**
 * The row of a match whose result the rules take as it stands at `now` (§4.18), with the rating
 * change `d` when one is given; null while the result isn't settled, for a match the player didn't
 * play, and for one that ended before both Ancients were picked.
 */
export function pastEntryOf(match: PlayedMatch, result: MatchResult | null, now: number, cups: readonly Cup[], limits: Pick<Limits, 'disputeWindowMs'>, d: number | null = null): PastEntry | null {
  const { meta, me, setup } = match;
  const o = meta.a === me ? meta.b : meta.b === me ? meta.a : null;
  const [a, b] = [setup.anc?.[me]?.d, o === null ? undefined : setup.anc?.[o]?.d];
  if (o === null || !a || !b) return null;
  const outcome = matchOutcome(meta, result, now, limits);
  const ruled = result?.ruling && result.ruling.w !== '' ? result.ruling.w : null;
  const winner = result?.applied?.w ?? ruled ?? (outcome.kind === 'final' ? outcome.w : null);
  const r: PastResult | null = winner === me ? 'won'
    : winner === o ? 'lost'
    : !result?.applied && !ruled && (result?.void || result?.dispute) ? 'none'
    : null;
  if (r === null) return null;
  const end = result?.claim?.at ?? result?.void?.at ?? now;
  const c = meta.mode === 'ranked' ? cups.find(({ from, to }) => from <= meta.at && meta.at < to)?.k : undefined;
  return {
    m: match.mid, k: meta.mode, ...(c && { c }), o, ...(isPlayerName(match.opponentName) && { n: match.opponentName }),
    r, a, b, t: Math.max(0, Math.floor(match.turns)), l: Math.max(0, Math.round((end - meta.at) / 1000)), ...(d !== null && { d }),
  };
}

/** matches/{mid}/result, read once. */
export async function readResult(ctx: Pick<OnlineContext, 'client'>, mid: MatchId): Promise<MatchResult | null> {
  const { get, ref } = ctx.client.sdk.database;
  return (await get(ref(ctx.client.db, resultPath(mid)))).val() as MatchResult | null;
}

/** The rating change that the apply wrote into the player's history (history/{uid}/{mid}/d); null when there is none. */
export async function readChange(ctx: Pick<OnlineContext, 'client' | 'uid'>, mid: MatchId): Promise<number | null> {
  const { get, ref } = ctx.client.sdk.database;
  const d: unknown = (await get(ref(ctx.client.db, `${historyRowPath(ctx.uid, mid)}/d`))).val();
  return isNumber(d) ? d : null;
}

/**
 * Writes one game into the player's ring as its next number, unless the match is there already.
 * Resolves with whether it wrote; rejects when the ring can't be read or the write fails.
 */
export async function writePast(ctx: Pick<OnlineContext, 'client' | 'uid'>, entry: PastEntry): Promise<boolean> {
  const { ref, serverTimestamp, update } = ctx.client.sdk.database;
  const rows = await readPast(ctx);
  if (rows.some(({ m }) => m === entry.m)) return false;
  const s = (rows[0]?.s ?? 0) + 1;
  await update(ref(ctx.client.db), { [pastRowPath(ctx.uid, s)]: { ...entry, s, at: serverTimestamp() } });
  return true;
}
