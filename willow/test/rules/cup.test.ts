// cup/{k}: the Saturday Cup (CONTRACT.md §4.17). A player's own page hands in each ranked game of the
// cup's hours after it was applied; ratings, history and the match prove all of it. The first place is
// always the true best, and who got there first keeps it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CUP_QUERY_MAX,
  applyUpdate,
  cupRowPath,
  cupRowsPath,
  cupScoreUpdate,
  cupTopPath,
  historyRowPath,
  metaPath,
  ratingPath,
  type ClaimWhy,
  type CupRow,
  type CupTimes,
} from '../../src/net/contract';
import { DB_EMU, L, SKEW, TS, assertFails, assertSucceeds, newMid, openSuite, uid, upd, type Db, type Suite } from './helpers';
import { CONFIG, applyInputs, attempt, awayFromMidnight, byOtherSignIn, changed, endedMatch, rated, without, withConfig, type Rated } from './ranked-world';

const HOUR = 3_600_000;
const { win, run, loss } = CONFIG.cup;

describe.skipIf(!DB_EMU)('the Saturday Cup', () => {
  let s: Suite;
  beforeAll(async () => {
    await awayFromMidnight();
    s = await openSuite('cup');
    await s.seedConfig();
  }, 90_000);
  afterAll(() => s?.close());

  let cups = 0;
  /** A cup of its own for each test. Its hours began an hour ago, unless `times` says something else. */
  const newCup = async (times: Partial<CupTimes> = {}): Promise<string> => {
    const k = `2031-01-${String(++cups).padStart(2, '0')}`;
    const now = Date.now();
    await s.put(`config/cups/${k}`, { from: now - HOUR, to: now + HOUR, end: now + 2 * HOUR, ...times });
    return k;
  };
  /** The player's last applied game: the run after it, and how it ended. */
  const played = async (p: Rated, st: number, o: { g?: number; why?: ClaimWhy | 'ruled'; at?: number } = {}): Promise<string> => {
    const mid = newMid();
    const before = await s.get(ratingPath(p.uid));
    await s.patch({
      [ratingPath(p.uid)]: { ...before, g: o.g ?? before.g + 1, st, m: mid },
      [metaPath(mid)]: { at: o.at ?? Date.now() - 60_000 },
      [historyRowPath(p.uid, mid)]: { o: 'x', n: 'x', w: st > 0, d: 0, r: 1200, why: o.why ?? 'game', at: 1 },
    });
    return mid;
  };
  /** What the page of `p` writes after that game. */
  const score = async (k: string, p: Rated): Promise<Record<string, any>> =>
    cupScoreUpdate({ k, uid: p.uid, name: p.n, row: await s.get(cupRowPath(k, p.uid)), top: await s.get(cupTopPath(k)), rating: await s.get(ratingPath(p.uid)), points: CONFIG.cup }, TS);
  const send = (db: Db, update: Record<string, unknown>) => attempt(upd(db, update));
  const handIn = async (k: string, p: Rated) => send(p.db, await score(k, p));
  const rowOf = async (k: string, p: Rated): Promise<CupRow | null> => s.get(cupRowPath(k, p.uid));
  /** A row as if the player had already played in this cup. */
  const had = (k: string, p: Rated, row: Partial<CupRow>) => s.put(cupRowPath(k, p.uid), { n: p.n, p: 0, w: 0, l: 0, g: p.rating.g, at: 1, ...row });

  it('a win: its points, one game won, and the first place, all with the server\'s time', async () => {
    const [k, p] = [await newCup(), await rated(s, 'alice')];
    expect(await handIn(k, p)).toBe('denied'); // no game yet
    await played(p, 1);
    expect(await handIn(k, p)).toBe('accepted');
    const row = await rowOf(k, p);
    expect(row).toEqual({ n: p.n, p: win, w: 1, l: 0, g: p.rating.g + 1, at: expect.any(Number) });
    expect(Math.abs(row!.at - Date.now())).toBeLessThan(10_000);
    expect(await s.get(cupTopPath(k))).toEqual({ u: p.uid, n: p.n, p: win });
  });

  it('each game once, also when both the points and the number of games are made up', async () => {
    const [k, p] = [await newCup(), await rated(s, 'alice')];
    await played(p, 1);
    const first = await score(k, p);
    expect(await send(p.db, first)).toBe('accepted');
    expect(await send(p.db, first)).toBe('denied');
    expect(await handIn(k, p)).toBe('denied');
    const row = cupRowPath(k, p.uid);
    expect(await send(p.db, changed(await score(k, p), row, { g: p.rating.g + 2 }))).toBe('denied');
    await played(p, 2);
    expect(await handIn(k, p)).toBe('accepted');
    expect(await rowOf(k, p)).toMatchObject({ p: 2 * win, w: 2, g: p.rating.g + 2 });
    expect(await handIn(k, p)).toBe('denied');
  });

  it('from the third win in a row on a win brings more, and only wins of this cup count for that', async () => {
    for (const [what, before, st, points] of [
      ['first win, after ten in a row before the cup', null, 11, win],
      ['second win', { p: win, w: 1 }, 2, win],
      ['second win, after ten before the cup', { p: win, w: 1 }, 12, win],
      ['third in a row', { p: 2 * win, w: 2 }, 3, run],
      ['fourth in a row', { p: 2 * win + run, w: 3 }, 4, run],
      ['third win, after a loss', { p: 2 * win + loss, w: 2, l: 1 }, 1, win],
      ['second in a row again', { p: 3 * win + loss, w: 3, l: 1 }, 2, win],
    ] as const) {
      const [k, p] = [await newCup(), await rated(s, 'alice')];
      if (before) await had(k, p, before);
      await played(p, st);
      const right = await score(k, p);
      const row = cupRowPath(k, p.uid);
      for (const other of [win, run].filter((x) => x !== points)) {
        const wrong = (before?.p ?? 0) + other;
        expect([what, other, await send(p.db, changed(changed(right, row, { p: wrong }), cupTopPath(k), { p: wrong }))]).toEqual([what, other, 'denied']);
      }
      expect([what, await send(p.db, right)]).toEqual([what, 'accepted']);
      expect([what, (await rowOf(k, p))!.p]).toEqual([what, (before?.p ?? 0) + points]);
    }
  });

  it('a loss brings its point only when the game was played to its end', async () => {
    const k = await newCup();
    for (const why of ['concede', 'afk', 'time', 'abandon', 'noreveal', 'noancient', 'ruled'] as const) {
      const p = await rated(s, 'loser');
      await played(p, -1, { why });
      expect([why, await handIn(k, p)]).toEqual([why, 'denied']);
    }
    const p = await rated(s, 'loser');
    await played(p, -4);
    const right = await score(k, p);
    const row = cupRowPath(k, p.uid);
    expect(await send(p.db, changed(changed(right, row, { p: win, w: 1, l: 0 }), cupTopPath(k), { p: win }))).toBe('denied'); // as a win
    for (const fields of [{ w: 1 }, { l: 0 }, { l: 2 }, { l: 9 }]) expect([fields, await send(p.db, changed(right, row, fields))]).toEqual([fields, 'denied']);
    expect(await send(p.db, right)).toBe('accepted');
    expect(await rowOf(k, p)).toMatchObject({ p: loss, w: 0, l: 1 });
    // Nor is a win a loss.
    await played(p, 1);
    expect(await send(p.db, { [row]: { ...(await rowOf(k, p)), p: 2 * loss, l: 2, g: p.rating.g + 2, at: TS }, [cupTopPath(k)]: { u: p.uid, n: p.n, p: 2 * loss } })).toBe('denied');
    // A win counts however the game ended.
    for (const why of ['concede', 'afk', 'time', 'abandon', 'ruled'] as const) {
      await played(p, 1, { why });
      expect([why, await handIn(k, p)]).toEqual([why, 'accepted']);
    }
  });

  it('only a game that was paired in the cup\'s hours, until its end', async () => {
    const now = Date.now();
    const at = now - 30 * 60_000;
    for (const [what, times, want] of [
      ['paired at the start', { from: at }, 'accepted'],
      ['paired before it', { from: at + 1 }, 'denied'],
      ['paired just before the close', { to: at + 1 }, 'accepted'],
      ['paired at the close', { to: at }, 'denied'],
      ['handed in too late', { to: at + 1, end: now - SKEW }, 'denied'],
      ['no start', { from: null }, 'denied'],
      ['no close', { to: null }, 'denied'],
      ['no end', { end: null }, 'denied'],
    ] as const) {
      const [k, p] = [await newCup(times as Partial<CupTimes>), await rated(s, 'alice')];
      await played(p, 1, { at });
      expect([what, await handIn(k, p)]).toEqual([what, want]);
    }
    const p = await rated(s, 'alice');
    await played(p, 1, { at });
    expect(await handIn('2030-12-31', p)).toBe('denied'); // not in the calendar
    const mid = await played(p, 1, { at });
    await s.put(`matches/${mid}`, null);
    expect(await handIn(await newCup(), p)).toBe('denied'); // the match is gone
  });

  it('every value has to be right, and the row whole', async () => {
    const [k, p] = [await newCup(), await rated(s, 'alice')];
    await had(k, p, { p: 10, w: 2, l: 1 });
    await played(p, 1);
    const right = await score(k, p);
    const row = cupRowPath(k, p.uid);
    for (const fields of [
      { n: 'Somebody' }, { p: 12 }, { p: 14 }, { p: 3 }, { p: '13' }, { w: 2 }, { w: 4 }, { w: 1 }, { l: 0 }, { l: 2 }, { g: p.rating.g }, { g: p.rating.g + 2 },
      { at: Date.now() - SKEW }, { at: Date.now() + SKEW }, { x: 1 },
      ...['n', 'p', 'w', 'l', 'g', 'at'].map((f) => ({ [f]: undefined })),
    ]) {
      const update = changed(right, row, fields);
      // The first place goes along, so that it is not what stands in the way.
      for (const f of ['n', 'p']) if (f in fields && update[row][f] !== undefined) update[cupTopPath(k)] = { ...right[cupTopPath(k)], [f]: update[row][f] };
      expect([fields, await send(p.db, update)]).toEqual([fields, 'denied']);
    }
    for (const value of [null, 'x', 13]) expect([value, await send(p.db, { [row]: value })]).toEqual([value, 'denied']);
    for (const [field, value] of Object.entries({ p: 99, w: 99, l: 0, g: p.rating.g + 1, n: 'Boss', at: TS })) {
      expect([field, await attempt(p.db.ref(`${row}/${field}`).set(value))]).toEqual([field, 'denied']);
    }
    expect(await send(p.db, right)).toBe('accepted');
  });

  it('the first place: never below anybody\'s points, never lower than before, and it stays with who got there first', async () => {
    const [k, a, b] = [await newCup(), await rated(s, 'alice'), await rated(s, 'bob')];
    const top = cupTopPath(k);
    await played(a, 1);
    const first = await score(k, a);
    expect(await send(a.db, without(first, top))).toBe('denied'); // somebody has to be first
    for (const fields of [{ u: b.uid }, { n: b.n }, { p: win + 1 }, { p: win - 1 }, { p: undefined }, { n: undefined }, { u: undefined }, { x: 1 }]) {
      expect([fields, await send(a.db, changed(first, top, fields))]).toEqual([fields, 'denied']);
    }
    expect(await send(a.db, first)).toBe('accepted');

    // As many points: the first one stays. One point less for the other way round.
    await played(b, 1);
    const same = await score(k, b);
    expect(Object.keys(same)).toEqual([cupRowPath(k, b.uid)]);
    expect(await send(b.db, { ...same, [top]: { u: b.uid, n: b.n, p: win } })).toBe('denied');
    expect(await send(b.db, same)).toBe('accepted');

    // More points have to move it up.
    await played(b, 2);
    const more = await score(k, b);
    expect(await send(b.db, without(more, top))).toBe('denied');
    expect(await send(b.db, more)).toBe('accepted');
    expect(await s.get(top)).toEqual({ u: b.uid, n: b.n, p: 2 * win });

    // Nobody changes it without a game, not even back to the truth, and nobody takes it away.
    for (const [who, db] of Object.entries({ first: a.db, second: b.db, admin: await s.asAdmin(uid('boss')) })) {
      for (const value of [null, { u: a.uid, n: a.n, p: win }, { u: b.uid, n: b.n, p: 2 * win }, { u: b.uid, n: b.n, p: 99 }, 99]) {
        expect([who, value, await attempt(db.ref(top).set(value))]).toEqual([who, value, 'denied']);
      }
    }
    for (const [field, value] of Object.entries({ u: a.uid, n: 'Boss', p: 99 })) expect([field, await attempt(b.db.ref(`${top}/${field}`).set(value))]).toEqual([field, 'denied']);
  });

  it('an empty first place can\'t be put there by somebody who has no points', async () => {
    const [k, p] = [await newCup(), await rated(s, 'alice')];
    const top = cupTopPath(k);
    for (const value of [{ u: p.uid }, { u: p.uid, n: p.n }, { u: p.uid, n: p.n, p: 0 }, { u: p.uid, n: p.n, p: 'x' }]) {
      expect([value, await attempt(p.db.ref(top).set(value))]).toEqual([value, 'denied']);
    }
    expect(await attempt(p.db.ref(`${top}/u`).set(p.uid))).toBe('denied');
    // After a correction in the console anybody's own points may stand there again.
    await played(p, 1);
    expect(await handIn(k, p)).toBe('accepted');
    await s.put(top, null);
    for (const points of [win - 1, win + 1]) expect([points, await attempt(p.db.ref(top).set({ u: p.uid, n: p.n, p: points }))]).toEqual([points, 'denied']);
    expect(await attempt(p.db.ref(top).set({ u: p.uid, n: p.n, p: win }))).toBe('accepted');
  });

  it('two players at the same moment: the one who comes second asks again', async () => {
    const [k, a, b] = [await newCup(), await rated(s, 'alice'), await rated(s, 'bob')];
    await had(k, a, { p: 3, w: 1 });
    await played(a, 2);
    await played(b, 1);
    const [late, early] = [await score(k, b), await score(k, a)]; // neither knows of the other
    expect(await send(a.db, early)).toBe('accepted');
    expect(await send(b.db, late)).toBe('denied'); // it would put 3 points over 6
    expect(await handIn(k, b)).toBe('accepted');
    expect(await s.get(cupTopPath(k))).toMatchObject({ u: a.uid, p: 6 });
  });

  it('only the player, and nobody who is banned from ranked', async () => {
    const [k, p, other] = [await newCup(), await rated(s, 'alice'), await rated(s, 'bob')];
    await played(p, 1);
    const right = await score(k, p);
    for (const [who, db] of Object.entries({ 'other player': other.db, nobody: s.anon(), admin: await s.asAdmin(uid('boss')) })) {
      expect([who, await send(db, right)]).toEqual([who, 'denied']);
    }
    // Not even where the first place needs no change.
    await s.put(cupTopPath(k), { u: other.uid, n: other.n, p: 50 });
    expect(await send(other.db, without(right, cupTopPath(k)))).toBe('denied');
    await s.put(cupTopPath(k), null);
    await s.put(`mod/rb/${p.uid}`, { until: Date.now() + HOUR });
    expect(await send(p.db, right)).toBe('denied');
    await s.put(`mod/rb/${p.uid}`, { until: Date.now() - SKEW });
    expect(await send(p.db, right)).toBe('accepted');
  });

  it('the points are the ones in /config, and without them there is no cup', async () => {
    for (const [key, st, row] of [['win', 1, null], ['run', 3, { p: 6, w: 2 }], ['loss', -1, null]] as const) {
      const [k, p] = [await newCup(), await rated(s, 'alice')];
      if (row) await had(k, p, row);
      await played(p, st);
      const right = await score(k, p);
      for (const value of [null, 9, 'x']) await withConfig(s, `cup/${key}`, value, async () => expect([key, value, await send(p.db, right)]).toEqual([key, value, 'denied']));
      expect([key, await send(p.db, right)]).toEqual([key, 'accepted']);
    }
  });

  it('read: anyone signed in, the table as one query of at most fifty', async () => {
    const [k, p] = [await newCup(), await rated(s, 'alice')];
    await played(p, 1);
    expect(await handIn(k, p)).toBe('accepted');
    const guest = s.asGuest(uid('guy'));
    const table = (db: Db, most: number) => db.ref(cupRowsPath(k)).orderByChild('p').limitToLast(most).once('value');
    expect(Object.keys((await assertSucceeds(table(guest, CUP_QUERY_MAX))).val())).toEqual([p.uid]);
    await assertFails(table(guest, CUP_QUERY_MAX + 1));
    await assertFails(guest.ref(cupRowsPath(k)).once('value'));
    await assertFails(guest.ref(cupRowsPath(k)).orderByChild('w').limitToLast(5).once('value'));
    await assertFails(guest.ref(cupRowsPath(k)).orderByChild('p').limitToFirst(5).once('value'));
    for (const path of [cupRowPath(k, p.uid), cupTopPath(k)]) {
      await assertSucceeds(guest.ref(path).once('value'));
      await assertFails(s.anon().ref(path).once('value'));
    }
    await assertFails(table(s.anon(), 5));
    for (const path of ['cup', `cup/${k}`]) await assertFails(p.db.ref(path).once('value'));
  });

  it('a real ranked game, once it was applied: three points for the winner, one for who lost it', async () => {
    const k = await newCup();
    const g = await endedMatch(s, { age: L.disputeWindowMs + SKEW });
    for (const p of [g.a, g.b]) expect(await handIn(k, p)).toBe('denied'); // not applied yet
    await assertSucceeds(upd(g.a.db, applyUpdate(await applyInputs(g, g.a), TS)));
    expect(await send(byOtherSignIn(s, g.a), await score(k, g.a))).toBe('accepted'); // the rating is the proof of an account
    expect(await handIn(k, g.b)).toBe('accepted');
    expect(await rowOf(k, g.a)).toMatchObject({ p: win, w: 1, l: 0 });
    expect(await rowOf(k, g.b)).toMatchObject({ p: loss, w: 0, l: 1 });
    expect(await s.get(cupTopPath(k))).toEqual({ u: g.a.uid, n: g.a.n, p: win });
  });
});
