// OnlineMatchSession without a database: what it does before (or without) a
// join, and how dispose() ends it, over a minimal fake RTDB. Everything else
// runs on the emulator (session.emulator.test.ts).
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import type { FirebaseClient } from '../../../src/net/firebase';
import { PROTOCOL_VERSION, TEST_LIMITS, type MatchResult, type PresenceStatus } from '../../../src/net/contract';
import { memoryStore } from '../../../src/net/store';
import { OPPONENT_NAME_WAIT_MS, OnlineMatchSession, type OnlineMatchSessionOptions } from '../../../src/match/online/session';
import { OnlineMatchController } from '../../../src/match/online/OnlineMatchController';
import { A, B, MID, NO_CLAIMS } from './fixtures';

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
function fakeDatabase(getDelayMs = 0, rule: (path: string, value: Record<string, unknown>) => boolean = () => true, result?: MatchResult) {
  const written: Array<[path: string, value: Record<string, unknown>]> = [];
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
        val: () => (ref.path === `matches/${MID}` ? { meta: { a: A, b: B, mode: 'casual', v: PROTOCOL_VERSION, at: Date.now() }, result } : null),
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
    set: async (ref: { path: string }, value: Record<string, unknown>) => {
      written.push([ref.path, value]);
      if (!rule(ref.path, value)) throw new Error('PERMISSION_DENIED: Permission denied');
    },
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
    /** Every set(), also the refused ones. */
    commits: () => written.filter(([path]) => path === `matches/${MID}/setup/c/${A}`).map(([, value]) => value),
    holds: () => holds,
    listening: () => listening,
  };
}

const joinable = (f: ReturnType<typeof fakeDatabase>, options: Pick<OnlineMatchSessionOptions, 'skin' | 'presence'> = {}) => new OnlineMatchSession({
  presence: null,
  ...options,
  client: f.client,
  mid: MID,
  uid: A,
  limits: TEST_LIMITS,
  serverNow: () => Date.now(),
  store: memoryStore(),
  retain: f.retain,
  digestProvider: null,
  logger: { warn: () => {}, info: () => {} },
});

/** The promise's value, or 'pending' if it has not settled within `ms`. */
const within = <T>(p: Promise<T>, ms: number): Promise<T | 'pending'> =>
  Promise.race([p, sleep(ms).then(() => 'pending' as const)]);

describe('the card back', () => {
  const ROW = { h: expect.stringMatching(/^[0-9a-f]{64}$/), at: { '.sv': 'timestamp' } };

  it('goes into the commit; without one there is none', async () => {
    for (const [skin, looks] of [['13469', { k: '13469' }], [null, {}], [undefined, {}]] as const) {
      const f = fakeDatabase();
      const s = joinable(f, { skin });
      await s.start();
      await sleep(20);
      expect(f.commits()).toEqual([{ ...ROW, ...looks }]);
      await s.dispose();
    }
  });

  it('that the database refuses does not cost the match: the same commit goes again without it', async () => {
    const f = fakeDatabase(0, (_path, value) => !('k' in value));
    const s = joinable(f, { skin: '13463' });
    await s.start();
    await sleep(20);
    const [first, second, ...more] = f.commits();
    expect([first, second, more]).toEqual([{ ...ROW, k: '13463' }, ROW, []]);
    expect(second.h).toBe(first.h);
    await s.dispose();
  });

  it('of a player is the one in their commit; anything else there is the game\'s own', () => {
    const s = unjoined();
    const setup = s.setup() as { c?: Record<string, object> };
    expect(s.skinOf(B)).toBeNull();
    setup.c = { [A]: { h: 'x', at: 1, k: '13469' }, [B]: { h: 'x', at: 1, k: '<img src=x>' } };
    expect([s.skinOf(A), s.skinOf(B), s.skinOf('')]).toEqual(['13469', null, null]);
  });
});

describe("the player's status in the lobby's list", () => {
  function status() {
    let now: PresenceStatus = 'queue';
    const asked: PresenceStatus[] = [];
    const setStatus = async (next: PresenceStatus) => {
      asked.push(next);
      now = next;
    };
    return { asked, presence: { getStatus: () => now, setStatus } };
  }

  it('says "in a match" while it is played, and "in the lobby" after it', async () => {
    const { asked, presence } = status();
    const s = joinable(fakeDatabase(), { presence });
    await s.start();
    expect(asked).toEqual(['match']);
    await s.dispose();
    expect(asked).toEqual(['match', 'lobby']);
  });

  it('never says "in a match" for one that is over when it is opened', async () => {
    const { asked, presence } = status();
    await presence.setStatus('lobby');
    const s = joinable(fakeDatabase(0, () => true, { void: { why: 'noshow', by: B, at: 1 } }), { presence });
    await s.start();
    expect(s.phase).toBe('ended');
    await s.dispose();
    expect(asked).toEqual(['lobby']);
  });
});

describe('dispose() ends the session for whoever waits on it', () => {
  it('during the handshake: whenReady() resolves null, onChange fires once more, the hold and listeners are released', async () => {
    const f = fakeDatabase();
    const s = joinable(f);
    await s.start();
    expect(s.phase).toBe('handshake');
    expect(f.holds()).toBe(1);
    let changes = 0;
    s.onChange(() => void (changes += 1));
    const ready = OnlineMatchController.whenReady(s, NO_CLAIMS);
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
    const ready = OnlineMatchController.whenReady(s, NO_CLAIMS);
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
    expect(await within(OnlineMatchController.whenReady(s, NO_CLAIMS), 100)).toBeNull();
  });
});
