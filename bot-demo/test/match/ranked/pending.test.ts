// resolvePending(): the lock rk/pend/{me} brings a ranked result home, in each state of its
// match (CONTRACT.md §6.12), over a fake database on a fake clock.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PENDING_CHECK_AFTER_MS, resolvePending, type PendingOptions, type PendingState } from '../../../src/match/online/resolver';
import { OnlineMatchSession } from '../../../src/match/online/session';
import { TEST_LIMITS } from '../../../src/net/contract';
import { memoryStore } from '../../../src/net/store';
import { fakeDatabase, type FakeDatabase } from './fake-db';
import { A, B, LIMITS, MID, NOON, concede, seed, won } from './world';

const quiet = { warn: () => {}, info: () => {} };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOON);
});
afterEach(() => {
  vi.useRealTimers();
});

/** Bob's resolver, with its states in order; `check` records the matches it opened a check for. */
function bobs(db: FakeDatabase, over: Partial<PendingOptions> = {}) {
  const states: PendingState[] = [];
  const checks: Array<{ mid: string; disposed: boolean }> = [];
  const client = db.client(B);
  const resolver = resolvePending(client, {
    uid: B,
    serverNow: () => Date.now(),
    limits: LIMITS,
    retain: () => () => {},
    logger: quiet,
    openCheck: (mid) => {
      const check = { mid, disposed: false };
      checks.push(check);
      return { dispose: () => void (check.disposed = true) };
    },
    ...over,
  });
  resolver.subscribe((s) => states.push(s));
  return { client, resolver, states, checks, kinds: () => states.map((s) => s.kind) };
}

/** Lets reads, listeners and timers due by `ms` from now run. */
const after = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe('resolvePending()', () => {
  it('no lock: idle', async () => {
    const db = fakeDatabase();
    seed(db, null);
    db.write(`rk/pend/${B}`, null);
    const bob = bobs(db);
    await after();
    expect(bob.resolver.state).toEqual({ kind: 'idle' });
    expect(db.sent).toEqual([]);
    bob.resolver.stop();
  });

  it('a lock to a match that is applied, void, disputed or gone: deleted', async () => {
    const cases: Array<[string, (db: FakeDatabase) => void]> = [
      ['applied', (db) => db.write(`matches/${MID}/result`, { ...concede(NOON - 9_000), applied: { w: B, da: -19, db: 19, by: A, at: NOON } })],
      ['void', (db) => db.write(`matches/${MID}/result`, { void: { why: 'noshow', by: A, at: NOON } })],
      ['disputed', (db) => db.write(`matches/${MID}/result`, { ...won(NOON - 1_000), dispute: { [A]: { seq: 3, why: 'digest', at: NOON } } })],
      ['gone', (db) => db.write(`matches/${MID}`, null)],
    ];
    for (const [name, change] of cases) {
      const db = fakeDatabase();
      seed(db, null);
      change(db);
      const bob = bobs(db);
      await after();
      expect(db.read(`rk/pend/${B}`), name).toBeNull();
      expect(db.read(`rk/pend/${A}`), name).toBe(MID); // Alice's own client lets hers go
      expect(bob.kinds(), name).toEqual(['reading', 'clearing', 'idle']);
      bob.resolver.stop();
    }
  });

  it('a final claim: applied, and the apply takes both locks with it', async () => {
    const db = fakeDatabase();
    seed(db, concede(NOON - 9_000));
    const bob = bobs(db);
    await after();
    expect(db.read(`matches/${MID}/result/applied`)).toMatchObject({ w: B, by: B });
    expect(db.read('rk/pend')).toBeNull();
    expect(bob.kinds()).toEqual(['reading', 'applying', 'idle']);
    bob.resolver.stop();
  });

  it('our own claim, not final: it waits for the window, then applies (the claimer left the match screen)', async () => {
    const db = fakeDatabase();
    seed(db, won(NOON - 500, B));
    const bob = bobs(db);
    await after();
    const until = NOON - 500 + LIMITS.disputeWindowMs;
    expect(bob.resolver.state).toEqual({ kind: 'waiting', mid: MID, until });
    expect(db.sent).toEqual([]);
    await after(until - NOON + 200);
    expect(db.read(`matches/${MID}/result/applied`)).toMatchObject({ w: B, db: 19, by: B });
    expect(bob.resolver.state).toEqual({ kind: 'idle' });
    bob.resolver.stop();
  });

  it("a final claim that the other player applies first (Bob's own concede, a forfeit against him): it waits, and applies only when nothing has come", async () => {
    for (const claim of [{ w: A, why: 'concede', by: B }, { w: A, why: 'abandon', by: A }] as const) {
      const until = NOON + LIMITS.disputeWindowMs;
      for (const comes of [true, false]) {
        vi.setSystemTime(NOON);
        const db = fakeDatabase();
        seed(db, { claim: { ...claim, at: NOON, seq: 9, h: 'abc' } });
        const bob = bobs(db);
        await after();
        expect(bob.resolver.state, claim.why).toEqual({ kind: 'waiting', mid: MID, until });
        if (comes) {
          // Alice's page sends it, and both locks go with it.
          db.write(`matches/${MID}/result/applied`, { w: A, da: 13, db: -13, by: A, at: NOON });
          db.write('rk/pend', null);
        }
        await after(until - NOON + 200);
        expect(db.read(`matches/${MID}/result/applied`), claim.why).toMatchObject({ w: A, db: -13, by: comes ? A : B });
        expect(db.sent, `${claim.why}: what Bob sent`).toHaveLength(comes ? 0 : 1);
        expect(bob.resolver.state, claim.why).toEqual({ kind: 'idle' });
        bob.resolver.stop();
      }
    }
  });

  it('our own claim: the opponent\'s ok makes it final at once', async () => {
    const db = fakeDatabase();
    seed(db, won(NOON - 500, B));
    const bob = bobs(db);
    await after();
    db.write(`matches/${MID}/result/ok/${A}`, NOON);
    await after();
    expect(db.read(`matches/${MID}/result/applied`)).toMatchObject({ w: B, at: NOON });
    expect(bob.resolver.state).toEqual({ kind: 'idle' });
    bob.resolver.stop();
  });

  it("the opponent's claim, not final, with active/{me} gone: a check of its own after a moment, closed once settled", async () => {
    const db = fakeDatabase();
    const limits = { ...TEST_LIMITS, disputeWindowMs: 60_000 };
    seed(db, won(NOON - 500, A));
    db.write(`active/${B}`, null);
    const bob = bobs(db, { limits });
    await after();
    expect(bob.resolver.state).toEqual({ kind: 'checking', mid: MID });
    expect(bob.checks).toEqual([]);
    await after(PENDING_CHECK_AFTER_MS);
    expect(bob.checks).toEqual([{ mid: MID, disposed: false }]);
    // The check agreed: Bob's ok and the apply, in one update (as confirmRanked sends it).
    db.write(`matches/${MID}/result/ok/${B}`, NOON);
    db.write(`matches/${MID}/result/applied`, { w: A, da: 13, db: -13, by: B, at: NOON });
    db.write('rk/pend', null);
    await after();
    expect(bob.checks).toEqual([{ mid: MID, disposed: true }]);
    expect(bob.resolver.state).toEqual({ kind: 'idle' });
    bob.resolver.stop();
  });

  it("the opponent's claim with a match screen open on it: that session checks it, the resolver does not", async () => {
    const db = fakeDatabase();
    const limits = { ...TEST_LIMITS, disputeWindowMs: 60_000 };
    seed(db, won(NOON - 500, A));
    const bob = bobs(db, { limits });
    const screen = new OnlineMatchSession({
      client: bob.client, mid: MID, uid: B, presence: null, serverNow: () => Date.now(), limits, store: memoryStore(),
      retain: () => () => {}, digestProvider: null, autoConfirm: false, autoApply: false, logger: quiet,
    });
    await screen.start();
    await after(PENDING_CHECK_AFTER_MS * 2);
    expect(bob.resolver.state).toEqual({ kind: 'checking', mid: MID });
    expect(bob.checks).toEqual([]);
    // The screen goes, the claim still open: now the resolver checks it.
    await screen.dispose();
    await after(PENDING_CHECK_AFTER_MS);
    expect(bob.checks.map((c) => c.mid)).toEqual([MID]);
    bob.resolver.stop();
    expect(bob.checks[0].disposed).toBe(true);
  });

  it('a final claim with a match screen open on it: the screen applies it; the resolver once the screen has closed', async () => {
    const db = fakeDatabase();
    seed(db, concede(NOON - 9_000));
    const bob = bobs(db);
    // A screen that does not apply (autoApply off), so only the resolver could.
    const screen = new OnlineMatchSession({
      client: bob.client, mid: MID, uid: B, presence: null, serverNow: () => Date.now(), limits: LIMITS, store: memoryStore(),
      retain: () => () => {}, digestProvider: null, autoConfirm: false, autoApply: false, logger: quiet,
    });
    await screen.start();
    await after(5_000);
    expect(bob.resolver.state).toEqual({ kind: 'applying', mid: MID });
    expect(db.read(`matches/${MID}/result/applied`)).toBeNull();
    await screen.dispose();
    await after();
    expect(db.read(`matches/${MID}/result/applied`)).toMatchObject({ w: B, by: B });
    expect(bob.resolver.state).toEqual({ kind: 'idle' });
    bob.resolver.stop();
  });

  it('no claim: playing, for the screen to resume', async () => {
    const db = fakeDatabase();
    seed(db, null);
    const bob = bobs(db);
    await after();
    expect(bob.resolver.state).toEqual({ kind: 'playing', mid: MID });
    expect(db.sent).toEqual([]);
    bob.resolver.stop();
    expect(bob.resolver.state).toEqual({ kind: 'stopped' });
  });

  it('an apply that never gets through: later, and the lock stays for the next start', async () => {
    const db = fakeDatabase();
    seed(db, concede(NOON - 9_000));
    db.rules = () => true;
    const bob = bobs(db);
    await after(60_000);
    expect(bob.resolver.state).toEqual({ kind: 'later', mid: MID });
    expect(db.sent).toHaveLength(6);
    expect(db.read(`rk/pend/${B}`)).toBe(MID);
    bob.resolver.stop();
  });

  it('the lock moves on to a new match: it follows', async () => {
    const db = fakeDatabase();
    seed(db, null);
    db.write(`rk/pend/${B}`, null);
    const bob = bobs(db);
    await after();
    db.write(`rk/pend/${B}`, MID);
    await after();
    expect(bob.resolver.state).toEqual({ kind: 'playing', mid: MID });
    db.write(`matches/${MID}/result`, concede(NOON));
    await after();
    expect(db.read(`matches/${MID}/result/applied`)).toMatchObject({ w: B });
    expect(bob.resolver.state).toEqual({ kind: 'idle' });
    bob.resolver.stop();
  });
});
