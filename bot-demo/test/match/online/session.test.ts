// OnlineMatchSession without a database: what it does before (or without) a
// join, and how dispose() ends it, over a minimal fake RTDB. Everything else
// runs on the emulator (session.emulator.test.ts).
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import type { FirebaseClient } from '../../../src/net/firebase';
import { PROTOCOL_VERSION, TEST_LIMITS } from '../../../src/net/contract';
import { OPPONENT_NAME_WAIT_MS, OnlineMatchSession } from '../../../src/match/online/session';
import { OnlineMatchController } from '../../../src/match/online/OnlineMatchController';
import { memoryStore } from '../../../src/match/online/storage';
import { A, B, MID } from './fixtures';

/** Never started: the constructor only keeps the SDK handle. */
const unjoined = () => new OnlineMatchSession({
  client: { sdk: { database: {} } } as unknown as FirebaseClient,
  mid: MID,
  uid: A,
  store: memoryStore(),
  presence: null,
});

describe('opponentNameRead()', () => {
  it('gives up after its timeout with no name: the name never holds up a match', async () => {
    const s = unjoined();
    const t0 = Date.now();
    expect(await s.opponentNameRead(60)).toBeNull();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(50);
    expect(OPPONENT_NAME_WAIT_MS).toBeLessThanOrEqual(2_000);
  });

  it('a disposed session answers at once', async () => {
    const s = unjoined();
    const waiting = s.opponentNameRead(10_000);
    const t0 = Date.now();
    await s.dispose();
    expect(await waiting).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});

/**
 * A minimal RTDB: the match holds only its meta, so a session stays in the
 * handshake; listeners never fire except .info/connected; writes resolve.
 * Counts connection holds and attached listeners.
 */
function fakeDatabase(getDelayMs = 0) {
  let holds = 0;
  let listening = 0;
  const listen = () => {
    listening += 1;
    let on = true;
    return () => {
      if (on) {
        on = false;
        listening -= 1;
      }
    };
  };
  const database = {
    ref: (_db: unknown, path = '') => ({ path }),
    query: (ref: { path: string }) => ({ path: ref.path }),
    orderByKey: () => ({}),
    startAt: () => ({}),
    serverTimestamp: () => ({ '.sv': 'timestamp' }),
    get: async (ref: { path: string }) => {
      if (getDelayMs) await sleep(getDelayMs);
      return {
        val: () => (ref.path === `matches/${MID}` ? { meta: { a: A, b: B, mode: 'casual', v: PROTOCOL_VERSION, at: Date.now() } } : null),
        forEach: () => false,
      };
    },
    onValue: (ref: { path: string }, cb: (snap: { val: () => unknown }) => void) => {
      if (ref.path === '.info/connected') cb({ val: () => true });
      return listen();
    },
    onChildAdded: () => listen(),
    onChildChanged: () => listen(),
    onChildRemoved: () => listen(),
    set: async () => {},
    update: async () => {},
    remove: async () => {},
    onDisconnect: () => ({ set: async () => {}, cancel: async () => {} }),
  };
  const retain = () => {
    holds += 1;
    let held = true;
    return () => {
      if (held) {
        held = false;
        holds -= 1;
      }
    };
  };
  return {
    client: { sdk: { database }, db: {} } as unknown as FirebaseClient,
    retain,
    holds: () => holds,
    listening: () => listening,
  };
}

const joinable = (f: ReturnType<typeof fakeDatabase>) => new OnlineMatchSession({
  client: f.client,
  mid: MID,
  uid: A,
  limits: TEST_LIMITS,
  serverNow: () => Date.now(),
  store: memoryStore(),
  retain: f.retain,
  digestProvider: null,
  presence: null,
  logger: { warn: () => {}, info: () => {} },
});

/** The promise's value, or 'pending' if it has not settled within `ms`. */
const within = <T>(p: Promise<T>, ms: number): Promise<T | 'pending'> =>
  Promise.race([p, sleep(ms).then(() => 'pending' as const)]);

describe('dispose() ends the session for whoever waits on it', () => {
  it('during the handshake: whenReady() resolves null, onChange fires once more, the hold and listeners are released', async () => {
    const f = fakeDatabase();
    const s = joinable(f);
    await s.start();
    expect(s.phase).toBe('handshake');
    expect(f.holds()).toBe(1);
    let changes = 0;
    s.onChange(() => void (changes += 1));
    const ready = OnlineMatchController.whenReady(s);
    await sleep(20);
    const before = changes;
    await s.dispose();
    expect(await within(ready, 500)).toBeNull();
    expect(changes).toBe(before + 1);
    // A player who left: no error, no outcome to show.
    expect(s.phase).toBe('ended');
    expect(s.error).toBeNull();
    expect(s.outcome).toEqual({ kind: 'open' });
    expect(f.holds()).toBe(0);
    expect(f.listening()).toBe(0);
    await s.dispose();
    expect(changes).toBe(before + 1);
  });

  it('during the join read: whenReady(), called before start() settled, resolves null', async () => {
    const f = fakeDatabase(50);
    const s = joinable(f);
    const ready = OnlineMatchController.whenReady(s);
    const started = s.start();
    await sleep(10);
    expect(s.phase).toBe('joining');
    await s.dispose();
    await started;
    expect(await within(ready, 500)).toBeNull();
    expect(f.holds()).toBe(0);
  });

  it('before whenReady() is called: null at once', async () => {
    const f = fakeDatabase();
    const s = joinable(f);
    await s.start();
    await s.dispose();
    expect(await within(OnlineMatchController.whenReady(s), 100)).toBeNull();
  });
});
