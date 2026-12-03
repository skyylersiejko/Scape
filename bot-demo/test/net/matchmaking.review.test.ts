// Regression tests for the lobby and matchmaking review of 3 Dec 2026 (findings C1-C3, C6, C7;
// docs/scape-migration-2026-12-03/reviews/lobby-review-2026-12-03.json in the frogs workspace),
// against the unit fakes. They port the review's repro tests with the expectations turned around.
// The fakes do not model the SDK's write tree, so each test emits what the real SDK raises: the
// local copy of our own write at once (also to a listener added later, and to get()), then the
// server's values, and the revert of a refused write before its promise rejects.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION, TEST_LIMITS } from '../../src/net/contract';
import {
  createMatchmaker,
  type Matchmaker,
  type MatchmakingState,
} from '../../src/net/matchmaking';
import {
  deferred,
  fakePresence,
  holdCounter,
  matchContext,
  matchDatabase,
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
  r.db.holdNextSet(set);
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
const updates = (r: Rig) => r.db.calls.filter((c) => c[0] === 'update');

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
