// mod/disputes/{mid}_{uid} (CONTRACT.md §4.13): the record that puts a dispute on the
// admins' list, its diagnostics x and its review rv. The rest of a ranked dispute is in
// ranked-dispute.test.ts, the ruling in ruling.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DISPUTES_QUERY_MAX,
  DISPUTE_BUILD_MAX_LEN,
  DISPUTE_DETAIL_MAX_LEN,
  DISPUTE_REVIEWS,
  DISPUTE_UA_MAX_LEN,
  RULING_NOTE_MAX_LEN,
  disputeDiagnosticsPath,
  disputePath,
  disputeRecordPath,
  disputeRecordUpdate,
  disputeReviewPath,
  disputeReviewUpdate,
  rankedDisputeUpdate,
  resultDispute,
  type DisputeRecordInput,
  type DisputeReviewInput,
} from '../../src/net/contract';
import { modLogPath } from '../../src/net/social-contract';
import { DB_EMU, SKEW, TS, assertFails, assertSucceeds, newMid, openSuite, seedMatch, sleep, uid, upd, type Db, type Suite } from './helpers';
import { CONFIG, attempt, awayFromMidnight, changed, endedMatch, rated, today, withConfig, without } from './ranked-world';

interface Who {
  uid: string;
  db: Db;
}
interface Casual {
  mid: string;
  a: Who;
  b: Who;
}

describe.skipIf(!DB_EMU)('dispute records', () => {
  let s: Suite;
  let boss: Who;
  beforeAll(async () => {
    await awayFromMidnight();
    s = await openSuite('disputes');
    await s.seedConfig();
    const id = uid('boss');
    boss = { uid: id, db: await s.asAdmin(id) };
  }, 90_000);
  afterAll(() => s?.close());

  const send = (by: { db: Db }, update: Record<string, unknown>) => attempt(upd(by.db, update));
  const guest = (name: string): Who => {
    const id = uid(name);
    return { uid: id, db: s.asGuest(id) };
  };
  const account = (name: string): Promise<Who> => s.seedPlayer(uid(name));

  /** A casual match that `by` has disputed, with the given players (default: an account and a guest). */
  async function casual(o: { a?: Who; b?: Who; by?: 'a' | 'b' | null } = {}): Promise<Casual> {
    const g = { mid: newMid(), a: o.a ?? (await account('alice')), b: o.b ?? guest('bob') };
    await seedMatch(s, g.mid, { a: g.a.uid, b: g.b.uid, stage: 'started' });
    if (o.by !== null) expect(await send(g[o.by ?? 'a'], { [disputePath(g.mid, g[o.by ?? 'a'].uid)]: resultDispute({ seq: 3, why: 'digest' }, TS) })).toBe('accepted');
    return g;
  }
  const record = (g: Casual, who: 'a' | 'b' = 'a', o: Partial<DisputeRecordInput> = {}) => disputeRecordUpdate({ mid: g.mid, by: g[who].uid, seq: 3, why: 'digest', day: today(), rate: null, ...o }, TS);
  const stamp = (who: Who) => `rate/${who.uid}/disp`;

  describe('of a casual dispute', () => {
    it('allowed after the dispute, when one of the two has an account; two guests leave no record', async () => {
      const cases: Array<[string, Casual, 'a' | 'b', string]> = [
        ['an account against a guest', await casual(), 'a', 'accepted'],
        ['a guest against an account', await casual({ by: 'b' }), 'b', 'accepted'],
        ['the same from the other seat', await casual({ a: guest('alice'), b: await account('bob') }), 'a', 'accepted'],
        ['two accounts', await casual({ b: await account('bob'), by: 'b' }), 'b', 'accepted'],
        ['two guests', await casual({ a: guest('alice') }), 'a', 'denied'],
      ];
      for (const [what, g, who, says] of cases) {
        expect([what, await send(g[who], record(g, who))]).toEqual([what, says]);
        const row = await s.get(disputeRecordPath(g.mid, g[who].uid));
        if (says === 'denied') expect(row).toBeNull();
        else expect(row).toEqual({ m: g.mid, u: g[who].uid, k: 'casual', why: 'digest', seq: 3, at: expect.any(Number) });
      }
      // An account is one by its sign-in, also before it has a name; the opponent's shows only by its name.
      const id = uid('alice');
      const nameless = await casual({ a: { uid: id, db: s.asAccount(id) } });
      expect(await send(nameless.a, record(nameless))).toBe('accepted');
      const other = await casual({ a: nameless.a, by: 'b' });
      expect(await send(other.b, record(other, 'b'))).toBe('denied');
    });

    it("denied: before the dispute, on the opponent's dispute, for another player, by an outsider or a stranger", async () => {
      const g = await casual({ b: await account('bob'), by: null });
      expect(await send(g.a, record(g))).toBe('denied');
      expect(await send(g.b, { [disputePath(g.mid, g.b.uid)]: resultDispute({ seq: 3, why: 'digest' }, TS) })).toBe('accepted');
      expect(await send(g.a, record(g))).toBe('denied');
      expect(await send(g.a, record(g, 'b'))).toBe('denied');
      const carol = await account('carol');
      expect(await send(carol, record({ ...g, a: carol }))).toBe('denied');
      expect(await send(carol, record({ ...g, a: carol, mid: newMid() }))).toBe('denied');
      expect(await send({ db: s.anon() }, record(g, 'b'))).toBe('denied');
      expect(await send(boss, record(g, 'b'))).toBe('denied');
      expect(await send(g.b, record(g, 'b'))).toBe('accepted');
    });

    it('denied: anything but what the dispute says, a field too many or too few, a review brought along', async () => {
      const g = await casual();
      const good = record(g);
      const path = disputeRecordPath(g.mid, g.a.uid);
      const review = { by: g.a.uid, r: 'upheld', at: TS, log: newMid() };
      const wrong: Array<Record<string, unknown>> = [
        { why: 'claim' }, { why: '' }, { why: 7 }, { seq: 4 }, { seq: 2 }, { seq: '3' }, { k: 'ranked' }, { k: '' }, { m: newMid() }, { m: 'short' }, { u: g.b.uid }, { u: 1 },
        { at: Date.now() - SKEW }, { at: Date.now() + SKEW }, { x: 'x'.repeat(5000) }, { x: { hp: 'h1' } }, { note: 'hi' }, { rv: review }, { rv: true },
        ...['m', 'u', 'k', 'why', 'seq', 'at'].map((f) => ({ [f]: undefined })),
      ];
      for (const fields of wrong) expect([fields, await send(g.a, changed(good, path, fields))]).toEqual([fields, 'denied']);
      expect(await send(g.a, { ...good, [path]: 'x' })).toBe('denied');
      // Under another key: a second record of one dispute, or one in the opponent's name.
      for (const key of [`${g.mid}_${g.b.uid}`, `${newMid()}_${g.a.uid}`, g.mid, `${g.mid}_${g.a.uid}_2`]) {
        expect([key, await send(g.a, { ...without(good, path), [`mod/disputes/${key}`]: good[path] })]).toEqual([key, 'denied']);
      }
      expect(await send(g.a, good)).toBe('accepted');
    });

    it('once: not again, not changed, not deleted', async () => {
      const g = await casual();
      const good = record(g);
      const path = disputeRecordPath(g.mid, g.a.uid);
      expect(await send(g.a, good)).toBe('accepted');
      await sleep(CONFIG.limits.dispMs + 100);
      expect(await send(g.a, record(g, 'a', { rate: { d: today(), n: 1 } }))).toBe('denied');
      for (const write of [{ [path]: null }, { [`${path}/why`]: 'claim' }, { [`${path}/at`]: TS }, { [`${path}/seq`]: null }]) {
        for (const by of [g.a, g.b, boss]) expect([write, await send(by, write)]).toEqual([write, 'denied']);
      }
    });

    it('needs a fresh stamp of its own: none, an old one or one for another match is denied', async () => {
      const g = await casual();
      const good = record(g);
      expect(await send(g.a, without(good, stamp(g.a)))).toBe('denied');
      for (const x of [newMid(), undefined]) expect([x, await send(g.a, changed(good, stamp(g.a), { x }))]).toEqual([x, 'denied']);
      expect(await send(g.a, { [stamp(g.a)]: good[stamp(g.a)] })).toBe('accepted'); // the stamp alone uses up the allowance
      expect(await send(g.a, without(good, stamp(g.a)))).toBe('denied');
      expect(await send(g.a, record(g, 'a', { rate: { d: today(), n: 1 } }))).toBe('denied');
      await sleep(CONFIG.limits.dispMs + 100);
      expect(await send(g.a, record(g, 'a', { rate: { d: today(), n: 1 } }))).toBe('accepted');
    });

    it('at most dispDay a day, dispMs apart, and none without these two values', async () => {
      const a = await account('alice');
      const max = CONFIG.limits.dispDay;
      await s.put(stamp(a), { at: Date.now() - CONFIG.limits.dispMs - SKEW, d: today(), n: max });
      const g = await casual({ a });
      for (const n of [max, max - 1, 0]) expect([n, await send(a, record(g, 'a', { rate: { d: today(), n } }))]).toEqual([n, 'denied']);
      await s.put(stamp(a), { at: Date.now() - CONFIG.limits.dispMs - SKEW, d: today() - 1, n: max });
      for (const path of ['limits/dispMs', 'limits/dispDay']) {
        await withConfig(s, path, null, async () => expect([path, await send(a, record(g))]).toEqual([path, 'denied']));
      }
      expect(await send(a, record(g, 'a', { rate: { d: today() - 1, n: max } }))).toBe('accepted');
    });
  });

  it('of a ranked dispute: in the same update, without a stamp; a record that says something else stops the whole of it', async () => {
    const g = await endedMatch(s);
    const good = rankedDisputeUpdate({ mid: g.mid, meta: g.meta, by: g.b.uid, seq: 4, why: 'claim', first: true, clearPend: true, active: g.mid }, TS);
    const path = disputeRecordPath(g.mid, g.b.uid);
    const review = { by: g.b.uid, r: 'upheld', at: TS, log: newMid() };
    for (const fields of [{ why: 'digest' }, { seq: 3 }, { k: 'casual' }, { m: newMid() }, { u: g.a.uid }, { at: Date.now() - SKEW }, { x: 'x' }, { rv: review }, { why: undefined }, { seq: undefined }, { k: undefined }]) {
      expect([fields, await send(g.b, changed(good, path, fields))]).toEqual([fields, 'denied']);
    }
    expect(await s.get(disputePath(g.mid, g.b.uid))).toBeNull();
    expect(await send(g.b, good)).toBe('accepted');
  });

  /** A record that is already there. */
  const recorded = async () => {
    const g = await casual({ b: await account('bob') });
    expect(await send(g.a, record(g))).toBe('accepted');
    return g;
  };

  describe('diagnostics', () => {
    const full = { v: 2, hp: 'h'.repeat(16), hx: 'h1', d: 'd'.repeat(DISPUTE_DETAIL_MAX_LEN), ua: 'u'.repeat(DISPUTE_UA_MAX_LEN), cv: 'c'.repeat(DISPUTE_BUILD_MAX_LEN) };

    it('allowed: the disputer, once, after the record, up to the lengths of the contract', async () => {
      const g = await recorded();
      const ref = g.a.db.ref(disputeDiagnosticsPath(g.mid, g.a.uid));
      await assertSucceeds(ref.set(full));
      for (const again of [full, { v: 2 }, null]) await assertFails(ref.set(again));
      await assertFails(ref.child('d').set('other'));
      await assertFails(ref.child('ua').remove());
      const h = await recorded();
      await assertSucceeds(h.a.db.ref(disputeDiagnosticsPath(h.mid, h.a.uid)).set({ v: 2 }));
    });

    it('denied: before the record, for the opponent, by an admin or a stranger', async () => {
      const g = await casual();
      const path = disputeDiagnosticsPath(g.mid, g.a.uid);
      await assertFails(g.a.db.ref(path).set(full));
      expect(await send(g.a, record(g))).toBe('accepted');
      for (const db of [g.b.db, boss.db, s.anon()]) await assertFails(db.ref(path).set(full));
      await assertSucceeds(g.a.db.ref(path).set(full));
    });

    it('denied: without v, a bare value, a text too long, a digest that is none, another field', async () => {
      const g = await recorded();
      const ref = g.a.db.ref(disputeDiagnosticsPath(g.mid, g.a.uid));
      const { v: _v, ...noV } = full;
      const long = (f: 'd' | 'ua' | 'cv') => ({ ...full, [f]: `${full[f]}x` });
      for (const x of [noV, 'x'.repeat(5000), 7, true, { v: '2' }, { ...full, hp: 'H1' }, { ...full, hp: `${full.hp}h` }, { ...full, hx: '' }, { ...full, hx: 1 }, long('d'), long('ua'), long('cv'), { ...full, d: 1 }, { ...full, ua: { a: 1 } }, { ...full, more: 1 }]) {
        await assertFails(ref.set(x));
      }
      await assertSucceeds(ref.set(full));
    });
  });

  describe('reviews', () => {
    const review = (g: Casual, o: Partial<DisputeReviewInput> = {}) => disputeReviewUpdate({ mid: g.mid, uid: g.a.uid, by: boss.uid, r: 'upheld', log: newMid(), ...o }, TS);

    it('allowed: an admin, once, with each of the verdicts, and with a note', async () => {
      for (const r of DISPUTE_REVIEWS) {
        const g = await recorded();
        expect([r, await send(boss, review(g, { r, note: 'n'.repeat(RULING_NOTE_MAX_LEN) }))]).toEqual([r, 'accepted']);
        expect(await s.get(disputeReviewPath(g.mid, g.a.uid))).toMatchObject({ by: boss.uid, r });
        expect([r, await send(boss, review(g, { r: 'rejected' }))]).toEqual([r, 'denied']);
        const path = disputeReviewPath(g.mid, g.a.uid);
        for (const write of [{ [path]: null }, { [`${path}/r`]: 'unclear' }, { [`${path}/note`]: 'other' }]) expect([write, await send(boss, write)]).toEqual([write, 'denied']);
      }
    });

    it('denied: a player, a mod, a stranger, somebody who signs for an admin, and a record that is not there', async () => {
      const g = await recorded();
      const id = uid('mod');
      const mod = { uid: id, db: await s.asMod(id) };
      for (const by of [g.a, g.b, mod]) {
        expect(await send(by, review(g, { by: by.uid }))).toBe('denied');
        expect(await send(by, review(g))).toBe('denied');
      }
      expect(await send({ db: s.anon() }, review(g))).toBe('denied');
      const second = uid('boss');
      const other = { uid: second, db: await s.asAdmin(second) };
      expect(await send(other, review(g))).toBe('denied');
      expect(await send(boss, review(g, { uid: g.b.uid }))).toBe('denied'); // only a has a record
      expect(await send(boss, review({ ...g, mid: newMid() }))).toBe('denied');
      expect(await send(other, review(g, { by: other.uid }))).toBe('accepted');
    });

    it('denied: without its own new log entry, or with one that says something else', async () => {
      const g = await recorded();
      const log = newMid();
      const good = review(g, { log, note: 'n' });
      const [row, entry] = [disputeReviewPath(g.mid, g.a.uid), modLogPath(log)];
      expect(await send(boss, without(good, entry))).toBe('denied');
      for (const fields of [{ act: 'ruling' }, { act: 'dz' }, { tgt: g.mid }, { tgt: g.a.uid }, { tgt: `${g.mid}_${g.b.uid}` }, { by: g.a.uid }, { at: Date.now() - SKEW }]) {
        expect([fields, await send(boss, changed(good, entry, fields))]).toEqual([fields, 'denied']);
      }
      for (const fields of [{ log: newMid() }, { log: 'short' }, { log: 7 }, { log: undefined }]) expect([fields, await send(boss, changed(good, row, fields))]).toEqual([fields, 'denied']);
      // An entry that is there already does not count, even if it says the right thing.
      await s.put(entry, good[entry]);
      expect(await send(boss, without(good, entry))).toBe('denied');
      await s.put(entry, null);
      const h = await recorded();
      expect(await send(boss, good)).toBe('accepted');
      expect(await send(boss, without(review(h, { log }), entry))).toBe('denied');
      expect(await send(boss, review(h, { log }))).toBe('denied');
      expect(await send(boss, review(h))).toBe('accepted');
    });

    it('denied: another verdict, a note too long, the own clock, another field', async () => {
      const g = await recorded();
      const good = review(g);
      const row = disputeReviewPath(g.mid, g.a.uid);
      for (const fields of [{ r: 'guilty' }, { r: '' }, { r: 1 }, { r: undefined }, { note: 'n'.repeat(RULING_NOTE_MAX_LEN + 1) }, { note: 1 }, { at: Date.now() - SKEW }, { at: undefined }, { by: g.a.uid }, { by: undefined }, { x: 1 }]) {
        expect([fields, await send(boss, changed(good, row, fields))]).toEqual([fields, 'denied']);
      }
      expect(await send(boss, { ...good, [row]: true })).toBe('denied');
      expect(await send(boss, good)).toBe('accepted');
    });
  });

  it('read: admins the newest of the list, the disputer its own record, nobody else any', async () => {
    const g = await recorded();
    const list = (db: Db) => db.ref('mod/disputes').orderByChild('at');
    const mod = await s.asMod(uid('mod'));
    const seen: string[] = [];
    (await list(boss.db).limitToLast(2).once('value')).forEach((row) => void seen.push(row.key!));
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(`${g.mid}_${g.a.uid}`);
    await assertSucceeds(list(boss.db).limitToLast(DISPUTES_QUERY_MAX).once('value'));
    await assertFails(list(boss.db).limitToLast(DISPUTES_QUERY_MAX + 1).once('value'));
    await assertFails(boss.db.ref('mod/disputes').once('value'));
    await assertFails(boss.db.ref('mod/disputes').orderByChild('why').limitToLast(2).once('value'));
    await assertFails(list(boss.db).limitToFirst(2).once('value'));
    for (const db of [g.a.db, g.b.db, mod, s.anon()]) await assertFails(list(db).limitToLast(2).once('value'));
    const path = disputeRecordPath(g.mid, g.a.uid);
    for (const db of [g.a.db, boss.db]) await assertSucceeds(db.ref(path).once('value'));
    for (const db of [g.b.db, mod, (await rated(s, 'carol')).db, s.anon()]) await assertFails(db.ref(path).once('value'));
  });
});
