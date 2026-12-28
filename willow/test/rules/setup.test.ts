// matches/{mid}/setup: the handshake (CONTRACT.md §4.5, §6.4). Commits, then
// reveals once both commits exist, then Ancient picks once both reveals exist;
// each written once by its owner, a participant, while the match has no result.
// Also: who may read a match.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANCIENT_IDS, commitPath, pickUpdate, revealPath } from '../../src/net/contract';
import {
  ANC_A,
  DB_EMU,
  SKEW,
  TS,
  assertFails,
  assertSucceeds,
  cast,
  hex64,
  newMid,
  openSuite,
  seedMatch,
  upd,
  type Suite,
} from './helpers';

describe.skipIf(!DB_EMU)('matches/{mid}/setup (commit, reveal, pick)', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('setup');
  });
  afterAll(() => s?.close());

  const commit = (label: string) => ({ h: hex64(label), at: TS });
  const reveal = (label: string) => ({ s: hex64(label), at: TS });

  async function match(stage: 'meta' | 'committed' | 'revealed' | 'picked') {
    const { a, b, c } = cast();
    const m = newMid();
    await seedMatch(s, m, { a, b, stage });
    return { a, b, c, m };
  }

  describe('commit: setup/c/{uid} = {h, at}', () => {
    it('allowed: each player commits its own slot once', async () => {
      const { a, b, m } = await match('meta');
      await assertSucceeds(s.as(a).ref(commitPath(m, a)).set(commit('a')));
      await assertSucceeds(s.as(b).ref(commitPath(m, b)).set(commit('b')));
      expect(await s.get(`matches/${m}/setup/c/${a}/h`)).toBe(hex64('a'));
    });

    it("denied: the other player's slot, an outsider, unauthenticated", async () => {
      const { a, b, c, m } = await match('meta');
      await assertFails(s.as(a).ref(commitPath(m, b)).set(commit('a')));
      await assertFails(s.as(c).ref(commitPath(m, c)).set(commit('c')));
      await assertFails(s.anon().ref(commitPath(m, a)).set(commit('a')));
      expect(await s.get(`matches/${m}/setup`)).toBeNull();
    });

    it('denied: a bad hash, a client-clock at (±1000 ms), missing or unknown fields', async () => {
      const { a, m } = await match('meta');
      const db = s.as(a);
      for (const h of [hex64('x').slice(1), `${hex64('x')}0`, hex64('x').toUpperCase(), `${hex64('x').slice(1)}g`, 42]) {
        await assertFails(db.ref(commitPath(m, a)).set({ h, at: TS }));
      }
      await assertFails(db.ref(commitPath(m, a)).set({ h: hex64('x'), at: Date.now() - SKEW }));
      await assertFails(db.ref(commitPath(m, a)).set({ h: hex64('x'), at: Date.now() + SKEW }));
      await assertFails(db.ref(commitPath(m, a)).set({ h: hex64('x') }));
      await assertFails(db.ref(commitPath(m, a)).set({ at: TS }));
      await assertFails(db.ref(commitPath(m, a)).set({ ...commit('x'), s: hex64('y') }));
      await assertFails(db.ref(commitPath(m, a)).set(hex64('x')));
    });

    it('denied: a second commit, an edit, a delete (write-once)', async () => {
      const { a, m } = await match('meta');
      const db = s.as(a);
      await assertSucceeds(db.ref(commitPath(m, a)).set(commit('a')));
      await assertFails(db.ref(commitPath(m, a)).set(commit('a2')));
      await assertFails(db.ref(`${commitPath(m, a)}/h`).set(hex64('a3')));
      await assertFails(db.ref(commitPath(m, a)).remove());
      expect(await s.get(`${commitPath(m, a)}/h`)).toBe(hex64('a'));
    });

    it('denied: once the match has a result (a void freezes the handshake)', async () => {
      const { a, m } = await match('meta');
      await s.put(`matches/${m}/result/void`, { why: 'stale', by: a, at: Date.now() });
      await assertFails(s.as(a).ref(commitPath(m, a)).set(commit('a')));
    });

    it('denied: a match that does not exist', async () => {
      const { a } = cast();
      await assertFails(s.as(a).ref(commitPath(newMid(), a)).set(commit('a')));
    });
  });

  describe('reveal: setup/r/{uid} = {s, at}', () => {
    it('denied: before both commits exist (none, or only one)', async () => {
      const { a, b, m } = await match('meta');
      await assertFails(s.as(a).ref(revealPath(m, a)).set(reveal('a')));
      await assertSucceeds(s.as(a).ref(commitPath(m, a)).set(commit('a')));
      await assertFails(s.as(a).ref(revealPath(m, a)).set(reveal('a')));
      // Not even in the same update as the opponent-less commit state changing.
      await assertFails(
        upd(s.as(b), { [commitPath(m, b)]: commit('b'), [revealPath(m, b)]: reveal('b') }),
      );
      expect(await s.get(`matches/${m}/setup/r`)).toBeNull();
    });

    it('denied: on the own commit alone, for either seat: the other one could choose its secret after seeing this one', async () => {
      for (const first of ['a', 'b'] as const) {
        const g = await match('meta');
        const u = g[first];
        await assertSucceeds(s.as(u).ref(commitPath(g.m, u)).set(commit(first)));
        await assertFails(s.as(u).ref(revealPath(g.m, u)).set(reveal(first)));
      }
    });

    it('denied: a field left out, or a bare value', async () => {
      const { a, m } = await match('committed');
      for (const r of [{ s: hex64('a') }, { at: TS }, hex64('a'), 'x'.repeat(5000), true]) await assertFails(s.as(a).ref(revealPath(m, a)).set(r));
      for (const r of [{ s: hex64('a') }, { at: TS }]) await assertFails(s.as(a).ref(revealPath(m, a)).update(r));
      await assertSucceeds(s.as(a).ref(revealPath(m, a)).set(reveal('a')));
    });

    it('allowed: after both commits, each player reveals once', async () => {
      const { a, b, m } = await match('committed');
      await assertSucceeds(s.as(a).ref(revealPath(m, a)).set(reveal('a')));
      await assertSucceeds(s.as(b).ref(revealPath(m, b)).set(reveal('b')));
    });

    it('denied: the other slot, an outsider, a bad secret, a client clock, extra fields, a second reveal, a delete', async () => {
      const { a, b, c, m } = await match('committed');
      await assertFails(s.as(a).ref(revealPath(m, b)).set(reveal('a')));
      await assertFails(s.as(c).ref(revealPath(m, c)).set(reveal('c')));
      await assertFails(s.anon().ref(revealPath(m, a)).set(reveal('a')));
      await assertFails(s.as(a).ref(revealPath(m, a)).set({ s: 'abc', at: TS }));
      await assertFails(s.as(a).ref(revealPath(m, a)).set({ s: hex64('a').toUpperCase(), at: TS }));
      await assertFails(s.as(a).ref(revealPath(m, a)).set({ s: hex64('a'), at: Date.now() - SKEW }));
      await assertFails(s.as(a).ref(revealPath(m, a)).set({ ...reveal('a'), h: hex64('h') }));
      await assertSucceeds(s.as(a).ref(revealPath(m, a)).set(reveal('a')));
      await assertFails(s.as(a).ref(revealPath(m, a)).set(reveal('a2')));
      await assertFails(s.as(a).ref(revealPath(m, a)).remove());
    });

    it('denied: once the match has a result (noreveal claim)', async () => {
      const { a, b, m } = await match('committed');
      await s.put(`matches/${m}/result/claim`, { w: a, why: 'noreveal', by: a, at: Date.now() });
      await assertFails(s.as(b).ref(revealPath(m, b)).set(reveal('b')));
    });
  });

  describe('pick: setup/anc/{uid} = {d, at}', () => {
    it('denied: before both reveals exist', async () => {
      const { a, b, m } = await match('committed');
      await assertFails(upd(s.as(a), pickUpdate(m, a, ANC_A, TS)));
      await assertSucceeds(s.as(a).ref(revealPath(m, a)).set(reveal('a')));
      await assertFails(upd(s.as(a), pickUpdate(m, a, ANC_A, TS)));
      await assertFails(upd(s.as(b), { [revealPath(m, b)]: reveal('b'), ...pickUpdate(m, b, ANC_A, TS) }));
    });

    it('denied: on the own reveal alone, for either seat', async () => {
      for (const first of ['a', 'b'] as const) {
        const g = await match('committed');
        const u = g[first];
        await assertSucceeds(s.as(u).ref(revealPath(g.m, u)).set(reveal(first)));
        await assertFails(upd(s.as(u), pickUpdate(g.m, u, ANC_A, TS)));
      }
    });

    it('allowed: after both reveals, every Ancient, for either seat, through the contract pickUpdate', async () => {
      for (const d of ANCIENT_IDS) {
        for (const who of ['a', 'b'] as const) {
          const g = await match('revealed');
          await assertSucceeds(upd(s.as(g[who]), pickUpdate(g.m, g[who], d, TS)));
          expect(await s.get(`matches/${g.m}/setup/anc/${g[who]}/d`)).toBe(d);
        }
      }
    });

    it('denied: an unknown Ancient, a client clock, extra fields, the other slot, an outsider, twice, a delete', async () => {
      const { a, b, c, m } = await match('revealed');
      const pick = (d: unknown, at: unknown = TS) => s.as(a).ref(`matches/${m}/setup/anc/${a}`).set({ d, at });
      for (const d of ['willow', '', 'Misty_Isle', `${ANC_A} `, 3]) await assertFails(pick(d));
      await assertFails(pick(ANC_A, Date.now() - SKEW));
      await assertFails(pick(ANC_A, Date.now() + SKEW));
      await assertFails(s.as(a).ref(`matches/${m}/setup/anc/${a}`).set({ d: ANC_A, at: TS, x: 1 }));
      for (const x of [ANC_A, { d: ANC_A }, { at: TS }]) await assertFails(s.as(a).ref(`matches/${m}/setup/anc/${a}`).set(x));
      await assertFails(upd(s.as(a), pickUpdate(m, b, ANC_A, TS)));
      await assertFails(upd(s.as(c), pickUpdate(m, c, ANC_A, TS)));
      await assertSucceeds(upd(s.as(a), pickUpdate(m, a, ANC_A, TS)));
      await assertFails(upd(s.as(a), pickUpdate(m, a, ANCIENT_IDS[2], TS)));
      await assertFails(s.as(a).ref(`matches/${m}/setup/anc/${a}`).remove());
    });

    it('denied: once the match has a result (noancient void)', async () => {
      const { a, b, m } = await match('revealed');
      await s.put(`matches/${m}/result/void`, { why: 'noancient', by: a, at: Date.now() });
      await assertFails(upd(s.as(b), pickUpdate(m, b, ANC_A, TS)));
    });
  });

  describe('setup container', () => {
    it('denied: unknown setup branches and whole-container writes', async () => {
      const { a, m } = await match('meta');
      await assertFails(s.as(a).ref(`matches/${m}/setup/x/${a}`).set({ h: hex64('a'), at: TS }));
      await assertFails(s.as(a).ref(`matches/${m}/setup`).set({ c: { [a]: commit('a') } }));
      await assertFails(s.as(a).ref(`matches/${m}/setup/c`).set({ [a]: commit('a') }));
    });
  });

  describe('read: matches/{mid}', () => {
    it('allowed: both participants, the whole match or any part; denied: outsiders and unauthenticated', async () => {
      const { a, b, c, m } = await match('picked');
      await assertSucceeds(s.as(a).ref(`matches/${m}`).once('value'));
      await assertSucceeds(s.as(b).ref(`matches/${m}/setup/anc`).once('value'));
      await assertFails(s.as(c).ref(`matches/${m}`).once('value'));
      await assertFails(s.as(c).ref(`matches/${m}/meta`).once('value'));
      await assertFails(s.anon().ref(`matches/${m}`).once('value'));
      await assertFails(s.as(a).ref('matches').once('value'));
    });
  });
});
