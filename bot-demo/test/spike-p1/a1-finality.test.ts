// A1 (PLAN §3.3, §5.1): finality must be monotonic. After claim.at +
// disputeWindowMs a dispute is refused for good, even right after the loser
// re-announces match presence (protocol review, finding P2); inside the window
// it is allowed whatever presence says; ok + apply land in one update.
//
// `probe/final/{mid}` is a spike-only read rule holding the same FINAL v2
// expression as the dispute rule, so a test can ask the server "is it final?".
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { get, ref } from 'firebase/database';
import { TEST_LIMITS, disputePath, matchPresencePath } from '../../src/net/contract';
import { buildRulesText } from '../../tools/rules/lib/rules.mjs';
import { finalProbe, p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { DB_EMU, SKEW, TS, ago, awayFromMidnight, closeAll, lastError, openSpace, outcome, sleep, waitPast, type Client, type Outcome, type Space } from './helpers';
import { CONFIG, L, applyUpdate, rankedDisputeUpdate, seedCasual, seedRanked, type World } from './world';

const W = L.disputeWindowMs;
const dispute = (why = 'claim', seq = 1) => ({ seq, why, at: TS });

describe.skipIf(!DB_EMU)('A1 control: the Phase 0 rules let the loser reopen a final claim (finding P2)', () => {
  let s: Space;
  beforeAll(async () => {
    s = await openSpace('a1-v1', buildRulesText({ limits: TEST_LIMITS }));
  });
  afterAll(closeAll);

  it('FINAL 3 (away for abandonMs) and FINAL 4 (online and silent for confirmMs): refused, then accepted after one presence write', async () => {
    for (const presence of [
      [false, ago(TEST_LIMITS.abandonMs + SKEW)],
      [true, ago(TEST_LIMITS.confirmMs + 2 * SKEW)],
    ] as Array<[boolean, number]>) {
      const g = await seedCasual(s, { v: 1, claimAt: ago(TEST_LIMITS.confirmMs + SKEW), presence });
      const bob = s.guest(g.b);
      expect(await bob.set(disputePath(g.mid, g.b), dispute())).toBe('denied');
      expect(await bob.set(matchPresencePath(g.mid, g.b), { on: true, at: TS })).toBe('ok');
      expect(await bob.set(disputePath(g.mid, g.b), dispute())).toBe('ok');
    }
  });
});

describe.skipIf(!DB_EMU)('A1 FINAL v2 is monotonic', () => {
  let s: Space;
  beforeAll(async () => {
    s = await openSpace('a1-v2', p1RulesText({ extra: finalProbe() }));
    await s.put('config', CONFIG);
  });
  afterAll(closeAll);

  const isFinal = (c: Client, mid: string): Promise<boolean> => outcome(get(ref(c.db, `probe/final/${mid}`))).then((r) => r === 'ok');

  it('after the window: refused, and still refused right after presence is re-announced (on, off, on again)', async () => {
    for (const presence of [
      [false, ago(L.abandonMs + SKEW)],
      [true, ago(10 * SKEW)],
      undefined,
    ] as Array<[boolean, number] | undefined>) {
      const g = await seedCasual(s, { claimAt: ago(W - 1500), presence });
      const bob = s.guest(g.b);
      expect(await isFinal(bob, g.mid)).toBe(false);
      await waitPast(g.claimAt, W);
      expect(await bob.set(disputePath(g.mid, g.b), dispute())).toBe('denied');
      for (const on of [true, false, true]) {
        expect(await bob.set(matchPresencePath(g.mid, g.b), { on, at: TS })).toBe('ok');
        expect(await isFinal(bob, g.mid)).toBe(true);
        expect(await bob.set(disputePath(g.mid, g.b), dispute())).toBe('denied');
      }
      expect(await s.get(`matches/${g.mid}/result/dispute`)).toBeNull();
    }
    expect(lastError).toMatch(/PERMISSION_DENIED/);
  }, 20_000);

  it('inside the window: allowed whatever presence says', async () => {
    const rows: Array<[boolean, number] | undefined> = [
      undefined,
      [true, ago(10 * L.confirmMs)],
      [true, Date.now()],
      [false, ago(L.abandonMs + SKEW)],
      [false, Date.now()],
    ];
    for (const presence of rows) {
      const g = await seedCasual(s, { presence });
      expect(await s.guest(g.b).set(disputePath(g.mid, g.b), dispute())).toBe('ok');
    }
  });

  it('server time: a real claim, disputed 1.5 s later (allowed) and 2.1 s later (refused)', async () => {
    const [g1, g2] = [await seedCasual(s, { claim: false }), await seedCasual(s, { claim: false })];
    for (const g of [g1, g2]) {
      // Bob holds the turn and ends the game himself, naming Ann (the plan's ending move).
      await s.put(`matches/${g.mid}/head/toAct`, g.b);
      const at = { [`matches/${g.mid}/actions/s000002`]: { n: 2, by: g.b, t: 'passPriority', a: '{"t":"passPriority"}', at: TS, h: 'h2' } };
      const head = { seq: 2, by: g.b, at: TS, toAct: '', h: 'h2', na: 1, nb: 1, ws: TS };
      expect(
        await s.guest(g.b).update({ ...at, [`matches/${g.mid}/head`]: head, [`matches/${g.mid}/result/claim`]: { w: g.b, why: 'game', by: g.b, at: TS, seq: 2, h: 'h2' } }),
      ).toBe('ok');
    }
    const at1 = (await s.get(`matches/${g1.mid}/result/claim/at`)) as number;
    const at2 = (await s.get(`matches/${g2.mid}/result/claim/at`)) as number;
    await waitPast(at1, W - 500, 0);
    const late = Date.now() - at1;
    expect(await s.guest(g1.a).set(disputePath(g1.mid, g1.a), dispute())).toBe('ok');
    await waitPast(at2, W, 100);
    expect(await s.guest(g2.a).set(disputePath(g2.mid, g2.a), dispute())).toBe('denied');
    console.log(`[A1] window ${W} ms: dispute ${late} ms after claim.at accepted, ${Date.now() - at2} ms after refused`);
  }, 20_000);

  it('final at once: abandon, noreveal, noancient and concede refuse a dispute by either player; game and afk do not', async () => {
    for (const why of ['abandon', 'noreveal', 'noancient', 'concede']) {
      const g = await seedCasual(s, { why, presence: [true, Date.now()] });
      expect(await s.guest(g.b).set(disputePath(g.mid, g.b), dispute())).toBe('denied');
      expect(await s.guest(g.a).set(disputePath(g.mid, g.a), dispute())).toBe('denied');
    }
    for (const why of ['game', 'afk']) {
      const g = await seedCasual(s, { why });
      expect(await s.guest(g.b).set(disputePath(g.mid, g.b), dispute())).toBe('ok');
    }
  });

  it("ok makes it final at once and for good; the claimer can't write the opponent's ok", async () => {
    const g = await seedCasual(s);
    expect(await s.guest(g.a).set(`matches/${g.mid}/result/ok/${g.b}`, TS)).toBe('denied');
    expect(await s.guest(g.a).set(`matches/${g.mid}/result/ok/${g.a}`, TS)).toBe('denied');
    expect(await isFinal(s.guest(g.b), g.mid)).toBe(false);
    expect(await s.guest(g.b).set(`matches/${g.mid}/result/ok/${g.b}`, TS)).toBe('ok');
    expect(await isFinal(s.guest(g.b), g.mid)).toBe(true);
    expect(await s.guest(g.b).set(`matches/${g.mid}/result/ok/${g.b}`, null)).toBe('denied');
    expect(await s.guest(g.b).set(disputePath(g.mid, g.b), dispute())).toBe('denied');
  });

  it('a dispute first: never final again, not after the window, not with ok', async () => {
    const x = await seedRanked(s);
    const bob = s.account(x.b);
    expect(await bob.update(rankedDisputeUpdate(x, x.b))).toBe('ok');
    expect(await bob.set(`matches/${x.mid}/result/ok/${x.b}`, TS)).toBe('ok');
    expect(await isFinal(bob, x.mid)).toBe(false);
    await waitPast(x.claim!.at, W);
    expect(await isFinal(bob, x.mid)).toBe(false);
    expect(await s.account(x.a).update(applyUpdate(x, { by: x.a, w: x.a, why: 'game' }))).toBe('denied');
    expect(await bob.set(`matches/${x.mid}/result/dispute/${x.b}`, null)).toBe('denied');
  }, 15_000);

  // Every write either player could try on the match, as [label, path -> value].
  const hostile = (x: World, me: string): Array<[string, Record<string, unknown>]> => {
    const r = `matches/${x.mid}`;
    const other = me === x.a ? x.b : x.a;
    return [
      ['presence on', { [`${r}/presence/${me}`]: { on: true, at: TS } }],
      ['presence off', { [`${r}/presence/${me}`]: { on: false, at: TS } }],
      ['presence deleted', { [`${r}/presence/${me}`]: null }],
      ['opponent presence', { [`${r}/presence/${other}`]: { on: false, at: TS } }],
      ['ok', { [`${r}/result/ok/${me}`]: TS }],
      ['ok deleted', { [`${r}/result/ok/${me}`]: null }],
      ['dispute, all companions', rankedDisputeUpdate(x, me)],
      ['dispute + presence on', { ...rankedDisputeUpdate(x, me), [`${r}/presence/${me}`]: { on: true, at: TS } }],
      ['claim rewritten', { [`${r}/result/claim`]: { w: me, why: 'game', by: me, at: TS, seq: 9, h: 'h9' } }],
      ['claim.at moved', { [`${r}/result/claim/at`]: TS }],
      ['claim deleted', { [`${r}/result/claim`]: null }],
      ['claim deleted + dispute', { [`${r}/result/claim`]: null, ...rankedDisputeUpdate(x, me) }],
      ['void', { [`${r}/result/void`]: { why: 'stale', by: me, at: TS } }],
      ['result deleted', { [`${r}/result`]: null }],
      ['match deleted', { [r]: null }],
      ['meta.mode', { [`${r}/meta/mode`]: 'casual' }],
      ['next move', {
        [`${r}/actions/s000010`]: { n: 10, by: me, t: 'passPriority', a: '{"t":"passPriority"}', at: TS, h: 'h10' },
        [`${r}/head`]: { seq: 10, by: me, at: TS, toAct: other, h: 'h10', na: 5, nb: 4, ws: TS },
      }],
      ['ruling by a player', { [`${r}/result/ruling`]: { w: me, by: me, at: TS, log: '-Mp1spikelog00000001' } }],
    ];
  };

  it('once final, no write by either player reopens it: 18 kinds each, then the apply still lands', async () => {
    const x = await seedRanked(s, { claim: { at: ago(W + SKEW) } });
    const accepted: string[] = [];
    for (const me of [x.b, x.a]) {
      const c = s.account(me);
      for (const [label, upd] of hostile(x, me)) {
        if ((await c.update(upd)) === 'ok') accepted.push(label);
        expect(await isFinal(c, x.mid), label).toBe(true);
      }
    }
    // Only presence and the loser's own (late) ok are legal writes at this point.
    expect([...new Set(accepted)].sort()).toEqual(['ok', 'presence off', 'presence on']);
    expect(await s.get(`matches/${x.mid}/result/dispute`)).toBeNull();
    await awayFromMidnight();
    expect(await s.account(x.a).update(applyUpdate(x, { by: x.a, w: x.a, why: 'game' }))).toBe('ok');
  }, 30_000);

  it('random walk: 8 matches, 30 random writes each across the window edge; FINAL never goes from true to false', async () => {
    let seed = 20261217;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    let flips = 0;
    let writes = 0;
    const ends = { final: 0, disputed: 0 };
    for (let i = 0; i < 8; i++) {
      const x = await seedRanked(s, { claim: { at: ago(W - 250 - rnd(250)) } }); // the edge falls inside the walk
      let was = false;
      for (let k = 0; k < 30; k++) {
        const me = rnd(2) ? x.a : x.b;
        const list = hostile(x, me).filter(([label]) => i % 2 === 0 || !label.startsWith('dispute')); // half the walks never dispute
        const [label, upd] = list[rnd(list.length)];
        await s.account(me).update(upd);
        writes++;
        const is = await isFinal(s.account(me), x.mid);
        if (is && !was) flips++;
        if (was) expect(is, `match ${i}, write ${k}: ${label}`).toBe(true);
        was = is;
        await sleep(15);
      }
      const disputed = (await s.get(`matches/${x.mid}/result/dispute`)) !== null;
      expect(was && disputed).toBe(false);
      ends[disputed ? 'disputed' : 'final']++;
    }
    console.log(`[A1] random walk: ${writes} writes, FINAL false->true ${flips} times, true->false 0 times; ended ${JSON.stringify(ends)}`);
    expect(flips).toBe(ends.final);
    expect(ends.final).toBeGreaterThan(0);
    expect(ends.disputed).toBeGreaterThan(0);
  }, 60_000);

  describe('ok + apply in one update', () => {
    beforeAll(() => awayFromMidnight(60_000));
    const tryApply = async (x: World, by: string, o: { ok?: boolean } = {}): Promise<Outcome> =>
      s.account(by).update(applyUpdate(x, { by, w: x.claim!.w, why: x.claim!.why, ...o }));

    it("allowed inside the window for the claimer's opponent; FINAL is read post-write", async () => {
      const x = await seedRanked(s);
      expect(await isFinal(s.account(x.b), x.mid)).toBe(false);
      expect(await tryApply(x, x.b, { ok: true })).toBe('ok');
      const res = await s.get(`matches/${x.mid}/result`);
      expect(res.applied).toMatchObject({ w: x.a, da: x.meta.sa, db: -x.meta.sa, by: x.b });
      expect(res.applied.at).toBe(res.ok[x.b]);
      expect(await s.get(`rk/pend/${x.a}`)).toBeNull();
    });

    it('denied inside the window without ok, with ok by the claimer, or together with a dispute', async () => {
      const x = await seedRanked(s);
      expect(await tryApply(x, x.b)).toBe('denied');
      expect(await tryApply(x, x.a)).toBe('denied');
      expect(await tryApply(x, x.a, { ok: true })).toBe('denied'); // ok/{claimer}
      const forged = { ...applyUpdate(x, { by: x.a, w: x.a, why: 'game' }), [`matches/${x.mid}/result/ok/${x.b}`]: TS };
      expect(await s.account(x.a).update(forged)).toBe('denied');
      const both = { ...applyUpdate(x, { by: x.b, w: x.a, why: 'game', ok: true }), ...rankedDisputeUpdate(x, x.b) };
      expect(await s.account(x.b).update(both)).toBe('denied');
      expect(await s.get(`matches/${x.mid}/result/applied`)).toBeNull();
      expect(await s.get(`matches/${x.mid}/result/ok`)).toBeNull();
    });

    it('allowed for the claimer alone once the window has passed', async () => {
      const x = await seedRanked(s);
      await waitPast(x.claim!.at, W);
      expect(await tryApply(x, x.a)).toBe('ok');
      expect(await s.account(x.b).update(rankedDisputeUpdate(x, x.b))).toBe('denied');
    }, 15_000);
  });
});
