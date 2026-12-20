// Regression tests for the lobby and matchmaking review of 3 Dec 2026 (findings C1-C3, C6, C7;
// docs/scape-migration-2026-12-03/reviews/lobby-review-2026-12-03.json in the frogs workspace),
// against the unit fakes. They port the review's repro tests with the expectations turned around.
// The fakes do not model the SDK's write tree, so each test emits what the real SDK raises: the
// local copy of our own write at once (also to a listener added later, and to get()), then the
// server's values, and the revert of a refused write before its promise rejects.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION, TEST_LIMITS } from '../../src/net/contract';
import {
  JOIN_TIMEOUT_MS,
  MATCHMAKING_ERRORS,
  QUEUE_JOIN_GAP_MS,
  QUEUE_QUERY_LIMIT,
  createMatchmaker,
  eligibleEntries,
  type Matchmaker,
  type MatchmakingState,
} from '../../src/net/matchmaking';
import { SERVER_TS } from './fakes';
import {
  deferred,
  fakePresence,
  holdCounter,
  matchContext,
  matchDatabase,
  ownWindowPath,
  permissionDenied,
  type FakePresence,
  type MatchDatabase,
} from './matchmaking.fakes';

const ME = 'u1';
const ENTRY = 'mm/q/u1';
const ACTIVE = 'active/u1';
const QUEUE = 'mm/q';
const PRESENCE = 'presence';
const OFFSET = 7_000;
const ENTRY_VALUE = { at: SERVER_TS, v: PROTOCOL_VERSION };
const STAMP = 'rate/u1/q';
/** A casual join: the entry and its stamp in one root update (review quota Q1). */
const JOIN = ['update', '', { [ENTRY]: ENTRY_VALUE, [STAMP]: { at: SERVER_TS } }];
/** A little more than the matchmaker waits between two joins. */
const GAP = QUEUE_JOIN_GAP_MS + 200;
const THEIRS = '-NmmMatch00000000777';

const entry = (at: number, extra: Record<string, unknown> = {}) => ({ at, v: PROTOCOL_VERSION, ...extra });
const online = (...uids: string[]) =>
  Object.fromEntries(uids.map((uid, i) => [uid, { on: true, at: 1, n: `Guest-${2000 + i}`, st: 'queue' }]));
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

interface Rig {
  db: MatchDatabase;
  presence: FakePresence;
  holds: ReturnType<typeof holdCounter>;
  mm: Matchmaker;
  states: MatchmakingState[];
  errors: Array<[unknown, string]>;
  now(): number;
}

function rig(): Rig {
  const db = matchDatabase();
  const presence = fakePresence(ME, 'Guest-1111', true);
  const holds = holdCounter();
  const errors: Array<[unknown, string]> = [];
  const now = () => Date.now() + OFFSET;
  const mm = createMatchmaker(matchContext(db, presence, now), {
    limits: TEST_LIMITS,
    retainOnline: holds.retain,
    onError: (error, what) => errors.push([error, what]),
  });
  const states: MatchmakingState[] = [];
  mm.subscribe((state) => states.push(state));
  return { db, presence, holds, mm, states, errors, now };
}

/** join() until 'searching', the entry written at server time `at`. */
async function searching(r: Rig, at: number): Promise<void> {
  const set = deferred();
  r.db.holdNextUpdate(set);
  const joined = r.mm.join();
  await tick();
  r.db.emit(ACTIVE, null);
  r.db.emit(ENTRY, entry(at));
  set.resolve();
  await joined;
  expect(r.mm.state()).toEqual({ phase: 'searching', since: at, willow: false });
}

/** What the paired step reads, as the server would answer it. */
function matchReads(r: Rig, mid: string, a: string, b: string, name = 'Guest-2222'): void {
  r.db.reads.set(`matches/${mid}/meta`, { a, b, mode: 'casual', v: PROTOCOL_VERSION, at: 5 });
  r.db.reads.set(`presence/${a === ME ? b : a}/n`, name);
}

const calls = (r: Rig, op: string, path: string) => r.db.calls.filter((c) => c[0] === op && c[1] === path);
const isJoin = (c: unknown[]): boolean => c[0] === 'update' && typeof c[2] === 'object' && c[2] !== null && STAMP in c[2];
/** Pairing updates: every update but the joins. */
const updates = (r: Rig) => r.db.calls.filter((c) => c[0] === 'update' && !isJoin(c));
const joins = (r: Rig) => r.db.calls.filter(isJoin);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('C1: Play Online right after Cancel while our pairing update is unanswered', () => {
  /** Searching and older than u2: our pairing update is sent and held; then Cancel. */
  async function cancelledMidAttempt(r: Rig) {
    const t = r.now();
    await searching(r, t);
    r.db.emit(PRESENCE, online(ME, 'u2'));
    const update = deferred();
    r.db.holdNextUpdate(update);
    r.db.emit(QUEUE, { u1: entry(t), u2: entry(t + 10) });
    expect(updates(r)).toHaveLength(1);
    const mine = r.db.pushed[0];
    r.db.emit(ACTIVE, mine); // the SDK's local copy of our update
    const removal = deferred();
    r.db.holdNextRemove(removal); // answered after the update, as the server answers in order
    void r.mm.cancel();
    expect(r.mm.state()).toEqual({ phase: 'idle' });
    return { t, update, removal, mine };
  }

  it('the new session ignores the local copy, then follows the match the server holds', async () => {
    const r = rig();
    const { update, removal, mine } = await cancelledMidAttempt(r);
    // The SDK serves the pending write to get() as well as to a new listener.
    matchReads(r, mine, ME, 'u2', 'Guest-2000');
    r.db.holdNextArmRemove(deferred()); // the new session's writes wait behind ours
    void r.mm.join().catch(() => {});
    r.db.emit(ACTIVE, mine); // delivered at once to the new listener, from the pending write
    await tick(5_000);
    expect(r.mm.state()).toEqual({ phase: 'joining' });
    expect(calls(r, 'get', `matches/${mine}/meta`)).toEqual([]); // never read while unanswered

    // u3 had paired us first, so the server refuses ours; the revert shows its value.
    r.db.reads.delete(`matches/${mine}/meta`);
    matchReads(r, THEIRS, 'u3', ME, 'Guest-3333');
    r.db.emit(ACTIVE, THEIRS);
    update.reject(permissionDenied());
    removal.resolve();
    await tick(10);
    expect(r.mm.state()).toEqual({ phase: 'paired', mid: THEIRS, opponent: { uid: 'u3', name: 'Guest-3333' } });
    expect(calls(r, 'get', `matches/${mine}/meta`)).toEqual([]);
    expect(r.holds.count()).toBe(1); // the paired session's; the cancelled one let go
  });

  it('when the server accepts our update after all, the new session follows that match', async () => {
    const r = rig();
    const { update, removal, mine } = await cancelledMidAttempt(r);
    r.db.holdNextArmRemove(deferred());
    void r.mm.join().catch(() => {});
    r.db.emit(ACTIVE, mine);
    await tick(5_000);
    expect(r.mm.state()).toEqual({ phase: 'joining' });
    matchReads(r, mine, ME, 'u2', 'Guest-2000');
    update.resolve(); // the server confirms it: u2 is waiting in that match
    removal.resolve();
    await tick(10);
    expect(r.mm.state()).toEqual({ phase: 'paired', mid: mine, opponent: { uid: 'u2', name: 'Guest-2000' } });
    expect(r.holds.count()).toBe(1);
  });

  it('a mid whose meta cannot be read: active/{me} is read again and its match followed', async () => {
    const r = rig();
    await searching(r, r.now());
    r.db.emit(ACTIVE, '-NmmMatch00000000001'); // no meta to read for it
    matchReads(r, THEIRS, 'u3', ME, 'Guest-3333');
    r.db.reads.set(ACTIVE, THEIRS);
    await tick(5_000);
    expect(r.mm.state()).toEqual({ phase: 'paired', mid: THEIRS, opponent: { uid: 'u3', name: 'Guest-3333' } });
  });
});

describe('C2: our entry deleted while our own pairing update is in flight', () => {
  it('is written again once the attempt settles', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.emit(PRESENCE, online(ME, 'u2'));
    const update = deferred();
    r.db.holdNextUpdate(update);
    r.db.emit(QUEUE, { u1: entry(t), u2: entry(t + 10) });
    const mine = r.db.pushed[0];
    r.db.emit(ACTIVE, mine); // local copy
    r.db.emit(ENTRY, entry(t, { claim: { by: ME, m: mine } }));
    // A late onDisconnect of an earlier page load removes mm/q/u1 first, so the update is
    // refused; the SDK reverts (events) before the promise rejects.
    r.db.emit(ENTRY, null);
    r.db.emit(ACTIVE, null);
    r.db.emit(QUEUE, { u2: entry(t + 10) });
    update.reject(permissionDenied());
    await tick(GAP); // a gap after the join
    expect(joins(r)).toEqual([JOIN, JOIN]);
    expect(r.mm.state()).toMatchObject({ phase: 'searching' });

    // Back in the queue: the next player is paired.
    r.db.emit(ENTRY, entry(t + 50));
    r.db.emit(QUEUE, { u2: entry(t + 10), u1: entry(t + 50) });
    await tick(10_000);
    expect(updates(r)).toHaveLength(2);
    expect(r.errors).toEqual([]);
  });
});

describe('C3: JOIN_TIMEOUT_MS after the entry write was sent', () => {
  it('keeps watching active/{me} until the removal lands, then follows a match that was made', async () => {
    const r = rig();
    const set = deferred();
    r.db.holdNextUpdate(set); // the server applied it, but its answer is slow
    const outcome = r.mm.join().then(() => 'ok', (e: Error) => e.message);
    await tick();
    r.db.emit(ACTIVE, null);
    const removal = deferred();
    r.db.holdNextRemove(removal);
    await tick(JOIN_TIMEOUT_MS);
    expect(await outcome).toBe(MATCHMAKING_ERRORS.timeout);
    expect(r.mm.state()).toEqual({ phase: 'error', message: MATCHMAKING_ERRORS.timeout });
    expect(calls(r, 'remove', ENTRY)).toHaveLength(1);
    expect(r.db.listenerCount(ACTIVE)).toBe(1);
    expect(r.holds.count()).toBe(1);

    // u2 had paired us with the entry the server already held.
    matchReads(r, THEIRS, 'u2', ME);
    r.db.emit(ACTIVE, THEIRS);
    set.resolve();
    removal.resolve();
    await tick(10);
    expect(r.mm.state()).toEqual({ phase: 'paired', mid: THEIRS, opponent: { uid: 'u2', name: 'Guest-2222' } });
    expect(r.holds.count()).toBe(1);
  });

  it('with no match made, lets go once the removal has landed', async () => {
    const r = rig();
    r.db.holdNextUpdate(deferred());
    const outcome = r.mm.join().then(() => 'ok', (e: Error) => e.message);
    await tick();
    r.db.emit(ACTIVE, null);
    await tick(JOIN_TIMEOUT_MS);
    expect(await outcome).toBe(MATCHMAKING_ERRORS.timeout);
    await tick(10);
    expect(r.mm.state()).toEqual({ phase: 'error', message: MATCHMAKING_ERRORS.timeout });
    expect(r.holds.count()).toBe(0);
    expect(r.db.listenerCount(ACTIVE)).toBe(0);
    expect(r.presence.connectionListeners()).toBe(0);
    // Try again starts over.
    void r.mm.join();
    await tick();
    expect(r.mm.state().phase).toBe('searching');
  });
});

describe('C6: a claim on our own entry whose match holds no lock on us', () => {
  it('after a lost race: the claimed entry is removed and written again, and pairing goes on', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.emit(PRESENCE, online(ME, 'u2'));
    const update = deferred();
    r.db.holdNextUpdate(update);
    r.db.emit(QUEUE, { u1: entry(t), u2: entry(t + 10) }); // u2's entry: we initiate at once
    const mine = r.db.pushed[0];
    r.db.emit(ACTIVE, mine); // local copy of our update
    r.db.emit(ENTRY, entry(t, { claim: { by: ME, m: mine } }));
    // u2 paired us first, then disputed at once and cleared both locks, then left the queue.
    // Ours is refused, and the revert shows the server's values.
    r.db.emit(ENTRY, entry(t, { claim: { by: 'u2', m: THEIRS } }));
    r.db.emit(ACTIVE, null);
    r.db.emit(QUEUE, { u1: entry(t, { claim: { by: 'u2', m: THEIRS } }) });
    update.reject(permissionDenied());
    await tick(GAP); // a gap after the join
    expect(calls(r, 'remove', ENTRY)).toHaveLength(1);
    expect(joins(r)).toHaveLength(2); // written again, without the claim
    expect(r.mm.state()).toMatchObject({ phase: 'searching' });

    // Another player is waiting; the fresh entry is paired like any other.
    const t2 = r.now();
    r.db.emit(ENTRY, entry(t2 + 10));
    r.db.emit(PRESENCE, online(ME, 'u2', 'u3'));
    r.db.holdNextUpdate(deferred());
    r.db.emit(QUEUE, { u3: entry(t2), u1: entry(t2 + 10) });
    await tick(10_000);
    expect(updates(r)).toHaveLength(2);
    expect((updates(r)[1][2] as Record<string, unknown>)['active/u3']).toBe(r.db.pushed[1]);
    expect(r.holds.count()).toBe(1);
    expect(r.errors).toEqual([]);
  });

  it('seen while searching: after a short grace with no lock, the entry is written again', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.emit(ENTRY, entry(t, { claim: { by: 'u2', m: THEIRS } }));
    await tick(100);
    expect(calls(r, 'remove', ENTRY)).toEqual([]); // the lock may still be on its way
    await tick(5_000);
    expect(calls(r, 'remove', ENTRY)).toHaveLength(1);
    expect(joins(r)).toHaveLength(2);
    expect(r.mm.state()).toMatchObject({ phase: 'searching' });
  });

  it('an ordinary pairing whose claim arrives before the lock: followed, the entry is never written again', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    matchReads(r, THEIRS, 'u2', ME);
    r.db.emit(ENTRY, entry(t, { claim: { by: 'u2', m: THEIRS } }));
    r.db.emit(ACTIVE, THEIRS);
    await tick(5_000);
    expect(r.mm.state()).toEqual({ phase: 'paired', mid: THEIRS, opponent: { uid: 'u2', name: 'Guest-2222' } });
    expect(joins(r)).toHaveLength(1); // the join's only
    expect(calls(r, 'remove', ENTRY)).toHaveLength(1); // leaving the queue for the match
  });
});

describe('C7: entries whose owners only claim to be online fill the queue query', () => {
  const zombies = Array.from({ length: QUEUE_QUERY_LIMIT }, (_, i) => `z${String(i).padStart(3, '0')}`);
  /** 200 presence rows: the online list is capped, so presence is not known for everyone. */
  const crowd = () => online(...zombies, ...Array.from({ length: 98 }, (_, i) => `w${i}`), ME, 'u2');

  it('a player outside the first QUEUE_QUERY_LIMIT entries reads from its own position and pairs', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.emit(PRESENCE, crowd());
    // Younger than queueMaxAgeMs, so nobody may delete them yet.
    r.db.emit(QUEUE, Object.fromEntries(zombies.map((z, i) => [z, entry(t - 2_000 + i)])));
    const own = ownWindowPath(t, ME);
    expect(r.db.listenerCount(own)).toBe(1);
    expect(r.db.queries).toContainEqual({
      path: own,
      constraints: [
        { type: 'orderByChild', key: 'at' },
        { type: 'startAt', value: t, key: ME },
        { type: 'limitToFirst', n: QUEUE_QUERY_LIMIT },
      ],
    });
    r.db.emit(own, { u1: entry(t), u2: entry(t + 10) });
    expect(updates(r)).toHaveLength(1);
    expect((updates(r)[0][2] as Record<string, unknown>)[`active/u2`]).toBe(r.db.pushed[0]);
    expect(calls(r, 'remove', 'mm/q/z000')).toEqual([]);
  });

  it('entries at least queueMaxAgeMs old are skipped and deleted, also while the online list is capped', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.emit(PRESENCE, crowd());
    r.db.emit(QUEUE, Object.fromEntries(zombies.map((z, i) => [z, entry(t - 86_400_000 + i)])));
    await tick();
    const removed = r.db.calls.filter((c) => c[0] === 'remove').map((c) => c[1]);
    expect(removed.length).toBeGreaterThan(0);
    expect(removed.every((path) => /^mm\/q\/z\d{3}$/.test(String(path)))).toBe(true);
    // Not candidates either: this player is alone with u2 in its own window.
    r.db.emit(ownWindowPath(t, ME), { u1: entry(t), u2: entry(t + 10) });
    expect(updates(r)).toHaveLength(1);
  });

  it('once this player is inside the queue query again, the own-position read stops', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.emit(PRESENCE, crowd());
    r.db.emit(QUEUE, Object.fromEntries(zombies.map((z, i) => [z, entry(t - 2_000 + i)])));
    expect(r.db.listenerCount(ownWindowPath(t, ME))).toBe(1);
    r.db.emit(QUEUE, { u1: entry(t) });
    expect(r.db.listenerCount(ownWindowPath(t, ME))).toBe(0);
  });

  it('eligibleEntries skips entries at least maxAgeMs old, this player\'s own too', () => {
    const raw = { old: entry(0), me: entry(5), young: entry(20) };
    expect(eligibleEntries(raw, { me: 'me', now: 20, maxAgeMs: 15 })).toEqual([{ uid: 'young', at: 20 }]);
    expect(eligibleEntries(raw, { me: 'me' })).toHaveLength(3);
  });
});
