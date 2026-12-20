// mm/r/{uid}: the ranked queue (CONTRACT.md §4.12). Who may wait in it, with what,
// and who may take an entry out; and before it, a player's first ratings row. The
// claim slot belongs to the pairing (ranked-pair.test.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RANKED_QUEUE_QUERY_MAX, activePath, inboxPath, emailKey, initRatingUpdate, pairUpdate, presencePath, profilePath, queueEntryPath, rankedQueueEntryPath, ratingPath, rkDzPath, rkPendPath } from '../../src/net/contract';
import { DB_EMU, L, SKEW, TS, V, assertFails, assertSucceeds, newMid, openSuite, uid, upd, type Db, type Suite } from './helpers';
import { CONFIG, attempt, awayFromMidnight, byField, byOtherSignIn, changed, queue, rated, ratingOf, today, withConfig, type Rated } from './ranked-world';

const ago = (ms: number) => Date.now() - ms;

describe.skipIf(!DB_EMU)('mm/r: the ranked queue', () => {
  let s: Suite;
  beforeAll(async () => {
    await awayFromMidnight();
    s = await openSuite('ranked-queue');
    await s.seedConfig();
  }, 90_000);
  afterAll(() => s?.close());

  const entry = (p: Rated, o: Record<string, unknown> = {}) => ({ at: TS, v: V, r: p.rating.r, ...o });
  const join = (p: Rated, o: Record<string, unknown> = {}, db: Db = p.db) => attempt(db.ref(rankedQueueEntryPath(p.uid)).set(entry(p, o)));

  describe('the first ratings row', () => {
    const start = CONFIG.elo.start;
    const first = (u: string, o: Record<string, unknown> = {}) => changed(initRatingUpdate(u, start, TS), ratingPath(u), o);
    const says = (db: Db, update: Record<string, unknown>) => attempt(upd(db, update));

    it('allowed: an account with a name and its inbox, at the start of the ladder with every count at zero, and once', async () => {
      const p = await s.seedPlayer(uid('alice'));
      const path = ratingPath(p.uid);
      expect(await says(p.db, first(p.uid))).toBe('accepted');
      const row = await s.get(path);
      expect(row).toEqual({ r: start, g: 0, w: 0, l: 0, st: 0, bs: 0, best: start, dd: 0, dn: 0, at: expect.any(Number) });
      for (const write of [first(p.uid), { [path]: null }, { [`${path}/r`]: start + 1 }, { [`${path}/at`]: TS }, { [`${path}/dn`]: 0 }]) expect([write, await says(p.db, write)]).toEqual([write, 'denied']);
      expect(await s.get(path)).toEqual(row);
      const g = await s.seedPlayer(uid('gina'), { email: 'Gi.Na.R@googlemail.com' }); // Gmail ignores dots, so its inboxes are kept without them
      expect(await says(g.db, first(g.uid))).toBe('accepted');
    });

    it('denied: any other number, a match, a field too many or too few, the own clock', async () => {
      const p = await s.seedPlayer(uid('alice'));
      const numbers = ['r', 'g', 'w', 'l', 'st', 'bs', 'best', 'dd', 'dn'];
      const good = first(p.uid)[ratingPath(p.uid)];
      const wrong = [
        ...numbers.flatMap((f) => [{ [f]: good[f] + 1 }, { [f]: good[f] - 1 }, { [f]: String(good[f]) }, { [f]: undefined }]),
        { r: start + 100, best: start + 100 }, { at: ago(SKEW) }, { at: Date.now() + SKEW }, { at: undefined }, { m: newMid() }, { m: '' }, { x: 1 },
      ];
      for (const o of wrong) expect([o, await says(p.db, first(p.uid, o))]).toEqual([o, 'denied']);
      for (const omit of numbers) expect([omit, await says(p.db, byField(first(p.uid), ratingPath(p.uid), [omit]))]).toEqual([omit, 'denied']);
      await assertFails(p.db.ref(ratingPath(p.uid)).set(start));
      expect(await says(p.db, first(p.uid))).toBe('accepted');
    });

    it('denied: a guest, an address that is not verified, no inbox, no username, somebody else, a stranger, and without the start in /config', async () => {
      const [p, q] = [await s.seedPlayer(uid('alice')), await s.seedPlayer(uid('bob'))];
      const good = first(p.uid);
      for (const db of [s.asGuest(p.uid), s.asAccount(p.uid, { verified: false }), s.asAccount(p.uid, { email: q.email }), byOtherSignIn(s, p), q.db, await s.asAdmin(uid('boss')), s.anon()]) expect(await says(db, good)).toBe('denied');
      for (const path of [inboxPath(emailKey(p.email)), profilePath(p.uid)]) {
        const old = await s.get(path);
        await s.put(path, null);
        expect([path, await says(p.db, good)]).toEqual([path, 'denied']);
        await s.put(path, old);
      }
      await withConfig(s, 'elo/start', null, async () => {
        for (const r of [start, undefined, 0]) expect([r, await says(p.db, first(p.uid, { r, best: r }))]).toEqual([r, 'denied']);
      });
      expect(await says(p.db, good)).toBe('accepted');
    });
  });

  describe('join', () => {
    it('allowed: an account with a name, its inbox and a rating, with that rating; again to take a new place', async () => {
      const p = await rated(s, 'alice', { r: 1337 });
      expect(await join(p)).toBe('accepted');
      const first = await s.get(rankedQueueEntryPath(p.uid));
      expect(first).toMatchObject({ v: V, r: 1337 });
      expect(await join(p)).toBe('accepted');
      expect((await s.get(rankedQueueEntryPath(p.uid))).at).toBeGreaterThan(first.at);
      const g = await s.seedPlayer(uid('gina'), { email: 'Gi.Na.Q@googlemail.com' });
      await s.put(ratingPath(g.uid), ratingOf());
      expect(await join({ ...g, rating: ratingOf() })).toBe('accepted');
    });

    it('denied: a guest, an address that is not verified, no inbox or one of another account, somebody else, a stranger', async () => {
      const [p, q] = [await rated(s, 'alice'), await rated(s, 'bob')];
      for (const db of [s.asGuest(p.uid), s.asAccount(p.uid, { verified: false }), s.asAccount(p.uid, { email: null }), s.asAccount(p.uid, { email: q.email }), byOtherSignIn(s, p), q.db, s.anon()]) {
        expect(await join(p, {}, db)).toBe('denied');
      }
      await s.put(inboxPath(emailKey(p.email)), null);
      expect(await join(p)).toBe('denied');
      await s.put(inboxPath(emailKey(p.email)), p.uid);
      expect(await join(p)).toBe('accepted');
    });

    it('denied: without a rating, with another one, by the own clock, another version, other fields, a claim brought along, a bare value', async () => {
      const p = await rated(s, 'alice');
      const bad = [{ r: p.rating.r + 1 }, { r: String(p.rating.r) }, { r: null }, { at: ago(SKEW) }, { at: Date.now() + SKEW }, { at: null }, { v: V - 1 }, { v: V + 1 }, { v: null }, { x: 1 }, { claim: { by: p.uid, m: newMid() } }];
      for (const o of bad) expect([o, await join(p, o)]).toEqual([o, 'denied']);
      for (const v of ['x', 7, true]) await assertFails(p.db.ref(rankedQueueEntryPath(p.uid)).set(v));
      await s.put(ratingPath(p.uid), null);
      expect([await join(p), await join(p, { r: null })]).toEqual(['denied', 'denied']);
      await s.put(ratingPath(p.uid), p.rating);
      expect(await join(p)).toBe('accepted');
    });

    it('denied: in a match, with a ranked match that is not settled, over an entry that has been claimed', async () => {
      for (const lock of [activePath, rkPendPath]) {
        const p = await rated(s, 'alice');
        await s.put(lock(p.uid), newMid());
        expect(await join(p)).toBe('denied');
        await s.put(lock(p.uid), null);
        expect(await join(p)).toBe('accepted');
      }
      const p = await rated(s, 'alice');
      await s.put(rankedQueueEntryPath(p.uid), { at: ago(SKEW), v: V, r: p.rating.r, claim: { by: 'x', m: newMid() } });
      expect(await join(p)).toBe('denied');
      await assertSucceeds(p.db.ref(rankedQueueEntryPath(p.uid)).remove());
      expect(await join(p)).toBe('accepted');
    });

    it("denied: at today's limit of ranked games; yesterday's count is none", async () => {
      const max = CONFIG.limits.rankedPerDay;
      expect(await join(await rated(s, 'alice', { dd: today(), dn: max - 1 }))).toBe('accepted');
      expect(await join(await rated(s, 'alice', { dd: today(), dn: max }))).toBe('denied');
      expect(await join(await rated(s, 'alice', { dd: today() - 1, dn: max }))).toBe('accepted');
    });

    it('denied: with too many disputed games waiting for a ruling, or banned from ranked; an old ban is over', async () => {
      const p = await rated(s, 'alice');
      const max = CONFIG.limits.maxOpenDisputes;
      for (const [n, says] of [[max, 'denied'], [max + 1, 'denied'], [max - 1, 'accepted'], [0, 'accepted']] as const) {
        await s.put(rkDzPath(p.uid), { n, m: newMid() });
        expect([n, await join(p)]).toEqual([n, says]);
      }
      for (const [until, says] of [[Date.now() + 60_000, 'denied'], [ago(SKEW), 'accepted']] as const) {
        await s.put(`mod/rb/${p.uid}`, { until, why: 'x', at: 1, log: newMid() });
        expect([until, await join(p)]).toEqual([until, says]);
      }
    });

    it('denied: while ranked is closed, and when any value of /config that it needs is missing, also for somebody new', async () => {
      const p = await rated(s, 'alice', { g: 0, w: 0, l: 0 });
      const q = await rated(s, 'bob', { dd: today(), dn: 1 });
      await s.put(rkDzPath(q.uid), { n: 1, m: newMid() });
      for (const [path, value] of [['flags/ranked', false], ['flags/ranked', null], ['flags', null], ['limits/rankedPerDay', null], ['limits/maxOpenDisputes', null], ['limits', null]] as const) {
        await withConfig(s, path, value, async () => {
          expect([path, await join(p), await join(q)]).toEqual([path, 'denied', 'denied']);
        });
      }
      expect([await join(p), await join(q)]).toEqual(['accepted', 'accepted']);
    });

    it('denied: one field of the entry alone, such as an old time with the new rating', async () => {
      const p = await rated(s, 'alice');
      await s.put(rankedQueueEntryPath(p.uid), { at: ago(SKEW), v: V, r: p.rating.r });
      await s.put(`${ratingPath(p.uid)}/r`, p.rating.r + 16);
      const row = p.db.ref(rankedQueueEntryPath(p.uid));
      await assertFails(row.update({ r: p.rating.r + 16 })); // the old place
      await assertFails(row.update({ at: TS })); // the old rating
      await assertFails(row.update({ r: p.rating.r + 17, at: TS }));
      await assertSucceeds(row.update({ r: p.rating.r + 16, at: TS }));
    });
  });

  describe('leave, and entries that stay behind', () => {
    it('allowed: the owner at any time, whatever its token says by then, also by a disconnect', async () => {
      const p = await rated(s, 'alice');
      for (const db of [p.db, s.asGuest(p.uid), s.asAccount(p.uid, { verified: false })]) {
        await s.put(rankedQueueEntryPath(p.uid), { at: ago(SKEW), v: V, r: p.rating.r, claim: { by: 'x', m: newMid() } });
        await assertSucceeds(db.ref(rankedQueueEntryPath(p.uid)).remove());
      }
      await assertSucceeds(p.db.ref(rankedQueueEntryPath(p.uid)).onDisconnect().remove());
    });

    it('a stale entry: anyone signed in, once its owner is not online and it is queueStaleMs old', async () => {
      const other = s.asGuest(uid('guy'));
      const cases: Array<[online: boolean | null, age: number, says: string]> = [
        [false, L.queueStaleMs + SKEW, 'accepted'],
        [null, L.queueStaleMs + SKEW, 'accepted'],
        [true, L.queueStaleMs + SKEW, 'denied'],
        [false, Math.max(0, L.queueStaleMs - SKEW), 'denied'],
        [true, L.queueMaxAgeMs + SKEW, 'accepted'], // too old, whatever presence says
        [true, L.queueMaxAgeMs - SKEW, 'denied'],
      ];
      for (const [online, age, says] of cases) {
        const p = await rated(s, 'alice');
        await queue(s, p);
        await s.put(`${rankedQueueEntryPath(p.uid)}/at`, ago(age));
        await s.put(presencePath(p.uid), online === null ? null : { on: online, at: 1, n: p.n });
        const row = rankedQueueEntryPath(p.uid);
        expect(await attempt(s.anon().ref(row).remove())).toBe('denied');
        for (const write of [{ [row]: entry(p) }, { [`${row}/at`]: TS }, { [`${row}/r`]: p.rating.r + 1 }, { [`${row}/v`]: null }]) {
          expect([online, age, write, await attempt(upd(other, write))]).toEqual([online, age, write, 'denied']); // taken away, never rewritten
        }
        expect([online, age, await attempt(other.ref(row).remove())]).toEqual([online, age, says]);
      }
    });
  });

  it('read: anyone signed in, by the capped query; one entry its owner only', async () => {
    const [p, q] = [await rated(s, 'alice'), await rated(s, 'bob')];
    await queue(s, p, q);
    const list = (n: number, db = s.asGuest(uid('guy'))) => attempt(db.ref('mm/r').orderByChild('at').limitToFirst(n).once('value'));
    expect([await list(RANKED_QUEUE_QUERY_MAX), await list(RANKED_QUEUE_QUERY_MAX + 1), await list(1, s.anon())]).toEqual(['accepted', 'denied', 'denied']);
    const one = (db: Db) => attempt(db.ref(rankedQueueEntryPath(p.uid)).once('value'));
    expect([await one(p.db), await one(q.db), await one(s.anon())]).toEqual(['accepted', 'denied', 'denied']);
  });

  it('the claim slot: never alone, and not with a casual match', async () => {
    const [p, q] = [await rated(s, 'alice'), await rated(s, 'bob')];
    await queue(s, p, q);
    const m = newMid();
    const claim = { by: p.uid, m };
    for (const u of [p.uid, q.uid]) await assertFails(p.db.ref(`${rankedQueueEntryPath(u)}/claim`).set(claim));
    await s.patch(Object.fromEntries([p, q].map((x) => [queueEntryPath(x.uid), { at: ago(SKEW), v: V }])));
    const casual = pairUpdate(m, p.uid, q.uid, TS);
    await assertFails(upd(p.db, { ...casual, [`${rankedQueueEntryPath(q.uid)}/claim`]: claim }));
    await assertSucceeds(upd(p.db, casual));
  });
});
