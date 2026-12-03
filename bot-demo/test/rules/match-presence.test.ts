// matches/{mid}/presence/{uid}: match presence (CONTRACT.md §4.6, §6.9).
// Every write is stamped with server time, because the abandon clock and
// FINAL read `at`; the client arms onDisconnect().set(), not update().
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { matchPresencePath } from '../../src/net/contract';
import {
  DB_EMU,
  SKEW,
  TS,
  assertFails,
  assertSucceeds,
  cast,
  newMid,
  openSuite,
  seedMatch,
  waitFor,
  type Suite,
} from './helpers';

describe.skipIf(!DB_EMU)('matches/{mid}/presence/{uid} (match presence)', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('mpresence');
  });
  afterAll(() => s?.close());

  async function match() {
    const { a, b, c } = cast();
    const m = newMid();
    await seedMatch(s, m, { a, b, stage: 'started' });
    return { a, b, c, m };
  }

  it('allowed: each participant writes its own row: on, off, and a stamped partial update', async () => {
    const { a, b, m } = await match();
    await assertSucceeds(s.as(a).ref(matchPresencePath(m, a)).set({ on: true, at: TS }));
    await assertSucceeds(s.as(b).ref(matchPresencePath(m, b)).set({ on: true, at: TS }));
    await assertSucceeds(s.as(a).ref(matchPresencePath(m, a)).set({ on: false, at: TS }));
    await assertSucceeds(s.as(a).ref(matchPresencePath(m, a)).update({ on: true, at: TS }));
    expect(await s.get(matchPresencePath(m, a))).toMatchObject({ on: true });
  });

  it("denied: the other participant's row, an outsider, unauthenticated, a match that does not exist", async () => {
    const { a, b, c, m } = await match();
    await assertFails(s.as(a).ref(matchPresencePath(m, b)).set({ on: false, at: TS }));
    await assertFails(s.as(c).ref(matchPresencePath(m, c)).set({ on: true, at: TS }));
    await assertFails(s.anon().ref(matchPresencePath(m, a)).set({ on: true, at: TS }));
    await assertFails(s.as(a).ref(matchPresencePath(newMid(), a)).set({ on: true, at: TS }));
  });

  it('denied: a client-clock at (±1000 ms), missing or wrongly typed fields, extra fields', async () => {
    const { a, m } = await match();
    const db = s.as(a);
    const p = matchPresencePath(m, a);
    await assertFails(db.ref(p).set({ on: true, at: Date.now() - SKEW }));
    await assertFails(db.ref(p).set({ on: true, at: Date.now() + SKEW }));
    await assertFails(db.ref(p).set({ on: true }));
    await assertFails(db.ref(p).set({ at: TS }));
    await assertFails(db.ref(p).set({ on: 'true', at: TS }));
    await assertFails(db.ref(p).set({ on: true, at: TS, n: 'Guest-1' }));
    await assertFails(db.ref(p).set(true));
  });

  it('denied: a write that does not re-stamp at, and deletes', async () => {
    const { a, m } = await match();
    const db = s.as(a);
    const p = matchPresencePath(m, a);
    // Seeded at an older server time: right after a set() the old `at` can still equal `now`.
    await s.put(p, { on: true, at: Date.now() - SKEW });
    await assertFails(db.ref(p).update({ on: false })); // `at` would stay old: the abandon clock would lie
    await assertFails(db.ref(`${p}/on`).set(false));
    await assertFails(db.ref(p).remove());
    await assertFails(db.ref(`${p}/at`).remove());
    expect(await s.get(`${p}/on`)).toBe(true);
  });

  it('allowed: still writable after the match has a result (leaving the screen)', async () => {
    const { a, m } = await match();
    await s.put(`matches/${m}/result/void`, { why: 'stale', by: a, at: Date.now() });
    await assertSucceeds(s.as(a).ref(matchPresencePath(m, a)).set({ on: false, at: TS }));
  });

  describe('onDisconnect', () => {
    it('allowed: onDisconnect().set({on: false, at}) is accepted when armed and fires with the server time of the disconnect', async () => {
      const { a, m } = await match();
      const db = s.as(a);
      const p = matchPresencePath(m, a);
      await assertSucceeds(db.ref(p).onDisconnect().set({ on: false, at: TS }));
      await assertSucceeds(db.ref(p).set({ on: true, at: TS }));
      const before = Date.now();
      db.goOffline();
      const fired = await waitFor(async () => {
        const v = await s.get(p);
        return v?.on === false ? v : undefined;
      });
      expect(fired.at).toBeGreaterThanOrEqual(before - 50);
    }, 20_000);

    it("denied when armed: a client-clock at, the other player's row, an update() that can't stamp the row", async () => {
      const { a, b, m } = await match();
      const db = s.as(a);
      const p = matchPresencePath(m, a);
      await assertSucceeds(db.ref(p).set({ on: true, at: TS }));
      await assertFails(db.ref(p).onDisconnect().set({ on: false, at: Date.now() - SKEW }));
      await assertFails(db.ref(matchPresencePath(m, b)).onDisconnect().set({ on: false, at: TS }));
      // The emulator checks an armed update() one child at a time, so the row-level
      // `at === now` check sees the old `at` beside the new `on`: arm set(), as the contract says.
      await assertFails(db.ref(p).onDisconnect().update({ on: false, at: TS }));
      await assertFails(db.ref(p).onDisconnect().remove());
    });
  });
});
