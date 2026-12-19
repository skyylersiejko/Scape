// mm/q/{uid}: the casual quick-match queue (CONTRACT.md §4.2): join, leave,
// stale and too-old deletes, the claim slot on its own, onDisconnect cleanup and reads,
// and the gap between two joins kept by the stamp rate/{uid}/q (review quota Q1).
// Pairing (the claim slot inside the pairing update) is in pairing.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUE_JOIN_GAP_MS } from '../../tools/rules/lib/lobby.mjs';
import {
  DB_EMU,
  L,
  SKEW,
  TS,
  V,
  assertFails,
  assertSucceeds,
  newMid,
  openSuite,
  uid,
  waitFor,
  waitPast,
  type Db,
  type Suite,
} from './helpers';

describe.skipIf(!DB_EMU)('mm/q/{uid} (casual queue)', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('queue');
  });
  afterAll(() => s?.close());

  const q = (u: string) => `mm/q/${u}`;
  const stamp = (u: string) => `rate/${u}/q`;
  const entry = () => ({ at: TS, v: V });
  const online = (u: string, on = true) => s.put(`presence/${u}`, { on, at: Date.now(), n: 'Guest-1' });
  /** The client's join (matchmaking.ts casualJoinUpdate): the entry and its stamp in one update. */
  const join = (db: Db, u: string, value: unknown = entry()) => db.ref().update({ [q(u)]: value, [stamp(u)]: { at: TS } });
  /** A new `at` for the own entry, stamped too. */
  const restamp = (db: Db, u: string, more: Record<string, unknown> = {}) =>
    db.ref().update({ [`${q(u)}/at`]: TS, ...more, [stamp(u)]: { at: TS } });
  /** The gap has passed, as far as the rules can tell: the stamp goes back by more than QUEUE_JOIN_GAP_MS. */
  const aged = (u: string) => s.put(`${stamp(u)}/at`, Date.now() - QUEUE_JOIN_GAP_MS - 500);

  describe('join', () => {
    it('allowed: the owner joins, re-joins (replaces) and re-stamps an unclaimed entry', async () => {
      const u = uid('q');
      const db = s.as(u);
      await assertSucceeds(join(db, u));
      await aged(u);
      await assertSucceeds(join(db, u));
      await aged(u);
      await assertSucceeds(restamp(db, u));
      const v = await s.get(q(u));
      expect(v.v).toBe(V);
      expect(typeof v.at).toBe('number');
      expect(await s.get(stamp(u))).toEqual({ at: v.at });
    });

    it('denied: another user, an unauthenticated client', async () => {
      const [u, x] = [uid('q'), uid('q')];
      await assertFails(s.as(x).ref().update({ [q(u)]: entry(), [stamp(x)]: { at: TS } }));
      await assertFails(join(s.as(x), u));
      await assertFails(s.anon().ref(q(u)).set(entry()));
      expect(await s.get(q(u))).toBeNull();
    });

    it('denied: a wrong version, a client-clock `at` (±1000 ms), missing or unknown fields', async () => {
      const u = uid('q');
      const db = s.as(u);
      for (const v of [0, V + 1, String(V), null]) await assertFails(join(db, u, { at: TS, v }));
      await assertFails(join(db, u, { at: Date.now() - SKEW, v: V }));
      await assertFails(join(db, u, { at: Date.now() + SKEW, v: V }));
      await assertFails(join(db, u, { v: V }));
      await assertFails(join(db, u, { at: TS }));
      await assertFails(join(db, u, { ...entry(), r: 1200 }));
      await assertFails(join(db, u, { ...entry(), hb: TS }));
      expect(await s.get(q(u))).toBeNull();
      expect(await s.get(stamp(u))).toBeNull(); // all or nothing
    });

    it('denied: a write that does not re-stamp `at` (the owner must write at: serverTimestamp())', async () => {
      const u = uid('q');
      const db = s.as(u);
      // Seeded at an older server time: right after a set() the old `at` can still equal `now`.
      await s.put(q(u), { at: Date.now() - SKEW, v: V });
      await assertFails(db.ref().update({ [`${q(u)}/v`]: V, [stamp(u)]: { at: TS } }));
      await assertSucceeds(restamp(db, u, { [`${q(u)}/v`]: V }));
    });

    it('denied: a claim in the new value, or re-joining over a claimed entry', async () => {
      const u = uid('q');
      const db = s.as(u);
      await assertFails(join(db, u, { ...entry(), claim: { by: u, m: newMid() } }));
      await s.put(q(u), { at: Date.now(), v: V, claim: { by: uid('x'), m: newMid() } });
      await assertFails(join(db, u));
      await assertFails(restamp(db, u));
    });

    it('denied: joining while in a match (active/{uid} exists); allowed again once it is cleared', async () => {
      const u = uid('q');
      const db = s.as(u);
      await s.put(`active/${u}`, newMid());
      await assertFails(join(db, u));
      await s.put(`active/${u}`, null);
      await assertSucceeds(join(db, u));
    });
  });

  describe('the gap between two joins (review quota Q1)', () => {
    it('denied: a join without its stamp, or with a stamp that is not this update\'s', async () => {
      const u = uid('q');
      const db = s.as(u);
      await assertFails(db.ref(q(u)).set(entry()));
      await assertFails(db.ref(q(u)).update({ at: TS, v: V }));
      await assertFails(db.ref().update({ [q(u)]: entry(), [stamp(u)]: { at: Date.now() - QUEUE_JOIN_GAP_MS - SKEW } }));
      await assertFails(db.ref().update({ [q(u)]: entry(), [stamp(uid('x'))]: { at: TS } }));
      await assertSucceeds(db.ref(stamp(u)).set({ at: TS })); // a stamp of its own, and then the entry alone
      await assertFails(db.ref(q(u)).set(entry()));
      expect(await s.get(q(u))).toBeNull();
    });

    it(`denied: a join sooner than ${QUEUE_JOIN_GAP_MS} ms after the last, also after a leave; allowed once that has passed`, async () => {
      const u = uid('q');
      const db = s.as(u);
      await assertSucceeds(join(db, u)); // the first join needs no gap
      const first = (await s.get(stamp(u))).at as number;
      await assertFails(join(db, u));
      await assertFails(restamp(db, u));
      await assertSucceeds(db.ref(q(u)).remove()); // a leave is never held up
      await assertFails(join(db, u));
      expect(await s.get(q(u))).toBeNull();
      await waitPast(first, QUEUE_JOIN_GAP_MS); // really waits: the server's clock decides
      await assertSucceeds(join(db, u));
      await assertFails(join(db, u)); // and the gap starts again
    }, 20_000);

    it('the stamp: only its owner writes it, at server time, never deletes it, and nobody else reads it', async () => {
      const [u, x] = [uid('q'), uid('q')];
      const db = s.as(u).ref(stamp(u));
      await assertFails(db.set({ at: Date.now() - QUEUE_JOIN_GAP_MS - SKEW }));
      await assertFails(db.set({ at: TS, x: 1 }));
      await assertFails(db.set(TS));
      await assertFails(s.as(x).ref(stamp(u)).set({ at: TS }));
      await assertFails(s.anon().ref(stamp(u)).set({ at: TS }));
      await assertSucceeds(db.set({ at: TS })); // alone it only spends its owner's own gap
      await assertFails(db.set({ at: TS }));
      await assertFails(db.remove());
      await assertFails(db.child('at').remove());
      await aged(u);
      await assertFails(db.remove());
      await assertSucceeds(db.set({ at: TS }));
      await assertSucceeds(db.once('value'));
      await assertFails(s.as(x).ref(stamp(u)).once('value'));
    });
  });

  describe('leave', () => {
    it('allowed: the owner removes its entry, claimed or not', async () => {
      const u = uid('q');
      const db = s.as(u);
      await assertSucceeds(join(db, u));
      await assertSucceeds(db.ref(q(u)).remove());
      await s.put(q(u), { at: Date.now(), v: V, claim: { by: uid('x'), m: newMid() } });
      await assertSucceeds(db.ref(q(u)).remove());
      expect(await s.get(q(u))).toBeNull();
    });

    it('allowed: onDisconnect().remove() is accepted when armed and removes the entry on disconnect', async () => {
      const u = uid('q');
      const db = s.as(u);
      await assertSucceeds(join(db, u));
      await assertSucceeds(db.ref(q(u)).onDisconnect().remove());
      db.goOffline();
      await waitFor(async () => ((await s.get(q(u))) === null ? true : undefined));
    }, 20_000);

    it('denied: another user or an unauthenticated client removing a fresh entry whose owner is online', async () => {
      const u = uid('q');
      await online(u);
      await assertSucceeds(join(s.as(u), u));
      await assertFails(s.as(uid('x')).ref(q(u)).remove());
      await assertFails(s.anon().ref(q(u)).remove());
      await assertFails(s.as(uid('x')).ref(`${q(u)}/at`).remove());
      expect(await s.get(q(u))).not.toBeNull();
    });
  });

  describe('stale delete', () => {
    it('allowed: anyone signed in, once the owner is offline (or has no presence) and the entry is queueStaleMs old', async () => {
      const [u1, u2] = [uid('q'), uid('q')];
      await online(u1, false);
      await s.put(q(u1), { at: Date.now() - (L.queueStaleMs + SKEW), v: V });
      await s.put(q(u2), { at: Date.now() - (L.queueStaleMs + SKEW), v: V }); // no presence row at all
      const other = s.as(uid('x'));
      await assertSucceeds(other.ref(q(u1)).remove());
      await assertSucceeds(other.ref(q(u2)).remove());
    });

    it('allowed: a claimed stale entry too (its match exists; the claim is spent)', async () => {
      const u = uid('q');
      await online(u, false);
      await s.put(q(u), { at: Date.now() - (L.queueStaleMs + SKEW), v: V, claim: { by: uid('x'), m: newMid() } });
      await assertSucceeds(s.as(uid('x')).ref(q(u)).remove());
    });

    it('denied: the owner is online, the entry is too young, or the client is unauthenticated', async () => {
      const [u1, u2, u3] = [uid('q'), uid('q'), uid('q')];
      await online(u1, true);
      // Older than queueStaleMs, younger than queueMaxAgeMs (the too-old branch below).
      await s.put(q(u1), { at: Date.now() - (L.queueStaleMs + 2 * SKEW), v: V });
      await online(u2, false);
      await s.put(q(u2), { at: Date.now() - (L.queueStaleMs - SKEW), v: V });
      await online(u3, false);
      await s.put(q(u3), { at: Date.now() - (L.queueStaleMs + SKEW), v: V });
      const other = s.as(uid('x'));
      await assertFails(other.ref(q(u1)).remove());
      await assertFails(other.ref(q(u2)).remove());
      await assertFails(s.anon().ref(q(u3)).remove());
      // A stale entry can only be deleted, never rewritten by someone else.
      await assertFails(other.ref(q(u3)).set({ at: TS, v: V }));
    });

    it('server time: denied right after the owner went offline, allowed queueStaleMs after the join', async () => {
      const u = uid('q');
      const owner = s.as(u);
      await assertSucceeds(join(owner, u));
      const at = (await s.get(`${q(u)}/at`)) as number;
      await online(u, false);
      const other = s.as(uid('x'));
      await assertFails(other.ref(q(u)).remove());
      await waitPast(at, L.queueStaleMs);
      await assertSucceeds(other.ref(q(u)).remove());
    }, 20_000);
  });

  describe('too-old delete (queueMaxAgeMs)', () => {
    // Presence rows are their owners' own writes and need no connection, so an entry whose owner
    // only claims to be online must still expire (lobby review C7, 3 Dec 2026).
    it('allowed: anyone signed in, once the entry is queueMaxAgeMs old, whatever its owner\'s presence says', async () => {
      const [u1, u2, u3] = [uid('q'), uid('q'), uid('q')];
      await online(u1, true);
      await s.put(q(u1), { at: Date.now() - (L.queueMaxAgeMs + SKEW), v: V });
      await online(u2, false);
      await s.put(q(u2), { at: Date.now() - (L.queueMaxAgeMs + SKEW), v: V });
      await online(u3, true);
      await s.put(q(u3), { at: Date.now() - (L.queueMaxAgeMs + SKEW), v: V, claim: { by: uid('x'), m: newMid() } });
      const other = s.as(uid('x'));
      await assertSucceeds(other.ref(q(u1)).remove());
      await assertSucceeds(other.ref(q(u2)).remove());
      await assertSucceeds(other.ref(q(u3)).remove());
      for (const u of [u1, u2, u3]) expect(await s.get(q(u))).toBeNull();
    });

    it('denied: younger than queueMaxAgeMs with the owner online, unauthenticated, or anything but a delete', async () => {
      const [u1, u2] = [uid('q'), uid('q')];
      await online(u1, true);
      await s.put(q(u1), { at: Date.now() - (L.queueMaxAgeMs - SKEW), v: V });
      await online(u2, true);
      await s.put(q(u2), { at: Date.now() - (L.queueMaxAgeMs + SKEW), v: V });
      const other = s.as(uid('x'));
      await assertFails(other.ref(q(u1)).remove());
      await assertFails(s.anon().ref(q(u2)).remove());
      await assertFails(other.ref(q(u2)).set({ at: TS, v: V }));
      await assertFails(other.ref(`${q(u2)}/at`).remove());
      expect(await s.get(q(u1))).not.toBeNull();
      expect(await s.get(q(u2))).not.toBeNull();
    });

    it('the owner may still re-stamp its own entry (a new `at`, so a new place in the queue)', async () => {
      const u = uid('q');
      await online(u, true);
      await s.put(q(u), { at: Date.now() - (L.queueMaxAgeMs + SKEW), v: V });
      await assertSucceeds(restamp(s.as(u), u));
      expect((await s.get(`${q(u)}/at`)) as number).toBeGreaterThan(Date.now() - L.queueMaxAgeMs);
    });
  });

  describe('claim slot (outside a pairing update)', () => {
    it('denied: a claim without its match, by anyone, on any entry', async () => {
      const [u, x] = [uid('q'), uid('q')];
      await assertSucceeds(join(s.as(u), u));
      const m = newMid();
      await assertFails(s.as(x).ref(`${q(u)}/claim`).set({ by: x, m }));
      await assertFails(s.as(u).ref(`${q(u)}/claim`).set({ by: u, m }));
      await assertFails(s.as(x).ref(`${q(u)}/claim`).set({ by: u, m }));
      await assertFails(s.anon().ref(`${q(u)}/claim`).set({ by: x, m }));
    });

    it('denied: editing or removing an existing claim (only the whole entry can go)', async () => {
      const [u, x] = [uid('q'), uid('q')];
      const m = newMid();
      await s.put(q(u), { at: Date.now(), v: V, claim: { by: x, m } });
      await assertFails(s.as(u).ref(`${q(u)}/claim`).remove());
      await assertFails(s.as(x).ref(`${q(u)}/claim`).remove());
      await assertFails(s.as(x).ref(`${q(u)}/claim/m`).set(newMid()));
      await assertFails(s.as(u).ref(`${q(u)}/claim`).set({ by: u, m: newMid() }));
      expect(await s.get(`${q(u)}/claim`)).toEqual({ by: x, m });
    });

    it('denied: a claim naming a match that already exists, even by its creator for one of its players', async () => {
      const [u, x] = [uid('q'), uid('q')];
      const m = newMid();
      await s.put(`matches/${m}/meta`, { a: x, b: u, mode: 'casual', v: V, at: Date.now() });
      await assertSucceeds(join(s.as(u), u));
      await assertSucceeds(join(s.as(x), x));
      await assertFails(s.as(x).ref(`${q(u)}/claim`).set({ by: x, m }));
      await assertFails(s.as(x).ref(`${q(x)}/claim`).set({ by: x, m }));
      expect(await s.get(`${q(u)}/claim`)).toBeNull();
      expect(await s.get(`${q(x)}/claim`)).toBeNull();
    });
  });

  describe('read', () => {
    it('allowed: the owner reads its entry; denied: another user, unauthenticated', async () => {
      const u = uid('q');
      await assertSucceeds(join(s.as(u), u));
      await assertSucceeds(s.as(u).ref(q(u)).once('value'));
      await assertFails(s.as(uid('x')).ref(q(u)).once('value'));
      await assertFails(s.anon().ref(q(u)).once('value'));
    });

    it("allowed: the matching query orderByChild('at').limitToFirst(<= 100)", async () => {
      const u = uid('q');
      await assertSucceeds(join(s.as(u), u));
      const db = s.as(uid('x'));
      const snap = await assertSucceeds(db.ref('mm/q').orderByChild('at').limitToFirst(100).once('value'));
      expect(Object.keys(snap.val() ?? {})).toContain(u);
      await assertSucceeds(db.ref('mm/q').orderByChild('at').startAt(0).limitToFirst(5).once('value'));
    });

    it("allowed: the read from a player's own position, orderByChild('at').startAt(at, uid).limitToFirst(<= 100)", async () => {
      const [u, w] = [uid('q'), uid('q')];
      await assertSucceeds(join(s.as(u), u));
      await assertSucceeds(join(s.as(w), w));
      const at = (await s.get(`${q(u)}/at`)) as number;
      const snap = await assertSucceeds(s.as(u).ref('mm/q').orderByChild('at').startAt(at, u).limitToFirst(100).once('value'));
      expect(Object.keys(snap.val() ?? {})).toContain(u);
      await assertFails(s.as(u).ref('mm/q').orderByChild('at').startAt(at, u).limitToFirst(101).once('value'));
      await assertFails(s.as(u).ref('mm/q').orderByChild('at').startAt(at, u).once('value'));
    });

    it('denied: the whole queue, a bigger limit, no limit, another order, limitToLast, unauthenticated, mm itself', async () => {
      const db = s.as(uid('x'));
      await assertFails(db.ref('mm/q').once('value'));
      await assertFails(db.ref('mm/q').orderByChild('at').limitToFirst(101).once('value'));
      await assertFails(db.ref('mm/q').orderByChild('at').once('value'));
      await assertFails(db.ref('mm/q').orderByChild('v').limitToFirst(10).once('value'));
      await assertFails(db.ref('mm/q').orderByKey().limitToFirst(10).once('value'));
      await assertFails(db.ref('mm/q').orderByChild('at').limitToLast(10).once('value'));
      await assertFails(s.anon().ref('mm/q').orderByChild('at').limitToFirst(10).once('value'));
      await assertFails(db.ref('mm').once('value'));
    });
  });
});
