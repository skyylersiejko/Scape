// A2 (PLAN §3.5, §5.1): the full apply is one 15-path update over matches,
// ratings, history, rk, wallet, lb and active. Is it atomic, does every rule
// see the others through NR, does one wrong field anywhere reject all of it,
// and how long does the emulator take?
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { DB_EMU, SKEW, TS, ago, awayFromMidnight, closeAll, lastError, openSpace, stats, utcDay, waitPast, type Space } from './helpers';
import { CONFIG, L, applyUpdate, rankedDisputeUpdate, seedRanked, stakeFor, type ApplyOptions, type SeedOptions, type World } from './world';

const W = L.disputeWindowMs;
/** A claim old enough to be final without ok. */
const FINAL_CLAIM = { at: ago(W + SKEW) };

describe.skipIf(!DB_EMU)('A2 the 15-path apply', () => {
  let s: Space;
  beforeAll(async () => {
    await awayFromMidnight(90_000);
    s = await openSpace('a2', p1RulesText());
    await s.put('config', CONFIG);
  });
  afterAll(closeAll);

  const full = (x: World, o: Partial<ApplyOptions> = {}) =>
    applyUpdate(x, { by: x.b, w: x.claim!.w, why: x.claim!.why, ok: true, ...o });
  const state = async () => JSON.stringify(await s.get(''));

  it("allowed: the plan's worked example, 15 paths, exact rows (Alice 1250 loses to Bob 1180: -19 / +19)", async () => {
    const today = utcDay();
    const x = await seedRanked(s, {
      ra: { r: 1250, g: 14, w: 8, l: 6, st: 2, bs: 3, best: 1262, dd: today, dn: 3 },
      rb: { r: 1180, g: 30, w: 14, l: 16, st: -1, bs: 4, best: 1201, dd: today - 1, dn: 4 },
      claim: { w: 'b', by: 'b', why: 'game' },
      wallets: [{ sp: 90, fw: today - 1, m: '-Mp1spikeprevious0001' }, null],
    });
    const upd = full(x, { by: x.a });
    expect(Object.keys(upd)).toHaveLength(15);
    expect(x.meta).toMatchObject({ qa: 'r19', sa: 13, qb: 'r13', sb: 19, pl: false });
    expect(await s.account(x.a).update(upd)).toBe('ok');
    const [A, B] = [await s.get(`ratings/${x.a}`), await s.get(`ratings/${x.b}`)];
    expect(A).toMatchObject({ r: 1231, g: 15, w: 8, l: 7, st: -1, bs: 3, best: 1262, dd: today, dn: 4, m: x.mid });
    expect(B).toMatchObject({ r: 1199, g: 31, w: 15, l: 16, st: 1, bs: 4, best: 1201, dd: today, dn: 1, m: x.mid });
    expect(await s.get(`history/${x.a}/${x.mid}`)).toMatchObject({ o: x.b, n: x.names[x.b], w: false, d: -19, r: 1231, why: 'game', at: A.at });
    expect(await s.get(`wallet/${x.a}`)).toEqual({ sp: 100, fw: today - 1, m: x.mid });
    expect(await s.get(`wallet/${x.b}`)).toEqual({ sp: 40, fw: today, m: x.mid });
    expect(await s.get(`lb/S1/${x.b}`)).toEqual({ r: 1199, n: x.names[x.b] });
    expect(await s.get(`rk/pair/${x.a}/${x.b}`)).toEqual({ d: today, n: 1, m: x.mid });
    expect([await s.get(`rk/pend/${x.a}`), await s.get(`rk/pend/${x.b}`), await s.get(`active/${x.a}`)]).toEqual([null, null, null]);
  });

  // Each case is a different combination of claimer, winner, applier and old rows.
  const cases: Array<[string, SeedOptions, (x: World) => Partial<ApplyOptions>]> = [
    ['claim by a, w a, applied by b with ok', {}, (x) => ({ by: x.b })],
    ['claim by a, w b, applied by b with ok', { claim: { w: 'b' } }, (x) => ({ by: x.b })],
    ['claim by b, w a, applied by a with ok', { claim: { by: 'b', w: 'a' } }, (x) => ({ by: x.a })],
    ['concede by b (final at once), applied by a, no ok', { claim: { by: 'b', w: 'a', why: 'concede' } }, (x) => ({ by: x.a, ok: false })],
    ['placement: b has 1 game, so neither rating moves', { rb: { g: 1, w: 0, l: 1, best: 1200 } }, (x) => ({ by: x.b })],
    ['both unplaced and still under place: no board rows', { ra: { g: 0, w: 0, l: 0 }, rb: { g: 0, w: 0, l: 0 } }, (x) => ({ by: x.b })],
    ['floor: a loser at 105 stops at 100', { ra: { r: 130 }, rb: { r: 105 } }, (x) => ({ by: x.b })],
    ['400 apart: the saturated rows r32 and r00', { ra: { r: 1600 }, rb: { r: 1200 } }, (x) => ({ by: x.b })],
    ['second game of the pair today', { pairs: { ab: { d: utcDay(), n: 1, m: 'x' }, ba: { d: utcDay(), n: 1, m: 'x' } } }, (x) => ({ by: x.b })],
    ['the winner already had the first-win bonus today', { wallets: [{ sp: 40, fw: utcDay(), m: 'x' }, { sp: 10, fw: 0, m: 'x' }] }, (x) => ({ by: x.b })],
  ];
  it.each(cases)('allowed: %s', async (_label, seed, how) => {
    const x = await seedRanked(s, seed);
    const o = how(x);
    const upd = full(x, o);
    expect(await s.account(o.by!).update(upd)).toBe('ok');
    const got = await s.get(`ratings/${x.a}`);
    expect(got.r).toBe(upd[`ratings/${x.a}`].r);
    if (x.meta.pl) expect([got.r, (await s.get(`ratings/${x.b}`)).r]).toEqual([x.ratings[x.a].r, x.ratings[x.b].r]);
  });

  it('denied: one wrong field, one missing field, one extra field or one missing path, anywhere, and nothing is written', async () => {
    const x = await seedRanked(s, { ra: { r: 1250 }, rb: { r: 1180 }, claim: FINAL_CLAIM, wallets: [{ sp: 90, fw: 3, m: 'x' }, null] });
    const me = s.account(x.b);
    const base = full(x);
    const before = await state();
    const tried: Record<string, number> = { wrong: 0, missing: 0, extra: 0, path: 0 };
    const accepted: string[] = [];
    const deny = async (kind: string, label: string, upd: Record<string, unknown>) => {
      tried[kind]++;
      if ((await me.update(upd)) !== 'denied') accepted.push(`${kind}: ${label}`);
    };
    /** Wrong values for one field: ±1, the other boolean, other strings, client clocks. */
    const wrongs = (v: unknown): unknown[] =>
      v === TS ? [ago(SKEW), Date.now() + SKEW]
        : typeof v === 'number' ? [v + 1, v - 1, String(v)]
          : typeof v === 'boolean' ? [!v]
            : [`${v as string}x`, v === x.a ? x.b : x.a];
    for (const [path, value] of Object.entries(base)) {
      if (value === null) {
        // The optional lock deletes: any value but a delete is refused.
        await deny('wrong', `${path} = mid`, { ...base, [path]: x.mid });
        continue;
      }
      if (value === TS) {
        for (const v of wrongs(TS)) await deny('wrong', `${path} = client clock`, { ...base, [path]: v });
        continue;
      }
      const { [path]: _gone, ...rest } = base;
      await deny('path', path, rest);
      await deny('extra', path, { ...base, [path]: { ...value, zz: 1 } });
      for (const [f, v] of Object.entries(value as Record<string, unknown>)) {
        for (const bad of wrongs(v)) await deny('wrong', `${path}/${f} = ${JSON.stringify(bad)}`, { ...base, [path]: { ...value, [f]: bad } });
        const { [f]: _f, ...short } = value as Record<string, unknown>;
        await deny('missing', `${path}/${f}`, { ...base, [path]: short });
      }
    }
    expect(accepted).toEqual([]);
    expect(await state()).toBe(before); // not one byte changed
    expect(await me.update(base)).toBe('ok'); // the untouched update still passes
    console.log(`[A2] denied ${Object.values(tried).reduce((p, n) => p + n, 0)} mutated applies: ${JSON.stringify(tried)}; error text: "${lastError}"`);
  }, 60_000);

  it('denied: no companion alone, no second apply, an outsider; an outsider who is an admin may apply', async () => {
    const x = await seedRanked(s, { claim: FINAL_CLAIM });
    const base = full(x);
    for (const path of Object.keys(base)) {
      if (base[path] === null || path.includes('/ok/')) continue;
      expect(await s.account(x.b).update({ [path]: base[path] }), path).toBe('denied');
    }
    const admin = 'adminsp1';
    await s.put(`admins/${admin}`, true);
    const byOutsider = (by: string) => applyUpdate(x, { by, w: x.a, why: 'game', clear: false });
    expect(await s.account('strangersp1').update(byOutsider('strangersp1'))).toBe('denied');
    expect(await s.account(admin).update({ ...byOutsider(admin), [`rk/pend/${x.a}`]: null, [`rk/pend/${x.b}`]: null })).toBe('ok');
    // Again, with rows built from the new state: applied is write-once.
    const again: World = { ...x, ratings: { [x.a]: await s.get(`ratings/${x.a}`), [x.b]: await s.get(`ratings/${x.b}`) }, wallets: { [x.a]: await s.get(`wallet/${x.a}`), [x.b]: await s.get(`wallet/${x.b}`) },
      pairs: { ab: await s.get(`rk/pair/${x.a}/${x.b}`), ba: await s.get(`rk/pair/${x.b}/${x.a}`) } };
    expect(await s.account(x.a).update(applyUpdate(again, { by: x.a, w: x.a, why: 'game' }))).toBe('denied');
  });

  it('the optional lock deletes: one lock that is gone, or that names a newer match, refuses the whole apply; without it the apply lands', async () => {
    const newer = '-Mp1spikenewermatch1';
    await s.put(`matches/${newer}/meta`, { a: 'someone1', b: 'someone2', mode: 'ranked', v: 2, at: ago(1000) });
    for (const [lock, now] of [['rk/pend/a', null], ['rk/pend/b', null], ['active/b', null], ['rk/pend/a', newer], ['active/b', newer]] as const) {
      const x = await seedRanked(s, { claim: FINAL_CLAIM });
      const path = lock.replace(/[ab]$/, (k) => (k === 'a' ? x.a : x.b));
      await s.put(path, now);
      const { [path]: _lock, ...rest } = full(x);
      expect(await s.account(x.b).update(full(x)), `${lock} is ${now}`).toBe('denied');
      expect(await s.account(x.b).update(rest), `${lock} left out`).toBe('ok');
    }
  });

  it('denied: two matches of one player applied in one update (ratings.m binds a row to one apply)', async () => {
    const x = await seedRanked(s, { claim: FINAL_CLAIM });
    const y = await seedRanked(s, { claim: FINAL_CLAIM });
    // Give y's seat a to x's player a, so both matches involve the same rating row.
    const shared: World = { ...y, a: x.a, meta: { ...y.meta, a: x.a }, ratings: { [x.a]: x.ratings[x.a], [y.b]: y.ratings[y.b] }, names: { ...x.names, ...y.names }, wallets: { [x.a]: null, [y.b]: null }, claim: { ...y.claim!, by: x.a, w: x.a } };
    await s.patch({ [`matches/${y.mid}/meta/a`]: x.a, [`matches/${y.mid}/result/claim/by`]: x.a, [`matches/${y.mid}/result/claim/w`]: x.a });
    const one = applyUpdate(x, { by: x.a, w: x.a, why: 'game' });
    const two = applyUpdate(shared, { by: x.a, w: x.a, why: 'game' });
    expect(await s.account(x.a).update({ ...one, ...two })).toBe('denied');
    expect(await s.account(x.a).update(one)).toBe('ok');
  });

  it('race: both players send the whole apply at once, 10 times; exactly one lands each time', async () => {
    const wins: Record<string, number> = { a: 0, b: 0 };
    for (let i = 0; i < 10; i++) {
      const x = await seedRanked(s, { claim: FINAL_CLAIM });
      const [ra, rb] = await Promise.all([
        s.account(x.a).update(applyUpdate(x, { by: x.a, w: x.a, why: 'game' })),
        s.account(x.b).update(applyUpdate(x, { by: x.b, w: x.a, why: 'game', ok: true })),
      ]);
      expect([ra, rb].sort()).toEqual(['denied', 'ok']);
      wins[ra === 'ok' ? 'a' : 'b']++;
      expect((await s.get(`ratings/${x.a}`)).g).toBe(13);
    }
    console.log(`[A2] race: a won ${wins.a}, b won ${wins.b}`);
  }, 30_000);

  it('a ruling after a dispute: the apply reads ruling.w from NR, in the same update or later; no-contest rulings apply nothing', async () => {
    const admin = 'adminsp1';
    await s.put(`admins/${admin}`, true);
    let logs = 0;
    const ruling = (x: World, w: string) => {
      const log = `-Mp1spikelog${String(++logs).padStart(8, '0')}`;
      return { [`matches/${x.mid}/result/ruling`]: { w, by: admin, at: TS, log }, [`mod/log/${log}`]: { by: admin, act: 'ruling', tgt: x.mid, w, at: TS } };
    };
    const x = await seedRanked(s);
    expect(await s.account(x.b).update(rankedDisputeUpdate(x, x.b))).toBe('ok');
    const apply = (by: string, w: string) => applyUpdate(x, { by, w, why: 'ruled', clear: false });
    expect(await s.account(admin).update({ ...ruling(x, x.b), ...apply(admin, x.a) })).toBe('denied'); // not the ruling's winner
    expect(await s.account(admin).update({ ...ruling(x, ''), ...apply(admin, x.a) })).toBe('denied');
    expect(await s.account(admin).update({ ...ruling(x, x.b), ...apply(admin, x.b) })).toBe('ok');
    expect(await s.get(`history/${x.b}/${x.mid}`)).toMatchObject({ w: true, why: 'ruled', d: stakeFor(0).s });

    const y = await seedRanked(s);
    expect(await s.account(y.b).update(rankedDisputeUpdate(y, y.b))).toBe('ok');
    expect(await s.account(admin).update(ruling(y, y.a))).toBe('ok');
    expect(await s.account(y.b).update(applyUpdate(y, { by: y.b, w: y.a, why: 'ruled', clear: false }))).toBe('ok');
  });

  it('time: 40 applies one after another, against the same 15 paths in a namespace with open rules', async () => {
    const open = await openSpace('a2-open', '{"rules": {".read": true, ".write": true}}');
    const [real, plain, tiny]: number[][] = [[], [], []];
    const bob = s.account('warmupsp1');
    for (let i = 0; i < 10; i++) await bob.update({ 'rate/none': 1 }); // connect and warm the path (denied)
    for (let i = 0; i < 40; i++) {
      const x = await seedRanked(s, { ra: { r: 1200 + 5 * i }, rb: { r: 1200 }, claim: FINAL_CLAIM });
      const upd = full(x);
      const c = s.account(x.b);
      await c.set(`matches/${x.mid}/presence/${x.b}`, { on: true, at: TS }); // connect first, so the handshake isn't timed
      let t = performance.now();
      expect(await c.update(upd)).toBe('ok');
      real.push(performance.now() - t);
      const o = open.guest('opensp1');
      if (i === 0) await o.set('warm', 1);
      t = performance.now();
      await o.update(upd);
      plain.push(performance.now() - t);
      t = performance.now();
      await o.set('one', i);
      tiny.push(performance.now() - t);
      await c.close();
    }
    const bytes = Buffer.byteLength(JSON.stringify(full(await seedRanked(s))));
    console.log(`[A2] apply under the rules: ${stats(real)}; first ${real[0].toFixed(1)} ms\n[A2] same paths, open rules: ${stats(plain)}\n[A2] one-value write, open rules: ${stats(tiny)}\n[A2] payload ${bytes} B`);
    expect(Math.max(...real)).toBeLessThan(200);
  }, 60_000);

  it('denied cleanly when config is missing (season, place, floor, sp), and the emulator keeps answering', async () => {
    for (const gone of ['config/season/k', 'config/elo/place', 'config/elo/floor', 'config/sp/game', 'config/sp/firstWin']) {
      const x = await seedRanked(s, { claim: FINAL_CLAIM });
      const old = await s.get(gone);
      await s.put(gone, null);
      expect(await s.account(x.b).update(full(x)), gone).toBe('denied');
      await s.put(gone, old);
      expect(await s.account(x.b).update(full(x)), `${gone} restored`).toBe('ok');
    }
  });

  it('the window edge inside one update: the same apply is refused before claim.at + window and accepted after', async () => {
    const x = await seedRanked(s);
    const upd = full(x, { by: x.a, ok: false });
    expect(await s.account(x.a).update(upd)).toBe('denied');
    await waitPast(x.claim!.at, W);
    expect(await s.account(x.a).update(upd)).toBe('ok');
  }, 10_000);
});
