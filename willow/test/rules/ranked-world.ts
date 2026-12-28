// Shared setup of the ranked suites (CONTRACT.md §4.12, §4.13, §6.12): players with a
// rating, a queued pair, a ranked match in a given state, and the inputs of the
// contract's update builders. It checks nothing itself.
import {
  DAY_MS,
  activePath,
  claimPath,
  headPath,
  presencePath,
  profilePath,
  rankedPairUpdate,
  rankedQueueEntryPath,
  ratingPath,
  resultPath,
  rkPairPath,
  rkPendPath,
  utcDay,
  walletPath,
  type ApplyInputs,
  type ClaimWhy,
  type PairRow,
  type RankedMeta,
  type RankedPairInput,
  type RatingRow,
  type WalletRow,
} from '../../src/net/contract';
import { rankedStakes } from '../../src/net/elo';
import { testConfig } from '../../tools/config/lib/config.mjs';
import { TS, V, dig, fresh, matchNode, newMid, sleep, uid, type Db, type Player, type Stage, type Suite } from './helpers';

/** /config as seedConfig() writes it. */
export const CONFIG = testConfig();
/** The season of that /config. */
export const SEASON = CONFIG.season.k;
export const today = (): number => utcDay(Date.now());

/** Waits for the new day when midnight (UTC) is near: a count of today must not turn into yesterday's within a test. */
export async function awayFromMidnight(ms = 60_000): Promise<void> {
  const left = DAY_MS - (Date.now() % DAY_MS);
  if (left < ms) await sleep(left + 1_000);
}

/** What the rules said. Any other error than a refusal is the test's own. */
export async function attempt(write: Promise<unknown>): Promise<'accepted' | 'denied'> {
  try {
    await write;
    return 'accepted';
  } catch (e) {
    if (/permission.denied/i.test(String(e))) return 'denied';
    throw e;
  }
}

/** The map without some of its paths or fields. */
export const without = <T extends Record<string, unknown>>(map: T, ...keys: string[]): Record<string, any> =>
  Object.fromEntries(Object.entries(map).filter(([k]) => !keys.includes(k)));
/** The map with some fields of the row at `path` replaced; undefined takes a field out. */
export const changed = (map: Record<string, unknown>, path: string, fields: Record<string, unknown>): Record<string, any> => {
  const row = { ...(map[path] as object), ...fields };
  return { ...map, [path]: Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined)) };
};
/** The map with the row at `path` written as one path for each field, without those in `omit`. */
export const byField = (map: Record<string, unknown>, path: string, omit: string[] = []): Record<string, unknown> => {
  const { [path]: row, ...rest } = map;
  for (const [f, v] of Object.entries(row as object)) if (!omit.includes(f)) rest[`${path}/${f}`] = v;
  return rest;
};

/** Runs `test` while the value at config/{path} is another one (null: missing), and puts the old one back. */
export async function withConfig(s: Suite, path: string, value: unknown, test: () => Promise<void>): Promise<void> {
  const old = await s.get(`config/${path}`);
  if (old === null) throw new Error(`there is no config/${path} to change`);
  await s.put(`config/${path}`, value);
  try {
    await test();
  } finally {
    await s.put(`config/${path}`, old);
  }
}

// ---------------------------------------------------------------------------
// Players.

export interface Rated extends Player {
  readonly rating: RatingRow;
}

/** The ratings row of somebody who has left placement, with the given fields. */
export const ratingOf = (o: Partial<RatingRow> = {}): RatingRow => {
  const r = o.r ?? 1200;
  return { r, g: 12, w: 6, l: 6, st: 1, bs: 3, best: Math.max(r, 1262), dd: 0, dn: 0, at: 1, ...o };
};

/** An account that may play ranked, with a rating. */
export async function rated(s: Suite, name: string, o: Partial<RatingRow> = {}): Promise<Rated> {
  const p = await s.seedPlayer(uid(name));
  const rating = ratingOf(o);
  await s.put(ratingPath(p.uid), rating);
  return { ...p, rating };
}

/** The player by way of another sign-in, whose token has the same verified address: only email accounts count. */
export const byOtherSignIn = (s: Suite, p: Pick<Player, 'uid' | 'email'>): Db =>
  s.env.authenticatedContext(p.uid, { email: p.email, email_verified: true, firebase: { sign_in_provider: 'google.com' } }).database();

// ---------------------------------------------------------------------------
// The queue and the pairing.

/** Puts players into the ranked queue, online, as the owner. */
export async function queue(s: Suite, ...players: Rated[]): Promise<void> {
  const at = Date.now() - 500;
  await s.patch(
    Object.fromEntries(
      players.flatMap((p) => [
        [presencePath(p.uid), { on: true, at, n: p.n, st: 'queue' }],
        [rankedQueueEntryPath(p.uid), { at, v: V, r: p.rating.r }],
      ]),
    ),
  );
}

/** What `a` needs to pair itself with `b`. */
export const pairing = (a: Rated, b: Rated, o: Partial<RankedPairInput> = {}): RankedPairInput => {
  const stakes = rankedStakes(CONFIG.elo.rows, a.rating.r, b.rating.r);
  if (!stakes) throw new Error('no Elo row for these ratings');
  return { mid: newMid(), a: a.uid, b: b.uid, ratings: { a: a.rating, b: b.rating }, stakes, place: CONFIG.elo.place, day: today(), pairings: { a: null, b: null }, ...o };
};

/** Two players in the ranked queue, and the update with which a pairs them. */
export async function queuedPair(s: Suite, x: Partial<RatingRow> = {}, y: Partial<RatingRow> = {}) {
  const [a, b] = [await rated(s, 'alice', x), await rated(s, 'bob', y)];
  await queue(s, a, b);
  const input = pairing(a, b);
  return { a, b, input, mid: input.mid, update: rankedPairUpdate(input, TS) };
}

// ---------------------------------------------------------------------------
// Matches.

export interface RankedMatch {
  readonly mid: string;
  readonly a: Rated;
  readonly b: Rated;
  readonly meta: RankedMeta;
}

export interface RankedSeed {
  a?: Partial<RatingRow> | Rated;
  b?: Partial<RatingRow> | Rated;
  stage?: Stage;
  wallets?: { a?: WalletRow; b?: WalletRow };
  /** rk/pair in both directions. */
  pairs?: PairRow;
}

/** A ranked match as its players have brought it to `stage` (default: the game has started), with all four locks. */
export async function rankedMatch(s: Suite, o: RankedSeed = {}): Promise<RankedMatch> {
  const player = async (name: string, x: Partial<RatingRow> | Rated = {}) => ('db' in x ? x : rated(s, name, x));
  const [a, b] = [await player('alice', o.a), await player('bob', o.b)];
  const input = pairing(a, b);
  const { mid } = input;
  const meta = { ...(rankedPairUpdate(input, TS)[`matches/${mid}/meta`] as RankedMeta), at: Date.now() - 60_000 };
  await s.patch({
    [`matches/${mid}`]: { ...matchNode({ a: a.uid, b: b.uid, stage: o.stage ?? 'started' }), meta },
    ...Object.fromEntries([a, b].flatMap((p) => [[activePath(p.uid), mid], [rkPendPath(p.uid), mid]])),
    ...(o.wallets?.a && { [walletPath(a.uid)]: o.wallets.a }),
    ...(o.wallets?.b && { [walletPath(b.uid)]: o.wallets.b }),
    ...(o.pairs && { [rkPairPath(a.uid, b.uid)]: o.pairs, [rkPairPath(b.uid, a.uid)]: o.pairs }),
  });
  return { mid, a, b, meta };
}

export interface ClaimSeed {
  /** The winner (default a), and who claimed (default a). */
  w?: 'a' | 'b';
  by?: 'a' | 'b';
  why?: ClaimWhy;
  /** How long ago, in ms (default 0: it is not final yet). */
  age?: number;
}

/** A ranked match whose game has ended with a claim. */
export async function endedMatch(s: Suite, o: RankedSeed & ClaimSeed = {}): Promise<RankedMatch> {
  const g = await rankedMatch(s, o);
  const at = Date.now() - (o.age ?? 0);
  const by = g[o.by ?? 'a'].uid;
  await s.patch({
    [headPath(g.mid)]: { seq: 4, by, at, toAct: '', h: dig('s4'), na: 2, nb: 2, ...fresh(at) },
    [claimPath(g.mid)]: { w: g[o.w ?? 'a'].uid, why: o.why ?? 'game', by, at, seq: 4, h: dig('s4') },
  });
  return g;
}

/**
 * What applyUpdate() needs, each value read by `by`, who sends it: either player or
 * an admin. So a suite that applies also shows that the writer may read all of it.
 */
export async function applyInputs(g: RankedMatch, by: { uid: string; db: Db }, o: Partial<ApplyInputs> = {}): Promise<ApplyInputs> {
  const read = async (path: string) => (await by.db.ref(path).once('value')).val();
  const [a, b] = [g.a.uid, g.b.uid];
  const player = by.uid === a || by.uid === b;
  return {
    mid: g.mid,
    by: by.uid,
    meta: g.meta,
    result: await read(resultPath(g.mid)),
    ratings: { a: await read(ratingPath(a)), b: await read(ratingPath(b)) },
    names: { a: await read(`${profilePath(a)}/n`), b: await read(`${profilePath(b)}/n`) },
    pairs: { a: await read(rkPairPath(a, b)), b: await read(rkPairPath(b, a)) },
    wallets: { a: await read(walletPath(a)), b: await read(walletPath(b)) },
    config: await read('config'),
    day: today(),
    clearPend: player,
    active: player ? await read(activePath(by.uid)) : null,
    ...o,
  };
}
