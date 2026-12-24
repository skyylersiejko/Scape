// ach/{uid}/{id}: what a player has unlocked (CONTRACT.md §4.15). Each row is written once, by the
// account itself, and its value proves it: a match id, a cup's key, or the server's time where
// ratings/{uid} or the count of days shows it. Seven are the player's own word.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ACHIEVEMENT_IDS,
  ANCIENT_IDS,
  CUP_BADGES,
  CUP_CROWN_MIN,
  GIANT_GAIN,
  NIGHTS_NEEDED,
  RATED_ACHIEVEMENTS,
  REPORTED_ACHIEVEMENTS,
  achievementPath,
  achievementsPath,
  actionPath,
  applyUpdate,
  claimPath,
  cupRowPath,
  cupTopPath,
  historyRowPath,
  ratingPath,
  walletPath,
  winDaysPath,
  type AchievementId,
} from '../../src/net/contract';
import { ANC_A, ANC_B, DB_EMU, L, SKEW, TS, assertFails, assertSucceeds, cast, dig, newMid, openSuite, payload, seedMatch, uid, upd, type Player, type Suite } from './helpers';
import { CONFIG, applyInputs, attempt, awayFromMidnight, byOtherSignIn, endedMatch, ratingOf, today, withConfig, type ClaimSeed, type RankedMatch } from './ranked-world';

const FIELD = 'field_of_imagination';

describe.skipIf(!DB_EMU)('achievements', () => {
  let s: Suite;
  beforeAll(async () => {
    await awayFromMidnight();
    s = await openSuite('achievements');
    await s.seedConfig();
  }, 90_000);
  afterAll(() => s?.close());

  const put = (p: Player, id: AchievementId, value: unknown) => attempt(p.db.ref(achievementPath(p.uid, id)).set(value));
  /** Tries every value, then says which were taken, with the row cleared in between. */
  const taken = async (p: Player, id: AchievementId, values: Record<string, unknown>): Promise<string[]> => {
    const out: string[] = [];
    for (const [what, value] of Object.entries(values)) {
      if ((await put(p, id, value)) === 'accepted') out.push(what);
      await s.put(achievementPath(p.uid, id), null);
    }
    return out;
  };
  const notTimes = { soon: Date.now() + SKEW, 'a while ago': Date.now() - SKEW, zero: 0, yes: true, word: 'x', time: String(Date.now()), object: { at: TS }, nothing: null };

  /** A ranked match that `a` won, with the history row of both as an apply writes it. */
  const won = async (o: ClaimSeed & { gain?: number; ancient?: string; last?: { t?: string; by?: 'a' | 'b' } | null } = {}): Promise<RankedMatch> => {
    const g = await endedMatch(s, o);
    const { gain = 16, ancient = ANC_A, last = {} } = o;
    const row = { n: 'x', r: 1216, why: o.why ?? 'game', at: 1 };
    await s.patch({
      [historyRowPath(g.a.uid, g.mid)]: { ...row, o: g.b.uid, w: (o.w ?? 'a') === 'a', d: gain },
      [historyRowPath(g.b.uid, g.mid)]: { ...row, o: g.a.uid, w: o.w === 'b', d: -gain },
      [`matches/${g.mid}/setup/anc/${g.a.uid}/d`]: ancient,
      ...(last && { [actionPath(g.mid, 4)]: { by: last.by ?? 'a', a: payload(last.t ?? 'useAncient'), at: 1, h: dig('s4') } }),
    });
    return g;
  };

  it('what ratings show: from the number on, with the server\'s time, once', async () => {
    const place = CONFIG.elo.place;
    for (const [id, { f, min }] of Object.entries(RATED_ACHIEVEMENTS) as Array<[keyof typeof RATED_ACHIEVEMENTS, { f: 'g' | 'w' | 'bs' | 'best' | 'wl'; min: number | 'place' }]>) {
      const p = await s.seedPlayer(uid('rated'));
      const need = min === 'place' ? place : min;
      const rating = ratingOf({ g: 0, w: 0, l: 0, bs: 0, best: 1200 });
      // `wl`: the games against real opponents, here as wins; g counts placement games against Willow too.
      const at = (n: number) => (f === 'wl' ? { g: n + 5, w: n, l: 0 } : { [f]: n });
      expect([id, 'no rating', await put(p, id, TS)]).toEqual([id, 'no rating', 'denied']);
      await s.put(ratingPath(p.uid), { ...rating, ...at(need - 1) });
      expect([id, need - 1, await put(p, id, TS)]).toEqual([id, need - 1, 'denied']);
      await s.put(ratingPath(p.uid), { ...rating, ...at(need) });
      expect([id, await taken(p, id, notTimes)]).toEqual([id, []]);
      expect([id, need, await put(p, id, TS)]).toEqual([id, need, 'accepted']);
      for (const value of [TS, null, newMid()]) expect([id, 'again', await put(p, id, value)]).toEqual([id, 'again', 'denied']);
    }
  });

  it('Settled needs the number of placement games from /config', async () => {
    const p = await s.seedPlayer(uid('settled'));
    await s.put(ratingPath(p.uid), ratingOf({ g: 500 }));
    for (const place of [null, 'ten', true]) await withConfig(s, 'elo/place', place, async () => expect([place, await put(p, 'settled', TS)]).toEqual([place, 'denied']));
    expect(await put(p, 'settled', TS)).toBe('accepted');
  });

  it('days with a ranked win: one more for each new day of the wallet, whole, by the player', async () => {
    const p = await s.seedPlayer(uid('days'));
    const path = winDaysPath(p.uid);
    const say = (value: unknown, at = path) => attempt(p.db.ref(at).set(value));
    const fw = async (day: number) => s.put(walletPath(p.uid), { sp: 10, fw: day, m: newMid() });
    const day = today();

    expect(await say({ n: 1, d: day })).toBe('denied'); // no wallet
    await fw(0);
    for (const d of [0, day]) expect([d, await say({ n: 1, d })]).toEqual([d, 'denied']); // no win yet
    await fw(day - 3);
    for (const row of [{ n: 2, d: day - 3 }, { n: 0, d: day - 3 }, { n: 1, d: day - 2 }, { n: 1 }, { d: day - 3 }, { n: 1, d: day - 3, x: 1 }, { n: '1', d: day - 3 }, 1, 'x']) {
      expect([row, await say(row)]).toEqual([row, 'denied']);
    }
    expect(await say({ n: 1, d: day - 3 })).toBe('accepted');
    for (const row of [{ n: 1, d: day - 3 }, { n: 2, d: day - 3 }, null]) expect([row, await say(row)]).toEqual([row, 'denied']); // that day is counted
    await fw(day);
    for (const n of [1, 3, NIGHTS_NEEDED]) expect([n, await say({ n, d: day })]).toEqual([n, 'denied']);
    expect(await say(2, `${path}/n`)).toBe('denied');
    expect(await say(day, `${path}/d`)).toBe('denied');
    expect(await say({ n: 2, d: day })).toBe('accepted');
    expect(await s.get(path)).toEqual({ n: 2, d: day });
  });

  it('Night shift: from seven such days on', async () => {
    const p = await s.seedPlayer(uid('nights'));
    expect(await put(p, 'nights', TS)).toBe('denied');
    await s.put(winDaysPath(p.uid), { n: NIGHTS_NEEDED - 1, d: 1 });
    expect(await put(p, 'nights', TS)).toBe('denied');
    await s.put(winDaysPath(p.uid), { n: NIGHTS_NEEDED, d: 1 });
    expect(await taken(p, 'nights', { ...notTimes, match: newMid() })).toEqual([]);
    expect(await put(p, 'nights', TS)).toBe('accepted');
  });

  it('First steps: a match of mine that has a claim, for its two players and nobody else', async () => {
    const { a, b, c } = cast();
    const [alice, bob, carol] = [await s.seedPlayer(a), await s.seedPlayer(b), await s.seedPlayer(c)];
    const mid = newMid();
    await seedMatch(s, mid, { a, b, stage: 'started' });
    for (const p of [alice, bob]) expect(await put(p, 'first', mid)).toBe('denied'); // it goes on
    await s.put(`matches/${mid}/result/void`, { why: 'stale', by: a, at: 1 });
    expect(await put(alice, 'first', mid)).toBe('denied'); // and came to nothing
    await s.put(`matches/${mid}/result`, null);
    await s.put(claimPath(mid), { w: b, why: 'concede', by: a, at: 1, seq: 1, h: dig('s1') });
    expect(await put(carol, 'first', mid)).toBe('denied');
    for (const value of [newMid(), `${mid}/`, `../${mid}`, mid.slice(1), TS]) expect([value, await put(alice, 'first', value)]).toEqual([value, 'denied']);
    for (const p of [alice, bob]) expect(await put(p, 'first', mid)).toBe('accepted');
  });

  it('the cup\'s badges: the points in my row of the cup that the value names', async () => {
    for (const [id, min] of Object.entries(CUP_BADGES) as Array<[keyof typeof CUP_BADGES, number]>) {
      const [p, other] = [await s.seedPlayer(uid('cup')), await s.seedPlayer(uid('cup'))];
      const row = (points: number) => ({ n: p.n, p: points, w: 1, l: 0, g: 13, at: 1 });
      await s.put(cupRowPath('2030-01-05', p.uid), row(min));
      await s.put(cupRowPath('2030-01-12', p.uid), row(min - 1));
      await s.put(cupRowPath('2030-01-19', other.uid), row(min));
      for (const k of ['2030-01-12', '2030-01-19', '2030-01-26', '30-01-05', `2030-01-05/`, `x/../2030-01-05`]) expect([id, k, await put(p, id, k)]).toEqual([id, k, 'denied']);
      expect([id, await taken(p, id, { ...notTimes, now: TS, match: newMid() })]).toEqual([id, []]);
      expect([id, await put(p, id, '2030-01-05')]).toEqual([id, 'accepted']);
      for (const value of ['2030-01-05', null]) expect([id, 'again', await put(p, id, value)]).toEqual([id, 'again', 'denied']);
    }
  });

  it('Champion: first place with enough points, once the cup is over', async () => {
    const [p, second] = [await s.seedPlayer(uid('cup')), await s.seedPlayer(uid('cup'))];
    const k = '2030-02-02';
    const calendar = (end: unknown) => s.put(`config/cups/${k}`, { from: 1, to: 2, end });
    await calendar(Date.now() - SKEW);
    expect(await put(p, 'champion', k)).toBe('denied'); // nobody played
    await s.put(cupTopPath(k), { u: p.uid, n: p.n, p: CUP_CROWN_MIN - 1 });
    expect(await put(p, 'champion', k)).toBe('denied');
    await s.put(cupTopPath(k), { u: p.uid, n: p.n, p: CUP_CROWN_MIN });
    for (const end of [Date.now() + 3_600_000, null, 'x']) {
      await calendar(end);
      expect([end, await put(p, 'champion', k)]).toEqual([end, 'denied']);
    }
    await calendar(Date.now() - SKEW);
    expect(await put(second, 'champion', k)).toBe('denied');
    expect(await taken(p, 'champion', { ...notTimes, now: TS, match: newMid(), 'another cup': '2030-01-05' })).toEqual([]);
    expect(await put(p, 'champion', k)).toBe('accepted');
  });

  it('Giant slayer: a won game of mine that gave 20 points', async () => {
    const few = await won({ gain: GIANT_GAIN - 1 });
    expect(await put(few.a, 'giant', few.mid)).toBe('denied');
    const lost = await won({ w: 'b', gain: GIANT_GAIN });
    expect(await put(lost.a, 'giant', lost.mid)).toBe('denied');
    const g = await won({ gain: GIANT_GAIN });
    expect(await put(g.b, 'giant', g.mid)).toBe('denied');
    expect(await taken(g.a, 'giant', { ...notTimes, now: TS, other: few.mid })).toEqual([]);
    expect(await put(g.a, 'giant', g.mid)).toBe('accepted');
  });

  it('each Ancient: a ranked game won that began with it, however it ended', async () => {
    for (const ancient of ANCIENT_IDS) {
      const g = await won({ ancient, why: 'concede' });
      for (const id of ANCIENT_IDS) {
        const want = id === ancient ? 'accepted' : 'denied';
        expect([ancient, id, await put(g.a, id, g.mid)]).toEqual([ancient, id, want]);
      }
      expect(await put(g.b, ANC_B, g.mid)).toBe('denied'); // it lost
    }
    // A casual game leaves no row in history.
    const { a, b } = cast();
    const alice = await s.seedPlayer(a);
    const mid = newMid();
    await seedMatch(s, mid, { a, b, stage: 'started' });
    await s.put(claimPath(mid), { w: a, why: 'game', by: a, at: 1, seq: 4, h: dig('s4') });
    expect(await put(alice, ANC_A, mid)).toBe('denied');
    // With its game no longer in the database, it can't be shown any more.
    const gone = await won();
    await s.put(`matches/${gone.mid}`, null);
    expect(await put(gone.a, ANC_A, gone.mid)).toBe('denied');
  });

  it('Imagination: won by its fifth use, the last move of the game', async () => {
    const right = { ancient: FIELD };
    for (const [what, o] of Object.entries({
      'conceded to me': { ...right, why: 'concede' as const },
      'another Ancient': { ancient: ANC_A },
      'another last move': { ...right, last: { t: 'passPriority' } },
      'the other player\'s last move': { ...right, last: { by: 'b' as const } },
      'no last move': { ...right, last: null },
      lost: { ...right, w: 'b' as const },
    })) {
      const g = await won(o);
      expect([what, await put(g.a, 'imagine', g.mid)]).toEqual([what, 'denied']);
    }
    const g = await won(right);
    await s.put(`${claimPath(g.mid)}/seq`, null);
    expect(await put(g.a, 'imagine', g.mid)).toBe('denied');
    for (const seq of [3, 5]) {
      await s.put(`${claimPath(g.mid)}/seq`, seq);
      expect([seq, await put(g.a, 'imagine', g.mid)]).toEqual([seq, 'denied']);
    }
    await s.put(`${claimPath(g.mid)}/seq`, 4);
    expect(await taken(g.a, 'imagine', { ...notTimes, now: TS })).toEqual([]);
    expect(await put(g.a, 'imagine', g.mid)).toBe('accepted');
    // Won by the player in the other seat.
    const b = await won({ w: 'b', last: { by: 'b' } });
    await s.put(`matches/${b.mid}/setup/anc/${b.b.uid}/d`, FIELD);
    expect(await put(b.a, 'imagine', b.mid)).toBe('denied');
    expect(await put(b.b, 'imagine', b.mid)).toBe('accepted');
  });

  it('the seven of the player\'s own word: with the server\'s time, once, also before the email is verified', async () => {
    const p = await s.seedPlayer(uid('word'));
    const fresh = s.asAccount(p.uid, { verified: false });
    for (const id of REPORTED_ACHIEVEMENTS) {
      expect([id, await taken(p, id, { ...notTimes, match: newMid() })]).toEqual([id, []]);
      expect([id, await attempt(fresh.ref(achievementPath(p.uid, id)).set(TS))]).toEqual([id, 'accepted']);
      for (const value of [TS, null]) expect([id, 'again', await put(p, id, value)]).toEqual([id, 'again', 'denied']);
    }
  });

  it('no other id, and nobody else: guests, other players, other ways to sign in, nobody at all', async () => {
    const g = await won({ gain: GIANT_GAIN });
    await s.put(ratingPath(g.a.uid), ratingOf({ g: 99, w: 99, bs: 9, best: 1900 }));
    await s.put(walletPath(g.a.uid), { sp: 10, fw: today(), m: g.mid });
    for (const id of ['cup6', 'cup12', 'cup20', 'champion', 'win5', 'toString', 'x'.repeat(200), 'willow1', 'Willow']) {
      for (const value of [TS, g.mid]) expect([id, value, await attempt(g.a.db.ref(`${achievementsPath(g.a.uid)}/${id}`).set(value))]).toEqual([id, value, 'denied']);
    }
    const clients = { guest: s.asGuest(g.a.uid), 'other player': g.b.db, 'other sign-in': byOtherSignIn(s, g.a), nobody: s.anon(), admin: await s.asAdmin(uid('boss')) };
    for (const [who, db] of Object.entries(clients)) {
      for (const [id, value] of [['willow', TS], ['win1', TS], ['giant', g.mid], ['first', g.mid], [ANC_A, g.mid]] as const) {
        expect([who, id, await attempt(db.ref(achievementPath(g.a.uid, id)).set(value))]).toEqual([who, id, 'denied']);
      }
      expect([who, 'days', await attempt(db.ref(winDaysPath(g.a.uid)).set({ n: 1, d: today() }))]).toEqual([who, 'days', 'denied']);
    }
    await assertSucceeds(g.a.db.ref(winDaysPath(g.a.uid)).set({ n: 1, d: today() }));
    // All at once is one row after the other; the whole node is nobody's.
    const rows = { willow: TS, win1: TS, win50: TS, master: TS, giant: g.mid, first: g.mid, [ANC_A]: g.mid };
    await assertFails(g.a.db.ref(achievementsPath(g.a.uid)).set(rows));
    await assertFails(g.a.db.ref(achievementsPath(g.a.uid)).update({ ...rows, imagine: g.mid }));
    await assertSucceeds(g.a.db.ref(achievementsPath(g.a.uid)).update(rows));
    await assertFails(g.a.db.ref(achievementsPath(g.a.uid)).remove());
  });

  it('read: anyone signed in, one player at a time', async () => {
    const p = await s.seedPlayer(uid('read'));
    expect(await put(p, 'willow', TS)).toBe('accepted');
    const snap = await s.asGuest(uid('guy')).ref(achievementsPath(p.uid)).once('value');
    expect(Object.keys(snap.val())).toEqual(['willow']);
    await assertFails(s.anon().ref(achievementsPath(p.uid)).once('value'));
    await assertFails(p.db.ref('ach').once('value'));
  });

  it('a real ranked win, applied by the winner, shows what it unlocks', async () => {
    const g = await endedMatch(s, { a: { g: 0, w: 0, l: 0, st: 0, bs: 0, best: 1200 }, age: L.disputeWindowMs + SKEW });
    const shown: AchievementId[] = ['win1', 'first', ANC_A];
    const values = (id: AchievementId) => (id === ANC_A ? g.mid : TS);
    for (const id of shown) expect([id, await put(g.a, id, values(id))]).toEqual([id, 'denied']);
    await assertSucceeds(upd(g.a.db, applyUpdate(await applyInputs(g, g.a), TS)));
    for (const id of shown) expect([id, await put(g.a, id, values(id))]).toEqual([id, 'accepted']);
    expect(await attempt(g.a.db.ref(winDaysPath(g.a.uid)).set({ n: 1, d: today() }))).toBe('accepted');
    for (const id of ACHIEVEMENT_IDS.filter((x) => !shown.includes(x) && !(REPORTED_ACHIEVEMENTS as readonly string[]).includes(x))) {
      for (const value of [TS, g.mid]) expect([id, value, await put(g.a, id, value)]).toEqual([id, value, 'denied']);
    }
  });
});
