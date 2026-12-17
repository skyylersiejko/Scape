// lb/{season}/{uid} = {r, n}: the board (CONTRACT.md §4.12). Anyone signed in may
// write a row, but only the exact truth. That an apply can't leave it untrue is in
// apply.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LB_QUERY_MAX, leaderboardPath, leaderboardRowPath, profilePath, ratingPath } from '../../src/net/contract';
import { rankedBanPath } from '../../src/net/social-contract';
import { DB_EMU, assertFails, assertSucceeds, newMid, openSuite, uid, type Db, type Suite } from './helpers';
import { CONFIG, SEASON, attempt, rated, withConfig } from './ranked-world';

describe.skipIf(!DB_EMU)('the board', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('leaderboard');
    await s.seedConfig();
  });
  afterAll(() => s?.close());

  const put = (db: Db, u: string, row: unknown, season = SEASON) => attempt(db.ref(leaderboardRowPath(season, u)).set(row));

  it('allowed: the true row of a placed player, by the player, by another one and by a guest', async () => {
    const p = await rated(s, 'alice', { r: 1333 });
    const row = { r: 1333, n: p.n };
    for (const db of [p.db, (await rated(s, 'bob')).db, s.asGuest(uid('guy'))]) expect(await put(db, p.uid, row)).toBe('accepted');
    expect(await s.get(leaderboardRowPath(SEASON, p.uid))).toEqual(row);
    expect(await put(s.anon(), p.uid, row)).toBe('denied');
  });

  it('denied: another number, another name, a field too many or too few, a bare value', async () => {
    const [p, q] = [await rated(s, 'alice'), await rated(s, 'bob', { r: 1900 })];
    const { r } = p.rating;
    const bad = [{ r: r + 1, n: p.n }, { r: r - 1, n: p.n }, { r: 1900, n: p.n }, { r: String(r), n: p.n }, { r, n: q.n }, { r, n: p.n.toUpperCase() }, { r, n: 'Guest-1' }, { r, n: 7 }, { r }, { n: p.n }, { r, n: p.n, w: 99 }, 'x'.repeat(5000), r, true];
    for (const row of bad) expect([row, await put(p.db, p.uid, row)]).toEqual([row, 'denied']);
    expect(await put(p.db, p.uid, { r, n: p.n })).toBe('accepted');
  });

  it('denied: before placement is over, without a rating, while banned from ranked', async () => {
    const place = CONFIG.elo.place;
    for (const [g, says] of [[0, 'denied'], [place - 1, 'denied'], [place, 'accepted']] as const) {
      const p = await rated(s, 'alice', { g });
      expect([g, await put(p.db, p.uid, { r: p.rating.r, n: p.n })]).toEqual([g, says]);
    }
    const p = await rated(s, 'alice');
    const row = { r: p.rating.r, n: p.n };
    for (const [until, says] of [[Date.now() + 60_000, 'denied'], [Date.now() - 1_000, 'accepted']] as const) {
      await s.put(rankedBanPath(p.uid), { until, why: 'x', at: 1, log: newMid() });
      expect([until, await put(p.db, p.uid, row)]).toEqual([until, says]);
    }
    await s.put(ratingPath(p.uid), null);
    for (const x of [row, { r: null, n: p.n }, { n: p.n }]) expect(await put(p.db, p.uid, x)).toBe('denied');
  });

  it('only in the season that runs, and not without one', async () => {
    const p = await rated(s, 'alice');
    const row = { r: p.rating.r, n: p.n };
    for (const season of ['S0', 'S2', 'S11']) expect([season, await put(p.db, p.uid, row, season)]).toEqual([season, 'denied']);
    for (const path of ['season/k', 'elo/place']) {
      await withConfig(s, path, null, async () => expect([path, await put(p.db, p.uid, row)]).toEqual([path, 'denied']));
    }
    await withConfig(s, 'season/k', 'S2', async () => expect([await put(p.db, p.uid, row), await put(p.db, p.uid, row, 'S2')]).toEqual(['denied', 'accepted']));
  });

  it('a row that has become untrue: no field of it can be kept, and nobody deletes it', async () => {
    const p = await rated(s, 'alice');
    const ref = p.db.ref(leaderboardRowPath(SEASON, p.uid));
    await assertSucceeds(ref.set({ r: p.rating.r, n: p.n }));
    await s.patch({ [`${ratingPath(p.uid)}/r`]: 1111, [`${profilePath(p.uid)}/n`]: 'Renamed_1' }); // the console did both
    await assertFails(ref.update({ r: 1111 }));
    await assertFails(ref.update({ n: 'Renamed_1' }));
    await assertFails(ref.remove());
    await assertFails(ref.child('r').remove());
    await assertFails((await s.asAdmin(uid('boss'))).ref(leaderboardRowPath(SEASON, p.uid)).remove());
    await assertSucceeds(ref.update({ r: 1111, n: 'Renamed_1' }));
  });

  it('read: the best rows, with a limit, the highest rating last; not the whole board', async () => {
    const ps = [await rated(s, 'alice', { r: 2001 }), await rated(s, 'bob', { r: 2003 }), await rated(s, 'carol', { r: 2002 })];
    for (const p of ps) expect(await put(p.db, p.uid, { r: p.rating.r, n: p.n })).toBe('accepted');
    const board = s.asGuest(uid('guy')).ref(leaderboardPath(SEASON));
    const seen: number[] = [];
    (await board.orderByChild('r').limitToLast(3).once('value')).forEach((row) => void seen.push(row.val().r));
    expect(seen).toEqual([2001, 2002, 2003]);
    await assertSucceeds(board.orderByChild('r').limitToLast(LB_QUERY_MAX).once('value'));
    await assertFails(board.orderByChild('r').limitToLast(LB_QUERY_MAX + 1).once('value'));
    await assertFails(board.orderByChild('r').limitToFirst(3).once('value'));
    await assertFails(board.orderByChild('n').limitToLast(3).once('value'));
    await assertFails(board.once('value'));
    await assertFails(s.anon().ref(leaderboardPath(SEASON)).orderByChild('r').limitToLast(3).once('value'));
  });
});
