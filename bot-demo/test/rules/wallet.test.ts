// wallet/{uid} = {sp, fw, m}: SP (CONTRACT.md §4.12). It pays for an applied ranked
// game, and more for the first win of a UTC day, and only an apply writes it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyUpdate, walletPath, type WalletRow } from '../../src/net/contract';
import { DB_EMU, L, SKEW, TS, assertFails, assertSucceeds, newMid, openSuite, uid, upd, type Suite } from './helpers';
import { CONFIG, applyInputs, attempt, awayFromMidnight, changed, endedMatch, rated, today, withConfig, type RankedMatch } from './ranked-world';

const FINAL = { age: L.disputeWindowMs + SKEW };
const { game: GAME, firstWin: BONUS } = CONFIG.sp;

describe.skipIf(!DB_EMU)('wallets', () => {
  let s: Suite;
  beforeAll(async () => {
    await awayFromMidnight();
    s = await openSuite('wallet');
    await s.seedConfig();
  }, 90_000);
  afterAll(() => s?.close());

  const apply = async (g: RankedMatch) => applyUpdate(await applyInputs(g, g.a), TS);
  const send = (g: RankedMatch, update: Record<string, unknown>) => attempt(upd(g.a.db, update));

  it('pays for every applied game, and once a day for a win: every other amount or day is denied', async () => {
    const day = today();
    const m = newMid();
    const cases: Array<[what: string, old: WalletRow | undefined, won: boolean, want: { sp: number; fw: number }]> = [
      ['no wallet yet, a win', undefined, true, { sp: GAME + BONUS, fw: day }],
      ['no wallet yet, a loss', undefined, false, { sp: GAME, fw: 0 }],
      ['the first win of the day', { sp: 70, fw: day - 1, m }, true, { sp: 70 + GAME + BONUS, fw: day }],
      ['one more win the same day', { sp: 70, fw: day, m }, true, { sp: 70 + GAME, fw: day }],
      ['a loss keeps the day of the last win', { sp: 70, fw: day - 5, m }, false, { sp: 70 + GAME, fw: day - 5 }],
      ['a loss after a win today', { sp: 70, fw: day, m }, false, { sp: 70 + GAME, fw: day }],
    ];
    for (const [what, old, won, want] of cases) {
      const g = await endedMatch(s, { w: won ? 'a' : 'b', wallets: old && { a: old }, ...FINAL });
      const update = await apply(g);
      const path = walletPath(g.a.uid);
      const wrong = [{ sp: want.sp + 1 }, { sp: want.sp - 1 }, { sp: want.sp + BONUS }, { sp: want.sp - BONUS }, { sp: -1 }, { fw: day + 1 }, { fw: want.fw === day ? day - 1 : day }, { fw: want.fw - 1 }, { m }, { sp: want.sp + BONUS, fw: 0 }];
      for (const fields of wrong) expect([what, fields, await send(g, changed(update, path, fields))]).toEqual([what, fields, 'denied']);
      expect([what, await send(g, update)]).toEqual([what, 'accepted']);
      expect([what, await s.get(path)]).toEqual([what, { ...want, m: g.mid }]);
    }
  });

  it('nobody writes a wallet outside an apply: not its player, not an admin, not with a match that has paid already', async () => {
    const g = await endedMatch(s, FINAL);
    const boss = await s.asAdmin(uid('boss'));
    const path = walletPath(g.a.uid);
    const other = await rated(s, 'carol');
    const everyone = [g.a.db, g.b.db, other.db, boss, s.asGuest(g.a.uid), s.anon()];
    for (const db of everyone) for (const m of [g.mid, newMid()]) for (const fw of [0, today()]) await assertFails(db.ref(path).set({ sp: GAME, fw, m }));
    expect(await send(g, await apply(g))).toBe('accepted');
    const { sp } = await s.get(path);
    for (const db of everyone) {
      for (const fw of [0, today()]) await assertFails(db.ref(path).set({ sp: sp + GAME, fw, m: g.mid }));
      await assertFails(db.ref(`${path}/sp`).set(sp + GAME));
      await assertFails(db.ref(path).remove());
    }
    expect((await s.get(path)).sp).toBe(sp);
  });

  it('a wallet that was damaged by hand stops the apply of both until it is repaired', async () => {
    for (const row of [{ fw: 0, m: newMid() }, { sp: 'ten', fw: 0, m: newMid() }, 'ten', { sp: { a: 1 }, fw: 0, m: newMid() }]) {
      const g = await endedMatch(s, FINAL);
      const update = await apply(g);
      await s.put(walletPath(g.b.uid), row);
      expect([row, await send(g, update)]).toEqual([row, 'denied']);
      await s.put(walletPath(g.b.uid), null);
      expect([row, await send(g, update)]).toEqual([row, 'accepted']);
    }
  });

  it('a price that is no number pays nothing, whatever the player writes', async () => {
    const g = await endedMatch(s, FINAL);
    const update = await apply(g);
    const paths = [g.a, g.b].map((p) => walletPath(p.uid));
    for (const [path, value] of [['sp/game', '10'], ['sp/game', true], ['sp/firstWin', '30'], ['sp', 10]] as const) {
      await withConfig(s, path, value, async () => {
        for (const sp of [undefined, '010', '01030', '1030', 0]) {
          const tried = sp === undefined ? update : paths.reduce((u, p) => changed(u, p, { sp }), update);
          expect([path, value, sp, await send(g, tried)]).toEqual([path, value, sp, 'denied']);
        }
      });
    }
    expect(await send(g, update)).toBe('accepted');
  });

  it('a price of 0 is one; below 0, or with a fraction, nothing can be applied', async () => {
    const g = await endedMatch(s, FINAL);
    for (const game of [-5, 2.5]) await withConfig(s, 'sp/game', game, async () => expect([game, await send(g, await apply(g))]).toEqual([game, 'denied']));
    await withConfig(s, 'sp/game', 0, async () => expect(await send(g, await apply(g))).toBe('accepted'));
    expect([(await s.get(walletPath(g.a.uid))).sp, (await s.get(walletPath(g.b.uid))).sp]).toEqual([BONUS, 0]);
  });

  it('read: anyone signed in, one at a time', async () => {
    const p = await rated(s, 'alice');
    await assertSucceeds(s.asGuest(uid('guy')).ref(walletPath(p.uid)).once('value'));
    await assertFails(s.anon().ref(walletPath(p.uid)).once('value'));
    await assertFails(p.db.ref('wallet').once('value'));
  });
});
