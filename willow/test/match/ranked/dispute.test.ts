// disputeMatch() over a fake database that refuses when told to, on a fake clock (CONTRACT.md
// §4.9, §4.13, §6.6, §6.12): a ranked dispute with its record and counters that is sent again
// until it is in; a casual one alone, with its record after it when an account is involved.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_READ_MS, disputeMatch } from '../../../src/match/online/ranked';
import { PROTOCOL_VERSION, type MatchMeta } from '../../../src/net/contract';
import { fakeDatabase, type FakeDatabase } from './fake-db';
import { A, B, CONFIG, DAY, LIMITS, META, MID, NOON, OTHER_MID, paths, seed, won } from './world';

const quiet = { warn: () => {}, info: () => {} };
const options = { serverNow: () => Date.now(), limits: LIMITS, retain: () => () => {}, logger: quiet };
async function settled<T>(p: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return p;
}
/** Bob disputes Alice's claim of seq 9. */
const bobs = (meta: MatchMeta = META) => ({ mid: MID, meta, seq: 9, why: 'claim' as const, detail: 'claim seq 9: the winner is wrong', hp: 'a1b2', hx: 'c3d4' });
const RECORD = `mod/disputes/${MID}_${B}`;
/** What was sent, but the diagnostics (they follow every dispute that is in). */
const sentBut = (db: FakeDatabase) => db.sent.filter((s) => !(paths(s.values).length === 1 && paths(s.values)[0] === `${RECORD}/x`));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOON);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('disputeMatch() in a ranked match', () => {
  it("the match's first: one update with its record, both counters and the pair marker, the locks; then the diagnostics", async () => {
    const db = fakeDatabase();
    seed(db, won(NOON - 1_000));
    expect(await settled(disputeMatch(db.client(B), bobs(), options))).toBe('disputed');
    expect(sentBut(db)).toHaveLength(1);
    expect(paths(db.sent[1].values)).toEqual([`${RECORD}/x`]);
    expect(paths(db.sent[0].values)).toEqual([
      `active/${B}`,
      `matches/${MID}/result/dispute/${B}`,
      RECORD,
      `rk/dz/${A}`, `rk/dz/${B}`,
      `rk/pend/${A}`, `rk/pend/${B}`,
      `rk/pz/${A}/${B}`, `rk/pz/${B}/${A}`,
    ]);
    expect(db.read(`matches/${MID}/result/dispute/${B}`)).toEqual({ seq: 9, why: 'claim', at: NOON, v: PROTOCOL_VERSION });
    expect(db.read(`rk/dz/${A}`)).toEqual({ n: 1, m: MID });
    expect(db.read(`rk/dz/${B}`)).toEqual({ n: 1, m: MID });
    expect(db.read(`rk/pz/${A}/${B}`)).toBe(MID);
    expect(db.read(RECORD)).toMatchObject({ m: MID, u: B, k: 'ranked', why: 'claim', seq: 9, at: NOON });
    expect(db.read(`${RECORD}/x`)).toMatchObject({ v: PROTOCOL_VERSION, hp: 'a1b2', hx: 'c3d4', d: 'claim seq 9: the winner is wrong' });
    expect(db.read('rk/pend')).toBeNull();
    expect(db.read(`active/${B}`)).toBeNull();
  });

  it('a counter row that is missing or holds an older count goes up by one on the server', async () => {
    const db = fakeDatabase();
    seed(db, won(NOON - 1_000));
    db.write(`rk/dz/${A}`, { n: 2, m: OTHER_MID });
    expect(await settled(disputeMatch(db.client(B), bobs(), options))).toBe('disputed');
    expect(db.read(`rk/dz/${A}`)).toEqual({ n: 3, m: MID });
    expect(db.read(`rk/dz/${B}`)).toEqual({ n: 1, m: MID });
  });

  it('both at once: the later one is refused, and sent again as not the first, without counters or locks', async () => {
    const db = fakeDatabase();
    seed(db, won(NOON - 1_000));
    db.rules = () => {
      if (db.sent.length > 0) return false;
      // Alice's dispute got there first, with the counters and the markers.
      db.write(`matches/${MID}/result/dispute/${A}`, { seq: 8, why: 'digest', at: NOON });
      db.write(`rk/dz/${A}`, { n: 1, m: MID });
      db.write(`rk/dz/${B}`, { n: 1, m: MID });
      db.write('rk/pend', null);
      return true;
    };
    expect(await settled(disputeMatch(db.client(B), bobs(), options))).toBe('disputed');
    expect(sentBut(db).map((s) => s.at - NOON)).toEqual([0, 250]);
    expect(paths(db.sent[1].values)).toEqual([`active/${B}`, `matches/${MID}/result/dispute/${B}`, RECORD]);
    expect(db.read(`rk/dz/${B}`)).toEqual({ n: 1, m: MID });
  });

  it('a slow read of active/{me} does not hold it up: after ACTIVE_READ_MS it goes without deleting that lock', async () => {
    const db = fakeDatabase();
    seed(db, won(NOON - 1_000));
    db.onRead = (path) => (path === `active/${B}` ? new Promise<void>(() => {}) : undefined);
    expect(await settled(disputeMatch(db.client(B), bobs(), options))).toBe('disputed');
    expect(sentBut(db).map((s) => s.at - NOON)).toEqual([ACTIVE_READ_MS]);
    expect(paths(db.sent[0].values)).not.toContain(`active/${B}`);
    expect(db.read(`active/${B}`)).toBe(MID);
  });

  it('already in a new match: its lock is left alone', async () => {
    const db = fakeDatabase();
    seed(db, won(NOON - 1_000));
    db.write(`active/${B}`, OTHER_MID);
    expect(await settled(disputeMatch(db.client(B), bobs(), options))).toBe('disputed');
    expect(paths(db.sent[0].values)).not.toContain(`active/${B}`);
    expect(db.read(`active/${B}`)).toBe(OTHER_MID);
  });

  it('refused for no reason it can read: sent again until the claim is final, then too late', async () => {
    const db = fakeDatabase();
    seed(db, won(NOON - 1_000));
    db.rules = () => true;
    expect(await settled(disputeMatch(db.client(B), bobs(), options))).toBe('too-late');
    // The claim is final 2 s after it (TEST_LIMITS): 1 s was left. Only the first try deletes the locks.
    expect(db.sent.map((s) => s.at - NOON)).toEqual([0, 250, 750]);
    expect(db.sent.map((s) => paths(s.values).some((p) => p.startsWith('rk/pend/')))).toEqual([true, false, false]);
  });

  it('nothing to do when it is in already or the claim is final', async () => {
    const mine = fakeDatabase();
    seed(mine, { ...won(NOON - 1_000), dispute: { [B]: { seq: 9, why: 'claim', at: NOON - 10 } } });
    expect(await settled(disputeMatch(mine.client(B), bobs(), options))).toBe('already');
    const final = fakeDatabase();
    seed(final, { ...won(NOON - 1_000), ok: { [B]: NOON - 500 } });
    expect(await settled(disputeMatch(final.client(B), bobs(), options))).toBe('too-late');
    for (const db of [mine, final]) expect(db.sent).toEqual([]);
  });
});

describe('disputeMatch() in a casual match', () => {
  const casual: MatchMeta = { a: A, b: B, mode: 'casual', v: 2, at: NOON - 60_000 };
  const casualSeed = (opponentName: boolean) => {
    const db = fakeDatabase();
    db.write('config', CONFIG);
    db.write(`matches/${MID}/meta`, casual);
    db.write(`matches/${MID}/result`, won(NOON - 1_000));
    if (opponentName) db.write(`profiles/${A}`, { n: 'Alice', k: 'alice', at: 1 });
    return db;
  };

  it('a guest against an account: the dispute alone, then its record with the rate stamp, then the diagnostics', async () => {
    const db = casualSeed(true);
    expect(await settled(disputeMatch(db.client(B, false), bobs(casual), options))).toBe('disputed');
    expect(paths(db.sent[0].values)).toEqual([`matches/${MID}/result/dispute/${B}`]);
    expect(paths(db.sent[1].values)).toEqual([RECORD, `rate/${B}/disp`]);
    expect(db.read(RECORD)).toMatchObject({ m: MID, u: B, k: 'casual', why: 'claim', seq: 9 });
    expect(db.read(`rate/${B}/disp`)).toEqual({ at: NOON, d: DAY, n: 1, x: MID });
    expect(db.read(`${RECORD}/x`)).toMatchObject({ v: PROTOCOL_VERSION, hp: 'a1b2' });
  });

  it('two guests: the dispute, and no record', async () => {
    const db = casualSeed(false);
    expect(await settled(disputeMatch(db.client(B, false), bobs(casual), options))).toBe('disputed');
    expect(db.sent).toHaveLength(1); // no record, so no diagnostics either
    expect(db.read(RECORD)).toBeNull();
  });

  it("an account's record waits for the rate gap; with the day's records used up there is none", async () => {
    const gap = CONFIG.limits.dispMs as number;
    const waits = casualSeed(false);
    waits.write(`rate/${B}/disp`, { at: NOON - 100, d: DAY, n: 1, x: OTHER_MID });
    expect(await settled(disputeMatch(waits.client(B), bobs(casual), options))).toBe('disputed');
    expect(waits.sent[1].at - NOON).toBeGreaterThanOrEqual(gap - 100);
    expect(waits.read(`rate/${B}/disp`)).toMatchObject({ d: DAY, n: 2, x: MID });

    const spent = casualSeed(false);
    spent.write(`rate/${B}/disp`, { at: NOON - 100_000, d: DAY, n: CONFIG.limits.dispDay, x: OTHER_MID });
    expect(await settled(disputeMatch(spent.client(B), bobs(casual), options))).toBe('disputed');
    expect(spent.sent).toHaveLength(1);
  });

  it('a refused casual dispute (the claim is final already) is too late, and sent once', async () => {
    const db = casualSeed(true);
    db.rules = () => true;
    expect(await settled(disputeMatch(db.client(B, false), bobs(casual), options))).toBe('too-late');
    expect(db.sent).toHaveLength(1);
  });
});
