// The updates of accounts, ranked play, disputes, the Saturday Cup and the admin switches: every
// builder's exact map, with the numbers worked out by hand. The rules recompute
// these values, so a map that is right here is one they accept.
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import { getDatabase, goOffline, increment, ref, serverTimestamp, update, type Database } from 'firebase/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CONFIG_FLAGS, PROTOCOL_VERSION, RULING_NOTE_MAX_LEN, appliedPath, applyUpdate, claimUsernameUpdate, configFlagPath, configFlagUpdate,
  configPath, cupCountPath, cupEntryPath, cupScoreUpdate, cupSignUpUpdate, cupStampPath, cupTakeBackUpdate, disputeDiagnosticsPath, disputeRecordKey, disputeRecordPath, disputeRecordUpdate, disputeReviewPath, disputeReviewUpdate,
  historyPath, historyRowPath, inboxClaimUpdate, inboxPath, initRatingUpdate, isRankedMeta, leaderboardPath, leaderboardRowPath,
  okAndApplyUpdate, profilePath, rankedDisputeUpdate, rankedPairUpdate, rankedQueueClaimPath, rankedQueueEntryPath, rankedWinner,
  ratingPath, rkDzPath, rkPairPath, rkPendPath, rkPpPath, rkPzPath, rulingPath, rulingUpdate, usernamePath, walletPath,
  type ApplyInputs, type ConfigFlag, type DisputeVerdict, type RankedMeta, type RatingRow, type ResultClaim, type RulingInput,
} from '../../src/net/contract';

const TS = serverTimestamp();
const M = '-NtestMatch000000001';
const OLD = '-NtestMatch000000000';
/** Five push ids for mod/log entries. */
const LOG = [1, 2, 3, 4, 5].map((n) => `-Nlog${String(n).padStart(15, '0')}`);
/** Thu 17 Dec 2026. */
const D = 20_804;

let app: FirebaseApp;
let db: Database;
beforeAll(() => {
  // Never connects: it only runs the SDK's own checks on what we would send.
  app = initializeApp({ projectId: 'demo-scape-offline', databaseURL: 'http://127.0.0.1:9?ns=demo-scape-offline' }, 'ranked-contract');
  db = getDatabase(app);
  goOffline(db);
});
afterAll(() => deleteApp(app));

/** The SDK throws here on an undefined or NaN value, an illegal key, or two paths of which one contains the other. */
function sendable(map: Record<string, unknown>): Record<string, unknown> {
  void update(ref(db), map);
  return map;
}

it('sendable() is a real check: the SDK refuses a broken update even offline', () => {
  for (const bad of [{ 'a/b': undefined }, { a: { b: Number.NaN } }, { 'a.b': 1 }, { a: 1, 'a/b': 2 }]) {
    expect(() => sendable(bad), Object.keys(bad).join()).toThrow();
  }
});

// Alice (a) is rated 1250 and Bob (b) 1180: a 70-point gap, so Alice would gain 13 and Bob 19.
const META: RankedMeta = {
  a: 'alice', b: 'bob', mode: 'ranked', v: 2, at: 1_000, ra: 1_250, rb: 1_180, ga: 14, gb: 30, qa: 'r19', qb: 'r13', sa: 13, sb: 19, pl: false,
};
const ALICE: RatingRow = { r: 1_250, g: 14, w: 8, l: 6, st: 2, bs: 3, best: 1_262, dd: D, dn: 4, at: 900, m: OLD };
const BOB: RatingRow = { r: 1_180, g: 30, w: 15, l: 15, st: -1, bs: 4, best: 1_240, dd: D - 1, dn: 7, at: 800, m: OLD };
const CONFIG = { elo: { floor: 100, place: 10 }, season: { k: 'S1' }, sp: { game: 10, firstWin: 30 } };
const BOB_WON: ResultClaim = { w: 'bob', why: 'game', by: 'bob', at: 5_000, seq: 120, h: 'abc' };
const INPUTS: ApplyInputs = {
  mid: M,
  by: 'alice',
  meta: META,
  result: { claim: BOB_WON },
  ratings: { a: ALICE, b: BOB },
  names: { a: 'Alice_1', b: 'Bob' },
  pairs: { a: { d: D, n: 1, m: OLD }, b: { d: D, n: 1, m: OLD } },
  wallets: { a: { sp: 120, fw: D - 1, m: OLD }, b: null },
  config: CONFIG,
  day: D,
  clearPend: true,
  active: null,
};
/** The same match after Alice disputed it and the admin Mia ruled for her. */
const RULED: ApplyInputs = {
  ...INPUTS,
  by: 'mia',
  result: { claim: BOB_WON, dispute: { alice: { seq: 3, why: 'illegal', at: 5_100 } }, ruling: { w: 'alice' } },
};
/** What the apply writes when Bob won, except for who wrote it and the locks. */
const BOB_WON_ROWS: Record<string, unknown> = {
  'ratings/alice': { r: 1_231, g: 15, w: 8, l: 7, st: -1, bs: 3, best: 1_262, dd: D, dn: 5, at: TS, m: M },
  'ratings/bob': { r: 1_199, g: 31, w: 16, l: 15, st: 1, bs: 4, best: 1_240, dd: D, dn: 1, at: TS, m: M },
  [`history/alice/${M}`]: { o: 'bob', n: 'Bob', w: false, d: -19, r: 1_231, why: 'game', at: TS },
  [`history/bob/${M}`]: { o: 'alice', n: 'Alice_1', w: true, d: 19, r: 1_199, why: 'game', at: TS },
  'rk/pair/alice/bob': { d: D, n: 2, m: M },
  'rk/pair/bob/alice': { d: D, n: 2, m: M },
  'wallet/alice': { sp: 130, fw: D - 1, m: M },
  'wallet/bob': { sp: 40, fw: D, m: M },
  'lb/S1/alice': { r: 1_231, n: 'Alice_1' },
  'lb/S1/bob': { r: 1_199, n: 'Bob' },
};

describe('paths', () => {
  it('builds every account, ranked, dispute and config path from the root', () => {
    expect(usernamePath('wlllow')).toBe('usernames/wlllow');
    expect(profilePath('alice')).toBe('profiles/alice');
    expect(inboxPath('ann@gmail,com')).toBe('em/ann@gmail,com');
    expect(rankedQueueEntryPath('alice')).toBe('mm/r/alice');
    expect(rankedQueueClaimPath('alice')).toBe('mm/r/alice/claim');
    expect(ratingPath('alice')).toBe('ratings/alice');
    expect(historyPath('alice')).toBe('history/alice');
    expect(historyRowPath('alice', M)).toBe(`history/alice/${M}`);
    expect(leaderboardPath('S1')).toBe('lb/S1');
    expect(leaderboardRowPath('S1', 'alice')).toBe('lb/S1/alice');
    expect(walletPath('alice')).toBe('wallet/alice');
    expect(rkPendPath('alice')).toBe('rk/pend/alice');
    expect(rkPpPath('alice', 'bob')).toBe('rk/pp/alice/bob');
    expect(rkPairPath('bob', 'alice')).toBe('rk/pair/bob/alice');
    expect(rkDzPath('alice')).toBe('rk/dz/alice');
    expect(rkPzPath('alice', 'bob')).toBe('rk/pz/alice/bob');
    expect(appliedPath(M)).toBe(`matches/${M}/result/applied`);
    expect(rulingPath(M)).toBe(`matches/${M}/result/ruling`);
    expect(disputeRecordKey(M, 'alice')).toBe(`${M}_alice`);
    expect(disputeRecordPath(M, 'alice')).toBe(`mod/disputes/${M}_alice`);
    expect(disputeDiagnosticsPath(M, 'alice')).toBe(`mod/disputes/${M}_alice/x`);
    expect(disputeReviewPath(M, 'alice')).toBe(`mod/disputes/${M}_alice/rv`);
    expect(configPath()).toBe('config');
    expect(CONFIG_FLAGS.map(configFlagPath)).toEqual(['config/flags/ranked', 'config/flags/chat', 'config/flags/dm', 'config/flags/chatRead', 'config/flags/challenge']);
  });

  it('throws on malformed segments instead of addressing another node', () => {
    for (const bad of ['', 'a/b', '../x', 'a.b', 'a#b', 'a$b', 'a[b]', 'willow_opponent']) {
      for (const path of [profilePath, rankedQueueEntryPath, ratingPath, historyPath, walletPath, rkPendPath, rkDzPath]) {
        expect(() => path(bad), bad).toThrow(/bad uid/);
      }
      for (const path of [rkPpPath, rkPairPath, rkPzPath]) {
        expect(() => path(bad, 'bob'), bad).toThrow(/bad uid/);
        expect(() => path('alice', bad), bad).toThrow(/bad uid/);
      }
      expect(() => leaderboardRowPath('S1', bad), bad).toThrow(/bad uid/);
      expect(() => disputeRecordPath(M, bad), bad).toThrow(/bad uid/);
    }
    for (const mid of ['m1', '', `${M}/x`, `${M}0`]) {
      expect(() => appliedPath(mid), mid).toThrow(/bad match id/);
      expect(() => historyRowPath('alice', mid), mid).toThrow(/bad match id/);
      expect(() => disputeRecordPath(mid, 'alice'), mid).toThrow(/bad match id/);
    }
    for (const path of [rkPpPath, rkPairPath, rkPzPath]) expect(() => path('alice', 'alice')).toThrow(/two different players/);
    // A bare number would read back as an array, and a name is not a key until usernameKey() has folded it.
    for (const season of ['1', 'S', 's1', 'S1/x', '']) expect(() => leaderboardPath(season), season).toThrow(/season key/);
    for (const key of ['Willow', 'willow', 'w', 'a/b', 'o0', '']) expect(() => usernamePath(key), key).toThrow(/username key/);
    for (const key of ['ann@gmail.com', 'Ann@gmail,com', 'a+b@x,y', 'a/b@x,y', '@gmail,com', '']) expect(() => inboxPath(key), key).toThrow(/inbox key/);
    expect(() => configFlagPath('limits' as ConfigFlag)).toThrow(/config flag/);
  });
});

describe('accounts', () => {
  it('claims a username with its profile in one update', () => {
    expect(sendable(claimUsernameUpdate('alice', 'WiIlow_9', TS))).toEqual({
      'usernames/wlllow_9': 'alice',
      'profiles/alice': { n: 'WiIlow_9', k: 'wlllow_9', at: TS },
    });
    expect(sendable(claimUsernameUpdate('alice', 'Alice_1', TS, 'b2'))['profiles/alice']).toEqual({ n: 'Alice_1', k: 'allce_l', at: TS, i: 'b2' });
    for (const name of ['ab', 'Guest_1', 'a b', 'a'.repeat(17)]) expect(() => claimUsernameUpdate('alice', name, TS), name).toThrow(/bad username/);
    expect(() => claimUsernameUpdate('a/b', 'Alice_1', TS)).toThrow(/bad uid/);
    for (const picture of ['', 'b', 'B2', 'b7', 'g0', 'b22']) expect(() => claimUsernameUpdate('alice', 'Alice_1', TS, picture), picture).toThrow(/bad picture/);
  });

  it('claims an inbox, but never one behind a + address, and never prints the address', () => {
    expect(sendable(inboxClaimUpdate('alice', 'A.Lice@googlemail.com'))).toEqual({ 'em/alice@gmail,com': 'alice' });
    expect(() => inboxClaimUpdate('alice', 'secret+x@example.com')).toThrow(/plain email/);
    expect(() => inboxClaimUpdate('alice', 'secret+x@example.com')).not.toThrow(/secret/);
    expect(() => inboxClaimUpdate('a/b', 'alice@example.com')).toThrow(/bad uid/);
  });

  it('starts a ratings row', () => {
    expect(sendable(initRatingUpdate('alice', 1_200, TS))).toEqual({
      'ratings/alice': { r: 1_200, g: 0, w: 0, l: 0, st: 0, bs: 0, best: 1_200, dd: 0, dn: 0, at: TS },
    });
  });
});

describe('rankedPairUpdate', () => {
  const input = {
    mid: M,
    a: 'alice',
    b: 'bob',
    ratings: { a: ALICE, b: BOB },
    stakes: { qa: 'r19', qb: 'r13', sa: 13, sb: 19 },
    place: 10,
    day: D,
    pairings: { a: { d: D, n: 2, m: OLD }, b: { d: D - 1, n: 6, m: OLD } },
  };

  it('writes the frozen meta, both claims, both locks, both pending matches and both pairing counts', () => {
    const u = sendable(rankedPairUpdate(input, TS));
    expect(u).toEqual({
      [`matches/${M}/meta`]: {
        a: 'alice', b: 'bob', mode: 'ranked', v: PROTOCOL_VERSION, at: TS, ra: 1_250, rb: 1_180, ga: 14, gb: 30, qa: 'r19', qb: 'r13', sa: 13, sb: 19, pl: false,
      },
      'mm/r/alice/claim': { by: 'alice', m: M },
      'mm/r/bob/claim': { by: 'alice', m: M },
      'active/alice': M,
      'active/bob': M,
      'rk/pend/alice': M,
      'rk/pend/bob': M,
      'rk/pp/alice/bob': { d: D, n: 3, m: M },
      'rk/pp/bob/alice': { d: D, n: 1, m: M },
    });
    expect(isRankedMeta(u[`matches/${M}/meta`] as RankedMeta)).toBe(true);
  });

  it('is a placement game while either player has fewer than `place` games', () => {
    const pl = (ga: number, gb: number) =>
      (rankedPairUpdate({ ...input, ratings: { a: { r: 1_250, g: ga }, b: { r: 1_180, g: gb } } }, TS)[`matches/${M}/meta`] as RankedMeta).pl;
    expect([pl(9, 30), pl(30, 9), pl(0, 0), pl(10, 10), pl(10, 30)]).toEqual([true, true, true, false, false]);
  });

  it('throws on a pair with itself, a bad id or a bad row key', () => {
    expect(() => rankedPairUpdate({ ...input, b: 'alice' }, TS)).toThrow(/themselves/);
    expect(() => rankedPairUpdate({ ...input, mid: 'm1' }, TS)).toThrow(/bad match id/);
    expect(() => rankedPairUpdate({ ...input, b: 'b/x' }, TS)).toThrow(/bad uid/);
    expect(() => rankedPairUpdate({ ...input, stakes: { ...input.stakes, qb: '13' } }, TS)).toThrow(/Elo row/);
  });
});

describe('the apply', () => {
  it('the loser agrees and applies in one update: 1250 → 1231 and 1180 → 1199', () => {
    expect(sendable(okAndApplyUpdate({ ...INPUTS, active: M }, TS))).toEqual({
      [`matches/${M}/result/ok/alice`]: TS,
      [`matches/${M}/result/applied`]: { w: 'bob', da: -19, db: 19, by: 'alice', at: TS },
      ...BOB_WON_ROWS,
      'rk/pend/alice': null,
      'rk/pend/bob': null,
      'active/alice': null,
    });
  });

  it('the winner applies alone once the window is over: the same rows, and no ok', () => {
    expect(sendable(applyUpdate({ ...INPUTS, by: 'bob' }, TS))).toEqual({
      [`matches/${M}/result/applied`]: { w: 'bob', da: -19, db: 19, by: 'bob', at: TS },
      ...BOB_WON_ROWS,
      'rk/pend/alice': null,
      'rk/pend/bob': null,
    });
  });

  it('only the claimer\'s opponent can agree', () => {
    for (const by of ['bob', 'carol']) expect(() => okAndApplyUpdate({ ...INPUTS, by }, TS), by).toThrow(/opponent may write ok/);
    expect(() => okAndApplyUpdate({ ...INPUTS, result: {} }, TS)).toThrow(/opponent may write ok/);
  });

  it('a placement game moves no rating, counts for both, and puts only the placed player on the board', () => {
    // Carol has 3 games, Dave 40. Carol wins.
    const carol: RatingRow = { r: 1_200, g: 3, w: 1, l: 2, st: -2, bs: 1, best: 1_200, dd: D, dn: 2, at: 900, m: OLD };
    const dave: RatingRow = { r: 1_340, g: 40, w: 25, l: 15, st: 3, bs: 6, best: 1_371, dd: D - 3, dn: 9, at: 800, m: OLD };
    const u = sendable(applyUpdate({
      ...INPUTS,
      by: 'carol',
      meta: { ...META, a: 'carol', b: 'dave', ra: 1_200, rb: 1_340, ga: 3, gb: 40, qa: 'r10', qb: 'r22', sa: 23, sb: 9, pl: true },
      result: { claim: { w: 'carol', why: 'concede', by: 'dave', at: 5_000, seq: 60, h: 'abc' } },
      ratings: { a: carol, b: dave },
      names: { a: 'Carol', b: 'Dave' },
      pairs: { a: null, b: null },
      wallets: { a: { sp: 10, fw: 0, m: OLD }, b: { sp: 900, fw: D - 3, m: OLD } },
    }, TS));
    expect(u).toEqual({
      [`matches/${M}/result/applied`]: { w: 'carol', da: 0, db: 0, by: 'carol', at: TS },
      'ratings/carol': { r: 1_200, g: 4, w: 2, l: 2, st: 1, bs: 1, best: 1_200, dd: D, dn: 3, at: TS, m: M },
      'ratings/dave': { r: 1_340, g: 41, w: 25, l: 16, st: -1, bs: 6, best: 1_371, dd: D, dn: 1, at: TS, m: M },
      [`history/carol/${M}`]: { o: 'dave', n: 'Dave', w: true, d: 0, r: 1_200, why: 'concede', at: TS },
      [`history/dave/${M}`]: { o: 'carol', n: 'Carol', w: false, d: 0, r: 1_340, why: 'concede', at: TS },
      'rk/pair/carol/dave': { d: D, n: 1, m: M },
      'rk/pair/dave/carol': { d: D, n: 1, m: M },
      'wallet/carol': { sp: 50, fw: D, m: M },
      'wallet/dave': { sp: 910, fw: D - 3, m: M },
      'lb/S1/dave': { r: 1_340, n: 'Dave' },
      'rk/pend/carol': null,
      'rk/pend/dave': null,
    });
  });

  it('a player joins the board with the game that completes the placement', () => {
    const rows = (g: number) => applyUpdate({ ...INPUTS, ratings: { a: { ...ALICE, g }, b: BOB } }, TS);
    expect(rows(8)).not.toHaveProperty(['lb/S1/alice']);
    expect(rows(9)).toHaveProperty(['lb/S1/alice'], { r: 1_231, n: 'Alice_1' });
  });

  it('a ranked-banned player gets no board row, and everything else is as it would be', () => {
    const { 'lb/S1/bob': _bob, ...withoutBob } = applyUpdate(INPUTS, TS);
    expect(applyUpdate({ ...INPUTS, banned: { b: true } }, TS)).toEqual(withoutBob);
    expect(applyUpdate({ ...INPUTS, banned: { a: false, b: false } }, TS)).toEqual(applyUpdate(INPUTS, TS));
  });

  it('the floor stops the rating: history shows the real change, applied the agreed one', () => {
    // Erin, rated 110, loses 16 to a player of her own rating.
    const erin = { ...ALICE, r: 110, best: 400 };
    const u = applyUpdate({ ...INPUTS, meta: { ...META, ra: 110, rb: 110, qa: 'r16', qb: 'r16', sa: 16, sb: 16 }, ratings: { a: erin, b: { ...BOB, r: 110 } } }, TS);
    expect(u[`matches/${M}/result/applied`]).toMatchObject({ da: -16, db: 16 });
    expect(u['ratings/alice']).toMatchObject({ r: 100, best: 400 });
    expect(u[`history/alice/${M}`]).toMatchObject({ d: -10, r: 100 });
    expect(u['lb/S1/alice']).toEqual({ r: 100, n: 'Alice_1' });
    expect(u[`history/bob/${M}`]).toMatchObject({ d: 16, r: 126 });
  });

  it('rankedWinner: a ruling that names a player decides; else the claim, unless it is a no contest', () => {
    const dispute = { alice: { seq: 3, why: 'illegal' as const, at: 5_100 } };
    const stale = { why: 'stale' as const, by: 'alice', at: 9_000 };
    expect(rankedWinner({ claim: BOB_WON })).toEqual({ w: 'bob', why: 'game' });
    expect(rankedWinner({})).toBeNull();
    expect(rankedWinner({ claim: BOB_WON, dispute })).toBeNull();
    expect(rankedWinner({ void: stale })).toBeNull();
    expect(rankedWinner({ claim: BOB_WON, dispute, ruling: { w: '' } })).toBeNull();
    expect(rankedWinner({ claim: BOB_WON, dispute, ruling: { w: 'alice' } })).toEqual({ w: 'alice', why: 'ruled' });
    expect(rankedWinner({ void: stale, ruling: { w: 'bob' } })).toEqual({ w: 'bob', why: 'ruled' });
  });

  it('after a ruling the rows say so, and an admin may be the one who applies', () => {
    const u = sendable(applyUpdate(RULED, TS));
    expect(u[`matches/${M}/result/applied`]).toEqual({ w: 'alice', da: 13, db: -13, by: 'mia', at: TS });
    expect(u[`history/alice/${M}`]).toMatchObject({ w: true, why: 'ruled', d: 13 });
    expect(u[`history/bob/${M}`]).toMatchObject({ w: false, why: 'ruled', d: -13 });
  });

  it('refuses to apply what nobody decided, or for a player who did not play', () => {
    const disputed = { claim: BOB_WON, dispute: { alice: { seq: 3, why: 'illegal' as const, at: 5_100 } } };
    for (const result of [{}, disputed, { ...disputed, ruling: { w: '' } }, { void: { why: 'maxseq' as const, by: 'bob', at: 9_000 } }]) {
      expect(() => applyUpdate({ ...INPUTS, result }, TS), JSON.stringify(result)).toThrow(/nothing to apply/);
    }
    expect(() => applyUpdate({ ...INPUTS, result: { claim: { ...BOB_WON, w: 'carol' } } }, TS)).toThrow(/not in this match/);
    expect(() => applyUpdate({ ...INPUTS, by: 'a/b' }, TS)).toThrow(/bad uid/);
  });
});

// Deleting a lock that is gone, or that names a newer match, refuses the whole
// apply (the spike's A2), so a delete may only be there when the lock must be.
describe('the locks an apply deletes', () => {
  const deleted = (u: Record<string, unknown>) => Object.keys(u).filter((path) => u[path] === null).sort();
  const PENDS = ['rk/pend/alice', 'rk/pend/bob'];

  it('after a claim: both players\' pending match, which pairing set and only this can clear', () => {
    expect(deleted(applyUpdate(INPUTS, TS))).toEqual(PENDS);
    expect(deleted(okAndApplyUpdate(INPUTS, TS))).toEqual(PENDS);
  });

  it('after a ruling: neither, whatever the caller asks for, because the dispute let both go', () => {
    expect(deleted(applyUpdate({ ...RULED, clearPend: true }, TS))).toEqual([]);
    expect(deleted(applyUpdate({ ...RULED, clearPend: false }, TS))).toEqual([]);
  });

  it('active/{me}: only when the value just read is this match', () => {
    expect(deleted(applyUpdate({ ...INPUTS, active: M }, TS))).toEqual(['active/alice', ...PENDS]);
    // Already gone, or the player is in a newer match.
    for (const active of [null, OLD, '-NtestMatch000000002']) {
      expect(deleted(applyUpdate({ ...INPUTS, active }, TS)), String(active)).toEqual(PENDS);
    }
    // It is always the writer's own, also for the winner and after a ruling.
    expect(deleted(applyUpdate({ ...INPUTS, by: 'bob', active: M }, TS))).toEqual(['active/bob', ...PENDS]);
    expect(deleted(applyUpdate({ ...RULED, by: 'alice', active: M }, TS))).toEqual(['active/alice']);
  });

  it('the retry after a refusal: the same rows without the pending locks', () => {
    const { 'rk/pend/alice': _a, 'rk/pend/bob': _b, ...rest } = applyUpdate(INPUTS, TS);
    expect(sendable(applyUpdate({ ...INPUTS, clearPend: false }, TS))).toEqual(rest);
    expect(deleted(applyUpdate({ ...INPUTS, clearPend: false, active: M }, TS))).toEqual(['active/alice']);
    expect(deleted(okAndApplyUpdate({ ...INPUTS, clearPend: false }, TS))).toEqual([]);
  });
});

describe('disputes', () => {
  const dispute = { seq: 41, why: 'illegal', at: TS, v: PROTOCOL_VERSION };
  const record = { m: M, u: 'alice', k: 'ranked', why: 'illegal', seq: 41, at: TS };

  it('the first ranked dispute counts against both players and keeps the pair apart', () => {
    const u = sendable(rankedDisputeUpdate({ mid: M, meta: META, by: 'alice', seq: 41, why: 'illegal', first: true, clearPend: true, active: M }, TS));
    expect(u).toEqual({
      [`matches/${M}/result/dispute/alice`]: dispute,
      [`mod/disputes/${M}_alice`]: record,
      // The disputer can't read Bob's count, so the server adds the 1.
      'rk/dz/alice': { n: increment(1), m: M },
      'rk/dz/bob': { n: increment(1), m: M },
      'rk/pz/alice/bob': M,
      'rk/pz/bob/alice': M,
      'rk/pend/alice': null,
      'rk/pend/bob': null,
      'active/alice': null,
    });
  });

  it('the second one adds only itself and its record: the first let the pending locks go', () => {
    const second = { mid: M, meta: META, by: 'bob', seq: 41, why: 'claim', first: false, clearPend: true, active: null } as const;
    const rows = {
      [`matches/${M}/result/dispute/bob`]: { seq: 41, why: 'claim', at: TS, v: PROTOCOL_VERSION },
      [`mod/disputes/${M}_bob`]: { m: M, u: 'bob', k: 'ranked', why: 'claim', seq: 41, at: TS },
    };
    expect(sendable(rankedDisputeUpdate(second, TS))).toEqual(rows);
    expect(rankedDisputeUpdate({ ...second, active: M }, TS)).toEqual({ ...rows, 'active/bob': null });
    expect(() => rankedDisputeUpdate({ ...second, by: 'carol' }, TS)).toThrow(/not in this match/);
  });

  it('a lock never has to stand in a dispute\'s way: it can be sent without any', () => {
    const u = rankedDisputeUpdate({ mid: M, meta: META, by: 'alice', seq: 41, why: 'illegal', first: true, clearPend: false, active: OLD }, TS);
    expect(Object.values(u)).not.toContain(null);
    expect(Object.keys(u)).toHaveLength(6);
  });

  it('a casual record is stamped, and the stamp counts the UTC day', () => {
    const d = { mid: M, by: 'alice', seq: 41, why: 'illegal', day: D } as const;
    expect(sendable(disputeRecordUpdate({ ...d, rate: null }, TS))).toEqual({
      [`mod/disputes/${M}_alice`]: { ...record, k: 'casual' },
      'rate/alice/disp': { at: TS, d: D, n: 1, x: M },
    });
    expect(disputeRecordUpdate({ ...d, rate: { d: D, n: 4 } }, TS)['rate/alice/disp']).toMatchObject({ d: D, n: 5 });
    expect(disputeRecordUpdate({ ...d, rate: { d: D - 1, n: 20 } }, TS)['rate/alice/disp']).toMatchObject({ d: D, n: 1 });
  });

  it('a review and its log entry name each other', () => {
    const u = sendable(disputeReviewUpdate({ mid: M, uid: 'alice', by: 'mia', r: 'upheld', note: 'bot move 41', log: LOG[0] }, TS));
    expect(u).toEqual({
      [`mod/disputes/${M}_alice/rv`]: { by: 'mia', r: 'upheld', at: TS, note: 'bot move 41', log: LOG[0] },
      [`mod/log/${LOG[0]}`]: { by: 'mia', act: 'review', tgt: `${M}_alice`, at: TS },
    });
    const without = disputeReviewUpdate({ mid: M, uid: 'alice', by: 'mia', r: 'unclear', log: LOG[0] }, TS);
    expect(without[`mod/disputes/${M}_alice/rv`]).not.toHaveProperty('note');
  });
});

describe('rulingUpdate', () => {
  const ruling: RulingInput = {
    mid: M,
    meta: META,
    by: 'mia',
    w: 'alice',
    note: 'illegal attack',
    log: LOG[0],
    disputed: { dz: { a: { n: 1, m: M }, b: { n: 3, m: OLD } }, logs: { a: LOG[1], b: LOG[2] } },
  };
  const rulingRows = {
    [`matches/${M}/result/ruling`]: { w: 'alice', by: 'mia', at: TS, note: 'illegal attack', log: LOG[0] },
    [`mod/log/${LOG[0]}`]: { by: 'mia', act: 'ruling', tgt: M, w: 'alice', at: TS },
    'rk/dz/alice': { n: 0, m: M, log: LOG[1] },
    [`mod/log/${LOG[1]}`]: { by: 'mia', act: 'dz', tgt: 'alice', n: 0, at: TS },
    'rk/dz/bob': { n: 2, m: OLD, log: LOG[2] },
    [`mod/log/${LOG[2]}`]: { by: 'mia', act: 'dz', tgt: 'bob', n: 2, at: TS },
    'rk/pz/alice/bob': null,
    'rk/pz/bob/alice': null,
  };

  it('a disputed match: the ruling, both counts down with an entry each, and the pair free again', () => {
    expect(sendable(rulingUpdate(ruling, TS))).toEqual(rulingRows);
  });

  it('can review the disputes and apply the rating change in the same update', () => {
    const u = sendable(rulingUpdate({
      ...ruling,
      reviews: [{ uid: 'alice', r: 'upheld', log: LOG[3] }, { uid: 'bob', r: 'rejected', log: LOG[4] }],
      apply: { ratings: INPUTS.ratings, names: INPUTS.names, pairs: INPUTS.pairs, wallets: INPUTS.wallets, config: CONFIG, day: D },
    }, TS));
    expect(u).toMatchObject(rulingRows);
    expect(u[`mod/disputes/${M}_alice/rv`]).toEqual({ by: 'mia', r: 'upheld', at: TS, log: LOG[3] });
    expect(u[`mod/log/${LOG[4]}`]).toEqual({ by: 'mia', act: 'review', tgt: `${M}_bob`, at: TS });
    expect(u[`matches/${M}/result/applied`]).toEqual({ w: 'alice', da: 13, db: -13, by: 'mia', at: TS });
    expect(u['ratings/alice']).toMatchObject({ r: 1_263, st: 3, best: 1_263 });
    expect(u['ratings/bob']).toMatchObject({ r: 1_167, st: -2 });
    expect(u[`history/bob/${M}`]).toMatchObject({ w: false, why: 'ruled', d: -13 });
    // 8 of the ruling, 2 for each review, 11 of the apply, and no lock.
    expect(Object.keys(u)).toHaveLength(8 + 4 + 11);
    expect(u).not.toHaveProperty(['rk/pend/alice']);
  });

  it('a maxseq or stale void has no counts and no pair marker to undo', () => {
    expect(sendable(rulingUpdate({ ...ruling, w: '', note: undefined, disputed: null }, TS))).toEqual({
      [`matches/${M}/result/ruling`]: { w: '', by: 'mia', at: TS, log: LOG[0] },
      [`mod/log/${LOG[0]}`]: { by: 'mia', act: 'ruling', tgt: M, w: '', at: TS },
    });
  });

  it("the admin's own count names the match it rules on, which the rules ask of its own row", () => {
    // bob, an admin, lets the no contest stand on alice's dispute of their match.
    const u = rulingUpdate({ ...ruling, by: 'bob', w: '', note: undefined }, TS);
    expect(u['rk/dz/bob']).toEqual({ n: 2, m: M, log: LOG[2] });
    // Another player's row keeps the match it named.
    expect(u['rk/dz/alice']).toEqual({ n: 0, m: M, log: LOG[1] });
    expect(rulingUpdate(ruling, TS)['rk/dz/bob']).toEqual({ n: 2, m: OLD, log: LOG[2] });
  });

  it('a count never goes below 0', () => {
    const u = rulingUpdate({ ...ruling, disputed: { dz: { a: { n: 0, m: M }, b: { n: 1, m: M } }, logs: { a: LOG[1], b: LOG[2] } } }, TS);
    expect([u['rk/dz/alice'], u['rk/dz/bob']]).toMatchObject([{ n: 0 }, { n: 0 }]);
  });

  it('refuses a winner who did not play, an apply without a winner, reused log ids and long notes', () => {
    const apply = { ratings: INPUTS.ratings, names: INPUTS.names, pairs: INPUTS.pairs, wallets: INPUTS.wallets, config: CONFIG, day: D };
    expect(() => rulingUpdate({ ...ruling, w: 'carol' }, TS)).toThrow(/not in this match/);
    expect(() => rulingUpdate({ ...ruling, w: '', apply }, TS)).toThrow(/nothing to apply/);
    expect(() => rulingUpdate({ ...ruling, disputed: { ...ruling.disputed!, logs: { a: LOG[1], b: LOG[1] } } }, TS)).toThrow(/its own id/);
    expect(() => rulingUpdate({ ...ruling, reviews: [{ uid: 'alice', r: 'upheld', log: LOG[0] }] }, TS)).toThrow(/its own id/);
    expect(() => rulingUpdate({ ...ruling, note: 'x'.repeat(RULING_NOTE_MAX_LEN + 1) }, TS)).toThrow(/at most 200/);
    expect(() => rulingUpdate({ ...ruling, log: 'l1' }, TS)).toThrow(/log id/);
    // Ids that start with g belong to deleted lobby messages.
    expect(() => disputeReviewUpdate({ mid: M, uid: 'alice', by: 'mia', r: 'upheld' as DisputeVerdict, log: `g${LOG[0].slice(1)}` }, TS)).toThrow(/log id/);
  });
});

describe('the Saturday Cup', () => {
  const K = '2026-12-19';
  const [entry, count, stamp] = [`cup/${K}/in/alice`, `cup/${K}/n`, 'rate/alice/cup'];

  it('signing up brings the own row, one more and the time of it; taking it back, one less', () => {
    expect([cupEntryPath(K, 'alice'), cupCountPath(K), cupStampPath('alice')]).toEqual([entry, count, stamp]);
    expect(sendable(cupSignUpUpdate(K, 'alice', TS))).toEqual({ [entry]: TS, [count]: increment(1), [stamp]: { at: TS } });
    expect(sendable(cupTakeBackUpdate(K, 'alice'))).toEqual({ [entry]: null, [count]: increment(-1) });
    for (const path of [cupCountPath, (k: string) => cupEntryPath(k, 'alice')]) expect(() => path('2026-12-19/x')).toThrow(/cup key/);
    expect(() => cupEntryPath(K, 'a/b')).toThrow(/bad uid/);
  });

  it('a game brings its points, the first place when it is one, and the sign-up of who has none', () => {
    const game = { k: K, uid: 'alice', name: 'Ann', row: null, top: { u: 'bob', n: 'Bob', p: 3 }, signedUp: true, rating: { g: 13, st: 1 }, points: { win: 3, run: 4, loss: 1 } };
    const row = { [`cup/${K}/s/alice`]: { n: 'Ann', p: 3, w: 1, l: 0, g: 13, at: TS } };
    expect(sendable(cupScoreUpdate(game, TS))).toEqual(row); // Bob had them first
    expect(sendable(cupScoreUpdate({ ...game, top: null, signedUp: false }, TS))).toEqual({
      ...row, [`cup/${K}/top`]: { u: 'alice', n: 'Ann', p: 3 }, [entry]: TS, [count]: increment(1),
    });
  });
});

describe('configFlagUpdate', () => {
  it('flips one switch and logs the new value', () => {
    expect(sendable(configFlagUpdate('ranked', false, 'mia', LOG[0], TS))).toEqual({
      'config/flags/ranked': false,
      [`mod/log/${LOG[0]}`]: { by: 'mia', act: 'flag', tgt: 'ranked', v: false, at: TS },
    });
    expect(sendable(configFlagUpdate('chatRead', 'accounts', 'mia', LOG[0], TS))['config/flags/chatRead']).toBe('accounts');
    expect(() => configFlagUpdate('elo' as 'ranked', true, 'mia', LOG[0], TS)).toThrow(/config flag/);
  });
});
