// The apply (CONTRACT.md §4.9 `applied`, §4.12, §6.12): the one update that changes
// both ratings after a ranked match. Whole, once, only when the match is decided,
// and only with the values that follow from it, whoever sends it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CLAIM_WHYS,
  HISTORY_WHYS,
  activePath,
  appliedPath,
  applyUpdate,
  claimPath,
  headPath,
  historyPath,
  historyRowPath,
  leaderboardRowPath,
  moveUpdate,
  okAndApplyUpdate,
  okPath,
  ratingPath,
  resultPath,
  rkPairPath,
  rkPendPath,
  rulingPath,
  utcDay,
  walletPath,
  type ApplyInputs,
  type ClaimWhy,
  type RatingRow,
} from '../../src/net/contract';
import { rankedBanPath } from '../../src/net/social-contract';
import { DB_EMU, L, SKEW, TS, assertFails, assertSucceeds, dig, fresh, newMid, openSuite, payload, uid, upd, waitPast, type Db, type Suite } from './helpers';
import { CONFIG, SEASON, applyInputs, attempt, awayFromMidnight, byField, changed, endedMatch, rankedMatch, rated, today, withConfig, without, type ClaimSeed, type RankedMatch, type RankedSeed, type Rated } from './ranked-world';

const FINAL = { age: L.disputeWindowMs + SKEW };
const bump = (v: unknown, by: number): unknown => (typeof v === 'number' ? v + by : v);

describe.skipIf(!DB_EMU)('the apply', () => {
  let s: Suite;
  let boss: { uid: string; db: Db };
  beforeAll(async () => {
    await awayFromMidnight(120_000);
    s = await openSuite('apply');
    await s.seedConfig();
    boss = { uid: uid('boss'), db: s.anon() };
    boss.db = await s.asAdmin(boss.uid);
  }, 180_000);
  afterAll(() => s?.close());

  const send = (by: { db: Db }, update: Record<string, unknown>) => attempt(upd(by.db, update));
  const apply = async (g: RankedMatch, by: { uid: string; db: Db }, o: Partial<ApplyInputs> = {}) => send(by, applyUpdate(await applyInputs(g, by, o), TS));
  /** Everything an apply may change, for both players. */
  const rows = async (g: RankedMatch) => {
    const of = async (p: Rated, o: Rated) => ({
      rating: await s.get(ratingPath(p.uid)),
      history: await s.get(historyRowPath(p.uid, g.mid)),
      pair: await s.get(rkPairPath(p.uid, o.uid)),
      wallet: await s.get(walletPath(p.uid)),
      board: await s.get(leaderboardRowPath(SEASON, p.uid)),
    });
    return { applied: await s.get(appliedPath(g.mid)), a: await of(g.a, g.b), b: await of(g.b, g.a) };
  };

  it('the worked example of §6.12: every row that follows from the meta, the claim and the old rows, and no other', async () => {
    const day = today();
    const g = await endedMatch(s, {
      a: { r: 1250, g: 14, w: 8, l: 6, st: 2, bs: 3, best: 1262, dd: day, dn: 3 },
      b: { r: 1180, g: 30, w: 14, l: 16, st: -1, bs: 4, best: 1201, dd: day - 1, dn: 4 },
      wallets: { a: { sp: 90, fw: day, m: newMid() } },
      pairs: { d: day, n: 1, m: newMid() },
      w: 'b',
      by: 'b',
      ...FINAL,
    });
    expect(g.meta).toMatchObject({ sa: 13, sb: 19, pl: false });
    expect(await apply(g, g.a)).toBe('accepted');
    const after = await rows(g);
    const { at } = after.applied;
    expect(Math.abs(Date.now() - at)).toBeLessThan(5_000);
    const m = g.mid;
    expect(after).toEqual({
      applied: { w: g.b.uid, da: -19, db: 19, by: g.a.uid, at },
      a: {
        rating: { r: 1231, g: 15, w: 8, l: 7, st: -1, bs: 3, best: 1262, dd: day, dn: 4, at, m },
        history: { o: g.b.uid, n: g.b.n, w: false, d: -19, r: 1231, why: 'game', at },
        pair: { d: day, n: 2, m },
        wallet: { sp: 100, fw: day, m },
        board: { r: 1231, n: g.a.n },
      },
      b: {
        rating: { r: 1199, g: 31, w: 15, l: 16, st: 1, bs: 4, best: 1201, dd: day, dn: 1, at, m },
        history: { o: g.a.uid, n: g.a.n, w: true, d: 19, r: 1199, why: 'game', at },
        pair: { d: day, n: 2, m },
        wallet: { sp: 40, fw: day, m },
        board: { r: 1199, n: g.b.n },
      },
    });
    expect([await s.get(rkPendPath(g.a.uid)), await s.get(rkPendPath(g.b.uid)), await s.get(activePath(g.a.uid)), await s.get(activePath(g.b.uid))]).toEqual([null, null, null, m]);
  });

  it('the numbers in every case: winner and seat, streaks, bests, the floor, placement, a new day', async () => {
    const day = today();
    type Case = [what: string, a: Partial<RatingRow>, b: Partial<RatingRow>, w: 'a' | 'b', expect: { a: Partial<RatingRow>; b: Partial<RatingRow>; boards: [boolean, boolean] }];
    const cases: Case[] = [
      ['a wins again and has a new best', { r: 1262, st: 3, bs: 3 }, { r: 1262, st: -4 }, 'a', { a: { r: 1278, st: 4, bs: 4, best: 1278 }, b: { r: 1246, st: -5, bs: 3, best: 1262 }, boards: [true, true] }],
      ['b ends both streaks', { st: 7, bs: 9 }, { st: -1, bs: 0 }, 'b', { a: { r: 1184, st: -1, bs: 9 }, b: { r: 1216, st: 1, bs: 1 }, boards: [true, true] }],
      ['the first games of a day', { dd: day - 1, dn: 3 }, { dd: 0, dn: 0 }, 'a', { a: { dd: day, dn: 1 }, b: { dd: day, dn: 1 }, boards: [true, true] }],
      ['the floor stops the loser', { r: 110, g: 20 }, { r: 112, g: 20 }, 'b', { a: { r: 100 }, b: { r: 128 }, boards: [true, true] }],
      ['a below the floor comes back to it', { r: 90, g: 20 }, { r: 100, g: 20 }, 'b', { a: { r: 100 }, b: { r: 116 }, boards: [true, true] }],
      ['nobody moves while b is in placement, and b has no board row', { r: 1300 }, { r: 1200, g: 0, w: 0, l: 0, st: 0, bs: 0, best: 1200 }, 'b', { a: { r: 1300, g: 13, l: 7 }, b: { r: 1200, g: 1, w: 1, st: 1, bs: 1, best: 1200 }, boards: [true, false] }],
      ['the game that ends placement gives the first board row', { r: 1200, g: CONFIG.elo.place - 1 }, { r: 1200 }, 'a', { a: { r: 1200, g: CONFIG.elo.place }, b: { r: 1200 }, boards: [true, true] }],
    ];
    for (const [what, a, b, w, want] of cases) {
      const g = await endedMatch(s, { a, b, w, by: w, ...FINAL });
      expect([what, await apply(g, g[w])]).toEqual([what, 'accepted']);
      const after = await rows(g);
      expect([what, after.a.rating]).toEqual([what, expect.objectContaining(want.a)]);
      expect([what, after.b.rating]).toEqual([what, expect.objectContaining(want.b)]);
      expect([what, after.a.board !== null, after.b.board !== null]).toEqual([what, ...want.boards]);
      // History has the real change, so the floor and placement show.
      expect([what, after.a.history.d, after.b.history.d]).toEqual([what, after.a.rating.r - g.a.rating.r, after.b.rating.r - g.b.rating.r]);
    }
  });

  describe('who, when and how often', () => {
    it('allowed: the winner, the loser or an admin; denied: another player, a mod, a stranger, and a signature that is not their own', async () => {
      for (const who of ['a', 'b'] as const) {
        const g = await endedMatch(s, FINAL);
        expect(await apply(g, g[who])).toBe('accepted');
      }
      const g = await endedMatch(s, FINAL);
      const other = await rated(s, 'carol');
      const mod = { uid: uid('mod'), db: s.anon() };
      mod.db = await s.asMod(mod.uid);
      const input = await applyInputs(g, boss);
      for (const x of [other, mod]) expect(await send(x, applyUpdate({ ...input, by: x.uid }, TS))).toBe('denied');
      expect(await send({ db: s.anon() }, applyUpdate(input, TS))).toBe('denied');
      expect(await send(other, applyUpdate(input, TS))).toBe('denied'); // says it is the admin
      expect(await send(g.a, applyUpdate({ ...input, by: g.b.uid }, TS))).toBe('denied');
      expect(await send(boss, applyUpdate(input, TS))).toBe('accepted');
    });

    it('denied before the claim is final: nobody can apply it, with or without a false ok; the opponent of the claimer applies with its ok', async () => {
      const g = await endedMatch(s);
      for (const p of [g.a, g.b]) expect(await apply(g, p)).toBe('denied');
      const byA = await applyInputs(g, g.a);
      for (const ok of [okPath(g.mid, g.a.uid), okPath(g.mid, g.b.uid)]) expect(await send(g.a, { ...applyUpdate(byA, TS), [ok]: TS })).toBe('denied');
      const byB = await applyInputs(g, g.b);
      expect(await send(g.b, { ...applyUpdate(byB, TS), [okPath(g.mid, g.a.uid)]: TS })).toBe('denied');
      expect(await s.get(`${resultPath(g.mid)}/ok`)).toBeNull();
      expect(await send(g.b, okAndApplyUpdate(byB, TS))).toBe('accepted');
      expect((await s.get(okPath(g.mid, g.b.uid))) === (await s.get(appliedPath(g.mid))).at).toBe(true);
      const h = await endedMatch(s, { by: 'b', w: 'b' }); // the same from the other seat
      expect(await send(h.a, okAndApplyUpdate(await applyInputs(h, h.a), TS))).toBe('accepted');
    });

    it('allowed at once after a forfeit or a concede; after game, afk and time only when the window is over', async () => {
      for (const why of ['abandon', 'noreveal', 'noancient', 'concede'] as ClaimWhy[]) {
        const g = await endedMatch(s, { why });
        expect([why, await apply(g, g.a)]).toEqual([why, 'accepted']);
        expect((await s.get(historyRowPath(g.b.uid, g.mid))).why).toBe(why);
      }
      const played: Array<[ClaimWhy, RankedMatch]> = [];
      for (const why of ['afk', 'time', 'game'] as const) played.push([why, await endedMatch(s, { why })]);
      for (const [why, g] of played) expect([why, await apply(g, g.a)]).toEqual([why, 'denied']);
      await waitPast((await s.get(`${claimPath(played[2][1].mid)}/at`)) as number, L.disputeWindowMs, 100);
      for (const [why, g] of played) {
        expect([why, await apply(g, g.a)]).toEqual([why, 'accepted']);
        for (const p of [g.a, g.b]) expect((await s.get(historyRowPath(p.uid, g.mid))).why).toBe(why);
      }
    }, 15_000);

    it('denied: while the game goes on, after a void, after a dispute, after a ruling that lets the no contest stand, and for a casual match', async () => {
      const claim = (g: RankedMatch) => ({ w: g.a.uid, why: 'game' as const, by: g.a.uid, at: 1, seq: 4, h: 'h4' });
      const cases: Array<[string, (g: RankedMatch) => Record<string, unknown>]> = [
        ['no claim', () => ({ [resultPath(newMid())]: null })],
        ['void', (g) => ({ [resultPath(g.mid)]: { void: { why: 'maxseq', by: g.a.uid, at: 1 } } })],
        ['dispute', (g) => ({ [resultPath(g.mid)]: { claim: claim(g), dispute: { [g.b.uid]: { seq: 4, why: 'claim', at: 1 } } } })],
        ['dispute, and the ruling names nobody', (g) => ({ [resultPath(g.mid)]: { claim: claim(g), dispute: { [g.b.uid]: { seq: 4, why: 'claim', at: 1 } }, ruling: { w: '', by: boss.uid, at: 1, log: newMid() } } })],
        ['casual', (g) => ({ [resultPath(g.mid)]: { claim: claim(g) }, [`matches/${g.mid}/meta/mode`]: 'casual' })],
      ];
      for (const [what, seed] of cases) {
        const g = await rankedMatch(s);
        await s.patch(seed(g));
        for (const by of [g.a, g.b, boss]) {
          const input = await applyInputs(g, by, { result: { claim: claim(g) } });
          expect([what, await send(by, applyUpdate(input, TS))]).toEqual([what, 'denied']);
        }
        expect([what, (await rows(g)).applied]).toEqual([what, null]);
      }
    });

    it('once: a second apply is denied, whoever sends it and whatever it says', async () => {
      const g = await endedMatch(s, FINAL);
      expect(await apply(g, g.b)).toBe('accepted');
      const before = await rows(g);
      for (const by of [g.a, g.b, boss]) {
        expect(await apply(g, by, { clearPend: false, active: null })).toBe('denied');
        // Without `applied`, or with the same one again.
        const again = applyUpdate(await applyInputs(g, by, { clearPend: false, active: null }), TS);
        expect(await send(by, without(again, appliedPath(g.mid)))).toBe('denied');
        for (const path of Object.keys(again).filter((p) => !p.startsWith('lb/'))) expect([path, await send(by, { [path]: again[path] })]).toEqual([path, 'denied']);
      }
      expect(await rows(g)).toEqual(before);
    });

    it('both players at once: exactly one lands, ten times', async () => {
      for (let i = 0; i < 10; i++) {
        const g = await endedMatch(s, FINAL);
        const updates = await Promise.all([g.a, g.b].map(async (p) => applyUpdate(await applyInputs(g, p), TS)));
        const says = await Promise.all([g.a, g.b].map((p, k) => send(p, updates[k])));
        expect(says.filter((x) => x === 'accepted')).toHaveLength(1);
        expect((await s.get(ratingPath(g.a.uid))).g).toBe(g.a.rating.g + 1);
      }
    });

    it('two matches in one update: denied when they share a player, so no game is counted over another', async () => {
      const g = await endedMatch(s, FINAL);
      const h = await endedMatch(s, { a: g.a, ...FINAL });
      const both = { ...applyUpdate(await applyInputs(g, g.a), TS), ...applyUpdate(await applyInputs(h, g.a), TS) };
      expect(await send(g.a, both)).toBe('denied');
      expect(await apply(g, g.a, { clearPend: false })).toBe('accepted');
      expect(await apply(h, g.a)).toBe('accepted');
    });
  });

  describe('whole, and only with the true values', () => {
    const seed: RankedSeed & ClaimSeed = {
      a: { r: 1250, g: 14, w: 8, l: 6, st: 2, bs: 3, best: 1262, dd: today(), dn: 3 },
      b: { r: 1180, g: 30, w: 14, l: 16, st: -1, bs: 4, best: 1201, dd: today(), dn: 2 },
      wallets: { a: { sp: 90, fw: today() - 1, m: newMid() }, b: { sp: 70, fw: today() - 1, m: newMid() } },
      pairs: { d: today(), n: 1, m: newMid() },
      w: 'b',
      by: 'b',
      ...FINAL,
    };
    /** The whole update, and the paths that have to be in it. */
    const full = async () => {
      const g = await endedMatch(s, seed);
      const update = applyUpdate(await applyInputs(g, g.a), TS);
      const needed = Object.keys(update).filter((p) => update[p] !== null);
      return { g, update, needed };
    };

    it('denied: without any one of its eleven rows; the locks may stay', async () => {
      const { g, update, needed } = await full();
      expect(needed).toHaveLength(11);
      for (const path of needed) expect([path, await send(g.a, without(update, path))]).toEqual([path, 'denied']);
      for (const path of needed) expect([path, await send(g.a, { [path]: update[path] })]).toEqual([path, 'denied']);
      expect((await rows(g)).applied).toBeNull();
      expect(await send(g.a, without(update, ...Object.keys(update).filter((p) => update[p] === null)))).toBe('accepted');
    });

    it('denied: without any one of its rows in a placement game too, where a rating that stays hides nothing', async () => {
      const g = await endedMatch(s, { a: { g: 0, w: 0, l: 0, st: 0 }, ...FINAL });
      const update = applyUpdate(await applyInputs(g, g.a), TS);
      const needed = Object.keys(update).filter((p) => update[p] !== null);
      expect(needed).toHaveLength(10); // a has no board row yet
      for (const path of needed) expect([path, await send(g.a, without(update, path))]).toEqual([path, 'denied']);
      expect(await send(g.a, update)).toBe('accepted');
    });

    it('denied: any number off by one, any other text, a field too many or too few, a row of another match', async () => {
      const { g, update, needed } = await full();
      const before = await rows(g);
      let tried = 0;
      for (const path of needed) {
        const row = update[path] as Record<string, unknown>;
        const wrong: Array<Record<string, unknown>> = [{ x: 1 }];
        for (const [f, v] of Object.entries(row)) {
          wrong.push({ [f]: undefined });
          if (typeof v === 'number') wrong.push({ [f]: v + 1 }, { [f]: v - 1 }, { [f]: String(v) });
          else if (typeof v === 'boolean') wrong.push({ [f]: !v }, { [f]: Number(v) });
          else if (f === 'at') wrong.push({ at: Date.now() - SKEW }, { at: Date.now() + SKEW });
          else if (f === 'm') wrong.push({ m: newMid() }, { m: `${g.mid}x` });
          else wrong.push({ [f]: v === g.a.uid ? g.b.uid : g.a.uid }, { [f]: '' });
        }
        for (const fields of wrong) {
          tried += 1;
          expect([path, fields, await send(g.a, changed(update, path, fields))]).toEqual([path, fields, 'denied']);
        }
        expect([path, await send(g.a, { ...update, [path]: 'x' })]).toEqual([path, 'denied']);
      }
      expect(tried).toBeGreaterThan(200);
      expect(await rows(g)).toEqual(before);
      expect(await send(g.a, update)).toBe('accepted');
    }, 30_000);

    it("denied: a history row with another reason than the claim's, for either player", async () => {
      for (const why of CLAIM_WHYS) {
        const g = await endedMatch(s, { why, ...FINAL });
        const update = applyUpdate(await applyInputs(g, g.a), TS);
        for (const p of [g.a, g.b]) {
          const others = [...HISTORY_WHYS, 'timeout', ''].filter((x) => x !== why);
          const says = await Promise.all(others.map((x) => send(g.a, changed(update, historyRowPath(p.uid, g.mid), { why: x }))));
          expect([why, others.filter((_x, i) => says[i] !== 'denied')]).toEqual([why, []]);
        }
        expect([why, await send(g.a, update)]).toEqual([why, 'accepted']);
      }
    });

    it('denied: a third player drawn into it, whose rows would be right as well', async () => {
      const g = await endedMatch(s, FINAL);
      const c = await rated(s, 'carol'); // the same numbers as both players
      const update = applyUpdate(await applyInputs(g, g.a), TS);
      const extras: Array<[path: string, row: unknown]> = [g.a, g.b].flatMap((p) =>
        Object.keys(update)
          .filter((path) => path.includes(p.uid) && update[path] !== null && !path.startsWith('lb/'))
          .map((path): [string, unknown] => [path.replace(p.uid, c.uid), update[path]]),
      );
      expect(extras).toHaveLength(10);
      extras.push([historyRowPath(c.uid, g.mid), { o: g.a.uid, n: g.a.n, w: false, d: 0, r: c.rating.r, why: 'game', at: TS }]);
      for (const [path, row] of extras) expect([path, await send(g.a, { ...update, [path]: row })]).toEqual([path, 'denied']);
      for (const p of [g.a, g.b]) expect(await send(g.a, changed(update, historyRowPath(p.uid, g.mid), { o: c.uid, n: c.n }))).toBe('denied'); // as the opponent
      expect(await send(g.a, update)).toBe('accepted');
    });

    it('denied: the result turned round, also when every row agrees with it', async () => {
      const { g } = await full();
      const input = await applyInputs(g, g.a);
      const lie = applyUpdate({ ...input, result: { claim: { ...input.result.claim!, w: g.a.uid } } }, TS);
      expect(await send(g.a, lie)).toBe('denied');
      const { sa, sb } = g.meta;
      for (const meta of [{ ...g.meta, sa: sb, sb: sa }, { ...g.meta, pl: true }, { ...g.meta, sb: sb - 1 }]) expect(await send(g.a, applyUpdate({ ...input, meta }, TS))).toBe('denied');
      for (const day of [today() - 1, today() + 1]) expect(await send(g.a, applyUpdate({ ...input, day }, TS))).toBe('denied');
      expect(await send(g.a, applyUpdate({ ...input, names: { a: g.b.n, b: g.a.n } }, TS))).toBe('denied');
      expect(await send(g.a, applyUpdate(input, TS))).toBe('accepted');
    });

    it("denied: one player's change wrong, also when all its rows agree with it and the other one's is right", async () => {
      for (const who of ['a', 'b'] as const) {
        const { g, update } = await full();
        const input = await applyInputs(g, g.a);
        for (const sb of [g.meta.sb - 1, g.meta.sb + 1, 0]) {
          const lie = applyUpdate({ ...input, meta: { ...g.meta, sb } }, TS); // b wins sb
          const own = Object.fromEntries(Object.keys(update).filter((p) => p.includes(g[who].uid)).map((p) => [p, lie[p]]));
          const applied = { [who === 'a' ? 'da' : 'db']: (lie[appliedPath(g.mid)] as Record<string, unknown>)[who === 'a' ? 'da' : 'db'] };
          expect([who, sb, await send(g.a, changed({ ...update, ...own }, appliedPath(g.mid), applied))]).toEqual([who, sb, 'denied']);
        }
        expect(await send(g.a, update)).toBe('accepted');
      }
    });

    it('a row written field by field is refused when a field is left out, unless the old value is the right one', async () => {
      const first = await full();
      const bad: string[] = [];
      for (const path of first.needed.filter((p) => !p.startsWith('history/') && !p.startsWith('matches/'))) {
        const fields = Object.keys(first.update[path] as object);
        const pairs = fields.flatMap((f, i) => [[f], ...fields.slice(i + 1).map((h) => [f, h])]);
        for (const omit of pairs) {
          const { g, update } = await full();
          const own = path.replace(first.g.a.uid, g.a.uid).replace(first.g.b.uid, g.b.uid);
          // A board row of the last game, so that every row of the apply has an old one.
          await s.patch({ [leaderboardRowPath(SEASON, g.a.uid)]: { r: 1250, n: g.a.n }, [leaderboardRowPath(SEASON, g.b.uid)]: { r: 1180, n: g.b.n } });
          if ((await send(g.a, byField(update, own, omit))) === 'denied') continue;
          const now = await s.get(own);
          const { at: _at, ...want } = update[own] as Record<string, unknown>;
          if (Object.entries(want).some(([f, v]) => now[f] !== v)) bad.push(`${own} without ${omit}: ${JSON.stringify(now)}`);
        }
      }
      expect(bad).toEqual([]);
    }, 60_000);

    it('denied when a value of /config that it needs is missing; the next try lands', async () => {
      const { g, update } = await full();
      for (const path of ['elo/floor', 'elo/place', 'season/k', 'sp/game', 'sp/firstWin', 'elo', 'sp']) {
        await withConfig(s, path, null, async () => expect([path, await send(g.a, update)]).toEqual([path, 'denied']));
      }
      expect(await send(g.a, update)).toBe('accepted');
    });

    it('another season, floor or price of /config counts at once, and the old one no more', async () => {
      const { g, update } = await full();
      for (const [path, value] of [['season/k', 'S2'], ['sp/game', 11], ['elo/floor', 1240]] as const) {
        await withConfig(s, path, value, async () => expect([path, await send(g.a, update)]).toEqual([path, 'denied']));
      }
      await withConfig(s, 'season/k', 'S2', async () => {
        expect(await apply(g, g.a)).toBe('accepted');
        expect(await s.get(leaderboardRowPath('S2', g.a.uid))).toMatchObject({ r: 1231 });
      });
      expect(await s.get(leaderboardRowPath(SEASON, g.a.uid))).toBeNull();
    });
  });

  describe('the locks it may delete', () => {
    it('a lock that is gone already does not matter; one of a newer match refuses the whole apply and stays', async () => {
      const gone = await endedMatch(s, FINAL);
      await s.patch({ [rkPendPath(gone.a.uid)]: null, [rkPendPath(gone.b.uid)]: null, [activePath(gone.a.uid)]: null });
      const all = { ...applyUpdate(await applyInputs(gone, gone.a), TS), [activePath(gone.a.uid)]: null };
      expect(await send(gone.a, all)).toBe('accepted');

      const g = await endedMatch(s, FINAL);
      const newer = await rankedMatch(s, { a: g.b });
      expect(await s.get(rkPendPath(g.b.uid))).toBe(newer.mid);
      expect(await apply(g, g.a)).toBe('denied');
      expect(await apply(g, g.a, { clearPend: false })).toBe('accepted');
      expect(await s.get(rkPendPath(g.b.uid))).toBe(newer.mid);
      await assertSucceeds(g.a.db.ref(rkPendPath(g.a.uid)).remove()); // each client clears its own afterwards
    });
  });

  it('a ranked ban keeps a player off the board, but not its games from counting; the sender learns of it only by the refusal', async () => {
    const g = await endedMatch(s, FINAL);
    await s.put(rankedBanPath(g.b.uid), { until: Date.now() + 60_000, why: 'x', at: 1, log: newMid() });
    await assertFails(g.a.db.ref(rankedBanPath(g.b.uid)).once('value'));
    expect(await apply(g, g.a)).toBe('denied');
    expect(await apply(g, g.a, { banned: { b: true } })).toBe('accepted');
    const after = await rows(g);
    expect([after.a.board, after.b.board]).toEqual([{ r: after.a.rating.r, n: g.a.n }, null]);
    expect(after.b.rating.g).toBe(g.b.rating.g + 1);
    const h = await endedMatch(s, FINAL); // the same from the other seat
    await s.put(rankedBanPath(h.a.uid), { until: Date.now() + 60_000, why: 'x', at: 1, log: newMid() });
    expect([await apply(h, h.b), await apply(h, h.b, { banned: { a: true } })]).toEqual(['denied', 'accepted']);
  });

  it("a game lost on time, from its last move to both histories: by the winner's claim, which the rules check, or by the loser's own", async () => {
    const lost: RankedMatch[] = [];
    for (const by of ['b', 'a'] as const) {
      // The match has waited for a for longer than the game clock and the grace.
      const g = await rankedMatch(s);
      await s.patch({ [headPath(g.mid)]: { ...(await s.get(headPath(g.mid))), ...fresh(Date.now() - (L.gameClockMs + L.turnGraceMs + SKEW)) } });
      const end = { mid: g.mid, seq: 1, by: g[by].uid, a: payload('claimTimeout'), h: dig('s1'), toAct: '', claim: { w: g.b.uid, why: 'time' as const } };
      expect(await send(g[by], moveUpdate(end, TS, await s.get(`matches/${g.mid}`)))).toBe('accepted');
      for (const p of [g.a, g.b]) expect(await apply(g, p)).toBe('denied');
      lost.push(g);
    }
    await waitPast((await s.get(`${claimPath(lost[1].mid)}/at`)) as number, L.disputeWindowMs, 100);
    for (const g of lost) {
      expect(await apply(g, g.a)).toBe('accepted');
      const { applied, a, b } = await rows(g);
      expect([applied.w, a.history.w, b.history.w, a.history.why, b.history.why]).toEqual([g.b.uid, false, true, 'time', 'time']);
      expect([a.rating.l - g.a.rating.l, b.rating.w - g.b.rating.w]).toEqual([1, 1]);
    }
  }, 15_000);

  it("history: a player's newest games in order, for anyone signed in; no row is changed, deleted or added by hand", async () => {
    const a = await rated(s, 'alice');
    const mids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const g = await endedMatch(s, { a: { ...a, rating: await s.get(ratingPath(a.uid)) }, ...FINAL });
      expect(await apply(g, g.b)).toBe('accepted');
      mids.push(g.mid);
    }
    const seen: string[] = [];
    (await s.asGuest(uid('guy')).ref(historyPath(a.uid)).orderByChild('at').limitToLast(2).once('value')).forEach((row) => void seen.push(row.key!));
    expect(seen).toEqual(mids.slice(1));
    const path = historyRowPath(a.uid, mids[0]);
    const row = await s.get(path);
    const writes = [{ [path]: null }, { [path]: row }, { [`${path}/why`]: 'ruled' }, { [`${path}/w`]: !row.w }, { [historyPath(a.uid)]: null }, { [historyRowPath(a.uid, newMid())]: { ...row, at: TS } }];
    for (const by of [a, boss]) for (const write of writes) expect([write, await send(by, write)]).toEqual([write, 'denied']);
  });

  it('denied: a history row before the apply, which would keep the apply out for good', async () => {
    const g = await endedMatch(s, FINAL);
    for (const [me, other] of [[g.b, g.a], [g.a, g.b]]) {
      const row = { o: other.uid, n: other.n, w: false, d: 0, r: me.rating.r, why: 'game', at: TS }; // true as long as nothing is applied
      for (const by of [me, other, boss]) expect(await send(by, { [historyRowPath(me.uid, g.mid)]: row })).toBe('denied');
    }
    expect(await apply(g, g.a)).toBe('accepted');
  });

  it('without a board row for a player who has to have one: denied, unless the old row is still true', async () => {
    const g = await endedMatch(s, { a: { g: 0, w: 0, l: 0 }, ...FINAL }); // a is in placement: b's rating stays
    const update = applyUpdate(await applyInputs(g, g.a), TS);
    const board = leaderboardRowPath(SEASON, g.b.uid);
    expect(await send(g.a, without(update, board))).toBe('denied');
    await s.put(board, { r: g.b.rating.r, n: g.b.n });
    expect(await send(g.a, without(update, board))).toBe('accepted');
  });

  it('the board row is needed from the game that ends placement on, and again when a ranked ban is over, for either seat', async () => {
    for (const who of ['a', 'b'] as const) {
      const last = await endedMatch(s, { [who]: { g: CONFIG.elo.place - 1, w: 0, l: 1 }, ...FINAL });
      const back = await endedMatch(s, FINAL);
      await s.put(rankedBanPath(back[who].uid), { until: Date.now() - SKEW, why: 'x', at: 1, log: newMid() });
      for (const g of [last, back]) {
        const update = applyUpdate(await applyInputs(g, g.a), TS);
        expect(await send(g.a, without(update, leaderboardRowPath(SEASON, g[who].uid)))).toBe('denied');
        expect(await send(g.a, update)).toBe('accepted');
      }
    }
  });

  it('after a ruling that names a winner: applied for that player, with the reason `ruled`, by anyone who may', async () => {
    for (const who of ['a', 'b', 'boss'] as const) {
      const g = await endedMatch(s, { w: 'a' });
      await s.patch({
        [`${resultPath(g.mid)}/dispute/${g.b.uid}`]: { seq: 4, why: 'claim', at: 1 },
        [rulingPath(g.mid)]: { w: g.b.uid, by: boss.uid, at: 1, log: newMid() },
      });
      const by = who === 'boss' ? boss : g[who];
      const input = await applyInputs(g, by);
      expect(await send(by, applyUpdate({ ...input, result: { claim: input.result.claim } }, TS))).toBe('denied'); // for the one who claimed
      const update = applyUpdate(input, TS);
      expect(await send(by, changed(update, historyRowPath(g.a.uid, g.mid), { why: 'game' }))).toBe('denied');
      expect(await send(by, update)).toBe('accepted');
      const after = await rows(g);
      expect([after.applied.w, after.a.history.why, after.b.history.why, after.a.rating.r]).toEqual([g.b.uid, 'ruled', 'ruled', 1184]);
    }
  });

  it('denied: after a ruling for nobody, a result in which both lose', async () => {
    const g = await endedMatch(s);
    await s.patch({ [`${resultPath(g.mid)}/dispute/${g.b.uid}`]: { seq: 4, why: 'claim', at: 1 }, [rulingPath(g.mid)]: { w: '', by: boss.uid, at: 1, log: newMid() } });
    for (const by of [g.a, g.b, boss]) {
      const input = await applyInputs(g, by, { clearPend: false, active: null });
      const won = (w: string): Record<string, any> => applyUpdate({ ...input, result: { ruling: { w } } }, TS);
      const [byB, byA] = [won(g.b.uid), won(g.a.uid)];
      const path = appliedPath(g.mid);
      // The losing half of each of the two possible results.
      let update: Record<string, any> = Object.fromEntries(Object.keys(byA).map((p) => [p, p.includes(g.a.uid) ? byB[p] : byA[p]]));
      update = changed(update, path, { w: '', da: byB[path].da, db: byA[path].db });
      expect([update[ratingPath(g.a.uid)].r, update[ratingPath(g.b.uid)].r]).toEqual([1184, 1184]);
      for (const why of ['ruled', 'game']) {
        for (const x of [g.a, g.b]) update = changed(update, historyRowPath(x.uid, g.mid), { why });
        expect([why, await send(by, update)]).toEqual([why, 'denied']);
      }
    }
  });

  it('fifty random games one after another: every true apply lands, and nothing beside it does', async () => {
    let seedling = 20261217;
    const rnd = (n: number) => {
      seedling = (seedling * 1103515245 + 12345) % 2147483648;
      return Math.floor((seedling / 2147483648) * n);
    };
    const pick = <T>(xs: readonly T[]): T => xs[rnd(xs.length)];
    const players = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((i) => rated(s, 'rnd', { r: 1000 + rnd(400), g: i % 3, w: 0, l: i % 3, st: 0, bs: 0, best: 1400 })), // half of them in placement
    );
    let tried = 0;
    let moved = 0;
    for (let i = 0; i < 50; i++) {
      const a = pick(players);
      const b = pick(players.filter((p) => p !== a));
      const [ra, rb] = [await s.get(ratingPath(a.uid)), await s.get(ratingPath(b.uid))];
      const g = await endedMatch(s, { a: { ...a, rating: ra }, b: { ...b, rating: rb }, w: pick(['a', 'b'] as const), by: pick(['a', 'b'] as const), why: pick(['game', 'afk', 'time', 'concede', 'abandon'] as const), ...FINAL });
      const by = pick([g.a, g.b]);
      const update = applyUpdate(await applyInputs(g, by), TS);
      const paths = Object.keys(update).filter((p) => update[p] !== null);
      for (let k = 0; k < 12; k++) {
        const path = pick(paths);
        const row = update[path] as Record<string, unknown>;
        const f = pick(Object.keys(row).filter((x) => x !== 'at'));
        const wrongs = [
          changed(update, path, { [f]: undefined }),
          changed(update, path, { [f]: typeof row[f] === 'number' ? bump(row[f], pick([-1, 1, 32])) : typeof row[f] === 'boolean' ? !row[f] : f === 'm' ? newMid() : 'game7' }),
          without(update, path), // no mistake when the player's old board row is still true
        ];
        const stillTrue = path.startsWith('lb/') && (await s.get(path))?.r === row.r;
        const wrong = wrongs[rnd(stillTrue ? 2 : 3)];
        tried += 1;
        expect([i, path, f, await send(by, wrong)]).toEqual([i, path, f, 'denied']);
      }
      expect([i, await send(by, update)]).toEqual([i, 'accepted']);
      const [na, nb] = [await s.get(ratingPath(a.uid)), await s.get(ratingPath(b.uid))];
      const applied = await s.get(appliedPath(g.mid));
      // What every game leaves behind, whatever the builder says.
      expect(applied.da + applied.db).toBe(0);
      expect([na.r - ra.r, nb.r - rb.r]).toEqual([Math.max(applied.da, 100 - ra.r), Math.max(applied.db, 100 - rb.r)]);
      for (const row of [na, nb]) expect([row.w + row.l, row.m, row.dd]).toEqual([row.g, g.mid, utcDay(applied.at)]);
      expect([na.g, nb.g]).toEqual([ra.g + 1, rb.g + 1]);
      if (applied.da !== 0) moved += 1;
      await s.patch({ [activePath(a.uid)]: null, [activePath(b.uid)]: null });
    }
    expect(tried).toBe(600);
    expect(moved).toBeGreaterThan(20);
  }, 60_000);
});
