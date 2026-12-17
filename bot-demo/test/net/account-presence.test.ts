// presence.ts setName: the row follows the username a guest has just claimed. The rest of
// the presence handle is covered by presence.test.ts.
import { describe, expect, it, vi } from 'vitest';
import { ownPresence, startPresence } from '../../src/net/presence';
import { SERVER_TS, deferred, fakeDatabase, flush } from './fakes';

const CONNECTED = '.info/connected';
const ROW = 'presence/u1';
const ON = 'presence/u1/on';

const offlineMerge = { on: false, at: SERVER_TS };
const onlineRow = (n: string, st = 'lobby') => ({ on: true, at: SERVER_TS, n, st });
const writes = (calls: unknown[][]) => calls.filter((c) => c[0] !== 'onValue' && c[0] !== 'off');

describe('OwnPresence.setName', () => {
  it('rewrites the whole row under the new name, armed again first', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await flush();
    fake.calls.length = 0;
    await presence.setName('Fox');
    expect(presence.name).toBe('Fox');
    expect(writes(fake.calls)).toEqual([
      ['onDisconnect.update', ROW, offlineMerge],
      ['set', ROW, onlineRow('Fox')],
    ]);
  });

  it('keeps the name on the next status change, reconnect and self-heal', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await flush();
    await presence.setName('Fox');
    fake.calls.length = 0;
    await presence.setStatus('match');
    fake.emit(CONNECTED, false);
    fake.emit(CONNECTED, true);
    await flush();
    fake.emit(ON, false); // another tab's onDisconnect
    await flush();
    expect(writes(fake.calls).filter((c) => c[0] === 'set')).toEqual([
      ['set', ROW, onlineRow('Fox', 'match')],
      ['set', ROW, onlineRow('Fox', 'match')],
      ['set', ROW, onlineRow('Fox', 'match')],
    ]);
  });

  it('while offline resolves at once, and the next connect writes the new name', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    await expect(presence.setName('Fox')).resolves.toBeUndefined();
    expect(writes(fake.calls)).toEqual([]);
    fake.emit(CONNECTED, true);
    await flush();
    expect(writes(fake.calls)).toContainEqual(['set', ROW, onlineRow('Fox')]);
  });

  it('a name set while a write is in flight is written by the following one', async () => {
    const fake = fakeDatabase();
    const set = deferred();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.holdNextSet(set);
    fake.emit(CONNECTED, true);
    await flush();
    const named = presence.setName('Fox');
    set.resolve();
    await named;
    expect(writes(fake.calls).filter((c) => c[0] === 'set')).toEqual([
      ['set', ROW, onlineRow('Guest-1234')],
      ['set', ROW, onlineRow('Fox')],
    ]);
  });

  it('a refused name is reported, and the next one can be written', async () => {
    const fake = fakeDatabase();
    const onError = vi.fn();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234', onError });
    fake.emit(CONNECTED, true);
    await flush();
    const refused = deferred();
    fake.holdNextSet(refused);
    const named = presence.setName('Fox');
    refused.reject(new Error('PERMISSION_DENIED'));
    await expect(named).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'PERMISSION_DENIED' }));
    fake.calls.length = 0;
    await presence.setName('Guest-1234');
    expect(writes(fake.calls)).toContainEqual(['set', ROW, onlineRow('Guest-1234')]);
  });

  it('after stop() writes nothing', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await flush();
    await presence.stop();
    fake.calls.length = 0;
    await presence.setName('Fox');
    expect(writes(fake.calls)).toEqual([]);
  });
});

describe('ownPresence', () => {
  it('is the running handle of the client, and null before and after it', async () => {
    const fake = fakeDatabase();
    expect(ownPresence(fake.client)).toBeNull();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    expect(ownPresence(fake.client)).toBe(presence);
    expect(ownPresence(fakeDatabase().client)).toBeNull();
    await presence.stop();
    expect(ownPresence(fake.client)).toBeNull();
  });
});
