// presence.ts setName and setPicture: the row follows the username a guest has just claimed, and the
// picture the player has just chosen. The rest of the presence handle is covered by presence.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRESENCE_GAP_MS } from '../../src/net/contract';
import { PRESENCE_REFUSED_TRIES, ownPresence, startPresence } from '../../src/net/presence';
import { SERVER_TS, deferred, fakeDatabase } from './fakes';

const CONNECTED = '.info/connected';
const ROW = 'presence/u1';
const ON = 'presence/u1/on';

const onlineRow = (n: string, st = 'lobby') => ({ on: true, at: SERVER_TS, n, st });
const writes = (calls: unknown[][]) => calls.filter((c) => c[0] !== 'onValue' && c[0] !== 'off');
/** Lets promise callbacks run, and the fake clock move on by `ms`. */
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
/** A little more than the page waits between two online writes. */
const GAP = PRESENCE_GAP_MS + 200;

describe('OwnPresence.setName', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('rewrites the whole row under the new name, a gap after the last write, armed once', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await tick();
    fake.calls.length = 0;
    await presence.setName('Fox');
    expect(presence.name).toBe('Fox');
    expect(writes(fake.calls)).toEqual([]);
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([['set', ROW, onlineRow('Fox')]]);
  });

  it('keeps the name on the next status change, reconnect and self-heal', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await tick();
    await presence.setName('Fox');
    await tick(GAP);
    fake.calls.length = 0;
    await presence.setStatus('match');
    await tick(GAP);
    fake.emit(CONNECTED, false);
    fake.emit(CONNECTED, true);
    await tick(GAP);
    fake.emit(ON, false); // another tab's onDisconnect
    await tick(GAP);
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
    await tick();
    expect(writes(fake.calls)).toContainEqual(['set', ROW, onlineRow('Fox')]);
  });

  it('a name set while a write is in flight is written by the following one', async () => {
    const fake = fakeDatabase();
    const set = deferred();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.holdNextSet(set);
    fake.emit(CONNECTED, true);
    await tick();
    const named = presence.setName('Fox');
    set.resolve();
    await named;
    await tick(GAP);
    expect(writes(fake.calls).filter((c) => c[0] === 'set')).toEqual([
      ['set', ROW, onlineRow('Guest-1234')],
      ['set', ROW, onlineRow('Fox')],
    ]);
  });

  it('a refused name is tried again, reported, and the next one can be written', async () => {
    const fake = fakeDatabase();
    const onError = vi.fn();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234', onError });
    fake.emit(CONNECTED, true);
    await tick(GAP);
    for (let i = 0; i < PRESENCE_REFUSED_TRIES; i += 1) {
      const refused = deferred();
      refused.promise.catch(() => {}); // refused before the page asks
      refused.reject(new Error('PERMISSION_DENIED'));
      fake.holdNextSet(refused);
    }
    fake.calls.length = 0;
    await presence.setName('Fox'); // resolves on the first refusal: the next try waits for the gap
    await tick(GAP * PRESENCE_REFUSED_TRIES);
    expect(writes(fake.calls)).toEqual(Array.from({ length: PRESENCE_REFUSED_TRIES }, () => ['set', ROW, onlineRow('Fox')]));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'PERMISSION_DENIED' }));
    fake.calls.length = 0;
    await presence.setName('Guest-1234');
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([['set', ROW, onlineRow('Guest-1234')]]);
  });

  it('after stop() writes nothing', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await tick();
    await presence.stop();
    fake.calls.length = 0;
    await presence.setName('Fox');
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([]);
  });
});

describe('OwnPresence.setPicture', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('the row has the picture it starts with, then the new one; with none the field is left out', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234', picture: 'a1' });
    fake.emit(CONNECTED, true);
    await tick();
    expect(writes(fake.calls)).toContainEqual(['set', ROW, { ...onlineRow('Guest-1234'), i: 'a1' }]);
    fake.calls.length = 0;
    await presence.setPicture('b2');
    expect(presence.picture).toBe('b2');
    await tick(GAP);
    await presence.setPicture(null);
    await tick(GAP);
    expect(writes(fake.calls)).toEqual([['set', ROW, { ...onlineRow('Guest-1234'), i: 'b2' }], ['set', ROW, onlineRow('Guest-1234')]]);
  });

  it('a name and a picture set together go out in one write; so do several pictures within a gap', async () => {
    const fake = fakeDatabase();
    const presence = startPresence(fake.client, { uid: 'u1', name: 'Guest-1234' });
    fake.emit(CONNECTED, true);
    await tick(GAP);
    fake.calls.length = 0;
    await Promise.all([presence.setName('Fox'), presence.setPicture('b2')]);
    await tick();
    expect(writes(fake.calls)).toEqual([['set', ROW, { ...onlineRow('Fox'), i: 'b2' }]]);
    for (const picture of ['b3', 'b4', 'b5']) await presence.setPicture(picture);
    await tick(GAP);
    expect(writes(fake.calls).slice(1)).toEqual([['set', ROW, { ...onlineRow('Fox'), i: 'b5' }]]);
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
