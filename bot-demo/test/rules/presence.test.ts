// presence/{uid}: lobby presence (CONTRACT.md §4.1), including the fb client's
// exact write sequence (src/net/presence.ts on p0/fb) and its onDisconnect.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DB_EMU,
  SKEW,
  TS,
  assertFails,
  assertSucceeds,
  openSuite,
  presenceValue,
  uid,
  waitFor,
  type Suite,
} from './helpers';

describe.skipIf(!DB_EMU)('presence/{uid} (lobby presence)', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('presence');
  });
  afterAll(() => s?.close());

  const row = (u: string) => `presence/${u}`;

  describe('write', () => {
    it('allowed: the owner sets a whole row, with and without each status', async () => {
      const u = uid('p');
      const db = s.as(u);
      await assertSucceeds(db.ref(row(u)).set(presenceValue(true)));
      for (const st of ['lobby', 'queue', 'match', 'willow']) {
        await assertSucceeds(db.ref(row(u)).set({ ...presenceValue(true), st }));
      }
      await assertSucceeds(db.ref(row(u)).set(presenceValue(false, 'Guest-9')));
      await assertSucceeds(db.ref(row(u)).set(presenceValue(true, 'Guest-123456')));
      const v = await s.get(row(u));
      expect(v).toMatchObject({ on: true, n: 'Guest-123456' });
      expect(typeof v.at).toBe('number');
    });

    it('allowed: partial updates of status and on, stamped with server time', async () => {
      const u = uid('p');
      const db = s.as(u);
      await assertSucceeds(db.ref(row(u)).set({ ...presenceValue(true), st: 'lobby' }));
      await assertSucceeds(db.ref(row(u)).update({ st: 'queue', at: TS }));
      await assertSucceeds(db.ref(row(u)).update({ on: false, at: TS }));
      expect(await s.get(row(u))).toMatchObject({ on: false, st: 'queue', n: 'Guest-1234' });
    });

    it('allowed (a known limit): a partial update without `at` keeps the old `at`', async () => {
      // No rule here may compare two fields of the row (the onDisconnect finding,
      // tools/rules/README.md), so `at` is checked only when it is written.
      // Nothing that guards a write reads lobby presence `at`.
      const u = uid('p');
      const old = Date.now() - SKEW;
      await s.put(row(u), { ...presenceValue(true), st: 'lobby', at: old });
      await assertSucceeds(s.as(u).ref(row(u)).update({ st: 'queue' }));
      expect(await s.get(row(u))).toMatchObject({ st: 'queue', at: old });
    });

    it('denied: another user, and an unauthenticated client', async () => {
      const u = uid('p');
      await assertFails(s.as(uid('x')).ref(row(u)).set(presenceValue(true)));
      await assertFails(s.anon().ref(row(u)).set(presenceValue(true)));
      expect(await s.get(row(u))).toBeNull();
    });

    it('denied: a client-clock `at` (±1000 ms), or a non-number', async () => {
      const u = uid('p');
      const db = s.as(u);
      await assertFails(db.ref(row(u)).set(presenceValue(true, 'Guest-1', Date.now() - SKEW)));
      await assertFails(db.ref(row(u)).set(presenceValue(true, 'Guest-1', Date.now() + SKEW)));
      await assertFails(db.ref(row(u)).set(presenceValue(true, 'Guest-1', 'now')));
      await assertSucceeds(db.ref(row(u)).set(presenceValue(true)));
      await assertFails(db.ref(row(u)).update({ at: Date.now() - SKEW }));
    });

    it('denied: missing fields, wrong types, bad names and statuses, unknown fields', async () => {
      const u = uid('p');
      const db = s.as(u);
      const ok = presenceValue(true);
      await assertFails(db.ref(row(u)).set({ on: true, at: TS })); // online without a name
      await assertFails(db.ref(row(u)).set({ at: TS, n: 'Guest-1' })); // no `on`
      await assertFails(db.ref(row(u)).set({ on: true, n: 'Guest-1' })); // no `at`
      await assertFails(db.ref(row(u)).set({ ...ok, on: 'yes' }));
      for (const n of ['Bob', 'Guest-', 'Guest-1234567', 'guest-12', 'Guest-12a', ' Guest-1', 'Guest-1 ', 12]) {
        await assertFails(db.ref(row(u)).set({ ...ok, n }));
      }
      for (const st of ['afk', '', 'LOBBY', 'lobby ', 3]) {
        await assertFails(db.ref(row(u)).set({ ...ok, st }));
      }
      await assertFails(db.ref(row(u)).set({ ...ok, x: 1 }));
      await assertFails(db.ref(row(u)).set({ ...ok, uid: u }));
      expect(await s.get(row(u))).toBeNull();
    });

    it('denied: deleting the row or a field the row needs', async () => {
      const u = uid('p');
      const db = s.as(u);
      await assertSucceeds(db.ref(row(u)).set({ ...presenceValue(true), st: 'lobby' }));
      await assertFails(db.ref(row(u)).remove());
      await assertFails(db.ref(row(u)).set(null));
      await assertFails(db.ref(`${row(u)}/n`).remove()); // an online row keeps its name
      await assertFails(db.ref(`${row(u)}/on`).remove());
      await assertFails(s.as(uid('x')).ref(row(u)).remove());
      expect(await s.get(row(u))).toMatchObject({ on: true, st: 'lobby' });
    });

    it('offline fragments (no n, no st, never on) are the only rows without a name', async () => {
      const u = uid('p');
      const db = s.as(u);
      await assertSucceeds(db.ref(row(u)).set({ on: false, at: TS }));
      await assertFails(db.ref(row(u)).set({ on: true, at: TS }));
      await assertFails(db.ref(row(u)).set({ on: false, at: TS, st: 'lobby' }));
      await assertFails(db.ref(`${row(u)}/on`).set(true)); // a fragment can't go online without a name
      await assertSucceeds(db.ref(row(u)).set(presenceValue(true)));
    });
  });

  describe('onDisconnect', () => {
    it("allowed: the fb client's sequence: arm update({on:false, at}) on a missing row, set the row, fire on disconnect", async () => {
      const u = uid('p');
      const db = s.as(u);
      // src/net/presence.ts announce(): arm first, then write the online row.
      await assertSucceeds(db.ref(row(u)).onDisconnect().update({ on: false, at: TS }));
      await assertSucceeds(db.ref(row(u)).set({ on: true, at: TS, n: 'Guest-4321', st: 'lobby' }));
      // setStatus(): re-arm and rewrite the whole row.
      await assertSucceeds(db.ref(row(u)).onDisconnect().update({ on: false, at: TS }));
      await assertSucceeds(db.ref(row(u)).set({ on: true, at: TS, n: 'Guest-4321', st: 'queue' }));
      const before = Date.now();
      db.goOffline();
      const fired = await waitFor(async () => {
        const v = await s.get(row(u));
        return v?.on === false ? v : undefined;
      });
      // The merge kept n and st, and `at` is the server time of the disconnect.
      expect(fired).toMatchObject({ on: false, n: 'Guest-4321', st: 'queue' });
      expect(fired.at).toBeGreaterThanOrEqual(before - 50);
    }, 20_000);

    it('allowed: a disconnect between arming and the first set leaves an offline fragment', async () => {
      const u = uid('p');
      const db = s.as(u);
      await assertSucceeds(db.ref(row(u)).onDisconnect().update({ on: false, at: TS }));
      db.goOffline();
      const fired = await waitFor(async () => {
        const v = await s.get(row(u));
        return v?.on === false ? v : undefined;
      });
      expect(Object.keys(fired).sort()).toEqual(['at', 'on']);
      // The next connect re-arms over the fragment and writes the row.
      const again = s.as(u);
      await assertSucceeds(again.ref(row(u)).onDisconnect().update({ on: false, at: TS }));
      await assertSucceeds(again.ref(row(u)).set(presenceValue(true)));
    }, 20_000);

    it("allowed: self-heal and stop(): a tab writes the row back online; stop cancels and marks it offline", async () => {
      const u = uid('p');
      const tab1 = s.as(u);
      const tab2 = s.as(u);
      await assertSucceeds(tab1.ref(row(u)).onDisconnect().update({ on: false, at: TS }));
      await assertSucceeds(tab1.ref(row(u)).set({ on: true, at: TS, n: 'Guest-77', st: 'lobby' }));
      await assertSucceeds(tab2.ref(row(u)).onDisconnect().update({ on: false, at: TS }));
      await assertSucceeds(tab2.ref(row(u)).set({ on: true, at: TS, n: 'Guest-77', st: 'lobby' }));
      tab1.goOffline(); // tab1's onDisconnect marks the shared row offline
      await waitFor(async () => ((await s.get(`${row(u)}/on`)) === false ? true : undefined));
      await assertSucceeds(tab2.ref(row(u)).set({ on: true, at: TS, n: 'Guest-77', st: 'lobby' })); // heal
      await assertSucceeds(tab2.ref(row(u)).onDisconnect().cancel());
      await assertSucceeds(tab2.ref(row(u)).update({ on: false, at: TS })); // stop()
      expect(await s.get(row(u))).toMatchObject({ on: false, n: 'Guest-77' });
    }, 20_000);

    it('allowed: onDisconnect().set() of a whole offline row, armed before the first write', async () => {
      const u = uid('p');
      const db = s.as(u);
      await assertSucceeds(db.ref(row(u)).onDisconnect().set({ on: false, at: TS, n: 'Guest-5' }));
      await assertSucceeds(db.ref(row(u)).set(presenceValue(true, 'Guest-5')));
      db.goOffline();
      const fired = await waitFor(async () => {
        const v = await s.get(row(u));
        return v?.on === false ? v : undefined;
      });
      expect(fired).toMatchObject({ on: false, n: 'Guest-5' });
    }, 20_000);

    it('denied when armed: a client-clock `at`, another user’s row, a nameless online row, a delete', async () => {
      const u = uid('p');
      const db = s.as(u);
      await assertSucceeds(db.ref(row(u)).set(presenceValue(true)));
      await assertFails(db.ref(row(u)).onDisconnect().update({ on: false, at: Date.now() - SKEW }));
      await assertFails(db.ref(row(uid('x'))).onDisconnect().update({ on: false, at: TS }));
      await assertFails(db.ref(row(u)).onDisconnect().set({ on: true, at: TS }));
      await assertFails(db.ref(row(u)).onDisconnect().remove());
    });
  });

  describe('read', () => {
    it('allowed: any signed-in user reads one row (and the owner its own `on`); denied: unauthenticated', async () => {
      const u = uid('p');
      await s.put(row(u), { on: true, at: Date.now(), n: 'Guest-11', st: 'lobby' });
      await assertSucceeds(s.as(uid('x')).ref(row(u)).once('value'));
      await assertSucceeds(s.as(u).ref(`${row(u)}/on`).once('value'));
      await assertFails(s.anon().ref(row(u)).once('value'));
    });

    it("allowed: the online query orderByChild('on').equalTo(true).limitToFirst(<= 200)", async () => {
      const [u1, u2, u3] = [uid('q'), uid('q'), uid('q')];
      await s.patch({
        [row(u1)]: { on: true, at: Date.now(), n: 'Guest-1' },
        [row(u2)]: { on: false, at: Date.now(), n: 'Guest-2' },
        [row(u3)]: { on: true, at: Date.now(), n: 'Guest-3', st: 'queue' },
      });
      const db = s.as(uid('x'));
      const snap = await assertSucceeds(db.ref('presence').orderByChild('on').equalTo(true).limitToFirst(200).once('value'));
      const online = Object.keys(snap.val() ?? {});
      expect(online).toContain(u1);
      expect(online).toContain(u3);
      expect(online).not.toContain(u2);
      await assertSucceeds(db.ref('presence').orderByChild('on').equalTo(true).limitToFirst(1).once('value'));
    });

    it('denied: the whole node, a bigger limit, no limit, another order or value, limitToLast, unauthenticated', async () => {
      const db = s.as(uid('x'));
      await assertFails(db.ref('presence').once('value'));
      await assertFails(db.ref('presence').orderByChild('on').equalTo(true).limitToFirst(201).once('value'));
      await assertFails(db.ref('presence').orderByChild('on').equalTo(true).once('value'));
      await assertFails(db.ref('presence').orderByChild('at').equalTo(true).limitToFirst(10).once('value'));
      await assertFails(db.ref('presence').orderByChild('on').equalTo(false).limitToFirst(10).once('value'));
      await assertFails(db.ref('presence').orderByChild('on').equalTo(true).limitToLast(10).once('value'));
      await assertFails(db.ref('presence').orderByKey().limitToFirst(10).once('value'));
      await assertFails(s.anon().ref('presence').orderByChild('on').equalTo(true).limitToFirst(10).once('value'));
    });
  });
});
