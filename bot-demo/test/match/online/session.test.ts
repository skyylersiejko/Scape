// OnlineMatchSession without a database: what it does before (or without) a
// join. Everything that talks to the database runs on the emulator
// (session.emulator.test.ts).
import { describe, expect, it } from 'vitest';
import type { FirebaseClient } from '../../../src/net/firebase';
import { OPPONENT_NAME_WAIT_MS, OnlineMatchSession } from '../../../src/match/online/session';
import { memoryStore } from '../../../src/match/online/storage';
import { A, MID } from './fixtures';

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
