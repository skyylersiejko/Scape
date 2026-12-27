// applyRanked(), confirmRanked() and clearPending() over a fake database that refuses when
// told to, on a fake clock (CONTRACT.md §6.12).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyRanked, clearPending, confirmRanked, rankedActivity } from '../../../src/match/online/ranked';
import { fakeDatabase, type FakeDatabase } from './fake-db';
import { A, B, BOB, DAY, LIMITS, MID, NOON, OTHER_MID, concede, paths, seed, won } from './world';

const quiet = { warn: () => {}, info: () => {} };
const options = { serverNow: () => Date.now(), limits: LIMITS, retain: () => () => {}, logger: quiet };
/** Runs the fake clock until nothing waits, then the answer. */
async function settled<T>(p: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return p;
}
const lockPaths = (values: Record<string, unknown>) => paths(values).filter((p) => p.startsWith('rk/pend/') || p.startsWith('active/'));
const since = (db: FakeDatabase) => db.sent.map((s) => s.at - NOON);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOON);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('applyRanked()', () => {
  it('a concede, at once: the worked example, with both pending locks and the active lock that names the match', async () => {
    const db = fakeDatabase();
    seed(db, concede(NOON - 1_000));
    expect(await settled(applyRanked(db.client(B), MID, options))).toBe('applied');
    expect(db.sent).toHaveLength(1);
    expect(paths(db.sent[0].values)).toEqual([
      `active/${B}`,
      `history/${A}/${MID}`, `history/${B}/${MID}`,
      `lb/S1/${A}`, `lb/S1/${B}`,
      `matches/${MID}/result/applied`,
      `ratings/${A}`, `ratings/${B}`,
      `rk/pair/${A}/${B}`, `rk/pair/${B}/${A}`,
      `rk/pend/${A}`, `rk/pend/${B}`,
      `wallet/${A}`, `wallet/${B}`,
    ]);
    expect(db.read(`matches/${MID}/result/applied`)).toEqual({ w: B, da: -19, db: 19, by: B, at: NOON });
    expect(db.read(`ratings/${A}`)).toEqual({ r: 1231, g: 15, w: 9, l: 6, st: -1, bs: 4, best: 1262, dd: DAY, dn: 5, at: NOON, m: MID });
    expect(db.read(`ratings/${B}`)).toEqual({ r: 1199, g: 31, w: 15, l: 16, st: 1, bs: 3, best: 1240, dd: DAY, dn: 1, at: NOON, m: MID });
    expect(db.read(`history/${A}/${MID}`)).toEqual({ o: B, n: 'Bob', w: false, d: -19, r: 1231, why: 'concede', at: NOON });
    expect(db.read(`history/${B}/${MID}`)).toEqual({ o: A, n: 'Alice', w: true, d: 19, r: 1199, why: 'concede', at: NOON });
    // 10 SP a game, and 30 more for Bob's first win of the day.
    expect(db.read(`wallet/${A}`)).toEqual({ sp: 10, fw: 0, m: MID });
    expect(db.read(`wallet/${B}`)).toEqual({ sp: 40, fw: DAY, m: MID });
    expect(db.read('lb/S1')).toEqual({ [A]: { r: 1231, n: 'Alice' }, [B]: { r: 1199, n: 'Bob' } });
    expect(db.read(`rk/pair/${A}/${B}`)).toEqual({ d: DAY, n: 1, m: MID });
    expect(db.read('rk/pend')).toBeNull();
    expect(db.read('active')).toEqual({ [A]: MID }); // Alice's own client lets hers go
  });

  it('a refusal: it reads everything again and sends again 1 s later, without the pending locks', async () => {
    const db = fakeDatabase();
    seed(db, concede(NOON - 1_000));
    db.rules = () => db.sent.length === 0;
    expect(await settled(applyRanked(db.client(B), MID, options))).toBe('applied');
    expect(since(db)).toEqual([0, 1_000]);
    expect(lockPaths(db.sent[0].values)).toEqual([`active/${B}`, `rk/pend/${A}`, `rk/pend/${B}`]);
    expect(lockPaths(db.sent[1].values)).toEqual([`active/${B}`]);
    expect(db.read(`ratings/${B}`)).toMatchObject({ r: 1199, at: NOON + 1_000 });
  });

  it('when nothing it can read has changed, every other try takes the opponent for ranked-banned', async () => {
    const db = fakeDatabase();
    seed(db, concede(NOON - 1_000));
    // Alice is banned from ranked: Bob can't read that, and the rules refuse her board row.
    db.rules = (values) => `lb/S1/${A}` in values;
    expect(await settled(applyRanked(db.client(B), MID, options))).toBe('applied');
    expect(db.sent.map((s) => [s.at - NOON, `lb/S1/${A}` in s.values, lockPaths(s.values).length > 1])).toEqual([
      [0, true, true],
      [1_000, true, false],
      [3_000, false, false],
    ]);
    expect(db.read('lb/S1')).toEqual({ [B]: { r: 1199, n: 'Bob' } });
  });

  it('its own ban it can read: no board row of its own, from the first try', async () => {
    const db = fakeDatabase();
    seed(db, concede(NOON - 1_000));
    db.write(`mod/rb/${B}`, { until: NOON + 3_600_000, why: 'x', at: 1, log: OTHER_MID });
    expect(await settled(applyRanked(db.client(B), MID, options))).toBe('applied');
    expect(db.sent).toHaveLength(1);
    expect(db.read('lb/S1')).toEqual({ [A]: { r: 1231, n: 'Alice' } });
  });

  it('refused every time: five more tries, 1, 2, 4, 8 and 16 s apart, then it leaves it to the next start', async () => {
    const db = fakeDatabase();
    seed(db, concede(NOON - 1_000));
    db.rules = () => true;
    const bob = db.client(B);
    expect(await settled(applyRanked(bob, MID, options))).toBe('retry-later');
    expect(since(db)).toEqual([0, 1_000, 3_000, 7_000, 15_000, 31_000]);
    expect(rankedActivity(bob, MID)).toMatchObject({ applying: false, last: 'retry-later' });
    expect(db.read(`matches/${MID}/result/applied`)).toBeNull();
  });

  it('the other player was faster: already, and nothing more is sent', async () => {
    const db = fakeDatabase();
    seed(db, concede(NOON - 1_000));
    db.rules = () => {
      db.write(`matches/${MID}/result/applied`, { w: B, da: -19, db: 19, by: A, at: NOON });
      return true;
    };
    expect(await settled(applyRanked(db.client(B), MID, options))).toBe('already');
    expect(db.sent).toHaveLength(1);
  });

  it('a claim that can still be disputed is not final: nothing is sent; the ok or the window makes it final', async () => {
    const db = fakeDatabase();
    seed(db, won(NOON - 1_000));
    const alice = db.client(A);
    expect(await settled(applyRanked(alice, MID, options))).toBe('not-final');
    expect(db.sent).toEqual([]);
    db.write(`matches/${MID}/result/ok/${B}`, NOON - 500);
    expect(await settled(applyRanked(alice, MID, options))).toBe('applied');
    expect(db.read(`matches/${MID}/result/applied`)).toMatchObject({ w: A, da: 13, db: -13, by: A });

    const late = fakeDatabase();
    seed(late, won(NOON - LIMITS.disputeWindowMs));
    expect(await settled(applyRanked(late.client(A), MID, options))).toBe('applied');
  });

  it('never a rating change for a casual match, a gone one, a void, a dispute or a ruling that upholds it', async () => {
    const cases: Array<[string, (db: FakeDatabase) => void]> = [
      ['casual', (db) => db.write(`matches/${MID}/meta/mode`, 'casual')],
      ['gone', (db) => db.write(`matches/${MID}`, null)],
      ['void', (db) => db.write(`matches/${MID}/result`, { void: { why: 'stale', by: A, at: NOON } })],
      ['dispute', (db) => db.write(`matches/${MID}/result/dispute/${B}`, { seq: 9, why: 'claim', at: NOON })],
      ['upheld', (db) => {
        db.write(`matches/${MID}/result/dispute/${B}`, { seq: 9, why: 'claim', at: NOON });
        db.write(`matches/${MID}/result/ruling`, { w: '', by: 'admin1', at: NOON, log: OTHER_MID });
      }],
    ];
    for (const [name, change] of cases) {
      const db = fakeDatabase();
      seed(db, concede(NOON - 1_000));
      change(db);
      expect(await settled(applyRanked(db.client(B), MID, options)), name).toBe('nocontest');
      expect(db.sent, name).toEqual([]);
    }
  });

  it('a ruling that names a winner: applied as ruled, and no pending lock is touched (a newer match may hold it)', async () => {
    const db = fakeDatabase();
    seed(db, {
      ...won(NOON - 5_000),
      dispute: { [B]: { seq: 9, why: 'claim', at: NOON - 4_000 } },
      ruling: { w: B, by: 'admin1', at: NOON - 1_000, log: OTHER_MID },
    });
    db.write(`rk/pend/${A}`, OTHER_MID);
    db.write(`rk/pend/${B}`, null);
    expect(await settled(applyRanked(db.client(B), MID, options))).toBe('applied');
    expect(lockPaths(db.sent[0].values)).toEqual([`active/${B}`]);
    expect(db.read(`history/${B}/${MID}`)).toMatchObject({ w: true, d: 19, why: 'ruled' });
    expect(db.read(`rk/pend/${A}`)).toBe(OTHER_MID);
  });

  it('an active lock that names a newer match is left alone', async () => {
    const db = fakeDatabase();
    seed(db, concede(NOON - 1_000));
    db.write(`active/${B}`, OTHER_MID);
    expect(await settled(applyRanked(db.client(B), MID, options))).toBe('applied');
    expect(lockPaths(db.sent[0].values)).toEqual([`rk/pend/${A}`, `rk/pend/${B}`]);
    expect(db.read(`active/${B}`)).toBe(OTHER_MID);
  });

  it('a read that fails costs one try, and nothing throws', async () => {
    const db = fakeDatabase();
    seed(db, concede(NOON - 1_000));
    let failed = 0;
    db.onRead = (path) => {
      if (path === `wallet/${A}` && failed++ === 0) throw new Error('the network went away');
    };
    expect(await settled(applyRanked(db.client(B), MID, options))).toBe('applied');
    expect(since(db)).toEqual([1_000]);
  });

  it('two callers at once (a session and the resolver) share one apply', async () => {
    const db = fakeDatabase();
    seed(db, concede(NOON - 1_000));
    const bob = db.client(B);
    const first = applyRanked(bob, MID, options);
    const second = applyRanked(bob, MID, options);
    expect(second).toBe(first);
    expect(rankedActivity(bob, MID).applying).toBe(true);
    expect(await settled(first)).toBe('applied');
    expect(db.sent).toHaveLength(1);
  });

  it('across midnight UTC: the retry is built for the new day', async () => {
    const lastSecond = Date.UTC(2026, 11, 17, 23, 59, 59, 500);
    vi.setSystemTime(lastSecond);
    const db = fakeDatabase();
    seed(db, concede(lastSecond - 1_000));
    // The rules' day is the server's: the first try still says yesterday.
    db.rules = () => db.sent.length === 0;
    expect(await settled(applyRanked(db.client(B), MID, options))).toBe('applied');
    expect(since(db).map((t) => t - (lastSecond - NOON))).toEqual([0, 1_000]);
    // Alice's 4 games today were yesterday's now: her count starts again.
    expect(db.read(`ratings/${A}`)).toMatchObject({ dd: DAY + 1, dn: 1 });
    expect(db.read(`ratings/${B}`)).toMatchObject({ dd: DAY + 1, dn: 1 });
    expect(db.read(`wallet/${B}`)).toEqual({ sp: 40, fw: DAY + 1, m: MID });
    expect(db.read(`rk/pair/${B}/${A}`)).toEqual({ d: DAY + 1, n: 1, m: MID });
  });

  it('the rating floor, placement and the streaks come from the rows as read', async () => {
    const db = fakeDatabase();
    seed(db, concede(NOON - 1_000), { meta: { ra: 110, rb: 1180, sa: 29, sb: 16, pl: false } });
    db.write(`ratings/${A}`, { r: 110, g: 20, w: 2, l: 18, st: -4, bs: 1, best: 1200, dd: DAY, dn: 1, at: 1 });
    expect(await settled(applyRanked(db.client(B), MID, options))).toBe('applied');
    // Erin's case: -16 stops at the floor of 100; her history says -10.
    expect(db.read(`matches/${MID}/result/applied`)).toMatchObject({ da: -16, db: 16 });
    expect(db.read(`ratings/${A}`)).toMatchObject({ r: 100, st: -5, l: 19 });
    expect(db.read(`history/${A}/${MID}`)).toMatchObject({ d: -10, r: 100 });

    const placement = fakeDatabase();
    seed(placement, concede(NOON - 1_000), { meta: { pl: true } });
    placement.write(`ratings/${A}`, { r: 1200, g: 0, w: 0, l: 0, st: 0, bs: 0, best: 1200, dd: 0, dn: 0, at: 1 });
    expect(await settled(applyRanked(placement.client(B), MID, options))).toBe('applied');
    expect(placement.read(`matches/${MID}/result/applied`)).toMatchObject({ da: 0, db: 0 });
    expect(placement.read(`ratings/${A}`)).toMatchObject({ r: 1200, g: 1, l: 1, st: -1 });
    // Only the placed player has a board row: Alice has played 1 game of 2.
    expect(placement.read('lb/S1')).toEqual({ [B]: { r: 1180, n: 'Bob' } });
    expect(placement.read(`ratings/${B}`)).toMatchObject({ r: 1180, g: 31, st: 1, bs: BOB.bs });
  });
});

describe('confirmRanked()', () => {
  it("the claimer's opponent: its ok and the whole apply in one update", async () => {
    const db = fakeDatabase();
    seed(db, won(NOON - 1_000));
    expect(await settled(confirmRanked(db.client(B), MID, options))).toBe('applied');
    expect(db.sent).toHaveLength(1);
    expect(paths(db.sent[0].values)).toContain(`matches/${MID}/result/ok/${B}`);
    expect(db.read(`matches/${MID}/result/ok/${B}`)).toBe(NOON);
    expect(db.read(`matches/${MID}/result/applied`)).toEqual({ w: A, da: 13, db: -13, by: B, at: NOON });
    expect(db.read('rk/pend')).toBeNull();
  });

  it('refused: the ok alone, and the apply after it keeps the pending locks', async () => {
    const db = fakeDatabase();
    seed(db, won(NOON - 1_000));
    db.rules = (values) => `matches/${MID}/result/applied` in values && db.sent.length === 0;
    const bob = db.client(B);
    expect(await settled(confirmRanked(bob, MID, options))).toBe('ok');
    expect(paths(db.sent[1].values)).toEqual([`matches/${MID}/result/ok/${B}`]);
    expect(await settled(applyRanked(bob, MID, options))).toBe('applied');
    expect(lockPaths(db.sent[2].values)).toEqual([`active/${B}`]);
  });

  it('nothing to agree with: its own claim, a dispute, a void; and an applied match', async () => {
    const own = fakeDatabase();
    seed(own, won(NOON - 1_000, B));
    expect(await settled(confirmRanked(own.client(B), MID, options))).toBe('nocontest');
    const disputed = fakeDatabase();
    seed(disputed, { ...won(NOON - 1_000), dispute: { [B]: { seq: 9, why: 'claim', at: NOON } } });
    expect(await settled(confirmRanked(disputed.client(B), MID, options))).toBe('nocontest');
    const applied = fakeDatabase();
    seed(applied, { ...won(NOON - 1_000), applied: { w: A, da: 13, db: -13, by: A, at: NOON } });
    expect(await settled(confirmRanked(applied.client(B), MID, options))).toBe('already');
    for (const db of [own, disputed, applied]) expect(db.sent).toEqual([]);
  });
});

describe('clearPending()', () => {
  it('deletes the lock only when it names the match', async () => {
    const db = fakeDatabase();
    seed(db, null);
    expect(await settled(clearPending(db.client(B), MID, { logger: quiet }))).toBe(true);
    expect(db.read(`rk/pend/${B}`)).toBeNull();
    db.write(`rk/pend/${B}`, OTHER_MID);
    expect(await settled(clearPending(db.client(B), MID, { logger: quiet }))).toBe(true);
    expect(db.read(`rk/pend/${B}`)).toBe(OTHER_MID);
    expect(db.sent).toHaveLength(1);
  });

  it('a refusal (the match is not settled) leaves it and says so', async () => {
    const db = fakeDatabase();
    seed(db, null);
    db.rules = () => true;
    expect(await settled(clearPending(db.client(B), MID, { logger: quiet }))).toBe(false);
    expect(db.read(`rk/pend/${B}`)).toBe(MID);
  });
});
