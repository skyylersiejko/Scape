// A12 (PLAN §2.4, §3.6, §5.1): mod/disputes/{mid}_{uid}. Does the record see
// result/dispute written in the same update and earlier, is a record without a
// dispute refused, and does a casual dispute still pass on its own?
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { get, increment, ref } from 'firebase/database';
import { DISPUTE_WHYS, disputePath } from '../../src/net/contract';
import { FIXED, p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { DB_EMU, SKEW, TS, ago, awayFromMidnight, closeAll, openSpace, outcome, sleep, utcDay, type Client, type Space } from './helpers';
import { CONFIG, applyUpdate, playerSeed, rankedDisputeUpdate, rating, seedCasual, seedRanked, type World } from './world';

type Upd = Record<string, unknown>;
const key = (mid: string, uid: string) => `mod/disputes/${mid}_${uid}`;
const record = (m: string, u: string, k: 'casual' | 'ranked', o: Upd = {}) => ({ m, u, k, why: 'illegal', seq: 1, at: TS, ...o });
const dispute = (o: Upd = {}) => ({ seq: 1, why: 'illegal', at: TS, ...o });

describe.skipIf(!DB_EMU)('A12 dispute records', () => {
  let s: Space;
  const admin = 'adminsp4';
  beforeAll(async () => {
    await awayFromMidnight(60_000);
    s = await openSpace('a12', p1RulesText(FIXED));
    await s.put('config', { ...CONFIG, limits: { ...CONFIG.limits, dispMs: 0, dispDay: 1e6 } });
    await s.put(`admins/${admin}`, true);
  });
  afterAll(closeAll);

  const stamp = async (uid: string, x: string): Promise<Upd> => {
    await sleep(3);
    const old = await s.get(`rate/${uid}/disp`);
    return { [`rate/${uid}/disp`]: { at: TS, d: utcDay(), n: old ? old.n + 1 : 1, x } };
  };
  /** The real client's form: the opponent's count can't be read, so the server adds one. */
  const rankedUpd = (x: World, me: string, first = true): Upd => {
    const full = rankedDisputeUpdate(x, me) as Upd;
    const plus = { n: increment(1), m: x.mid };
    if (first) return { ...full, [`rk/dz/${x.a}`]: plus, [`rk/dz/${x.b}`]: plus };
    return { [disputePath(x.mid, me)]: full[disputePath(x.mid, me)], [key(x.mid, me)]: full[key(x.mid, me)] };
  };

  it('ranked: the record sees the dispute of the same update; every part needs every other', async () => {
    const x = await seedRanked(s);
    const me = s.account(x.b);
    await s.put(`rk/dz/${x.a}`, { n: 2, m: 'older' }); // not readable by b
    expect(await outcome(get(ref(me.db, `rk/dz/${x.a}`)))).toBe('denied');
    const full = rankedUpd(x, x.b);
    expect(Object.keys(full)).toHaveLength(6);
    for (const path of Object.keys(full)) {
      const { [path]: _out, ...rest } = full;
      expect(await me.update(rest), `without ${path}`).toBe('denied');
      expect(await me.update({ [path]: full[path] }), `only ${path}`).toBe('denied');
    }
    const K = key(x.mid, x.b);
    const row = full[K] as Upd;
    for (const bad of [{ u: x.a }, { k: 'casual' }, { m: '-Mp1spikeanothermatch' }, { at: ago(SKEW) }, { at: Date.now() + SKEW }, { seq: 1.5 }, { why: 'because' }, { note: 'x' }, { rv: { by: x.b, r: 'upheld', at: TS, log: 'x' } }]) {
      expect(await me.update({ ...full, [K]: { ...row, ...bad } }), JSON.stringify(bad)).toBe('denied');
    }
    const { [K]: _k, ...noRecord } = full;
    expect(await me.update({ ...noRecord, [key(x.mid, x.a)]: row }), "the other player's key").toBe('denied');
    expect(await me.update({ ...full, [`rk/dz/${x.a}`]: { n: increment(2), m: x.mid } }), 'two counts at once').toBe('denied');
    expect(await me.update({ ...full, [`rk/dz/${x.a}`]: { n: 1, m: x.mid } }), 'a guessed count').toBe('denied');
    expect(await me.update(full)).toBe('ok');
    expect([(await s.get(`rk/dz/${x.a}/n`)), (await s.get(`rk/dz/${x.b}/n`))]).toEqual([3, 1]);
    expect(await me.set(K, row), 'again').toBe('denied');
    expect(await me.set(K, null), 'deleted').toBe('denied');
    const read = (c: Client) => outcome(get(ref(c.db, K)));
    expect([await read(me), await read(s.account(x.a)), await read(s.account(admin))]).toEqual(['ok', 'denied', 'ok']);
  });

  it("ranked: the second player's dispute needs only its own record, and can't count twice", async () => {
    const x = await seedRanked(s);
    expect(await s.account(x.b).update(rankedUpd(x, x.b))).toBe('ok');
    const me = s.account(x.a);
    expect(await me.update(rankedUpd(x, x.a)), 'with the counts again').toBe('denied');
    expect(await me.set(disputePath(x.mid, x.a), dispute()), 'without a record').toBe('denied');
    expect(await me.update(rankedUpd(x, x.a, false))).toBe('ok');
    expect([(await s.get(`rk/dz/${x.a}/n`)), (await s.get(`rk/dz/${x.b}/n`))]).toEqual([1, 1]);
  });

  it('casual: the dispute passes alone, for guests and accounts, with every reason', async () => {
    for (const why of DISPUTE_WHYS) {
      const g = await seedCasual(s);
      expect(await s.guest(g.b).set(disputePath(g.mid, g.b), dispute({ why })), why).toBe('ok');
      expect(await s.account(g.a).set(disputePath(g.mid, g.a), dispute({ why })), why).toBe('ok');
    }
  });

  it('casual: the record comes with the dispute or after it, never before; it needs an account and a fresh stamp', async () => {
    // Two guests: no record, and nothing lost.
    const g = await seedCasual(s);
    const put = async (c: Client, uid: string, mid: string, more: Upd = {}) => c.update({ [key(mid, uid)]: record(mid, uid, 'casual'), ...(await stamp(uid, mid)), ...more });
    expect(await s.guest(g.b).set(disputePath(g.mid, g.b), dispute())).toBe('ok');
    expect(await put(s.guest(g.b), g.b, g.mid), 'two guests').toBe('denied');
    // An account: refused before its dispute, then in the same update.
    const h = await seedCasual(s);
    const me = s.account(h.b);
    expect(await put(me, h.b, h.mid), 'no dispute yet').toBe('denied');
    expect(await me.update({ [key(h.mid, h.b)]: record(h.mid, h.b, 'casual'), [disputePath(h.mid, h.b)]: dispute() }), 'no stamp').toBe('denied');
    expect(await me.update({ [key(h.mid, h.b)]: record(h.mid, h.b, 'casual'), [disputePath(h.mid, h.b)]: dispute(), ...(await stamp(h.b, g.mid)) }), 'a stamp for another match').toBe('denied');
    expect(await put(me, h.b, h.mid, { [disputePath(h.mid, h.b)]: dispute() }), 'same update').toBe('ok');
    // Later, after the dispute went alone.
    const i = await seedCasual(s);
    expect(await s.account(i.b).set(disputePath(i.mid, i.b), dispute())).toBe('ok');
    expect(await s.account(i.b).set(key(i.mid, i.b), record(i.mid, i.b, 'casual')), 'no stamp').toBe('denied');
    expect(await put(s.account(i.b), i.b, i.mid), 'later').toBe('ok');
    expect(await put(s.account(i.a), i.a, i.mid), 'the opponent, who did not dispute').toBe('denied');
    expect(await s.account('strangersp6').update({ [key(i.mid, 'strangersp6')]: record(i.mid, 'strangersp6', 'casual'), ...(await stamp('strangersp6', i.mid)) }), 'a stranger').toBe('denied');
    // A guest against an account: only if that account has a username.
    const j = await seedCasual(s);
    const guest = s.guest(j.b);
    expect(await guest.set(disputePath(j.mid, j.b), dispute())).toBe('ok');
    expect(await put(guest, j.b, j.mid), 'the opponent has no username').toBe('denied');
    await s.patch(playerSeed(j.a, 'Named_1', rating()));
    expect(await put(guest, j.b, j.mid), 'the opponent has one').toBe('ok');
  });

  it('diagnostics and review: each once, after the record; bad diagnostics never reach the dispute', async () => {
    const x = await seedRanked(s);
    const me = s.account(x.b);
    const K = key(x.mid, x.b);
    const diag = { v: 2, hp: 'h9', hx: 'h8', d: 'seq 9: life 12 vs 13', ua: 'test', cv: '1.0' };
    expect(await me.set(`${K}/x`, diag), 'before the record').toBe('denied');
    expect(await me.update(rankedUpd(x, x.b))).toBe('ok');
    for (const bad of [{ ...diag, d: 'x'.repeat(201) }, { ...diag, v: '2' }, { ...diag, more: 1 }, 'text', 7]) expect(await me.set(`${K}/x`, bad), JSON.stringify(bad).slice(0, 40)).toBe('denied');
    for (const c of [s.account(x.a), s.account(admin)]) expect(await c.set(`${K}/x`, diag)).toBe('denied');
    expect(await me.set(`${K}/x`, diag)).toBe('ok');
    expect(await me.set(`${K}/x`, { v: 2 }), 'twice').toBe('denied');
    const log = '-Mp1spikereviewlog01';
    const review = (by: string) => ({ [`${K}/rv`]: { by, r: 'upheld', at: TS, log }, [`mod/log/${log}`]: { by, act: 'review', tgt: `${x.mid}_${x.b}`, at: TS } });
    await s.put('mods/modsp1', true);
    for (const by of [x.b, x.a, 'modsp1']) expect(await s.account(by).update(review(by)), by).toBe('denied');
    expect(await s.account(admin).set(`${K}/rv`, { by: admin, r: 'upheld', at: TS, log }), 'no log entry').toBe('denied');
    expect(await s.account(admin).update(review(admin))).toBe('ok');
    expect(await s.account(admin).set(`${K}/rv`, { by: admin, r: 'rejected', at: TS, log }), 'twice').toBe('denied');
  });

  it('HOLES in the sketch as planned: a forged review locks the admin out, and nodes with only optional fields take a bare string', async () => {
    for (const [options, want] of [[{ noopDelete: true, rowChecks: true }, 'ok'], [FIXED, 'denied']] as const) {
      const t = await openSpace(options === FIXED ? 'a12-fixed' : 'a12-plan', p1RulesText(options));
      await t.put('config', CONFIG);
      await t.put(`admins/${admin}`, true);
      const x = await seedRanked(t);
      const me = t.account(x.b);
      const K = key(x.mid, x.b);
      const full = rankedUpd(x, x.b);
      const forged = { by: x.b, r: 'upheld', at: TS, log: 'x' };
      expect(await me.update({ ...full, [K]: { ...(full[K] as Upd), rv: forged } }), 'a review inside the new record').toBe(want);
      if (want === 'denied') expect(await me.update(full)).toBe('ok');
      const log = '-Mp1spikereviewlog02';
      const review = { [`${K}/rv`]: { by: admin, r: 'rejected', at: TS, log }, [`mod/log/${log}`]: { by: admin, act: 'review', tgt: `${x.mid}_${x.b}`, at: TS } };
      expect(await t.account(admin).update(review), "the admin's own review").toBe(want === 'ok' ? 'denied' : 'ok');
      // 5,000 characters where the longest field allows 200.
      expect(await me.set(`${K}/x`, 'x'.repeat(5_000)), 'diagnostics as one string').toBe(want);
      if (want === 'denied') expect(await me.set(`${K}/x`, { v: 2 })).toBe('ok');
      expect(await me.set(`prefs/${x.b}`, 'x'.repeat(5_000)), 'prefs as one string').toBe(want);
      expect([await me.set(`prefs/${x.b}`, { frOff: true }), await me.set(`prefs/${x.b}`, null)]).toEqual(['ok', 'ok']);
    }
  });

  it('information: after a ruling, and even after its apply, the other player can still add a dispute; nothing but the admin list changes', async () => {
    const x = await seedRanked(s);
    expect(await s.account(x.b).update(rankedUpd(x, x.b))).toBe('ok');
    const log = '-Mp1spikerulinglog01';
    const ruling = { [`matches/${x.mid}/result/ruling`]: { w: x.a, by: admin, at: TS, log }, [`mod/log/${log}`]: { by: admin, act: 'ruling', tgt: x.mid, w: x.a, at: TS } };
    expect(await s.account(admin).update({ ...ruling, ...applyUpdate(x, { by: admin, w: x.a, why: 'ruled', clear: false }) })).toBe('ok');
    const before = await Promise.all(['ratings', 'wallet', 'rk', 'history'].map((p) => s.get(p)));
    const late = await s.account(x.a).update(rankedUpd(x, x.a, false));
    console.log(`[A12] a second dispute after the ruling was applied: ${late}`);
    expect(await Promise.all(['ratings', 'wallet', 'rk', 'history'].map((p) => s.get(p)))).toEqual(before);
    expect(late).toBe('ok');
  });

  it('the suggested extra term (!result/ruling) closes that, and leaves every earlier dispute alone', async () => {
    const tree = JSON.parse(p1RulesText(FIXED));
    const $uid = tree.rules.matches.$m.result.dispute.$uid;
    const term = "!root.child('matches/' + $m + '/result/ruling').exists()";
    $uid['.write'] += ` && ${term}`;
    await s.rules(JSON.stringify(tree));
    const x = await seedRanked(s);
    expect(await s.account(x.b).update(rankedUpd(x, x.b))).toBe('ok');
    const y = await seedRanked(s);
    expect(await s.account(y.b).update(rankedUpd(y, y.b))).toBe('ok');
    expect(await s.account(y.a).update(rankedUpd(y, y.a, false))).toBe('ok');
    const log = '-Mp1spikerulinglog02';
    expect(await s.account(admin).update({ [`matches/${x.mid}/result/ruling`]: { w: '', by: admin, at: TS, log }, [`mod/log/${log}`]: { by: admin, act: 'ruling', tgt: x.mid, w: '', at: TS } })).toBe('ok');
    expect(await s.account(x.a).update(rankedUpd(x, x.a, false))).toBe('denied');
    console.log(`[A12] the extra term costs ${term.length + 4} B`);
    await s.rules(p1RulesText(FIXED));
  });
});
