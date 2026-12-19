// The rules of dispute reviews and rulings as CONTRACT.md §4.9 and §4.13 state them, for the fake
// database of chat-fakes.ts, and the stored parts of a disputed match. Not a test file. The real
// rules are tested by test/rules and by disputes.emulator.test.ts.
import type { Asked, FakeServer } from './chat-fakes';

const REVIEWS = ['upheld', 'rejected', 'engine', 'unclear'];

/** Who may write: admins review records, rule on ranked no contests, set counts and lift markers, each logged. */
export function disputesRules() {
  return ({ uid, updates, root, next, now }: Asked): boolean => {
    const admin = root(`admins/${uid}`) === true;
    const logged = (id: unknown, act: string, tgt: string, more: Record<string, unknown> = {}): boolean => {
      if (typeof id !== 'string') return false;
      const entry = next(`mod/log/${id}`);
      return root(`mod/log/${id}`) === null && entry?.by === uid && entry.act === act && entry.tgt === tgt && entry.at === now
        && Object.entries(more).every(([k, v]) => entry[k] === v);
    };
    for (const path of Object.keys(updates)) {
      const [top, a, b, c] = path.split('/');
      const value = next(path);
      if (top === 'mod' && a === 'log') {
        if (!admin || root(path) !== null || value === null || value.by !== uid || value.at !== now) return false;
        if (!['review', 'ruling', 'dz'].includes(value.act)) return false;
      }
      if (top === 'mod' && a === 'disputes') {
        if (c !== 'rv' || path.split('/').length !== 4) return false; // records are the players' (ranked.test.ts)
        if (!admin || root(path) !== null || root(`mod/disputes/${b}`) === null || value?.by !== uid || value.at !== now) return false;
        if (!REVIEWS.includes(value.r) || !logged(value.log, 'review', b)) return false;
      }
      if (top === 'matches' && b === 'result' && c === 'ruling') {
        const meta = root(`matches/${a}/meta`);
        const result = root(`matches/${a}/result`);
        if (!admin || root(path) !== null || value === null || meta?.mode !== 'ranked' || value.by !== uid || value.at !== now) return false;
        const rulable = result?.dispute || (root(`matches/${a}/head`) !== null && ['maxseq', 'stale'].includes(result?.void?.why));
        if (!rulable || !['', meta.a, meta.b].includes(value.w) || !logged(value.log, 'ruling', a, { w: value.w })) return false;
        // On its own match an admin may only let the no contest stand, and not even that once it disputed the match itself.
        if ((meta.a === uid || meta.b === uid) && (value.w !== '' || result?.dispute?.[uid] !== undefined)) return false;
      }
      if (top === 'matches' && b === 'result' && c === 'applied') {
        // The real rules check every row of the apply; here: once, by its writer, for the ruling's winner.
        const ruling = next(`matches/${a}/result/ruling`);
        if (root(path) !== null || value === null || value.by !== uid || !ruling || ruling.w === '' || value.w !== ruling.w) return false;
      }
      if (top === 'rk' && a === 'dz') {
        if (!admin || value === null || typeof value.n !== 'number' || value.n < 0 || typeof value.m !== 'string') return false;
        if (!logged(value.log, 'dz', b, { n: value.n })) return false;
      }
      if (top === 'rk' && a === 'pz') {
        const old = root(path);
        if (!admin || typeof old !== 'string' || value !== null || next(`matches/${old}/result/ruling`) === null) return false;
      }
    }
    return true;
  };
}

/** Who may read: the record list and other players' counts only admins; a match its players and admins. */
export function disputesReads(server: FakeServer) {
  return (path: string, uid: string): boolean => {
    const admin = server.value(`admins/${uid}`) === true;
    const [top, a, b, c] = path.split('/');
    if (path === 'mod/disputes') return admin;
    if (top === 'mod' && a === 'disputes') return admin || server.value(`mod/disputes/${b}/u`) === uid;
    if (top === 'mod' && a === 'log') return admin || server.value(`mods/${uid}`) === true;
    if (top === 'mod' && a === 'rb') return admin || b === uid;
    if (top === 'rk' && a === 'dz') return admin || b === uid;
    if (top === 'rk' && (a === 'pz' || a === 'pair')) return admin || b === uid || c === uid;
    if (top === 'matches' && a) {
      const meta = server.value(`matches/${a}/meta`);
      return admin || meta?.a === uid || meta?.b === uid;
    }
    return true;
  };
}

/** The meta of a ranked match between `a` and `b`, as matchmaking froze it. */
export function rankedMeta(a: string, b: string, at: number): Record<string, unknown> {
  return { a, b, mode: 'ranked', v: 2, at, qa: 'r16', qb: 'r16', sa: 13, sb: 19, ra: 1250, rb: 1180, ga: 14, gb: 30, pl: false };
}

/** A ratings row with `g` ranked games. */
export function ratingRow(r: number, g: number, at: number): Record<string, unknown> {
  return { r, g, w: Math.floor(g / 2), l: g - Math.floor(g / 2), st: 1, bs: 3, best: r + 20, dd: 0, dn: 0, at };
}

/** The /config parts an apply and the pause read. */
export const DISPUTE_CONFIG = {
  'config/elo': { start: 1200, floor: 100, place: 10, K: 32, rows: { r16: { lo: -10_000, hi: 10_000, g: 16 } } },
  'config/season': { k: 'S1', name: 'Season 1', start: 0 },
  'config/sp': { game: 5, firstWin: 20 },
  'config/limits/maxOpenDisputes': 3,
};
