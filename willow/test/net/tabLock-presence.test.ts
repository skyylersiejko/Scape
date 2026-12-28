// presence.ts quiet() and handOver(): another tab goes on as this player. First this page writes no
// more online rows, then it stops being the player without a word. The rest of the handle:
// presence.test.ts and account-presence.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRESENCE_GAP_MS } from '../../src/net/contract';
import { ownPresence, startPresence } from '../../src/net/presence';
import { SERVER_TS, deferred, fakeDatabase, flush } from './fakes';

const CONNECTED = '.info/connected';
const ROW = 'presence/u1';
const ON = 'presence/u1/on';
const writes = (calls: unknown[][]) => calls.filter((c) => c[0] !== 'onValue' && c[0] !== 'off');

async function online() {
  const fake = fakeDatabase();
  const onError = vi.fn();
  const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234', onError });
  fake.emit(CONNECTED, true);
  await flush();
  fake.calls.length = 0;
  return { fake, presence, onError };
}

describe('OwnPresence.quiet', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const GAP = PRESENCE_GAP_MS + 200;

  /** A page whose first row is written, `age` ms ago, and nothing since. */
  async function page(age = GAP) {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await tick(age);
    expect(writes(fake.calls).map((c) => c[0])).toEqual(['onDisconnect.update', 'set']);
    fake.calls.length = 0;
    return { fake, presence };
  }

  it('no status and no name is written any more, and both resolve at once', async () => {
    const { fake, presence } = await page(); // without quiet() the next change would go out at once
    presence.quiet();
    await expect(presence.setStatus('queue')).resolves.toBeUndefined();
    await expect(presence.setName('Fox')).resolves.toBeUndefined();
    await tick(GAP * 2);
    expect(writes(fake.calls)).toEqual([]);
  });

  it('a change that was waiting for the gap is dropped', async () => {
    const { fake, presence } = await page(0);
    const waiting = presence.setStatus('lobby'); // an ended search, say
    presence.quiet();
    await expect(waiting).resolves.toBeUndefined();
    await tick(GAP * 2);
    expect(writes(fake.calls)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('in the middle of the first announcement: the row is not written after it, and nobody waits for the server', async () => {
    const fake = fakeDatabase();
    const arm = deferred();
    fake.holdNextArm(arm);
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    const changed = presence.setStatus('match'); // would go out with the first row
    await tick();
    presence.quiet();
    await expect(changed).resolves.toBeUndefined();
    arm.resolve();
    await tick(GAP * 2);
    expect(writes(fake.calls)).toEqual([['onDisconnect.update', ROW, { on: false, at: SERVER_TS }]]);
  });

  it('a refused row is not tried again', async () => {
    const { fake, presence } = await page();
    const set = deferred();
    fake.holdNextSet(set);
    void presence.setStatus('queue');
    await tick();
    presence.quiet();
    set.reject(Object.assign(new Error('PERMISSION_DENIED: Permission denied'), { code: 'PERMISSION_DENIED' }));
    await tick(GAP * 3);
    expect(writes(fake.calls).map((c) => c[0])).toEqual(['set']);
  });

  it('a drop and a return write nothing, nor does the row marked offline', async () => {
    const { fake, presence } = await page();
    presence.quiet();
    // A server that doesn't answer holds nobody up: the page asks it nothing more about the row.
    (fake.client.sdk.database as unknown as { get: unknown }).get = () => new Promise(() => {});
    fake.emit(CONNECTED, false);
    fake.emit(CONNECTED, true);
    let resolved = false;
    void presence.setStatus('lobby').then(() => { resolved = true; });
    await tick(GAP * 2);
    expect([presence.isConnected(), resolved]).toEqual([true, true]);
    fake.emit(ON, false);
    await tick(GAP * 2);
    expect(writes(fake.calls)).toEqual([]);
  });

  it('before the page is connected: it never shows the player', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    presence.quiet();
    fake.emit(CONNECTED, true);
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([]);
  });

  it('keeps the handler armed and the handle in place: the end of the connection still marks the player offline', async () => {
    const { fake, presence } = await page();
    presence.quiet();
    presence.quiet(); // twice is once
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([]); // no cancel either
    expect(ownPresence(fake.client)).toBe(presence);
  });

  it('handOver() after it has the server forget the handler, without a write', async () => {
    const { fake, presence } = await page();
    presence.quiet();
    await presence.handOver();
    expect(writes(fake.calls)).toEqual([['onDisconnect.cancel', ROW]]);
    expect(ownPresence(fake.client)).toBeNull();
  });

  it('stop() after it marks the player offline; quiet() after stop() does nothing', async () => {
    const { fake, presence } = await page();
    presence.quiet();
    await presence.stop();
    expect(writes(fake.calls)).toEqual([['onDisconnect.cancel', ROW], ['update', ROW, { on: false, at: SERVER_TS }]]);
    fake.calls.length = 0;
    presence.quiet();
    await presence.setStatus('lobby');
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([]);
    expect(ownPresence(fake.client)).toBeNull();
  });
});

describe('OwnPresence.handOver', () => {
  it('only has the server forget what it would do at the end of this connection', async () => {
    const { fake, presence } = await online();
    await presence.handOver();
    expect(writes(fake.calls)).toEqual([['onDisconnect.cancel', ROW]]);
  });

  it('is over with that: no status, no name, no reconnect and no change of the row writes again', async () => {
    const { fake, presence } = await online();
    await presence.handOver();
    expect(ownPresence(fake.client)).toBeNull();
    fake.calls.length = 0;
    await presence.setStatus('lobby');
    await presence.setName('Fox');
    fake.emit(CONNECTED, false);
    fake.emit(CONNECTED, true);
    fake.emit(ON, false);
    await presence.handOver();
    await presence.stop();
    await flush();
    expect(writes(fake.calls)).toEqual([]);
    expect(fake.listenerCount(CONNECTED)).toBe(0);
    expect(fake.listenerCount(ON)).toBe(0);
  });

  it('in the middle of an announcement: the row is not written after it', async () => {
    const fake = fakeDatabase();
    const arm = deferred();
    fake.holdNextArm(arm);
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await flush(); // the row's age read, the arm on its way
    const handed = presence.handOver();
    arm.resolve();
    await handed;
    await flush();
    expect(writes(fake.calls).map((c) => c[0])).toEqual(['onDisconnect.update', 'onDisconnect.cancel']);
  });

  it('while a change waits for the gap: it is never written', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeDatabase();
      const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
      fake.emit(CONNECTED, true);
      await vi.advanceTimersByTimeAsync(0);
      fake.calls.length = 0;
      await presence.setStatus('match'); // waits for the gap after the first write
      await presence.handOver();
      await vi.advanceTimersByTimeAsync(PRESENCE_GAP_MS * 2);
      expect(writes(fake.calls)).toEqual([['onDisconnect.cancel', ROW]]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('without a connection there is nothing to take back', async () => {
    const { fake, presence } = await online();
    fake.emit(CONNECTED, false);
    await presence.handOver();
    expect(writes(fake.calls)).toEqual([]);
    expect(ownPresence(fake.client)).toBeNull();
  });

  it('a failure is reported, and the page goes all the same', async () => {
    const { fake, presence, onError } = await online();
    const error = new Error('disconnected');
    (fake.client.sdk.database as unknown as { onDisconnect: unknown }).onDisconnect = () => ({ cancel: () => Promise.reject(error) });
    await expect(presence.handOver()).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(error);
  });
});
