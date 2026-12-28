// Pairing (CONTRACT.md §4.2–§4.4, §6.2): the one atomic update that creates
// matches/{mid}/meta, writes both mm/q claim slots and both active locks, with
// its consent checks; claim races; and the active/{uid} lock (set and clear).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pairUpdate } from '../../src/net/contract';
import {
  DB_EMU,
  SKEW,
  TS,
  V,
  assertFails,
  assertSucceeds,
  cast,
  newMid,
  openSuite,
  seedMatch,
  uid,
  upd,
  waitFor,
  type Suite,
} from './helpers';

describe.skipIf(!DB_EMU)('pairing: matches/{mid}/meta + mm/q claims + active locks', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('pairing');
  });
  afterAll(() => s?.close());

  /** Both players queued (unclaimed, this protocol version) and online. */
  async function queued(...uids: string[]): Promise<void> {
    const now = Date.now();
    const map: Record<string, unknown> = {};
    for (const u of uids) {
      map[`mm/q/${u}`] = { at: now, v: V };
      map[`presence/${u}`] = { on: true, at: now, n: 'Guest-1', st: 'queue' };
    }
    await s.patch(map);
  }
  const pair = (m: string, a: string, b: string) => pairUpdate(m, a, b, TS);
  /** pairUpdate with one path's value replaced (undefined drops the path). */
  function tweak(m: string, a: string, b: string, path: string, value: unknown): Record<string, unknown> {
    const u = { ...pair(m, a, b) };
    if (value === undefined) delete u[path];
    else u[path] = value;
    return u;
  }
  const meta = (a: string, b: string, extra: Record<string, unknown> = {}) => ({
    a,
    b,
    mode: 'casual',
    v: V,
    at: TS,
    ...extra,
  });

  describe('create', () => {
    it("allowed: contract pairUpdate(mid, a, b, TS) by a, as one update; both players can then read the match", async () => {
      const { a, b } = cast();
      await queued(a, b);
      const m = newMid();
      await assertSucceeds(upd(s.as(a), pair(m, a, b)));
      const meta = await s.get(`matches/${m}/meta`);
      expect(meta).toMatchObject({ a, b, mode: 'casual', v: V });
      expect(await s.get(`mm/q/${a}/claim`)).toEqual({ by: a, m });
      expect(await s.get(`mm/q/${b}/claim`)).toEqual({ by: a, m });
      expect(await s.get(`active/${a}`)).toBe(m);
      expect(await s.get(`active/${b}`)).toBe(m);
      await assertSucceeds(s.as(a).ref(`matches/${m}`).once('value'));
      await assertSucceeds(s.as(b).ref(`matches/${m}`).once('value'));
      await assertSucceeds(s.as(b).ref(`active/${b}`).once('value'));
      // After pairing, b sees its claim and may leave the queue; it cannot re-join over the claim.
      await assertSucceeds(s.as(b).ref(`mm/q/${b}`).once('value'));
      await assertFails(upd(s.as(b), { [`mm/q/${b}`]: { at: TS, v: V }, [`rate/${b}/q`]: { at: TS } }));
      await assertSucceeds(s.as(b).ref(`mm/q/${b}`).remove());
      await assertSucceeds(s.as(a).ref(`mm/q/${a}`).remove());
    });

    it('denied: any part of the update missing (meta, either claim, either lock)', async () => {
      const { a, b } = cast();
      await queued(a, b);
      const m = newMid();
      for (const path of [`matches/${m}/meta`, `mm/q/${a}/claim`, `mm/q/${b}/claim`, `active/${a}`, `active/${b}`]) {
        await assertFails(upd(s.as(a), tweak(m, a, b, path, undefined)));
      }
      await assertFails(s.as(a).ref(`matches/${m}/meta`).set(meta(a, b)));
      expect(await s.get(`matches/${m}`)).toBeNull();
      expect(await s.get(`active/${a}`)).toBeNull();
      expect(await s.get(`mm/q/${b}/claim`)).toBeNull();
    });

    it('denied: the parts pointing at another match (claims or locks with a different mid)', async () => {
      const { a, b } = cast();
      await queued(a, b);
      const m = newMid();
      const other = newMid();
      await assertFails(upd(s.as(a), tweak(m, a, b, `mm/q/${b}/claim`, { by: a, m: other })));
      await assertFails(upd(s.as(a), tweak(m, a, b, `mm/q/${a}/claim`, { by: a, m: other })));
      await assertFails(upd(s.as(a), tweak(m, a, b, `active/${b}`, other)));
      await assertFails(upd(s.as(a), tweak(m, a, b, `active/${a}`, other)));
      await assertFails(upd(s.as(a), tweak(m, a, b, `mm/q/${b}/claim`, { by: b, m })));
      await assertFails(upd(s.as(a), tweak(m, a, b, `mm/q/${b}/claim`, { by: a, m, x: 1 })));
      expect(await s.get(`matches/${m}`)).toBeNull();
    });

    it('denied: b not queued, a not queued, or either entry from another protocol version', async () => {
      const { a, b } = cast();
      await s.patch({ [`presence/${b}`]: { on: true, at: Date.now(), n: 'Guest-2' }, [`mm/q/${a}`]: { at: Date.now(), v: V } });
      await assertFails(upd(s.as(a), pair(newMid(), a, b))); // b not queued
      const { a: a2, b: b2 } = cast();
      await queued(b2);
      await assertFails(upd(s.as(a2), pair(newMid(), a2, b2))); // a not queued
      const { a: a3, b: b3 } = cast();
      await queued(a3, b3);
      await s.put(`mm/q/${b3}/v`, V + 1);
      await assertFails(upd(s.as(a3), pair(newMid(), a3, b3)));
      await s.put(`mm/q/${b3}/v`, V);
      await s.put(`mm/q/${a3}/v`, V + 1);
      await assertFails(upd(s.as(a3), pair(newMid(), a3, b3)));
    });

    it('denied: b already claimed, or a already claimed', async () => {
      const { a, b, c } = cast();
      await queued(a, b);
      await s.put(`mm/q/${b}/claim`, { by: c, m: newMid() });
      await assertFails(upd(s.as(a), pair(newMid(), a, b)));
      const { a: a2, b: b2 } = cast();
      await queued(a2, b2);
      await s.put(`mm/q/${a2}/claim`, { by: c, m: newMid() });
      await assertFails(upd(s.as(a2), pair(newMid(), a2, b2)));
    });

    it('denied: b offline (on false, or no presence row)', async () => {
      const { a, b } = cast();
      await queued(a, b);
      await s.put(`presence/${b}/on`, false);
      await assertFails(upd(s.as(a), pair(newMid(), a, b)));
      await s.put(`presence/${b}`, null);
      await assertFails(upd(s.as(a), pair(newMid(), a, b)));
      await s.put(`presence/${b}`, { on: true, at: Date.now(), n: 'Guest-3' });
      await assertSucceeds(upd(s.as(a), pair(newMid(), a, b)));
    });

    it('denied: a or b already in a match (active lock exists)', async () => {
      const { a, b } = cast();
      await queued(a, b);
      await s.put(`active/${b}`, newMid());
      await assertFails(upd(s.as(a), pair(newMid(), a, b)));
      await s.put(`active/${b}`, null);
      await s.put(`active/${a}`, newMid());
      await assertFails(upd(s.as(a), pair(newMid(), a, b)));
    });

    it('denied: the writer is not meta.a, pairs with itself, or is unauthenticated', async () => {
      const { a, b, c } = cast();
      await queued(a, b, c);
      const m = newMid();
      await assertFails(upd(s.as(c), pair(m, a, b))); // c writes a match between a and b
      await assertFails(upd(s.as(b), pair(m, a, b))); // b writes it with meta.a = a
      const self = {
        [`matches/${m}/meta`]: meta(a, a),
        [`mm/q/${a}/claim`]: { by: a, m },
        [`active/${a}`]: m,
      };
      await assertFails(upd(s.as(a), self));
      await assertFails(upd(s.anon(), pair(m, a, b)));
      expect(await s.get(`matches/${m}`)).toBeNull();
    });

    it('denied: wrong mode, version, client-clock at (±1000 ms), missing or unknown meta fields', async () => {
      const { a, b } = cast();
      await queued(a, b);
      const bad = [
        { mode: 'ranked' },
        { mode: undefined },
        { v: V + 1 },
        { v: String(V) },
        { at: Date.now() - SKEW },
        { at: Date.now() + SKEW },
        { at: undefined },
        { x: 1 },
        { ra: 1200 },
      ];
      for (const extra of bad) {
        const m = newMid();
        const value = JSON.parse(JSON.stringify(meta(a, b, extra)));
        await assertFails(upd(s.as(a), tweak(m, a, b, `matches/${m}/meta`, value)));
      }
      expect(await s.get(`active/${a}`)).toBeNull();
    });

    it('denied: a match id that is not a 20-character push id', async () => {
      const { a, b } = cast();
      await queued(a, b);
      // Built by hand: the contract's path builders refuse these ids outright.
      const raw = (m: string) => ({
        [`matches/${m}/meta`]: meta(a, b),
        [`mm/q/${a}/claim`]: { by: a, m },
        [`mm/q/${b}/claim`]: { by: a, m },
        [`active/${a}`]: m,
        [`active/${b}`]: m,
      });
      for (const m of ['short', `${newMid()}x`, newMid().slice(0, 19), `${newMid().slice(0, 19)}~`]) {
        await assertFails(upd(s.as(a), raw(m)));
      }
      expect(await s.get(`active/${a}`)).toBeNull();
      await assertSucceeds(upd(s.as(a), raw(newMid())));
    });

    it('denied: rewriting or editing meta once it exists', async () => {
      const { a, b } = cast();
      await queued(a, b);
      const m = newMid();
      await assertSucceeds(upd(s.as(a), pair(m, a, b)));
      await assertFails(s.as(a).ref(`matches/${m}/meta`).set(meta(a, b)));
      await assertFails(s.as(a).ref(`matches/${m}/meta/b`).set(uid('z')));
      await assertFails(s.as(b).ref(`matches/${m}/meta/at`).set(TS));
      await assertFails(s.as(a).ref(`matches/${m}/meta`).remove());
    });

    it("denied: a pairing update that also claims a third player's queue entry", async () => {
      const { a, b, c } = cast();
      await queued(a, b, c);
      const m = newMid();
      await assertFails(upd(s.as(a), { ...pair(m, a, b), [`mm/q/${c}/claim`]: { by: a, m } }));
      expect(await s.get(`mm/q/${c}/claim`)).toBeNull();
      expect(await s.get(`matches/${m}`)).toBeNull();
    });
  });

  describe('claim races: exactly one wins', () => {
    it('three players pairing with the same b at once', async () => {
      const b = uid('bob');
      const initiators = [uid('ann'), uid('cal'), uid('dee')];
      await queued(b, ...initiators);
      const results = await Promise.allSettled(initiators.map((a) => upd(s.as(a), pair(newMid(), a, b))));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const winner = initiators[results.findIndex((r) => r.status === 'fulfilled')];
      const m = (await s.get(`active/${b}`)) as string;
      expect(await s.get(`matches/${m}/meta/a`)).toBe(winner);
      expect(await s.get(`mm/q/${b}/claim/by`)).toBe(winner);
      for (const a of initiators) {
        expect(await s.get(`active/${a}`)).toBe(a === winner ? m : null);
      }
    });

    it('a and b pairing with each other at once', async () => {
      const { a, b } = cast();
      await queued(a, b);
      const [ma, mb] = [newMid(), newMid()];
      const results = await Promise.allSettled([upd(s.as(a), pair(ma, a, b)), upd(s.as(b), pair(mb, b, a))]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const m = (await s.get(`active/${a}`)) as string;
      expect(await s.get(`active/${b}`)).toBe(m);
      expect([ma, mb]).toContain(m);
      expect(await s.get(`matches/${m === ma ? mb : ma}`)).toBeNull();
    });
  });

  describe('active/{uid}', () => {
    it('denied: set outside a pairing update (own, for others, to an existing match, overwrite)', async () => {
      const { a, b, c } = cast();
      await assertFails(s.as(a).ref(`active/${a}`).set(newMid()));
      await assertFails(s.as(a).ref(`active/${b}`).set(newMid()));
      const m = newMid();
      await seedMatch(s, m, { a, b, stage: 'meta' }); // also sets both locks
      await s.put(`active/${a}`, null);
      await assertFails(s.as(a).ref(`active/${a}`).set(m)); // the match already exists
      await assertFails(s.as(b).ref(`active/${b}`).set(newMid())); // overwrite
      await assertFails(s.as(c).ref(`active/${c}`).set('not-a-mid'));
    });

    it('denied: a pairing update that also locks a third player', async () => {
      const { a, b, c } = cast();
      await queued(a, b);
      const m = newMid();
      await assertFails(upd(s.as(a), { ...pair(m, a, b), [`active/${c}`]: m }));
      expect(await s.get(`matches/${m}`)).toBeNull();
    });

    it('allowed: clear after a claim (the owner alone), a void or a dispute (the other player too), or with no match', async () => {
      const now = Date.now();
      const cases: Array<[string, Record<string, unknown>]> = [
        ['claim', { claim: { w: 'x', why: 'game', by: 'x', at: now, seq: 1, h: 'h1' } }],
        ['void', { void: { why: 'stale', by: 'x', at: now } }],
        ['dispute', { dispute: { x: { seq: 0, why: 'start', at: now } } }],
      ];
      for (const [what, result] of cases) {
        // The lock brings its owner back to a claim that they can still dispute, so whoever made the claim can't take it away.
        const other = what === 'claim' ? assertFails : assertSucceeds;
        const { a, b } = cast();
        const m = newMid();
        await seedMatch(s, m, { a, b, stage: 'started' });
        await s.put(`matches/${m}/result`, result);
        await assertSucceeds(s.as(a).ref(`active/${a}`).remove()); // the owner
        await other(s.as(a).ref(`active/${b}`).remove()); // the other player
        await s.put(`active/${a}`, m);
        await other(s.as(b).ref(`active/${a}`).remove()); // and the other way round
      }
      const u = uid('dangling');
      await s.put(`active/${u}`, newMid()); // a lock whose match does not exist
      await assertSucceeds(s.as(u).ref(`active/${u}`).remove());
    });

    it('allowed: clear a lock naming a match in which its owner has no seat (an id used again after the prune)', async () => {
      // fix-ranked's new finding 1: c left match m before its end and never came back; m was
      // pruned, and a and b paired on its id. c's lock now names their running match.
      const { a, b, c } = cast();
      const d = uid('d');
      const m = newMid();
      await seedMatch(s, m, { a, b, stage: 'started' });
      await s.put(`active/${c}`, m);
      await assertFails(s.as(d).ref(`active/${c}`).remove()); // an outsider, still
      await assertFails(s.anon().ref(`active/${c}`).remove());
      await assertFails(s.as(c).ref(`active/${c}`).set(newMid())); // a clear, never an edit
      await assertSucceeds(s.as(c).ref(`active/${c}`).remove()); // the owner
      await s.put(`active/${c}`, m);
      await assertSucceeds(s.as(a).ref(`active/${c}`).remove()); // a player of the match it names
      // The players' own locks still hold while the match runs.
      await assertFails(s.as(a).ref(`active/${a}`).remove());
      await assertFails(s.as(a).ref(`active/${b}`).remove());
      expect([await s.get(`active/${a}`), await s.get(`active/${b}`), await s.get(`active/${c}`)]).toEqual([m, m, null]);
    });

    it('allowed: clear in the same update that ends the match (a void)', async () => {
      const { a, b } = cast();
      const m = newMid();
      await seedMatch(s, m, { a, b, stage: 'meta', at: { meta: Date.now() - 60_000 } });
      await assertSucceeds(
        upd(s.as(a), {
          [`matches/${m}/result/void`]: { why: 'stale', by: a, at: TS },
          [`active/${a}`]: null,
        }),
      );
    });

    it('a lock that is gone already may be "deleted" by anyone signed in, so it never refuses the update around it', async () => {
      const { a, b, c } = cast();
      await assertSucceeds(s.as(c).ref(`active/${a}`).remove());
      await assertFails(s.anon().ref(`active/${a}`).remove());
      const m = newMid();
      await seedMatch(s, m, { a, b, stage: 'meta', at: { meta: Date.now() - 60_000 } });
      await s.put(`active/${b}`, null);
      await assertSucceeds(
        upd(s.as(a), { [`matches/${m}/result/void`]: { why: 'stale', by: a, at: TS }, [`active/${a}`]: null, [`active/${b}`]: null }),
      );
    });

    it('denied: that "delete" removing a lock after all, when it was armed for a disconnect before the lock was set', async () => {
      const { a, b, c } = cast();
      const db = s.as(c);
      await assertSucceeds(db.ref(`active/${a}`).onDisconnect().remove());
      await assertSucceeds(db.ref(`presence/${c}`).onDisconnect().update({ on: false, at: TS })); // tells when it has fired
      const m = newMid();
      await seedMatch(s, m, { a, b, stage: 'started' });
      db.goOffline();
      await waitFor(async () => ((await s.get(`presence/${c}/on`)) === false ? true : undefined));
      expect(await s.get(`active/${a}`)).toBe(m);
    });

    it('denied: clear while the match is running, by an outsider, unauthenticated, or as an edit', async () => {
      const { a, b, c } = cast();
      const m = newMid();
      await seedMatch(s, m, { a, b, stage: 'started' });
      await assertFails(s.as(a).ref(`active/${a}`).remove());
      await assertFails(s.as(b).ref(`active/${a}`).remove());
      await s.put(`matches/${m}/result/void`, { why: 'stale', by: a, at: Date.now() });
      await assertFails(s.as(c).ref(`active/${a}`).remove());
      await assertFails(s.anon().ref(`active/${a}`).remove());
      await assertFails(s.as(a).ref(`active/${a}`).set(newMid()));
      expect(await s.get(`active/${a}`)).toBe(m);
    });

    it('read: the owner only', async () => {
      const { a, b } = cast();
      const m = newMid();
      await seedMatch(s, m, { a, b, stage: 'meta' });
      await assertSucceeds(s.as(a).ref(`active/${a}`).once('value'));
      await assertFails(s.as(b).ref(`active/${a}`).once('value'));
      await assertFails(s.anon().ref(`active/${a}`).once('value'));
      await assertFails(s.as(a).ref('active').once('value'));
    });
  });
});
