// Phase 1 spike fixtures: the test /config (PLAN Appendix B and C), ranked
// matches in a given state, and pure builders for the multi-path updates of
// PLAN §3.4-3.6. The builders mirror the plan's tables; p1-contract owns the
// real ones (contract.ts v2).
import { TEST } from '../../tools/rules/spike-p1/lib/params.mjs';
import { TS, ago, newMid, newUid, utcDay, type Space } from './helpers';

export const L = TEST.limits;
export const TEST_RINGS = TEST.rings;
export const V2 = 2;

// ---------------------------------------------------------------------------
// /config

/** The 33-row Elo table: row r{k+16} covers [25k-12, 25k+13), ends opened. */
export function eloRows(): Record<string, { lo: number; hi: number; g: number }> {
  const rows: Record<string, { lo: number; hi: number; g: number }> = {};
  for (let k = -16; k <= 16; k++) {
    rows[`r${String(k + 16).padStart(2, '0')}`] = {
      lo: k === -16 ? -1_000_000_000 : 25 * k - 12,
      hi: k === 16 ? 1_000_000_000 : 25 * k + 13,
      g: Math.round(32 * (1 - 1 / (1 + 10 ** ((-25 * k) / 400)))),
    };
  }
  return rows;
}
export const ELO = eloRows();
/** The row that holds d, and its gain. */
export function stakeFor(d: number): { q: string; s: number } {
  for (const [q, row] of Object.entries(ELO)) if (row.lo <= d && d < row.hi) return { q, s: row.g };
  throw new Error(`no elo row for ${d}`);
}

/** PLAN Appendix B with its test seed. */
export const CONFIG = {
  version: { engine: 2 },
  season: { k: 'S1', name: 'Season 1', start: 0 },
  flags: { ranked: true, chat: true, dm: true, chatRead: 'all' },
  elo: { start: 1200, floor: 100, place: 2, K: 32, rows: ELO },
  limits: {
    maxGap: 400, rankedPerDay: 4, pairPerDay: 2, pairingsPerDay: 3, maxOpenDisputes: 3,
    chatMs: 300, chatDay: 4, chatMaxLen: 280, chatMinAgeMs: 0,
    lobbyGapMs: 100, lobbySoftDay: 6, lobbySlowGapMs: 1000,
    dmMs: 300, dmDay: 4, dmMaxLen: 280,
    mchatMs: 300, mchatDay: 4, mchatMaxLen: 140, mchatOpenMs: 5000,
    frMs: 300, frDay: 3, repMs: 300, repDay: 3, blkMs: 300, blkDay: 3, dispMs: 300, dispDay: 3,
  },
  sp: { game: 10, firstWin: 30 },
};

/** The inbox key, as the rules compute it (PLAN §4.2 EKEY). */
export function emailKey(email: string): string {
  const e = email.toLowerCase().replaceAll('@googlemail.com', '@gmail.com');
  return e.endsWith('@gmail.com') ? `${e.replaceAll('@gmail.com', '').replaceAll('.', '')}@gmail,com` : e.replaceAll('.', ',');
}
/** The username claim key (PLAN §2.1 fold). */
export function usernameKey(name: string): string {
  return name.toLowerCase().replaceAll('0', 'o').replaceAll('1', 'l').replaceAll('i', 'l').replaceAll('rn', 'm').replaceAll('vv', 'w');
}

// ---------------------------------------------------------------------------
// Rows

export interface RatingRow {
  r: number; g: number; w: number; l: number; st: number; bs: number; best: number; dd: number; dn: number; at: number; m?: string;
}
export interface PairRow { d: number; n: number; m: string }
export interface WalletRow { sp: number; fw: number; m: string }

export const rating = (o: Partial<RatingRow> = {}): RatingRow => {
  const r = o.r ?? 1200;
  return { r, g: 12, w: 6, l: 6, st: 1, bs: 3, best: Math.max(r, 1262), dd: 0, dn: 0, at: ago(60_000), ...o };
};

export interface RankedMeta {
  a: string; b: string; mode: 'ranked'; v: number; at: unknown;
  ra: number; rb: number; ga: number; gb: number; qa: string; qb: string; sa: number; sb: number; pl: boolean;
}
export function rankedMeta(a: string, b: string, x: RatingRow, y: RatingRow, at: unknown = TS, place = CONFIG.elo.place): RankedMeta {
  const A = stakeFor(x.r - y.r);
  const B = stakeFor(y.r - x.r);
  return {
    a, b, mode: 'ranked', v: V2, at, ra: x.r, rb: y.r, ga: x.g, gb: y.g,
    qa: A.q, qb: B.q, sa: A.s, sb: B.s, pl: x.g < place || y.g < place,
  };
}

// ---------------------------------------------------------------------------
// The apply (PLAN §3.5)

export interface World {
  mid: string; a: string; b: string;
  meta: RankedMeta;
  ratings: Record<string, RatingRow>;
  names: Record<string, string>;
  wallets: Record<string, WalletRow | null>;
  /** rk/pair rows: [a][b] and [b][a]. */
  pairs: { ab: PairRow | null; ba: PairRow | null };
  claim?: { w: string; why: string; by: string; at: number };
}

export interface ApplyOptions {
  by: string;
  w: string;
  why: string;
  day?: number;
  /** result/ok/{by} in the same update. */
  ok?: boolean;
  /** Delete both rk/pend locks and active/{by} (recommended, optional). */
  clear?: boolean;
  cfg?: { floor: number; place: number; season: string; game: number; firstWin: number };
}

export const CFG = { floor: 100, place: CONFIG.elo.place, season: 'S1', game: 10, firstWin: 30 };

export function applyUpdate(x: World, o: ApplyOptions): Record<string, any> {
  const cfg = o.cfg ?? CFG;
  const day = o.day ?? utcDay();
  const { mid, a, b, meta } = x;
  const delta = { [a]: meta.pl ? 0 : o.w === a ? meta.sa : -meta.sb, [b]: meta.pl ? 0 : o.w === b ? meta.sb : -meta.sa };
  const out: Record<string, any> = {
    [`matches/${mid}/result/applied`]: { w: o.w, da: delta[a], db: delta[b], by: o.by, at: TS },
  };
  for (const u of [a, b]) {
    const other = u === a ? b : a;
    const old = x.ratings[u];
    const won = o.w === u;
    const r = Math.max(cfg.floor, old.r + delta[u]);
    const st = won ? (old.st > 0 ? old.st + 1 : 1) : old.st < 0 ? old.st - 1 : -1;
    const row = {
      r, g: old.g + 1, w: old.w + (won ? 1 : 0), l: old.l + (won ? 0 : 1), st, bs: Math.max(old.bs, st), best: Math.max(old.best, r),
      dd: day, dn: old.dd === day ? old.dn + 1 : 1, at: TS, m: mid,
    };
    out[`ratings/${u}`] = row;
    out[`history/${u}/${mid}`] = { o: other, n: x.names[other], w: won, d: r - old.r, r, why: o.why, at: TS };
    const pair = u === a ? x.pairs.ab : x.pairs.ba;
    out[`rk/pair/${u}/${other}`] = { d: day, n: pair && pair.d === day ? pair.n + 1 : 1, m: mid };
    const wallet = x.wallets[u];
    const oldFw = wallet?.fw ?? 0;
    out[`wallet/${u}`] = { sp: (wallet?.sp ?? 0) + cfg.game + (won && oldFw !== day ? cfg.firstWin : 0), fw: won ? day : oldFw, m: mid };
    if (row.g >= cfg.place) out[`lb/${cfg.season}/${u}`] = { r, n: x.names[u] };
    if (o.clear !== false) out[`rk/pend/${u}`] = null;
  }
  if (o.ok) out[`matches/${mid}/result/ok/${o.by}`] = TS;
  if (o.clear !== false) out[`active/${o.by}`] = null;
  return out;
}

// ---------------------------------------------------------------------------
// Seeding

export interface SeedOptions {
  ra?: Partial<RatingRow>;
  rb?: Partial<RatingRow>;
  wallets?: [WalletRow | null, WalletRow | null];
  pairs?: { ab: PairRow | null; ba: PairRow | null };
  /** The claim as stored (by a, w a, 'game', now) unless overridden; null for none. */
  claim?: Partial<{ w: 'a' | 'b'; why: string; by: 'a' | 'b'; at: number }> | null;
  presence?: Partial<Record<'a' | 'b', [boolean, number]>>;
  place?: number;
}

/** Profile, inbox and rating rows of a ranked player, as the owner seeds them. */
export function playerSeed(u: string, name: string, row: RatingRow): Record<string, unknown> {
  return {
    [`profiles/${u}`]: { n: name, k: usernameKey(name), at: ago(1e6) },
    [`usernames/${usernameKey(name)}`]: u,
    [`em/${emailKey(`${u.toLowerCase()}@test.invalid`)}`]: u,
    [`ratings/${u}`]: row,
  };
}

/** A ranked match whose game just ended: meta, setup, head, claim, locks, ratings, names. */
export async function seedRanked(s: Space, o: SeedOptions = {}): Promise<World> {
  const a = newUid('alice');
  const b = newUid('bob');
  const mid = newMid();
  const ratings = { [a]: rating(o.ra), [b]: rating(o.rb) };
  const names = { [a]: `Alice_${a.slice(5)}`, [b]: `Bobby_${b.slice(3)}` };
  const meta = rankedMeta(a, b, ratings[a], ratings[b], ago(60_000), o.place);
  const claimAt = o.claim?.at ?? Date.now();
  const who = (k: 'a' | 'b') => (k === 'a' ? a : b);
  const claim = o.claim === null ? undefined : { w: who(o.claim?.w ?? 'a'), why: o.claim?.why ?? 'game', by: who(o.claim?.by ?? 'a'), at: claimAt };
  const wallets = { [a]: o.wallets?.[0] ?? null, [b]: o.wallets?.[1] ?? null };
  const pairs = o.pairs ?? { ab: null, ba: null };
  const match: Record<string, unknown> = {
    meta,
    setup: {
      c: { [a]: { h: 'a'.repeat(64), at: ago(50_000) }, [b]: { h: 'b'.repeat(64), at: ago(50_000) } },
      r: { [a]: { s: 'a'.repeat(64), at: ago(45_000) }, [b]: { s: 'b'.repeat(64), at: ago(45_000) } },
      anc: { [a]: { d: 'misty_isle', at: ago(40_000) }, [b]: { d: 'nest_of_swarm', at: ago(40_000) } },
    },
    head: { seq: 9, by: a, at: claimAt, toAct: claim ? '' : b, h: 'h9', na: 5, nb: 4, ws: ago(5_000) },
  };
  if (claim) match.result = { claim: { ...claim, seq: 9, h: 'h9' } };
  if (o.presence) {
    match.presence = Object.fromEntries(Object.entries(o.presence).map(([k, v]) => [who(k as 'a' | 'b'), { on: v![0], at: v![1] }]));
  }
  const patch: Record<string, unknown> = {
    [`matches/${mid}`]: match,
    [`active/${a}`]: mid, [`active/${b}`]: mid, [`rk/pend/${a}`]: mid, [`rk/pend/${b}`]: mid,
    ...playerSeed(a, names[a], ratings[a]),
    ...playerSeed(b, names[b], ratings[b]),
  };
  if (wallets[a]) patch[`wallet/${a}`] = wallets[a];
  if (wallets[b]) patch[`wallet/${b}`] = wallets[b];
  if (pairs.ab) patch[`rk/pair/${a}/${b}`] = pairs.ab;
  if (pairs.ba) patch[`rk/pair/${b}/${a}`] = pairs.ba;
  await s.patch(patch);
  return { mid, a, b, meta, ratings, names, wallets, pairs, claim };
}

/** The ranked dispute, one update (PLAN §3.6). `dz` are the old counts. */
export function rankedDisputeUpdate(x: World, me: string, o: { why?: string; seq?: number; dz?: [number, number] } = {}): Record<string, any> {
  const { mid, a, b } = x;
  const core = { why: o.why ?? 'claim', seq: o.seq ?? 9, at: TS };
  const [na, nb] = o.dz ?? [0, 0];
  return {
    [`matches/${mid}/result/dispute/${me}`]: core,
    [`mod/disputes/${mid}_${me}`]: { m: mid, u: me, k: 'ranked', ...core },
    [`rk/dz/${a}`]: { n: na + 1, m: mid },
    [`rk/dz/${b}`]: { n: nb + 1, m: mid },
    [`rk/pz/${a}/${b}`]: mid,
    [`rk/pz/${b}/${a}`]: mid,
  };
}

/** A casual match that just ended with a claim by `a` (no companions needed). */
export async function seedCasual(
  s: Space,
  o: { claimAt?: number; why?: string; by?: 'a' | 'b'; w?: 'a' | 'b'; presence?: [boolean, number]; claim?: boolean; v?: number } = {},
): Promise<{ a: string; b: string; mid: string; claimAt: number }> {
  const a = newUid('ann');
  const b = newUid('ben');
  const mid = newMid();
  const claimAt = o.claimAt ?? Date.now();
  const who = (k: 'a' | 'b') => (k === 'a' ? a : b);
  const match: Record<string, unknown> = {
    meta: { a, b, mode: 'casual', v: o.v ?? V2, at: ago(60_000) },
    head: { seq: 1, by: a, at: claimAt, toAct: o.claim === false ? b : '', h: 'h1', na: 1, nb: 0, ws: ago(5_000) },
  };
  if (o.claim !== false) match.result = { claim: { w: who(o.w ?? 'a'), why: o.why ?? 'game', by: who(o.by ?? 'a'), at: claimAt, seq: 1, h: 'h1' } };
  if (o.presence) match.presence = { [b]: { on: o.presence[0], at: o.presence[1] } };
  await s.patch({ [`matches/${mid}`]: match, [`active/${a}`]: mid, [`active/${b}`]: mid });
  return { a, b, mid, claimAt };
}

// ---------------------------------------------------------------------------
// Ranked pairing (PLAN §3.4 step 5): 11 paths

export interface Queued { a: string; b: string; ratings: Record<string, RatingRow> }

/** Two verified accounts with usernames, inboxes and ratings, online and queued in mm/r. */
export async function seedQueue(s: Space, x: Partial<RatingRow> = {}, y: Partial<RatingRow> = {}): Promise<Queued> {
  const a = newUid('qann');
  const b = newUid('qben');
  const ratings = { [a]: rating(x), [b]: rating(y) };
  const patch: Record<string, unknown> = {};
  for (const u of [a, b]) {
    Object.assign(patch, playerSeed(u, `P_${u}`, ratings[u]));
    patch[`presence/${u}`] = { on: true, at: Date.now(), n: `P_${u}`, st: 'queue' };
    patch[`mm/r/${u}`] = { at: ago(2_000), v: V2, r: ratings[u].r };
  }
  await s.patch(patch);
  return { a, b, ratings };
}

/** `meta` overrides single meta fields, `pp` the old rk/pp rows. */
export function rankedPairUpdate(q: Queued, mid: string, meta: Partial<RankedMeta> = {}, pp: { ab?: PairRow; ba?: PairRow } = {}): Record<string, any> {
  const { a, b, ratings } = q;
  const day = utcDay();
  const bump = (old?: PairRow) => ({ d: day, n: old && old.d === day ? old.n + 1 : 1, m: mid });
  return {
    [`matches/${mid}/meta`]: { ...rankedMeta(a, b, ratings[a], ratings[b]), ...meta },
    [`mm/r/${a}/claim`]: { by: a, m: mid },
    [`mm/r/${b}/claim`]: { by: a, m: mid },
    [`active/${a}`]: mid,
    [`active/${b}`]: mid,
    [`rk/pend/${a}`]: mid,
    [`rk/pend/${b}`]: mid,
    [`rk/pp/${a}/${b}`]: bump(pp.ab),
    [`rk/pp/${b}/${a}`]: bump(pp.ba),
  };
}
