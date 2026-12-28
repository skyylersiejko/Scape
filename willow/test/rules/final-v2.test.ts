// FINAL (CONTRACT.md §4.9): when a claim can't be disputed any more. At once for a
// forfeit or a concede, with the ok of the claimer's opponent, or disputeWindowMs
// after the claim. What is final stays final: version 1 also looked at presence,
// which the loser writes, so the loser could reopen a lost game.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appliedPath, claimPath, disputePath, matchPresencePath, okPath, rankedDisputeUpdate, resultDispute, rulingPath, voidPath } from '../../src/net/contract';
import { DB_EMU, L, SKEW, TS, assertFails, assertSucceeds, cast, dig, fresh, logClaim, move, newMid, openSuite, seedMatch, upd, waitPast, type Db, type Suite } from './helpers';

const WINDOW = L.disputeWindowMs;
const ago = (ms: number) => Date.now() - ms;
const dispute = resultDispute({ seq: 1, why: 'claim' }, TS);

describe.skipIf(!DB_EMU)('FINAL: when a claim can no longer be disputed', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('final');
  });
  afterAll(() => s?.close());

  /** A match that a (or b) has just ended with a claim for itself, `age` ms ago. */
  async function claimed(o: { by?: 'a' | 'b'; age?: number; why?: string; presence?: [boolean, number]; mode?: string } = {}) {
    const { a, b } = cast();
    const m = newMid();
    const at = ago(o.age ?? 0);
    const by = o.by === 'b' ? b : a;
    await seedMatch(s, m, { a, b, stage: 'started', presence: o.presence && { b: o.presence } });
    await s.patch({
      [`matches/${m}/meta/mode`]: o.mode ?? 'casual',
      [`matches/${m}/head`]: { seq: 1, by, at, toAct: '', h: dig('s1'), na: 1, nb: 0, ...fresh(at) },
      [claimPath(m)]: { w: by, why: o.why ?? 'game', by, at, seq: 1, h: dig('s1') },
    });
    return { a, b, m, at };
  }
  const disputeBy = (u: string, m: string) => s.as(u).ref(disputePath(m, u)).set(dispute);

  it('allowed inside the window, for either player, whatever the presence of the claimer\'s opponent says', async () => {
    const presences: Array<[boolean, number] | undefined> = [
      undefined,
      [true, ago(10 * L.disputeWindowMs)],
      [true, Date.now()],
      [false, ago(L.abandonMs + SKEW)],
      [false, Date.now()],
    ];
    for (const presence of presences) {
      const g = await claimed({ presence });
      await assertSucceeds(disputeBy(g.b, g.m));
    }
    const g = await claimed();
    await assertSucceeds(disputeBy(g.a, g.m)); // the claimer may withdraw its own claim like this
  });

  it('denied after the window, for both, and still denied when the loser announces its presence again', async () => {
    for (const presence of [undefined, [true, ago(10 * SKEW)], [false, ago(L.abandonMs + SKEW)]] as Array<[boolean, number] | undefined>) {
      const g = await claimed({ age: WINDOW + SKEW, presence });
      await assertFails(disputeBy(g.b, g.m));
      await assertFails(disputeBy(g.a, g.m));
      for (const on of [true, false, true]) {
        await assertSucceeds(s.as(g.b).ref(matchPresencePath(g.m, g.b)).set({ on, at: TS }));
        await assertFails(disputeBy(g.b, g.m));
      }
      expect(await s.get(`matches/${g.m}/result/dispute`)).toBeNull();
    }
  });

  it('server time: a real claim can be disputed until just before disputeWindowMs, and no longer after it', async () => {
    const end = async () => {
      const { a, b } = cast();
      const m = newMid();
      await seedMatch(s, m, { a, b, stage: 'started' });
      await assertSucceeds(upd(s.as(a), move(m, 1, a, '', { claim: logClaim(a, 'game', a, 1) })));
      return { b, m, at: (await s.get(`${claimPath(m)}/at`)) as number };
    };
    const [early, late] = [await end(), await end()];
    await waitPast(early.at, WINDOW - 500, 0);
    await assertSucceeds(disputeBy(early.b, early.m));
    await waitPast(late.at, WINDOW, 100);
    await assertFails(disputeBy(late.b, late.m));
  }, 15_000);

  it('final at once: abandon, noreveal, noancient and concede; not game, afk and time', async () => {
    for (const why of ['abandon', 'noreveal', 'noancient', 'concede']) {
      const g = await claimed({ why, presence: [true, Date.now()] });
      await assertFails(disputeBy(g.b, g.m));
      await assertFails(disputeBy(g.a, g.m));
    }
    for (const why of ['game', 'afk', 'time']) {
      const g = await claimed({ why });
      await assertSucceeds(disputeBy(g.b, g.m));
    }
  });

  it("the ok of the claimer's opponent is final at once; one in the claimer's own place is worth nothing", async () => {
    for (const [by, other] of [['a', 'b'], ['b', 'a']] as const) {
      const g = await claimed({ by });
      await assertFails(s.as(g[by]).ref(okPath(g.m, g[other])).set(TS));
      await assertFails(s.as(g[by]).ref(okPath(g.m, g[by])).set(TS));
      await assertSucceeds(s.as(g[other]).ref(okPath(g.m, g[other])).set(TS));
      await assertFails(disputeBy(g[other], g.m));
      await assertFails(disputeBy(g[by], g.m));
      const h = await claimed({ by });
      await s.put(okPath(h.m, h[by]), Date.now());
      await assertSucceeds(disputeBy(h[other], h.m));
    }
  });

  it('a dispute first: nothing makes the claim final any more, and the other player may still add its own', async () => {
    const g = await claimed({ age: WINDOW - 500 });
    await assertSucceeds(disputeBy(g.b, g.m));
    await assertSucceeds(s.as(g.b).ref(okPath(g.m, g.b)).set(TS)); // too late to count
    await waitPast(g.at, WINDOW);
    await assertFails(s.as(g.b).ref(disputePath(g.m, g.b)).remove());
    await assertSucceeds(disputeBy(g.a, g.m));
  });

  it('a claim without a readable time, damaged by hand, never becomes final by waiting', async () => {
    const g = await claimed({ age: WINDOW + SKEW });
    await s.put(`${claimPath(g.m)}/at`, 'long ago');
    await assertSucceeds(disputeBy(g.b, g.m));
  });

  it('once final, no write by either player reopens it', async () => {
    const g = await claimed({ age: WINDOW + SKEW });
    const r = `matches/${g.m}`;
    const taken: string[] = [];
    for (const me of [g.b, g.a]) {
      const other = me === g.a ? g.b : g.a;
      const writes: Array<[string, Record<string, unknown>]> = [
        ['presence on', { [matchPresencePath(g.m, me)]: { on: true, at: TS } }],
        ['presence off', { [matchPresencePath(g.m, me)]: { on: false, at: TS } }],
        ['presence deleted', { [matchPresencePath(g.m, me)]: null }],
        ["the opponent's presence", { [matchPresencePath(g.m, other)]: { on: false, at: TS } }],
        ['ok', { [okPath(g.m, me)]: TS }],
        ['ok deleted', { [okPath(g.m, me)]: null }],
        ['dispute', { [disputePath(g.m, me)]: dispute }],
        ['dispute, with presence on', { [disputePath(g.m, me)]: dispute, [matchPresencePath(g.m, me)]: { on: true, at: TS } }],
        ['claim written again', { [claimPath(g.m)]: { w: me, why: 'game', by: me, at: TS, seq: 2, h: dig('s2') } }],
        ['claim moved to now', { [`${claimPath(g.m)}/at`]: TS }],
        ['claim deleted', { [claimPath(g.m)]: null }],
        ['claim deleted, with a dispute', { [claimPath(g.m)]: null, [disputePath(g.m, me)]: dispute }],
        ['void', { [voidPath(g.m)]: { why: 'stale', by: me, at: TS } }],
        ['result deleted', { [`${r}/result`]: null }],
        ['match deleted', { [r]: null }],
        ['another mode', { [`${r}/meta/mode`]: 'ranked' }],
        ['one more move', move(g.m, 2, me, other)],
        ['a ruling', { [rulingPath(g.m)]: { w: me, by: me, at: TS, log: newMid() } }],
        ['an apply', { [appliedPath(g.m)]: { w: me, da: 0, db: 0, by: me, at: TS } }],
      ];
      for (const [what, write] of writes) {
        if (await upd(s.as(me), write).then(() => true, () => false)) taken.push(what);
        await assertFails(disputeBy(g.b, g.m));
      }
    }
    expect([...new Set(taken)].sort()).toEqual(['ok', 'presence off', 'presence on']);
    expect((await s.get(`${r}/result/claim`)).w).toBe(g.a);
  });

  it('denied: a second dispute once an admin has ruled', async () => {
    const at = (u: string, g: { a: string; b: string; m: string }): [Db, Record<string, unknown>] => [
      s.asAccount(u),
      rankedDisputeUpdate({ mid: g.m, meta: g, by: u, seq: 1, why: 'claim', first: false, clearPend: false, active: null }, TS),
    ];
    for (const ruled of [false, true]) {
      const g = await claimed({ mode: 'ranked' });
      await s.put(disputePath(g.m, g.b), { seq: 1, why: 'claim', at: Date.now() });
      if (ruled) await s.put(rulingPath(g.m), { w: '', by: 'boss', at: Date.now(), log: newMid() });
      await (ruled ? assertFails : assertSucceeds)(upd(...at(g.a, g)));
    }
  });
});
