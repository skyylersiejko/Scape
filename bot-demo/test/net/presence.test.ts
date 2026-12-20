import { describe, expect, it, vi } from 'vitest';
import {
  ONLINE_QUERY_LIMIT,
  clampLimit,
  parseOnlineRows,
  startPresence,
  subscribeOnline,
  type OnlineSnapshot,
} from '../../src/net/presence';
import { SERVER_TS, deferred, fakeDatabase, flush } from './fakes';

const CONNECTED = '.info/connected';
const ROW = 'presence/u1';
const ON = 'presence/u1/on';

const offlineMerge = { on: false, at: SERVER_TS };
const onlineRow = (st = 'lobby', n = 'Guest-1234') => ({ on: true, at: SERVER_TS, n, st });

function writes(calls: unknown[][]) {
  return calls.filter((c) => c[0] !== 'onValue' && c[0] !== 'off');
}

describe('startPresence', () => {
  it('writes nothing until .info/connected is true', async () => {
    const fake = fakeDatabase();
    startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, false);
    await flush();
    expect(writes(fake.calls)).toEqual([]);
  });

  it('arms onDisconnect before writing the online row', async () => {
    const fake = fakeDatabase();
    startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await flush();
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
    arm.reject(new Error('PERMISSION_DENIED'));
    await flush();
    expect(writes(fake.calls)).toEqual([['onDisconnect.update', ROW, offlineMerge]]);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'PERMISSION_DENIED' }));
  });

  it('re-arms onDisconnect and rewrites the row on every reconnect', async () => {
    const fake = fakeDatabase();
    startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await flush();
    fake.emit(CONNECTED, false);
    await flush();
    fake.emit(CONNECTED, true);
    await flush();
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
    await flush();
    const waiting = presence.setStatus('queue'); // queued behind the stuck run
    fake.emit(CONNECTED, false);
    fake.emit(CONNECTED, true);
    await flush();
    await expect(waiting).resolves.toBeUndefined();
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.update', ROW, offlineMerge],
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow('queue')],
    ]);
  });

  it('setStatus rewrites the whole row with a fresh server timestamp', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await flush();
    fake.calls.length = 0;
    await presence.setStatus('match');
    expect(presence.getStatus()).toBe('match');
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow('match')],
    ]);
  });

  it('coalesces status changes made while a write is in flight', async () => {
    const fake = fakeDatabase();
    const set = deferred();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.holdNextSet(set);
    fake.emit(CONNECTED, true);
    await flush();
    const a = presence.setStatus('queue');
    const b = presence.setStatus('match');
    set.resolve();
    await Promise.all([a, b]);
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow('lobby')],
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow('match')],
    ]);
  });

  it('setStatus while offline resolves at once and is written on the next connect', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    await expect(presence.setStatus('queue')).resolves.toBeUndefined();
    expect(writes(fake.calls)).toEqual([]);
    fake.emit(CONNECTED, true);
    await flush();
    expect(writes(fake.calls)).toContainEqual(['set', ROW, onlineRow('queue')]);
  });

  it('writes its row back online when another tab marked it offline', async () => {
    const fake = fakeDatabase();
    startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(ON, null); // before the first announce: ignored
    fake.emit(CONNECTED, true);
    await flush();
    fake.emit(ON, true);
    await flush();
    fake.calls.length = 0;
    fake.emit(ON, false); // the other tab's onDisconnect fired
    await flush();
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow()],
    ]);
  });

  it('does not heal while disconnected', async () => {
    const fake = fakeDatabase();
    startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await flush();
    fake.emit(CONNECTED, false);
    fake.calls.length = 0;
    fake.emit(ON, false);
    await flush();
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
    await flush();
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
    expect(writes(fake.calls)).toEqual([]);
  });

  it('stop() while offline writes nothing', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    await presence.stop();
    expect(writes(fake.calls)).toEqual([]);
    expect(fake.listenerCount(CONNECTED)).toBe(0);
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
      a: { on: true, at: 5, st: 'lobby', n: 'Guest-1111' },
      b: { on: true, at: 'x', st: 'weird', n: 42 },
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
      { uid: 'a', name: 'Guest-1111', st: 'lobby', at: 5 },
      { uid: 'b', name: 'Guest', st: null, at: null },
      { uid: 'e', name: 'Guest-9999', st: 'willow', at: null },
      { uid: 'f', name: 'x'.repeat(24), st: null, at: null },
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
