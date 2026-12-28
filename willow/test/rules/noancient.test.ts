// Who doesn't pick an Ancient in time (CONTRACT.md §4.9): a ranked match is lost,
// with the claim `noancient`; a casual one is a no contest, with the void. Both
// hands can be worked out once both secrets are out, so a free way out of a ranked
// match would be a way to dodge a bad one.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claimPath, disputePath, pickPath, pickUpdate, resultDispute, voidPath } from '../../src/net/contract';
import { ANC_A, ANC_B, DB_EMU, L, SKEW, TS, assertFails, assertSucceeds, cast, dig, hex64, newMid, openSuite, seedMatch, upd, waitPast, type Stage, type Suite } from './helpers';

const ago = (ms: number) => Date.now() - ms;
const LATE = L.ancientMs + SKEW;

describe.skipIf(!DB_EMU)('noancient: the opponent did not pick in time', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('noancient');
  });
  afterAll(() => s?.close());

  /** Both revealed `revealed` ms ago; `picked` have picked since. */
  async function match(mode: 'casual' | 'ranked', o: { revealed?: number; picked?: Array<'a' | 'b'>; stage?: Stage } = {}) {
    const { a, b, c } = cast();
    const m = newMid();
    const t = o.revealed ?? LATE;
    await seedMatch(s, m, { a, b, stage: o.stage ?? 'revealed', at: { meta: ago(t + 300), committed: ago(t + 200), revealed: ago(t) } });
    await s.patch({
      [`matches/${m}/meta/mode`]: mode,
      ...Object.fromEntries((o.picked ?? []).map((who) => [pickPath(m, who === 'a' ? a : b), { d: ANC_A, at: ago(t - 100) }])),
    });
    return { a, b, c, m };
  }
  const claim = (w: string, by: string, extra: Record<string, unknown> = {}) => ({ w, why: 'noancient', by, at: TS, ...extra });
  const voided = (by: string) => ({ why: 'noancient', by, at: TS });

  it('ranked: the player who picked claims the win, also with its pick in the same update; it is final at once', async () => {
    const g = await match('ranked', { picked: ['a'] });
    await assertSucceeds(s.as(g.a).ref(claimPath(g.m)).set(claim(g.a, g.a)));
    await assertFails(s.as(g.b).ref(disputePath(g.m, g.b)).set(resultDispute({ seq: 0, why: 'start' }, TS)));
    await assertFails(upd(s.as(g.b), pickUpdate(g.m, g.b, ANC_B, TS))); // the match is over
    const h = await match('ranked');
    await assertSucceeds(upd(s.as(h.b), { ...pickUpdate(h.m, h.b, ANC_B, TS), [claimPath(h.m)]: claim(h.b, h.b) }));
    expect(await s.get(claimPath(h.m))).toMatchObject({ w: h.b, why: 'noancient', by: h.b });
  });

  it('ranked, denied: another reason for the same win', async () => {
    const g = await match('ranked', { picked: ['a'] });
    for (const why of ['noreveal', 'abandon', 'concede', 'game', 'afk', 'time', 'stale', '']) await assertFails(s.as(g.a).ref(claimPath(g.m)).set(claim(g.a, g.a, { why })));
    await assertSucceeds(s.as(g.a).ref(claimPath(g.m)).set(claim(g.a, g.a)));
  });

  it('casual: the same claim is denied, and the void ends the match', async () => {
    const g = await match('casual', { picked: ['a'] });
    await assertFails(s.as(g.a).ref(claimPath(g.m)).set(claim(g.a, g.a)));
    await assertSucceeds(s.as(g.a).ref(voidPath(g.m)).set(voided(g.a)));
  });

  it('ranked: the void is denied, so nobody leaves a ranked match for free here', async () => {
    const g = await match('ranked', { picked: ['a'] });
    await assertFails(s.as(g.a).ref(voidPath(g.m)).set(voided(g.a)));
    await assertFails(s.as(g.b).ref(voidPath(g.m)).set(voided(g.b)));
    await assertFails(upd(s.as(g.b), { ...pickUpdate(g.m, g.b, ANC_B, TS), [voidPath(g.m)]: voided(g.b) }));
    expect(await s.get(`matches/${g.m}/result`)).toBeNull();
  });

  it('denied too early, counted from the LATER reveal, whoever made it: the claim of a ranked match and the void of a casual one', async () => {
    const ends = {
      ranked: (m: string, me: string) => s.as(me).ref(claimPath(m)).set(claim(me, me)),
      casual: (m: string, me: string) => s.as(me).ref(voidPath(m)).set(voided(me)),
    };
    for (const mode of ['ranked', 'casual'] as const) {
      for (const me of ['a', 'b'] as const) {
        const g = await match(mode, { revealed: L.ancientMs - SKEW, picked: [me] });
        await assertFails(ends[mode](g.m, g[me]));
        for (const late of ['a', 'b'] as const) {
          const h = await match(mode, { picked: [me] });
          await s.put(`matches/${h.m}/setup/r/${h[late]}/at`, ago(L.ancientMs - SKEW));
          await assertFails(ends[mode](h.m, h[me]));
          await s.put(`matches/${h.m}/setup/r/${h[late]}/at`, ago(LATE));
          await assertSucceeds(ends[mode](h.m, h[me]));
        }
      }
    }
  });

  it('ranked, denied: without my own pick, when the opponent picked, or before both reveals', async () => {
    const g = await match('ranked');
    await assertFails(s.as(g.a).ref(claimPath(g.m)).set(claim(g.a, g.a)));
    const h = await match('ranked', { picked: ['a', 'b'] });
    await assertFails(s.as(h.a).ref(claimPath(h.m)).set(claim(h.a, h.a)));
    for (const missing of ['a', 'b'] as const) {
      const k = await match('ranked', { picked: ['a'] });
      await s.put(`matches/${k.m}/setup/r/${k[missing]}`, null);
      await assertFails(s.as(k.a).ref(claimPath(k.m)).set(claim(k.a, k.a)));
    }
  });

  it('ranked, denied: naming the opponent, a claim of the move log, an outsider, a second result', async () => {
    const g = await match('ranked', { picked: ['a'] });
    const set = (u: string, v: unknown) => s.as(u).ref(claimPath(g.m)).set(v);
    await assertFails(set(g.a, claim(g.b, g.a)));
    await assertFails(set(g.a, claim(g.a, g.b)));
    await assertFails(set(g.a, claim(g.a, g.a, { seq: 0 })));
    await assertFails(set(g.a, claim(g.a, g.a, { h: dig('x') })));
    await assertFails(set(g.a, { ...claim(g.a, g.a), at: ago(SKEW) }));
    await assertFails(set(g.b, claim(g.b, g.b))); // the one who is late
    await assertFails(set(g.c, claim(g.c, g.c)));
    await assertSucceeds(set(g.a, claim(g.a, g.a)));
    await assertFails(set(g.a, claim(g.a, g.a)));
    const h = await match('ranked', { picked: ['a'] });
    await s.put(disputePath(h.m, h.b), { seq: 0, why: 'start', at: Date.now() });
    await assertFails(s.as(h.a).ref(claimPath(h.m)).set(claim(h.a, h.a)));
  });

  it('server time: denied right after the second reveal, allowed ancientMs after it', async () => {
    const { a, b } = cast();
    const m = newMid();
    await seedMatch(s, m, { a, b, stage: 'committed' });
    await s.put(`matches/${m}/meta/mode`, 'ranked');
    for (const u of [a, b]) await assertSucceeds(s.as(u).ref(`matches/${m}/setup/r/${u}`).set({ s: hex64(`r${u}`), at: TS }));
    const later = (await s.get(`matches/${m}/setup/r/${b}/at`)) as number;
    await assertSucceeds(upd(s.as(a), pickUpdate(m, a, ANC_A, TS)));
    await assertFails(s.as(a).ref(claimPath(m)).set(claim(a, a)));
    await waitPast(later, L.ancientMs);
    await assertSucceeds(s.as(a).ref(claimPath(m)).set(claim(a, a)));
  }, 15_000);
});
