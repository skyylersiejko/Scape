// presence.ts handOver(): this page stops being the player without a word, because another tab
// goes on as them. The rest of the handle: presence.test.ts and account-presence.test.ts.
import { describe, expect, it, vi } from 'vitest';
import { PRESENCE_GAP_MS, ownPresence, startPresence } from '../../src/net/presence';
import { deferred, fakeDatabase, flush } from './fakes';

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
