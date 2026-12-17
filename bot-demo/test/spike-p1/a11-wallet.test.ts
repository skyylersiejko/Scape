// A11 (PLAN §2.2 wallet, §3.5, §5.1): SP arithmetic on a wallet that does not
// exist yet, missing or malformed config/sp, and a root value (the player ids
// in the meta) concatenated into a path on the new tree.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXED, p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { DB_EMU, TS, ago, awayFromMidnight, closeAll, openSpace, utcDay, type Space } from './helpers';
import { CONFIG, L, applyUpdate, seedCasual, seedRanked, type World } from './world';

const CLAIM = { at: ago(L.disputeWindowMs + 1000) };

describe.skipIf(!DB_EMU)('A11 wallet arithmetic', () => {
  let s: Space;
  beforeAll(async () => {
    await awayFromMidnight(60_000);
    s = await openSpace('a11', p1RulesText(FIXED));
    await s.put('config', CONFIG);
  });
  afterAll(closeAll);

  /** a won; b applies, agreeing. */
  const apply = (x: World, wallets: Record<string, unknown> = {}) => {
    const upd = applyUpdate(x, { by: x.b, w: x.a, why: 'game', ok: true });
    for (const [u, v] of Object.entries(wallets)) upd[`wallet/${u}`] = { ...upd[`wallet/${u}`], ...(v as object) };
    return upd;
  };

  it('two players without a wallet: exactly 40 and 10 SP; every other amount or day is refused', async () => {
    const day = utcDay();
    const x = await seedRanked(s, { claim: CLAIM });
    const me = s.account(x.b);
    const wrong: Array<[string, object]> = [
      ...[0, 10, 30, 39, 41, -40, 40.5, '40', null].map((sp) => [x.a, { sp }] as [string, object]),
      ...[0, day - 1, day + 1, String(day)].map((fw) => [x.a, { fw }] as [string, object]),
      ...[0, 9, 11, 40, '10'].map((sp) => [x.b, { sp }] as [string, object]),
      ...[day, 1, null].map((fw) => [x.b, { fw }] as [string, object]),
      [x.a, { m: x.b }], [x.b, { extra: 1 }],
    ];
    for (const [u, v] of wrong) expect(await me.update(apply(x, { [u]: v })), `${u === x.a ? 'winner' : 'loser'} ${JSON.stringify(v)}`).toBe('denied');
    expect([await s.get(`wallet/${x.a}`), await s.get(`wallet/${x.b}`)]).toEqual([null, null]);
    expect(await me.update(apply(x))).toBe('ok');
    expect(await s.get(`wallet/${x.a}`)).toEqual({ sp: 40, fw: day, m: x.mid });
    expect(await s.get(`wallet/${x.b}`)).toEqual({ sp: 10, fw: 0, m: x.mid });
  });

  it('a wallet that exists: added to, the first win of a day once', async () => {
    const day = utcDay();
    for (const [a, b, want] of [
      [{ sp: 90, fw: day - 1, m: 'x' }, { sp: 5, fw: day, m: 'x' }, [130, day, 15, day]],
      [{ sp: 90, fw: day, m: 'x' }, { sp: 0, fw: day - 9, m: 'x' }, [100, day, 10, day - 9]],
    ] as const) {
      const x = await seedRanked(s, { claim: CLAIM, wallets: [{ ...a }, { ...b }] });
      expect(await s.account(x.b).update(apply(x))).toBe('ok');
      const [A, B] = [await s.get(`wallet/${x.a}`), await s.get(`wallet/${x.b}`)];
      expect([A.sp, A.fw, B.sp, B.fw]).toEqual(want);
    }
  });

  it('a damaged wallet row refuses the apply cleanly; once repaired, the same apply lands', async () => {
    const good = { sp: 90, fw: 0, m: 'x' };
    for (const [seat, bad] of [['a', { fw: 0, m: 'x' }], ['a', { sp: '90', fw: 0, m: 'x' }], ['a', 'text'], ['a', 7], ['b', { sp: 90, m: 'x' }], ['b', { fw: 0, m: 'x' }]] as const) {
      const x = await seedRanked(s, { claim: CLAIM, wallets: [good, good] });
      await s.put(`wallet/${x[seat]}`, bad);
      expect(await s.account(x.b).update(apply(x)), `${seat}: ${JSON.stringify(bad)}`).toBe('denied');
      await s.put(`wallet/${x[seat]}`, good);
      expect(await s.account(x.b).update(apply(x)), 'repaired').toBe('ok');
    }
    // A winner's row without fw counts as "no win yet": the apply repairs it.
    const y = await seedRanked(s, { claim: CLAIM, wallets: [good, good] });
    await s.put(`wallet/${y.a}/fw`, null);
    expect(await s.account(y.b).update(apply(y))).toBe('ok');
    expect(await s.get(`wallet/${y.a}`)).toEqual({ sp: 130, fw: utcDay(), m: y.mid });
  });

  it('config/sp missing or not numbers: refused, no crash, and the next apply lands', async () => {
    for (const sp of [null, {}, { game: 10 }, { firstWin: 30 }, { game: '10', firstWin: 30 }, { game: 10, firstWin: true }, { game: true, firstWin: 30 }, 'text']) {
      const x = await seedRanked(s, { claim: CLAIM });
      await s.put('config/sp', sp);
      expect(await s.account(x.b).update(apply(x)), JSON.stringify(sp)).toBe('denied');
      await s.put('config/sp', CONFIG.sp);
      expect(await s.account(x.b).update(apply(x)), 'restored').toBe('ok');
    }
  });

  it('root ids inside new-tree paths: the right rows are read; a meta without one of them refuses cleanly', async () => {
    const x = await seedRanked(s, { claim: CLAIM });
    const upd = apply(x);
    const other = 'nobodysp1';
    // The same 15 values, with one player's rows under another id.
    for (const root of ['ratings', 'wallet', 'history', 'rk/pair']) {
      const moved = Object.fromEntries(Object.entries(upd).map(([p, v]) => [p.startsWith(`${root}/${x.a}`) ? p.replace(x.a, other) : p, v]));
      expect(await s.account(x.b).update(moved), root).toBe('denied');
    }
    for (const seat of ['a', 'b'] as const) {
      const was = await s.get(`matches/${x.mid}/meta/${seat}`);
      for (const v of [null, 5, '']) {
        await s.put(`matches/${x.mid}/meta/${seat}`, v);
        expect(await s.account(x.b).update(upd), `meta/${seat} = ${v}`).toBe('denied');
      }
      await s.put(`matches/${x.mid}/meta/${seat}`, was);
    }
    expect(await s.account(x.b).update(upd)).toBe('ok');
  });

  it('SP comes only from an apply: nobody writes a wallet alone, with an applied match, or with a casual one', async () => {
    const x = await seedRanked(s, { claim: CLAIM });
    expect(await s.account(x.b).update(apply(x))).toBe('ok');
    await s.put('admins/adminsp3', true);
    const g = await seedCasual(s, { claimAt: CLAIM.at });
    await s.patch({ [`matches/${g.mid}/meta/a`]: x.a, [`matches/${g.mid}/meta/b`]: x.b });
    for (const c of [s.account(x.a), s.account(x.b), s.account('adminsp3')]) {
      for (const row of [{ sp: 50, fw: utcDay(), m: x.mid }, { sp: 50, fw: utcDay(), m: g.mid }, null]) expect(await c.set(`wallet/${x.a}`, row)).toBe('denied');
      expect(await c.set(`wallet/${x.a}/sp`, 1_000)).toBe('denied');
    }
    const casual = { [`wallet/${x.a}`]: { sp: 80, fw: utcDay(), m: g.mid }, [`matches/${g.mid}/result/applied`]: { w: x.a, da: 0, db: 0, by: x.a, at: TS } };
    expect(await s.account(x.a).update(casual)).toBe('denied');
  });
});
