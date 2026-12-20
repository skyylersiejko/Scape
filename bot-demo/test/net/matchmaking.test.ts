// Matchmaker state machine and pairing convention, against in-memory fakes (no server).
// The emulator suite (matchmaking.emulator.test.ts) runs the same code against the RTDB emulator.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION, TEST_LIMITS, pairUpdate } from '../../src/net/contract';
import { onlineHolds } from '../../src/net/firebase';
import {
  JOIN_TIMEOUT_MS, MATCHMAKING_ERRORS, NOSHOW_SHUN_MS, QUEUE_JOIN_GAP_MS, QUEUE_QUERY_LIMIT, casualJoinUpdate,
  createMatchmaker, type Matchmaker, type MatchmakerOptions, type MatchmakingState,
} from '../../src/net/matchmaking';
import { NEWER_INITIATES_AFTER_MS, eligibleEntries, planPairing, tryPair } from '../../src/net/pairing';
import { QUEUE_JOIN_GAP_MS as RULES_JOIN_GAP_MS } from '../../tools/rules/lib/lobby.mjs';
import { SERVER_TS } from './fakes';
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
const MID = '-NmmMatch00000000001';
const OTHER_MID = '-NmmMatch00000000002';
/** The server clock runs ahead of the local one: decisions must use serverNow(). */
const OFFSET = 7_000;
const ENTRY_VALUE = { at: SERVER_TS, v: PROTOCOL_VERSION };
const STAMP = 'rate/u1/q';
/** A casual join: the entry and its stamp in one root update (review quota Q1). */
const JOIN = ['update', '', { [ENTRY]: ENTRY_VALUE, [STAMP]: { at: SERVER_TS } }];
/** A little more than the matchmaker waits between two joins. */
const GAP = QUEUE_JOIN_GAP_MS + 200;

type Call = unknown[];
const READS = new Set(['onValue', 'off', 'get', 'push']);
const writes = (calls: Call[]): Call[] => calls.filter((c) => !READS.has(c[0] as string));
const isJoin = (c: Call): boolean => c[0] === 'update' && typeof c[2] === 'object' && c[2] !== null && STAMP in c[2];
const entry = (at: number, extra: Record<string, unknown> = {}) => ({ at, v: PROTOCOL_VERSION, ...extra });


interface Rig {
  db: MatchDatabase;
  presence: FakePresence;
  holds: ReturnType<typeof holdCounter>;
  mm: Matchmaker;
  states: MatchmakingState[];
  errors: unknown[];
  now(): number;
}

function rig(options: { connected?: boolean; mm?: MatchmakerOptions } = {}): Rig {
  const db = matchDatabase();
  const presence = fakePresence(ME, 'Guest-1111', options.connected ?? true);
  const holds = holdCounter();
  const errors: unknown[] = [];
  const now = () => Date.now() + OFFSET;
  const mm = createMatchmaker(matchContext(db, presence, now), {
    limits: TEST_LIMITS,
    retainOnline: holds.retain,
    onError: (error) => errors.push(error),
    ...options.mm,
  });
  const states: MatchmakingState[] = [];
  mm.subscribe((state) => states.push(state));
  return { db, presence, holds, mm, states, errors, now };
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
/** Pairing updates: every update but the joins. */
const updates = (r: Rig) => r.db.calls.filter((c) => c[0] === 'update' && !isJoin(c));
const joins = (r: Rig) => r.db.calls.filter(isJoin);

/** join() until 'searching', the entry written at server time `at`. */
async function searching(r: Rig, at = r.now()): Promise<void> {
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

/** The reads the paired step makes, as the server would answer them. */
function matchReads(r: Rig, mid: string, a: string, b: string, name: unknown = 'Guest-2222'): void {
  r.db.reads.set(`matches/${mid}/meta`, { a, b, mode: 'casual', v: PROTOCOL_VERSION, at: 5 });
  r.db.reads.set(`presence/${a === ME ? b : a}/n`, name);
}

function rejected(error: unknown) {
  const d = deferred();
  d.promise.catch(() => {});
  d.reject(error);
  return d;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Pure helpers ──────────────────────────────────────────────────────────────

describe('eligibleEntries', () => {
  it('keeps unclaimed entries of this protocol version, in (at, uid) order', () => {
    expect(eligibleEntries({
      b: entry(2),
      a: entry(2),
      c: entry(1),
      claimed: entry(0, { claim: { by: 'x', m: MID } }),
      older: { at: 0, v: PROTOCOL_VERSION + 1 },
      noAt: { v: PROTOCOL_VERSION },
      textAt: { at: '1', v: PROTOCOL_VERSION },
      'bad/uid': entry(0),
      empty: null,
      list: [1],
    })).toEqual([{ uid: 'c', at: 1 }, { uid: 'a', at: 2 }, { uid: 'b', at: 2 }]);
    expect(eligibleEntries(null)).toEqual([]);
    expect(eligibleEntries('x')).toEqual([]);
  });

  it('leaves out owners whose presence is not on, but never this player', () => {
    const raw = { a: entry(1), me: entry(2), b: entry(3) };
    expect(eligibleEntries(raw, { isOn: (uid) => uid === 'b', me: 'me' })).toEqual([{ uid: 'me', at: 2 }, { uid: 'b', at: 3 }]);
    expect(eligibleEntries(raw, { isOn: () => undefined, me: 'a' })).toEqual([{ uid: 'a', at: 1 }]);
    expect(eligibleEntries(raw, { me: 'me' })).toHaveLength(3);
  });

  it('ends before the first entry whose owner may or may not be there', () => {
    const raw = { a: entry(1), taken: entry(2, { claim: { by: 'x', m: MID } }), b: entry(3), c: entry(4), d: entry(5) };
    const eligible = (on: Record<string, boolean>) => eligibleEntries(raw, { isOn: (uid) => on[uid] }).map(({ uid }) => uid);
    expect(eligible({ a: true, b: false, c: true, d: true })).toEqual(['a', 'c', 'd']); // the taken one holds nobody up
    expect(eligible({ a: true, b: false, d: true })).toEqual(['a']);
    expect(eligible({ b: true, c: true, d: true })).toEqual([]);
  });
});

describe('planPairing (§6.2 convention)', () => {
  const queue = (...uids: string[]) => uids.map((uid, i) => ({ uid, at: 100 + i }));

  it('is absent or alone without a partner', () => {
    expect(planPairing(queue('a'), 'z', 0)).toEqual({ kind: 'absent' });
    expect(planPairing(queue('a'), 'a', 0)).toEqual({ kind: 'alone' });
    expect(planPairing(queue('a', 'b', 'c'), 'c', 0)).toEqual({ kind: 'alone' });
  });

  it('the older entry initiates; the newer waits, then initiates after the fallback', () => {
    const two = queue('a', 'b');
    expect(planPairing(two, 'a', 0)).toEqual({ kind: 'initiate', partner: { uid: 'b', at: 101 }, older: true });
    expect(planPairing(two, 'b', 101)).toEqual({ kind: 'wait', partner: { uid: 'a', at: 100 }, until: 101 + NEWER_INITIATES_AFTER_MS });
    expect(planPairing(two, 'b', 101 + NEWER_INITIATES_AFTER_MS)).toEqual({
      kind: 'initiate',
      partner: { uid: 'a', at: 100 },
      older: false,
    });
    expect(planPairing(two, 'b', 101, 0)).toMatchObject({ kind: 'initiate', older: false });
  });

  it('pairs the queue in order: 1st with 2nd, 3rd with 4th', () => {
    const four = queue('a', 'b', 'c', 'd');
    expect(planPairing(four, 'a', 0)).toMatchObject({ kind: 'initiate', partner: { uid: 'b' } });
    expect(planPairing(four, 'b', 0)).toMatchObject({ kind: 'wait', partner: { uid: 'a' } });
    expect(planPairing(four, 'c', 0)).toMatchObject({ kind: 'initiate', partner: { uid: 'd' } });
    expect(planPairing(four, 'd', 0)).toMatchObject({ kind: 'wait', partner: { uid: 'c' } });
  });

  it('breaks ties in at by the smaller uid', () => {
    const tied = eligibleEntries({ zed: entry(7), amy: entry(7) });
    expect(planPairing(tied, 'amy', 0)).toMatchObject({ kind: 'initiate', partner: { uid: 'zed' } });
    expect(planPairing(tied, 'zed', 0)).toMatchObject({ kind: 'wait', partner: { uid: 'amy' } });
  });
});

describe('tryPair', () => {
  it('pushes a match id under matches and writes ONE root update(pairUpdate)', async () => {
    const db = matchDatabase();
    const result = await tryPair(db.client, 'u1', 'u2');
    const mid = db.pushed[0];
    expect(result).toEqual({ ok: true, mid });
    expect(db.calls).toEqual([
      ['push', 'matches'],
      ['update', '', pairUpdate(mid, 'u1', 'u2', SERVER_TS)],
    ]);
  });

  it('reports a refusal as denied and other failures as not denied', async () => {
    const db = matchDatabase();
    db.holdNextUpdate(rejected(permissionDenied()));
    db.holdNextUpdate(rejected(new Error('boom')));
    expect(await tryPair(db.client, 'u1', 'u2')).toMatchObject({ ok: false, denied: true });
    expect(await tryPair(db.client, 'u1', 'u2')).toMatchObject({ ok: false, denied: false });
  });
});

// ── The state machine ─────────────────────────────────────────────────────────

describe('join()', () => {
  it('holds the connection, arms onDisconnect before writing the entry with its stamp, then searches', async () => {
    const r = rig();
    const set = deferred();
    r.db.holdNextUpdate(set);
    const joined = r.mm.join();
    expect(r.mm.state()).toEqual({ phase: 'joining' });
    expect(r.holds.count()).toBe(1);
    await tick();
    expect(writes(r.db.calls)).toEqual([
      ['onDisconnect.remove', ENTRY],
      JOIN,
    ]);
    expect(JOIN[2]).toEqual(casualJoinUpdate(ME, SERVER_TS));
    r.db.emit(ENTRY, entry(1234));
    set.resolve();
    await joined;
    expect(r.mm.state()).toEqual({ phase: 'searching', since: 1234, willow: false });
    expect(r.states.map((s) => s.phase)).toEqual(['idle', 'joining', 'searching']);
    expect(r.presence.statuses).toEqual(['queue']);
    expect(r.db.listenerCount(ACTIVE)).toBe(1);
    expect(r.db.queries).toContainEqual({
      path: QUEUE,
      constraints: [{ type: 'orderByChild', key: 'at' }, { type: 'limitToFirst', n: QUEUE_QUERY_LIMIT }],
    });
    expect(r.errors).toEqual([]);
  });

  it('writes nothing until connected', async () => {
    const r = rig({ connected: false });
    void r.mm.join();
    await tick(1000);
    expect(writes(r.db.calls)).toEqual([]);
    r.presence.setConnected(true);
    await tick();
    expect(writes(r.db.calls)).toEqual([['onDisconnect.remove', ENTRY], JOIN]);
    expect(r.mm.state().phase).toBe('searching');
  });

  it('is a no-op while joining or searching', async () => {
    const r = rig();
    const first = r.mm.join();
    await expect(r.mm.join()).resolves.toBeUndefined();
    await first;
    await expect(r.mm.join()).resolves.toBeUndefined();
    expect(writes(r.db.calls)).toEqual([['onDisconnect.remove', ENTRY], JOIN]);
    expect(r.holds.count()).toBe(1);
  });

  it('gives up after JOIN_TIMEOUT_MS: error state, the same message, nothing left queued', async () => {
    const r = rig({ connected: false });
    const outcome = r.mm.join().then(() => 'resolved', (error: Error) => error.message);
    await tick(JOIN_TIMEOUT_MS);
    expect(await outcome).toBe(MATCHMAKING_ERRORS.timeout);
    expect(r.mm.state()).toEqual({ phase: 'error', message: MATCHMAKING_ERRORS.timeout });
    expect(r.holds.count()).toBe(0);
    expect(writes(r.db.calls)).toEqual([['remove', ENTRY], ['onDisconnect.cancel', ENTRY]]);
    expect(r.db.listenerCount(ACTIVE)).toBe(0);
    expect(r.presence.connectionListeners()).toBe(0);
  });

  it('a join refused for no known reason: tried once more a gap later, then an error state and a rejection with the same short message', async () => {
    const r = rig();
    r.db.holdNextUpdate(rejected(permissionDenied()));
    r.db.holdNextUpdate(rejected(permissionDenied()));
    const outcome = r.mm.join().then(() => 'resolved', (error: Error) => error.message);
    await tick();
    expect(joins(r)).toHaveLength(1);
    await tick(QUEUE_JOIN_GAP_MS - 1); // another tab or page may have joined just before
    expect(joins(r)).toHaveLength(1);
    expect(r.mm.state()).toEqual({ phase: 'joining' });
    await tick(GAP);
    expect(joins(r)).toHaveLength(2);
    expect(await outcome).toBe(MATCHMAKING_ERRORS.join);
    expect(r.mm.state()).toEqual({ phase: 'error', message: MATCHMAKING_ERRORS.join });
    expect(r.holds.count()).toBe(0);
    expect(r.presence.statuses).toEqual([]);
    expect(r.errors).toEqual([]); // a refusal is not an unexpected error
    // From error, join() starts over.
    await r.mm.join();
    expect(r.mm.state().phase).toBe('searching');
  });

  it('a join refused once for no known reason is written again a gap later, and searches', async () => {
    const r = rig();
    r.db.holdNextUpdate(rejected(permissionDenied()));
    const joined = r.mm.join();
    await tick(GAP);
    await joined;
    expect(writes(r.db.calls)).toEqual([['onDisconnect.remove', ENTRY], JOIN, ['onDisconnect.remove', ENTRY], JOIN]);
    expect(r.mm.state().phase).toBe('searching');
    expect(r.errors).toEqual([]);
  });

  it('keeps QUEUE_JOIN_GAP_MS between two joins of this page, also across a cancel', async () => {
    const r = rig();
    await r.mm.join();
    await r.mm.cancel();
    const again = r.mm.join();
    await tick(QUEUE_JOIN_GAP_MS - 1);
    expect(joins(r)).toHaveLength(1);
    expect(r.mm.state()).toEqual({ phase: 'joining' });
    await tick(GAP);
    await again;
    expect(joins(r)).toHaveLength(2);
    expect(r.mm.state().phase).toBe('searching');
  });

  it('waits the gap the rules ask for (tools/rules/lib/lobby.mjs)', () => {
    expect(QUEUE_JOIN_GAP_MS).toBe(RULES_JOIN_GAP_MS);
  });

  it('a join refused because a match is active ends paired', async () => {
    const r = rig();
    const set = deferred();
    r.db.holdNextUpdate(set);
    r.db.reads.set(ACTIVE, MID);
    matchReads(r, MID, 'u2', ME);
    const joined = r.mm.join();
    await tick();
    set.reject(permissionDenied());
    await joined;
    await tick();
    expect(r.mm.state()).toEqual({ phase: 'paired', mid: MID, opponent: { uid: 'u2', name: 'Guest-2222' } });
    expect(r.holds.count()).toBe(1);
  });

  it('an active match seen while joining pairs at once', async () => {
    const r = rig();
    r.db.holdNextUpdate(deferred()); // never answered
    matchReads(r, MID, 'u2', ME);
    void r.mm.join();
    await tick();
    r.db.emit(ACTIVE, MID);
    await tick();
    expect(r.mm.state()).toEqual({ phase: 'paired', mid: MID, opponent: { uid: 'u2', name: 'Guest-2222' } });
  });

  it('removes a claimed entry left over from an earlier match, then joins', async () => {
    const r = rig();
    r.db.holdNextUpdate(rejected(permissionDenied()));
    r.db.reads.set(ACTIVE, null);
    r.db.reads.set(ENTRY, entry(5, { claim: { by: 'u9', m: OTHER_MID } }));
    await r.mm.join();
    expect(writes(r.db.calls)).toEqual([
      ['onDisconnect.remove', ENTRY],
      JOIN,
      ['remove', ENTRY],
      ['onDisconnect.remove', ENTRY],
      JOIN, // a refused join wrote no stamp: no gap to wait for
    ]);
    expect(r.mm.state().phase).toBe('searching');
  });

  it('heals a leftover entry only once', async () => {
    const r = rig();
    r.db.holdNextUpdate(rejected(permissionDenied()));
    r.db.holdNextUpdate(rejected(permissionDenied()));
    r.db.reads.set(ENTRY, entry(5, { claim: { by: 'u9', m: OTHER_MID } }));
    await expect(r.mm.join()).rejects.toThrow(MATCHMAKING_ERRORS.join);
    expect(joins(r)).toHaveLength(2);
  });
});

describe('pairing', () => {
  it('the older entry initiates with ONE root update(pairUpdate(mid, me, them, TS))', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.online('u2');
    const update = deferred();
    r.db.holdNextUpdate(update);
    r.db.emit(QUEUE, { u1: entry(t), u2: entry(t + 10) });
    const mid = r.db.pushed[0];
    expect(updates(r)).toEqual([['update', '', pairUpdate(mid, ME, 'u2', SERVER_TS)]]);

    // The SDK shows our own write at once; it is not trusted until the server answers.
    r.db.emit(ACTIVE, mid);
    await tick();
    expect(r.mm.state().phase).toBe('searching');

    matchReads(r, mid, ME, 'u2');
    update.resolve();
    await tick();
    expect(r.mm.state()).toEqual({ phase: 'paired', mid, opponent: { uid: 'u2', name: 'Guest-2222' } });
    expect(writes(r.db.calls).slice(-2)).toEqual([['remove', ENTRY], ['onDisconnect.cancel', ENTRY]]);
    expect(r.holds.count()).toBe(1); // kept until reset()
    for (const path of [ACTIVE, ENTRY, QUEUE, 'presence/u2/on']) expect(r.db.listenerCount(path)).toBe(0);

    r.mm.reset();
    expect(r.mm.state()).toEqual({ phase: 'idle' });
    expect(r.holds.count()).toBe(0);
    expect(r.errors).toEqual([]);
  });

  it('the newer entry waits for the older one, then initiates after NEWER_INITIATES_AFTER_MS of server time', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.online('u0');
    r.db.emit(QUEUE, { u0: entry(t - 50), u1: entry(t) });
    await tick(NEWER_INITIATES_AFTER_MS - 100);
    expect(updates(r)).toEqual([]);
    await tick(200);
    expect(updates(r)).toEqual([['update', '', pairUpdate(r.db.pushed[0], ME, 'u0', SERVER_TS)]]);
  });

  it('skips claimed entries, other protocol versions and owners who are offline', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.online('u2', 'u3', 'u4');
    const queue: Record<string, unknown> = {
      u2: entry(t - 300, { claim: { by: 'u9', m: MID } }),
      u3: { at: t - 200, v: PROTOCOL_VERSION + 1 },
      u5: entry(t - 100), // offline owner, too young to delete
      u1: entry(t),
    };
    r.db.emit(QUEUE, queue);
    await tick();
    expect(updates(r)).toEqual([]);
    r.db.emit(QUEUE, { ...queue, u4: entry(t + 50) });
    expect(updates(r)).toEqual([['update', '', pairUpdate(r.db.pushed[0], ME, 'u4', SERVER_TS)]]);
    expect(writes(r.db.calls).filter((c) => c[0] === 'remove')).toEqual([]);
  });

  it('asks only whether the players in the queue are there, and lets go of those who leave it', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.online();
    const followed = () => ['', '/u1/on', '/u0/on', '/u2/on', '/u3/on'].map((of) => r.db.listenerCount(`presence${of}`));
    r.db.emit(QUEUE, { u0: entry(t - 10), u1: entry(t), u2: entry(t + 10) });
    expect(followed()).toEqual([0, 0, 1, 1, 0]);
    r.db.emit(QUEUE, { u1: entry(t), u2: entry(t + 10), u3: entry(t + 20) });
    expect(followed()).toEqual([0, 0, 0, 1, 1]);
    expect(updates(r)).toEqual([]);
    r.db.online('u3'); // comes back while in the queue
    expect(updates(r)).toEqual([['update', '', pairUpdate(r.db.pushed[0], ME, 'u3', SERVER_TS)]]);
  });

  it('waits for the answer about every earlier player, and about no later one', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.emit(QUEUE, { u0: entry(t - 10), u1: entry(t), u2: entry(t + 10), u3: entry(t + 20) });
    r.db.emit('presence/u2/on', true);
    await tick(NEWER_INITIATES_AFTER_MS + 100);
    expect(updates(r)).toEqual([]); // with u0 there, this player would be theirs
    r.db.emit('presence/u0/on', null);
    expect(updates(r)).toEqual([['update', '', pairUpdate(r.db.pushed[0], ME, 'u2', SERVER_TS)]]);
  });

  it('deletes an entry at least queueStaleMs old whose owner is offline (server time)', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.holdNextRemove(rejected(permissionDenied())); // another client deleted it first: fine
    r.db.emit(QUEUE, {
      old: entry(t - TEST_LIMITS.queueStaleMs),
      young: entry(t - TEST_LIMITS.queueStaleMs + 500),
      u1: entry(t),
    });
    expect(writes(r.db.calls).filter((c) => c[0] === 'remove')).toEqual([]); // nobody has said yet who is there
    r.db.online();
    await tick();
    expect(writes(r.db.calls).filter((c) => c[0] === 'remove')).toEqual([['remove', 'mm/q/old']]);
    expect(updates(r)).toEqual([]);
    expect(r.errors).toEqual([]);
  });

  it('a lost race: ignores the local copy of its write, backs off with jitter, then tries again', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.online('u2');
    const lost = deferred();
    r.db.holdNextUpdate(lost);
    r.db.emit(QUEUE, { u1: entry(t), u2: entry(t + 10) });
    r.db.emit(ACTIVE, r.db.pushed[0]); // the SDK's local copy
    r.db.emit(ACTIVE, null); // reverted: the server refused it
    lost.reject(permissionDenied());
    await tick();
    expect(r.mm.state().phase).toBe('searching');
    expect(updates(r)).toHaveLength(1);

    const second = deferred();
    r.db.holdNextUpdate(second);
    await tick(100); // first backoff: 200 ms halved by the jitter
    expect(updates(r)).toHaveLength(1);
    await tick(1);
    expect(updates(r)).toHaveLength(2);
    const mid = r.db.pushed[1];
    matchReads(r, mid, ME, 'u2');
    second.resolve();
    await tick();
    expect(r.mm.state()).toEqual({ phase: 'paired', mid, opponent: { uid: 'u2', name: 'Guest-2222' } });
    expect(r.errors).toEqual([]);
  });

  it('a race lost to a player who paired us meanwhile follows active/{me}', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.online('u2');
    const lost = deferred();
    r.db.holdNextUpdate(lost);
    r.db.emit(QUEUE, { u1: entry(t), u2: entry(t + 10) });
    r.db.emit(ACTIVE, r.db.pushed[0]); // ours, locally
    r.db.emit(ACTIVE, MID); // the server's: u3 paired us first
    matchReads(r, MID, 'u3', ME, 'Guest-3333');
    lost.reject(permissionDenied());
    await tick();
    expect(r.mm.state()).toEqual({ phase: 'paired', mid: MID, opponent: { uid: 'u3', name: 'Guest-3333' } });
    expect(updates(r)).toHaveLength(1);
  });

  it('retries are bounded: after PAIR_RETRY_LIMIT losses in a row it pauses for longer', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const r = rig();
    const t = r.now();
    await searching(r, t);
    for (let i = 0; i < 20; i += 1) r.db.holdNextUpdate(rejected(permissionDenied()));
    r.db.online('u2');
    r.db.emit(QUEUE, { u1: entry(t), u2: entry(t + 10) });
    // Backoffs of 100, 200, 400, 800, 1000, 1000 ms (+1 ms each), then a 5 s pause.
    await tick(3_506);
    expect(updates(r)).toHaveLength(7);
    await tick(5_000);
    expect(updates(r)).toHaveLength(7);
    await tick(1);
    expect(updates(r)).toHaveLength(8);
    expect(r.mm.state().phase).toBe('searching');
  });

  it('active/{me} written by another player pairs us without an update of our own', async () => {
    const r = rig();
    await searching(r);
    matchReads(r, MID, 'u2', ME);
    r.db.emit(ACTIVE, MID);
    await tick();
    expect(r.mm.state()).toEqual({ phase: 'paired', mid: MID, opponent: { uid: 'u2', name: 'Guest-2222' } });
    expect(updates(r)).toEqual([]);
    expect(writes(r.db.calls).slice(-2)).toEqual([['remove', ENTRY], ['onDisconnect.cancel', ENTRY]]);
  });

  it('the opponent name is null when presence/{opp}/n cannot be read', async () => {
    const r = rig();
    await searching(r);
    matchReads(r, MID, 'u2', ME, 42);
    r.db.emit(ACTIVE, MID);
    await tick();
    expect(r.mm.state()).toEqual({ phase: 'paired', mid: MID, opponent: { uid: 'u2', name: null } });
  });

  it('a match whose meta cannot be read ends in an error', async () => {
    const r = rig();
    await searching(r);
    r.db.emit(ACTIVE, MID); // no meta to read
    await tick(5_000);
    expect(r.mm.state()).toEqual({ phase: 'error', message: MATCHMAKING_ERRORS.match });
    expect(r.db.calls.filter((c) => c[0] === 'get' && c[1] === `matches/${MID}/meta`)).toHaveLength(3);
    expect(r.holds.count()).toBe(0);
  });
});

describe('a casual no-show (review quota Q7)', () => {
  const VOID = `matches/${MID}/result/void`;

  /** Paired by u2 in a casual match, then back in the lobby once it has ended: `ended` is its void. */
  async function afterMatch(r: Rig, ended: unknown): Promise<void> {
    await searching(r);
    matchReads(r, MID, 'u2', ME);
    r.db.emit(ACTIVE, MID);
    await tick();
    expect(r.mm.state()).toMatchObject({ phase: 'paired', mid: MID, opponent: { uid: 'u2' } });
    r.mm.reset();
    r.db.reads.set(VOID, ended);
  }

  /** The next search, a gap after the first join; `ready` answers the read of the void when it is a promise. */
  async function searchAgain(r: Rig): Promise<number> {
    const joined = r.mm.join();
    await tick(GAP);
    r.db.emit(ACTIVE, null);
    await joined;
    return r.now();
  }

  it('the next casual search reads the void first, then leaves the opponent out, even with nobody else', async () => {
    const r = rig();
    let answer: (value: unknown) => void = () => {};
    await afterMatch(r, new Promise((resolve) => { answer = resolve; }));
    const t = await searchAgain(r);
    expect(r.db.calls.filter((c) => c[0] === 'get' && c[1] === VOID)).toHaveLength(1);
    r.db.online('u2');
    r.db.emit(QUEUE, { u1: entry(t), u2: entry(t + 10) }); // older: would initiate at once
    await tick();
    expect(updates(r)).toEqual([]); // not before the void is read
    answer({ why: 'noshow', by: ME, at: 5 }); // our own void: u2 never came
    await tick(NEWER_INITIATES_AFTER_MS + 100);
    expect(updates(r)).toEqual([]);
    expect(r.mm.state()).toMatchObject({ phase: 'searching' });
    r.db.online('u2', 'u3');
    r.db.emit(QUEUE, { u1: entry(t), u2: entry(t + 10), u3: entry(t + 20) });
    expect(updates(r)).toEqual([['update', '', pairUpdate(r.db.pushed[0], ME, 'u3', SERVER_TS)]]);
    expect(r.errors).toEqual([]);
  });

  it(`meets that opponent again once NOSHOW_SHUN_MS (${NOSHOW_SHUN_MS / 60_000} min) have passed`, async () => {
    const r = rig({ mm: { limits: { ...TEST_LIMITS, queueMaxAgeMs: 2 * NOSHOW_SHUN_MS } } }); // entries that stay young
    await afterMatch(r, { why: 'noshow', by: ME, at: 5 });
    const t = await searchAgain(r);
    r.db.online('u2');
    r.db.emit(QUEUE, { u1: entry(t), u2: entry(t + 10) });
    await tick(NOSHOW_SHUN_MS - GAP - 1_000);
    expect(updates(r)).toEqual([]);
    await tick(2_000);
    expect(updates(r)).toEqual([['update', '', pairUpdate(r.db.pushed[0], ME, 'u2', SERVER_TS)]]);
  });

  it('any other end leaves the opponent in: our own no-show, another void, a claim, a read that fails', async () => {
    for (const ended of [{ why: 'noshow', by: 'u2', at: 5 }, { why: 'stale', by: ME, at: 5 }, null, new Error('permission_denied')]) {
      const r = rig();
      await afterMatch(r, ended);
      const t = await searchAgain(r);
      r.db.online('u2');
      r.db.emit(QUEUE, { u1: entry(t), u2: entry(t + 10) });
      expect(updates(r)).toEqual([['update', '', pairUpdate(r.db.pushed[0], ME, 'u2', SERVER_TS)]]);
      expect(r.errors).toEqual([]);
      r.mm.dispose();
    }
  });

  it('reads the end of a match only once', async () => {
    const r = rig();
    await afterMatch(r, null);
    await searchAgain(r);
    await r.mm.cancel();
    await searchAgain(r);
    expect(r.db.calls.filter((c) => c[0] === 'get' && c[1] === VOID)).toHaveLength(1);
  });
});

describe('cancel(), setWillow(), reset(), dispose()', () => {
  it('cancel() while searching: idle at once; deletes the entry, then its onDisconnect; presence lobby', async () => {
    const r = rig();
    await searching(r);
    r.db.emit(QUEUE, { u1: entry(r.now()), u2: entry(r.now()) });
    expect(r.db.listenerCount('presence/u2/on')).toBe(1);
    const before = r.db.calls.length;
    const done = r.mm.cancel();
    expect(r.mm.state()).toEqual({ phase: 'idle' });
    expect(writes(r.db.calls.slice(before))).toEqual([['remove', ENTRY], ['onDisconnect.cancel', ENTRY]]);
    expect(r.presence.statuses).toEqual(['queue', 'lobby']);
    await done;
    expect(r.holds.count()).toBe(0);
    for (const path of [ACTIVE, ENTRY, QUEUE, 'presence/u2/on']) expect(r.db.listenerCount(path)).toBe(0);
    expect(r.presence.connectionListeners()).toBe(0);
  });

  it('cancel() while the entry write is in flight removes it after the write lands', async () => {
    const r = rig();
    const set = deferred();
    r.db.holdNextUpdate(set);
    const joined = r.mm.join();
    await tick();
    const done = r.mm.cancel();
    expect(r.mm.state()).toEqual({ phase: 'idle' });
    set.resolve();
    await joined;
    await done;
    await tick();
    expect(writes(r.db.calls)).toEqual([
      ['onDisconnect.remove', ENTRY],
      JOIN,
      ['remove', ENTRY],
      ['onDisconnect.cancel', ENTRY],
    ]);
    expect(r.mm.state()).toEqual({ phase: 'idle' });
    expect(r.holds.count()).toBe(0);
  });

  it('cancel() before the onDisconnect is armed: the entry is never written', async () => {
    const r = rig();
    const arm = deferred();
    r.db.holdNextArmRemove(arm);
    const joined = r.mm.join();
    await tick();
    void r.mm.cancel();
    arm.resolve();
    await joined;
    await tick();
    expect(joins(r)).toEqual([]);
    expect(r.mm.state()).toEqual({ phase: 'idle' });
  });

  it('cancel() racing a pairing: a match made before the entry was removed still stands', async () => {
    const r = rig();
    await searching(r);
    const removal = deferred();
    r.db.holdNextRemove(removal);
    const done = r.mm.cancel();
    expect(r.mm.state()).toEqual({ phase: 'idle' });
    matchReads(r, MID, 'u2', ME);
    r.db.emit(ACTIVE, MID); // the server paired us before it removed the entry
    expect(r.mm.state()).toEqual({ phase: 'idle' });
    removal.resolve();
    await done;
    await tick();
    expect(r.mm.state()).toEqual({ phase: 'paired', mid: MID, opponent: { uid: 'u2', name: 'Guest-2222' } });
    expect(r.holds.count()).toBe(1);
  });

  it('cancel() and reset() clear an error', async () => {
    const r = rig();
    const refusedTwice = async () => {
      r.db.holdNextUpdate(rejected(permissionDenied()));
      r.db.holdNextUpdate(rejected(permissionDenied()));
      const outcome = expect(r.mm.join()).rejects.toThrow();
      await tick(2 * GAP);
      await outcome;
    };
    await refusedTwice();
    expect(r.mm.state().phase).toBe('error');
    await r.mm.cancel();
    expect(r.mm.state()).toEqual({ phase: 'idle' });

    await refusedTwice();
    r.mm.reset();
    expect(r.mm.state()).toEqual({ phase: 'idle' });
  });

  it('cancel() and reset() are no-ops when there is nothing to undo', async () => {
    const r = rig();
    await r.mm.cancel();
    r.mm.reset();
    expect(r.states).toEqual([{ phase: 'idle' }]);
    await searching(r);
    r.mm.reset(); // searching: use cancel()
    expect(r.mm.state().phase).toBe('searching');
  });

  it('setWillow(): presence willow or queue; the entry and the hold stay', async () => {
    const r = rig();
    r.mm.setWillow(true); // idle: no-op
    expect(r.presence.statuses).toEqual([]);
    await searching(r, 1234);
    const before = writes(r.db.calls).length;
    r.mm.setWillow(true);
    expect(r.mm.state()).toEqual({ phase: 'searching', since: 1234, willow: true });
    r.mm.setWillow(false);
    expect(r.mm.state()).toEqual({ phase: 'searching', since: 1234, willow: false });
    r.mm.setWillow(false); // re-asserts 'queue' (the lobby calls it on mount)
    expect(r.presence.statuses).toEqual(['queue', 'willow', 'queue', 'queue']);
    expect(writes(r.db.calls)).toHaveLength(before);
    expect(r.holds.count()).toBe(1);
  });

  it('a pairing while in Willow is reported like any other', async () => {
    const r = rig();
    await searching(r);
    r.mm.setWillow(true);
    matchReads(r, MID, 'u2', ME);
    r.db.emit(ACTIVE, MID);
    await tick();
    expect(r.mm.state()).toMatchObject({ phase: 'paired', mid: MID });
    expect(r.holds.count()).toBe(1);
  });

  it('dispose(): releases the hold and the listeners, writes nothing, ignores later events', async () => {
    const r = rig();
    await searching(r);
    r.db.emit(QUEUE, { u1: entry(r.now()), u2: entry(r.now()) });
    const before = r.db.calls.length;
    const seen = r.states.length;
    r.mm.dispose();
    expect(r.holds.count()).toBe(0);
    for (const path of [ACTIVE, ENTRY, QUEUE, 'presence/u2/on']) expect(r.db.listenerCount(path)).toBe(0);
    expect(r.presence.connectionListeners()).toBe(0);
    expect(writes(r.db.calls.slice(before))).toEqual([]);
    r.presence.setConnected(false);
    r.presence.setConnected(true);
    await tick(JOIN_TIMEOUT_MS);
    expect(writes(r.db.calls.slice(before))).toEqual([]);
    expect(r.states).toHaveLength(seen);
    await expect(r.mm.join()).rejects.toThrow(MATCHMAKING_ERRORS.stopped);
  });

  it('dispose() also ends a cancelled session that is still leaving', async () => {
    const r = rig();
    await searching(r);
    r.db.holdNextRemove(deferred()); // never answered
    void r.mm.cancel();
    expect(r.holds.count()).toBe(1);
    r.mm.dispose();
    expect(r.holds.count()).toBe(0);
    expect(r.db.listenerCount(ACTIVE)).toBe(0);
  });
});

describe('connection changes', () => {
  it('a reconnect re-arms onDisconnect, and re-creates the entry once the server shows it gone', async () => {
    const r = rig();
    await searching(r);
    const before = r.db.calls.length;
    r.presence.setConnected(false);
    await tick();
    expect(writes(r.db.calls.slice(before))).toEqual([]);
    r.presence.setConnected(true); // the SDK's cache still shows the entry
    await tick();
    expect(writes(r.db.calls.slice(before))).toEqual([['onDisconnect.remove', ENTRY]]);
    r.db.emit(ENTRY, null); // the server's view: the onDisconnect removed it
    await tick(GAP); // a gap after the join
    expect(writes(r.db.calls.slice(before))).toEqual([
      ['onDisconnect.remove', ENTRY],
      ['onDisconnect.remove', ENTRY],
      JOIN,
    ]);
    expect(r.mm.state().phase).toBe('searching');
  });

  it('an entry that vanishes while connected (a late onDisconnect, a stale delete) is written again', async () => {
    const r = rig();
    await searching(r);
    const before = r.db.calls.length;
    r.db.emit(ENTRY, null);
    await tick();
    expect(writes(r.db.calls.slice(before))).toEqual([['onDisconnect.remove', ENTRY]]); // the entry waits for the gap
    await tick(GAP);
    expect(writes(r.db.calls.slice(before))).toEqual([['onDisconnect.remove', ENTRY], JOIN]);
  });

  it('a new connection is not blocked by an arm request the old one never answered', async () => {
    const r = rig();
    await searching(r);
    r.db.holdNextArmRemove(deferred()); // dropped with the connection
    r.presence.setConnected(false);
    r.presence.setConnected(true);
    r.db.emit(ENTRY, null);
    r.presence.setConnected(false);
    r.presence.setConnected(true);
    await tick(GAP);
    expect(writes(r.db.calls).slice(-2)).toEqual([['onDisconnect.remove', ENTRY], JOIN]);
  });

  it('does not pair while disconnected', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.presence.setConnected(false);
    r.db.online('u2');
    r.db.emit(QUEUE, { u1: entry(t), u2: entry(t + 10) });
    expect(updates(r)).toEqual([]);
    r.presence.setConnected(true);
    await tick();
    expect(updates(r)).toHaveLength(1);
  });
});

describe('subscribe() and defaults', () => {
  it('calls back at once and on every change until unsubscribed', async () => {
    const r = rig();
    const seen: string[] = [];
    const off = r.mm.subscribe((s) => seen.push(s.phase));
    void r.mm.join();
    await tick();
    off();
    await r.mm.cancel();
    expect(seen).toEqual(['idle', 'joining', 'searching']);
  });

  it('takes the page connection hold (firebase.ts retainOnline) by default', async () => {
    const db = matchDatabase();
    const mm = createMatchmaker(matchContext(db, fakePresence(), () => 0), { onError: () => {} });
    const before = onlineHolds();
    void mm.join();
    expect(onlineHolds()).toBe(before + 1);
    await tick();
    await mm.cancel();
    expect(onlineHolds()).toBe(before);
  });

  it('refuses a malformed uid up front', () => {
    const db = matchDatabase();
    expect(() => createMatchmaker(matchContext(db, fakePresence('../x'), () => 0))).toThrow(/bad uid/);
  });

  it('decides with serverNow(), never the local clock', () => {
    const source = readFileSync(resolve(__dirname, '../../src/net/matchmaking.ts'), 'utf8');
    expect(source).not.toMatch(/Date\.now\s*\(/);
  });
});
