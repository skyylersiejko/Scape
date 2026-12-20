import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ONLINE_QUERY_LIMIT,
  PRESENCE_GAP_MS,
  PRESENCE_REFUSED_TRIES,
  clampLimit,
  parseOnlineRows,
  startPresence,
  subscribeOnline,
  type OnlineSnapshot,
} from '../../src/net/presence';
import { PRESENCE_GAP_MS as RULES_GAP_MS } from '../../tools/rules/lib/lobby.mjs';
import { SERVER_TS, deferred, fakeDatabase } from './fakes';

const CONNECTED = '.info/connected';
const ROW = 'presence/u1';
const ON = 'presence/u1/on';
const AT = 'presence/u1/at';

const offlineMerge = { on: false, at: SERVER_TS };
const onlineRow = (st = 'lobby', n = 'Guest-1234') => ({ on: true, at: SERVER_TS, n, st });
const refusal = () => Object.assign(new Error('PERMISSION_DENIED: Permission denied'), { code: 'PERMISSION_DENIED' });

/** Lets promise callbacks run, and the fake clock move on by `ms`. */
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
/** A little more than the page waits between two online writes. */
const GAP = PRESENCE_GAP_MS + 200;

function writes(calls: unknown[][]) {
  return calls.filter((c) => c[0] !== 'onValue' && c[0] !== 'off');
}

describe('startPresence', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('writes nothing until .info/connected is true', async () => {
    const fake = fakeDatabase();
    startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, false);
    await tick();
    expect(writes(fake.calls)).toEqual([]);
  });

  it('arms onDisconnect before writing the online row', async () => {
    const fake = fakeDatabase();
    startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await tick();
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow()],
    ]);
  });

  it('does not write the online row if arming fails', async () => {
    const fake = fakeDatabase();
    const onError = vi.fn();
    const arm = deferred();
    fake.holdNextArm(arm);
    startPresence(fake.client, { uid: 'u1', name: 'Guest-1234', onError });
    fake.emit(CONNECTED, true);
    arm.reject(new Error('network'));
    await tick(GAP * 3);
    expect(writes(fake.calls)).toEqual([['onDisconnect.update', ROW, offlineMerge]]);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'network' }));
  });

  it('tries a refused arm again a gap later: another tab may have written the row just before', async () => {
    const fake = fakeDatabase();
    const onError = vi.fn();
    const arm = deferred();
    fake.holdNextArm(arm);
    startPresence(fake.client, { uid: 'u1', name: 'Guest-1234', onError });
    fake.emit(CONNECTED, true);
    arm.reject(refusal());
    await tick(PRESENCE_GAP_MS - 1);
    expect(writes(fake.calls)).toEqual([['onDisconnect.update', ROW, offlineMerge]]);
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.update', ROW, offlineMerge],
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow()],
    ]);
    expect(onError).not.toHaveBeenCalled();
  });

  it(`tries a refused write ${PRESENCE_REFUSED_TRIES} times, a gap apart, then reports it`, async () => {
    const fake = fakeDatabase();
    const onError = vi.fn();
    for (let i = 0; i < PRESENCE_REFUSED_TRIES; i += 1) {
      const set = deferred();
      set.promise.catch(() => {}); // refused before the page asks
      set.reject(refusal());
      fake.holdNextSet(set);
    }
    startPresence(fake.client, { uid: 'u1', name: 'Guest-1234', onError });
    fake.emit(CONNECTED, true);
    await tick();
    for (let i = 1; i < PRESENCE_REFUSED_TRIES; i += 1) {
      expect(onError).not.toHaveBeenCalled();
      await tick(GAP);
    }
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'PERMISSION_DENIED' }));
    expect(writes(fake.calls).filter((c) => c[0] === 'set')).toHaveLength(PRESENCE_REFUSED_TRIES);
    await tick(GAP * 3);
    expect(writes(fake.calls).filter((c) => c[0] === 'set')).toHaveLength(PRESENCE_REFUSED_TRIES);
  });

  it('re-arms onDisconnect and rewrites the row on every reconnect, a gap after the drop', async () => {
    const fake = fakeDatabase();
    startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await tick(GAP);
    fake.emit(CONNECTED, false); // the server marks the row offline: `at` may be now
    await tick();
    fake.emit(CONNECTED, true);
    await tick(PRESENCE_GAP_MS - 1);
    expect(writes(fake.calls)).toHaveLength(2); // nothing the rules would refuse
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow()],
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow()],
    ]);
  });

  it('is not blocked by a request the dropped connection never answered', async () => {
    const fake = fakeDatabase();
    fake.holdNextArm(deferred()); // never settles, like a callback the SDK dropped
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await tick();
    const waiting = presence.setStatus('queue'); // carried by the stuck run
    fake.emit(CONNECTED, false);
    fake.emit(CONNECTED, true);
    await tick(GAP);
    await expect(waiting).resolves.toBeUndefined();
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.update', ROW, offlineMerge],
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow('queue')],
    ]);
  });

  it('writes a status change at once when its last write is a gap old, and resolves on the answer', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await tick(GAP);
    fake.calls.length = 0;
    const set = deferred();
    fake.holdNextSet(set);
    let answered = false;
    const changed = presence.setStatus('match').then(() => { answered = true; });
    await tick();
    expect(presence.getStatus()).toBe('match');
    expect(writes(fake.calls)).toEqual([['set', ROW, onlineRow('match')]]); // armed once per connection
    expect(answered).toBe(false);
    set.resolve();
    await changed;
  });

  it('a change made before the first write goes out with it, and resolves once the row is written', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    const set = deferred();
    fake.holdNextSet(set);
    fake.emit(CONNECTED, true);
    let written = false;
    const changed = presence.setStatus('match').then(() => { written = true; });
    await tick();
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow('match')],
    ]);
    expect(written).toBe(false); // a tab that takes over says it has arrived only then (tabLock.ts)
    set.resolve();
    await changed;
    await tick(GAP * 2);
    expect(writes(fake.calls)).toHaveLength(2);
  });

  it('keeps a gap between two online writes and sends only the latest of the changes made meanwhile', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await tick();
    fake.calls.length = 0;
    await expect(presence.setStatus('queue')).resolves.toBeUndefined(); // at once: it waits
    await presence.setStatus('willow');
    await presence.setStatus('match');
    await presence.setName('Fox');
    await tick(PRESENCE_GAP_MS - 1);
    expect(writes(fake.calls)).toEqual([]);
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([['set', ROW, onlineRow('match', 'Fox')]]);
    await tick(GAP * 3);
    expect(writes(fake.calls)).toHaveLength(1);
  });

  it('coalesces status changes made while a write is in flight', async () => {
    const fake = fakeDatabase();
    const set = deferred();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.holdNextSet(set);
    fake.emit(CONNECTED, true);
    await tick();
    const a = presence.setStatus('queue');
    const b = presence.setStatus('match');
    set.resolve();
    await Promise.all([a, b]);
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow('lobby')],
      ['set', ROW, onlineRow('match')],
    ]);
  });

  it('setStatus while offline resolves at once and is written on the next connect', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    await expect(presence.setStatus('queue')).resolves.toBeUndefined();
    expect(writes(fake.calls)).toEqual([]);
    fake.emit(CONNECTED, true);
    await tick();
    expect(writes(fake.calls)).toContainEqual(['set', ROW, onlineRow('queue')]);
  });

  it('a reload: the row the last page just left is written again once its gap has passed, not before', async () => {
    const fake = fakeDatabase();
    fake.stored.set(AT, Date.now() - 500); // the old page's onDisconnect fired half a second ago
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await expect(presence.setStatus('queue')).resolves.toBeUndefined();
    await tick(PRESENCE_GAP_MS - 500);
    expect(writes(fake.calls)).toEqual([]); // an arm or a write would be refused now
    await tick(200);
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow('queue')],
    ]);
  });

  it('a row older than the gap, or one stamped in the future, never holds the page up for longer than a gap', async () => {
    for (const [at, wait] of [[Date.now() - PRESENCE_GAP_MS, 0], [Date.now() + 3_600_000, GAP]] as const) {
      const fake = fakeDatabase();
      fake.stored.set(AT, at);
      startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
      fake.emit(CONNECTED, true);
      await tick(wait);
      expect(writes(fake.calls), `at ${at}`).toHaveLength(2);
    }
  });

  it('writes its row back online a gap after another tab marked it offline', async () => {
    const fake = fakeDatabase();
    startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(ON, null); // before the first announce: ignored
    fake.emit(CONNECTED, true);
    await tick();
    fake.emit(ON, true);
    await tick(GAP);
    fake.calls.length = 0;
    fake.emit(ON, false); // the other tab's onDisconnect fired, and may have moved `at` to now
    await tick(PRESENCE_GAP_MS - 1);
    expect(writes(fake.calls)).toEqual([]);
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([['set', ROW, onlineRow()]]); // its own onDisconnect is still armed
  });

  it('does not heal while disconnected', async () => {
    const fake = fakeDatabase();
    startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await tick();
    fake.emit(CONNECTED, false);
    fake.calls.length = 0;
    fake.emit(ON, false);
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([]);
  });

  it('reports connection changes, starting with the current state', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    const seen: boolean[] = [];
    const off = presence.onConnectionChange((c) => seen.push(c));
    fake.emit(CONNECTED, true);
    fake.emit(CONNECTED, true); // no change, no call
    fake.emit(CONNECTED, false);
    off();
    fake.emit(CONNECTED, true);
    expect(seen).toEqual([false, true, false]);
    expect(presence.isConnected()).toBe(true);
  });

  it('stop() cancels onDisconnect, marks the row offline and removes its listeners', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await tick();
    fake.calls.length = 0;
    await presence.stop();
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.cancel', ROW],
      ['update', ROW, offlineMerge],
    ]);
    expect(fake.listenerCount(CONNECTED)).toBe(0);
    expect(fake.listenerCount(ON)).toBe(0);
    fake.calls.length = 0;
    fake.emit(CONNECTED, true);
    fake.emit(ON, false);
    await presence.setStatus('queue');
    await presence.stop();
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([]);
  });

  it('stop() during a wait for the gap: the waiting change is never written', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await tick();
    fake.calls.length = 0;
    await presence.setStatus('queue');
    await presence.stop();
    await tick(GAP * 2);
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.cancel', ROW],
      ['update', ROW, offlineMerge],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stop() while offline writes nothing', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    await presence.stop();
    expect(writes(fake.calls)).toEqual([]);
    expect(fake.listenerCount(CONNECTED)).toBe(0);
  });

  it('waits the gap the rules ask for (tools/rules/lib/lobby.mjs)', () => {
    expect(PRESENCE_GAP_MS).toBe(RULES_GAP_MS);
  });

  it('refuses a malformed uid', () => {
    const fake = fakeDatabase();
    expect(() => startPresence(fake.client, { uid: '../admins/x', name: 'Guest-1234' })).toThrow(/bad uid/);
    expect(() => startPresence(fake.client, { uid: '', name: 'Guest-1234' })).toThrow(/bad uid/);
  });

  it('keeps one handle per client', async () => {
    const fake = fakeDatabase();
    const first = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    const again = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234', status: 'queue' });
    expect(again).toBe(first);
    expect(first.getStatus()).toBe('queue');
    expect(() => startPresence(fake.client, { uid: 'u2', name: 'Guest-5678' })).toThrow(/another user/);
    await first.stop();
    expect(startPresence(fake.client, { uid: 'u2', name: 'Guest-5678' })).not.toBe(first);
  });
});

describe('subscribeOnline', () => {
  it('uses the bounded query D2 allows: orderByChild(on).equalTo(true).limitToFirst(200)', () => {
    const fake = fakeDatabase();
    subscribeOnline(fake.client, () => {});
    expect(fake.queries).toEqual([{
      path: 'presence',
      constraints: [
        { type: 'orderByChild', key: 'on' },
        { type: 'equalTo', value: true },
        { type: 'limitToFirst', n: ONLINE_QUERY_LIMIT },
      ],
    }]);
  });

  it('never asks for more than 200 rows', () => {
    expect(clampLimit(undefined)).toBe(200);
    expect(clampLimit(500)).toBe(200);
    expect(clampLimit(50.7)).toBe(50);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(Number.NaN)).toBe(200);
  });

  it('reports count and users, skipping malformed rows', () => {
    const fake = fakeDatabase();
    const seen: OnlineSnapshot[] = [];
    subscribeOnline(fake.client, (s) => seen.push(s));
    fake.emit('presence', {
      a: { on: true, at: 5, st: 'lobby', n: 'Guest-1111', i: 'd2' },
      b: { on: true, at: 'x', st: 'weird', n: 42, i: 'zz' },
      c: { on: false, at: 6, st: 'lobby', n: 'Guest-3333' },
      d: 'not a row',
      e: { on: true, n: '  \u0007Guest\u0000-9999  ', st: 'willow' },
      f: { on: true, n: 'x'.repeat(60) },
      'bad/key': { on: true, n: 'Guest-1' },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].count).toBe(4);
    expect(seen[0].capped).toBe(false);
    expect(seen[0].users).toEqual([
      { uid: 'a', name: 'Guest-1111', st: 'lobby', picture: 'd2', at: 5 },
      { uid: 'b', name: 'Guest', st: null, picture: null, at: null },
      // Names that no player can have.
      { uid: 'e', name: 'Guest', st: 'willow', picture: null, at: null },
      { uid: 'f', name: 'Guest', st: null, picture: null, at: null },
    ]);
  });

  it('reports an empty list when nobody is online', () => {
    const fake = fakeDatabase();
    const seen: OnlineSnapshot[] = [];
    subscribeOnline(fake.client, (s) => seen.push(s));
    fake.emit('presence', null);
    expect(seen).toEqual([{ count: 0, users: [], capped: false, limit: 200 }]);
  });

  it('flags a snapshot that hit the limit', () => {
    expect(parseOnlineRows([['a', { on: true }], ['b', { on: true }]], 2).capped).toBe(true);
    expect(parseOnlineRows([['a', { on: true }]], 2).capped).toBe(false);
  });

  it('forwards errors and stops calling back after unsubscribe', () => {
    const fake = fakeDatabase();
    const listener = vi.fn();
    const onError = vi.fn();
    const off = subscribeOnline(fake.client, listener, { onError });
    fake.fail('presence', new Error('permission_denied'));
    expect(onError).toHaveBeenCalledTimes(1);
    off();
    off();
    expect(fake.listenerCount('presence')).toBe(0);
    fake.emit('presence', { a: { on: true } });
    expect(listener).not.toHaveBeenCalled();
  });
});
