// cup/{k}: the Saturday Cup (CONTRACT.md §4.17). A player's own page hands in each ranked game of the
// cup's hours after it was applied; ratings, history and the match prove all of it. The first place is
// always the true best, and who got there first keeps it. How many have signed up is a number that
// everybody reads and nobody can bend: each account that has is counted once, and nobody else is.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CUP_QUERY_MAX,
  CUP_SIGN_UP_GAP_MS,
  applyUpdate,
  cupCountPath,
  cupEntryPath,
  cupRowPath,
  cupRowsPath,
  cupScoreUpdate,
  cupSignUpUpdate,
  cupStampPath,
  cupTakeBackUpdate,
  cupTopPath,
  emailKey,
  historyRowPath,
  inboxPath,
  metaPath,
  profilePath,
  ratingPath,
  type ClaimWhy,
  type CupRow,
  type CupTimes,
} from '../../src/net/contract';
import { DB_EMU, L, SKEW, TS, assertFails, assertSucceeds, newMid, openSuite, uid, upd, type Db, type Player, type Suite } from './helpers';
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
    cupScoreUpdate({
      k, uid: p.uid, name: p.n, row: await s.get(cupRowPath(k, p.uid)), top: await s.get(cupTopPath(k)), signedUp: (await entryOf(k, p)) !== null,
      rating: await s.get(ratingPath(p.uid)), points: CONFIG.cup,
    }, TS);
  const send = (db: Db, update: Record<string, unknown>) => attempt(upd(db, update));
  const handIn = async (k: string, p: Rated) => send(p.db, await score(k, p));
  const rowOf = async (k: string, p: Rated): Promise<CupRow | null> => s.get(cupRowPath(k, p.uid));
  const entryOf = async (k: string, p: Player): Promise<number | null> => s.get(cupEntryPath(k, p.uid));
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
    expect(Object.keys(same)).not.toContain(top);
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

  // ── Signing up ──────────────────────────────────────────────────────────────

  const player = (name: string) => s.seedPlayer(uid(name));
  const players = (...names: string[]) => Promise.all(names.map(player));
  const signUp = (k: string, p: Player) => send(p.db, cupSignUpUpdate(k, p.uid, TS));
  const takeBack = (k: string, p: Player) => send(p.db, cupTakeBackUpdate(k, p.uid));
  const count = async (k: string): Promise<number | null> => s.get(cupCountPath(k));
  /** The number, and that it is how many rows there are. */
  const counted = async (k: string): Promise<number | null> => {
    const n = await count(k);
    expect(Object.keys((await s.get(`cup/${k}/in`)) ?? {})).toHaveLength(n ?? 0);
    return n;
  };
  /** The player's last sign-up was so long ago. */
  const signedUpAgo = (p: Player, ms: number) => s.put(cupStampPath(p.uid), { at: Date.now() - ms });
  /** That many others have signed up. */
  const others = async (k: string, n: number) => s.patch({ ...Object.fromEntries(Array.from({ length: n }, () => [cupEntryPath(k, uid('other')), 1])), [cupCountPath(k)]: n });

  it('signing up: a row with the server\'s time, and one more for everybody to see; taking it back: one less', async () => {
    const k = await newCup();
    const [a, b] = await players('alice', 'bob');
    expect(await signUp(k, a)).toBe('accepted');
    expect(Math.abs((await entryOf(k, a))! - Date.now())).toBeLessThan(10_000);
    expect(await s.get(cupStampPath(a.uid))).toEqual({ at: await entryOf(k, a) });
    expect(await counted(k)).toBe(1);
    expect(await signUp(k, b)).toBe('accepted');
    expect(await counted(k)).toBe(2);
    expect(await takeBack(k, a)).toBe('accepted');
    expect([await entryOf(k, a), await counted(k)]).toEqual([null, 1]);
    expect(await takeBack(k, b)).toBe('accepted');
    expect(await counted(k)).toBe(0);
    await signedUpAgo(a, CUP_SIGN_UP_GAP_MS);
    expect(await signUp(k, a)).toBe('accepted'); // from 0, too
    expect(await counted(k)).toBe(1);
  });

  it('the number moves by one, with the player\'s own row, and in no other way', async () => {
    const k = await newCup();
    const [p, isIn] = await players('alice', 'bob');
    await others(k, 3);
    expect(await signUp(k, isIn)).toBe('accepted');
    const [n, rowPath] = [cupCountPath(k), cupEntryPath(k, p.uid)];

    // The number alone: by who is in, by who isn't, by a guest and by an admin.
    for (const [who, db] of Object.entries({ 'who is in': isIn.db, 'who is not': p.db, guest: s.asGuest(uid('guy')), nobody: s.anon(), admin: await s.asAdmin(uid('boss')) })) {
      for (const value of [5, 3, 0, 99, 4, null, '5', { x: 5 }, { '.sv': { increment: 1 } }, { '.sv': { increment: -1 } }]) {
        expect([who, value, await attempt(db.ref(n).set(value))]).toEqual([who, value, 'denied']);
      }
    }
    // With a new row: only one more.
    const comes = cupSignUpUpdate(k, p.uid, TS);
    expect(await send(p.db, without(comes, n))).toBe('denied');
    for (const value of [4, 6, 3, 1, 0, -1, 4.5, null, '5', '41', true, { x: 5 }, { '.sv': { increment: 2 } }, { '.sv': { increment: -1 } }]) {
      expect([value, await send(p.db, { ...comes, [n]: value })]).toEqual([value, 'denied']);
    }
    expect(await send(p.db, without(comes, rowPath))).toBe('denied');
    expect(await send(p.db, { ...comes, [n]: 5 })).toBe('accepted'); // who knows the number may write it itself
    expect(await counted(k)).toBe(5);

    // Without it: only one less.
    const goes = cupTakeBackUpdate(k, p.uid);
    expect(await send(p.db, without(goes, n))).toBe('denied');
    for (const value of [5, 3, 6, 0, -1, null, '4', { '.sv': { increment: 1 } }, { '.sv': { increment: -2 } }]) {
      expect([value, await send(p.db, { ...goes, [n]: value })]).toEqual([value, 'denied']);
    }
    expect(await send(p.db, without(goes, rowPath))).toBe('denied');
    await signedUpAgo(p, CUP_SIGN_UP_GAP_MS);
    expect(await send(p.db, { ...comes, ...goes, [n]: 6 })).toBe('denied'); // one more for a row that goes, with a good stamp
    expect(await send(p.db, { ...goes, [n]: 4 })).toBe('accepted');
    expect(await counted(k)).toBe(4);
    // The first one of all makes it 1, whatever it says.
    const fresh = await newCup();
    await signedUpAgo(p, CUP_SIGN_UP_GAP_MS);
    for (const value of [0, 2, null]) expect([value, await send(p.db, { ...cupSignUpUpdate(fresh, p.uid, TS), [cupCountPath(fresh)]: value })]).toEqual([value, 'denied']);
    expect(await signUp(fresh, p)).toBe('accepted');
  });

  it('once: neither twice in, nor twice out', async () => {
    const k = await newCup();
    const [p] = await players('alice');
    await others(k, 2);
    expect(await takeBack(k, p)).toBe('denied'); // not in yet
    expect(await signUp(k, p)).toBe('accepted');
    await signedUpAgo(p, CUP_SIGN_UP_GAP_MS);
    expect(await signUp(k, p)).toBe('denied');
    expect(await send(p.db, without(cupSignUpUpdate(k, p.uid, TS), cupCountPath(k)))).toBe('denied'); // nor with a later time
    expect(await attempt(p.db.ref(cupEntryPath(k, p.uid)).remove())).toBe('denied');
    expect(await takeBack(k, p)).toBe('accepted');
    expect(await takeBack(k, p)).toBe('denied');
    expect(await counted(k)).toBe(2);
  });

  it('only the own row, with the server\'s time', async () => {
    const k = await newCup();
    const [p, other] = await players('alice', 'bob');
    expect(await signUp(k, other)).toBe('accepted');
    const [comes, goes] = [cupSignUpUpdate(k, p.uid, TS), cupTakeBackUpdate(k, other.uid)];
    const foreign = without(comes, cupStampPath(p.uid));
    for (const [who, db, uidOf] of [['other player', other.db, other.uid], ['admin', await s.asAdmin(uid('boss')), null], ['nobody', s.anon(), null]] as const) {
      expect([who, await send(db, comes)]).toEqual([who, 'denied']);
      if (uidOf) await signedUpAgo(other, CUP_SIGN_UP_GAP_MS);
      expect([who, await send(db, { ...foreign, ...(uidOf && { [cupStampPath(uidOf)]: { at: TS } }) })]).toEqual([who, 'denied']);
      if (db !== other.db) expect([who, await send(db, goes)]).toEqual([who, 'denied']);
    }
    expect(await send(p.db, goes)).toBe('denied');
    // Nor along with the own one, when the number is right for one of them.
    const [third] = await players('carol');
    expect(await send(p.db, { ...comes, [cupEntryPath(k, third.uid)]: TS })).toBe('denied');
    expect(await signUp(k, third)).toBe('accepted');
    expect(await send(third.db, { ...cupTakeBackUpdate(k, third.uid), ...without(goes, cupCountPath(k)) })).toBe('denied');
    expect(await takeBack(k, third)).toBe('accepted');
    for (const path of [`cup/${k}`, `cup/${k}/in`]) {
      for (const value of [null, { [p.uid]: TS }, { in: { [p.uid]: TS }, n: 1 }]) expect([path, value, await attempt(other.db.ref(path).set(value))]).toEqual([path, value, 'denied']);
    }
    const row = cupEntryPath(k, p.uid);
    for (const value of [Date.now() - SKEW, Date.now() + SKEW, 1, true, 'x', { at: TS }]) expect([value, await send(p.db, { ...comes, [row]: value })]).toEqual([value, 'denied']);
    expect(await send(p.db, comes)).toBe('accepted');
    expect(await counted(k)).toBe(2);
  });

  it('who may: an account that may play ranked, with a username, and not while it is banned', async () => {
    const k = await newCup();
    const [p, other] = await players('alice', 'bob');
    const comes = cupSignUpUpdate(k, p.uid, TS);
    for (const [who, db] of Object.entries({
      guest: s.asGuest(p.uid),
      'not verified': s.asAccount(p.uid, { verified: false, email: p.email }),
      'without an address': s.asAccount(p.uid, { email: null }),
      'another address': s.asAccount(p.uid, { email: 'somebody@test.invalid' }),
      'another sign-in': byOtherSignIn(s, p),
    })) expect([who, await send(db, comes)]).toEqual([who, 'denied']);
    for (const [what, path, value] of [
      ['the inbox of somebody else', inboxPath(emailKey(p.email)), other.uid],
      ['no inbox', inboxPath(emailKey(p.email)), null],
      ['no username', profilePath(p.uid), null],
      ['a ban', `mod/rb/${p.uid}`, { until: Date.now() + HOUR }],
    ] as const) {
      const before = await s.get(path);
      await s.put(path, value);
      expect([what, await send(p.db, comes)]).toEqual([what, 'denied']);
      await s.put(path, before);
    }
    await s.put(`mod/rb/${p.uid}`, { until: Date.now() - SKEW }); // it is over
    expect(await send(p.db, comes)).toBe('accepted');
    // Whoever is in may take it back, whatever has changed meanwhile.
    await s.put(`mod/rb/${p.uid}`, { until: Date.now() + HOUR });
    expect(await takeBack(k, p)).toBe('accepted');
  });

  it('for a cup of the calendar, from the day it stands there until its hours are over', async () => {
    const now = Date.now();
    for (const [what, times, want] of [
      ['in a month', { from: now + 700 * HOUR, to: now + 703 * HOUR, end: now + 704 * HOUR }, 'accepted'],
      ['while it is on', {}, 'accepted'],
      ['its hours are over', { to: now - SKEW }, 'denied'],
      ['all is over', { to: now - 2 * HOUR, end: now - HOUR }, 'denied'],
      ['no close', { to: null }, 'denied'],
      ['a close in quotes', { to: String(now + HOUR) }, 'denied'],
    ] as const) {
      const k = await newCup(times as Partial<CupTimes>);
      const [comes, goes] = await players('alice', 'bob');
      await s.patch({ [cupEntryPath(k, goes.uid)]: now - HOUR, [cupCountPath(k)]: 1 });
      expect([what, await signUp(k, comes)]).toEqual([what, want]);
      expect([what, await takeBack(k, goes)]).toEqual([what, want]);
    }
    const [p] = await players('alice');
    expect(await signUp('2030-12-31', p)).toBe('denied'); // not in the calendar
    expect(await signUp(await newCup(), p)).toBe('accepted');
  });

  it('again only after a minute, and the stamp that says so can\'t be left out, bent or taken away', async () => {
    const [k, next] = [await newCup(), await newCup()];
    const [p] = await players('alice');
    const [comes, stamp] = [cupSignUpUpdate(k, p.uid, TS), cupStampPath(p.uid)];
    expect(await send(p.db, without(comes, stamp))).toBe('denied');
    for (const value of [null, true, { at: 1 }, { at: Date.now() - SKEW }, { at: Date.now() + SKEW }, { at: TS, x: 1 }, { x: 1 }]) {
      expect([value, await send(p.db, { ...comes, [stamp]: value })]).toEqual([value, 'denied']);
    }
    expect(await send(p.db, { ...without(comes, stamp), [`rate/${p.uid}/q`]: { at: TS } })).toBe('denied'); // another stamp
    expect(await send(p.db, comes)).toBe('accepted');

    // Out at once, but not in again, for this cup or another one.
    expect(await takeBack(k, p)).toBe('accepted');
    expect([await signUp(k, p), await signUp(next, p)]).toEqual(['denied', 'denied']);
    expect([await attempt(p.db.ref(stamp).remove()), await attempt(p.db.ref(stamp).set({ at: 1 })), await attempt(p.db.ref(stamp).set({ at: TS }))]).toEqual(['denied', 'denied', 'denied']);
    await signedUpAgo(p, CUP_SIGN_UP_GAP_MS - 5_000);
    expect(await signUp(k, p)).toBe('denied');
    await signedUpAgo(p, CUP_SIGN_UP_GAP_MS);
    expect(await signUp(k, p)).toBe('accepted');
    // Nobody writes somebody else's.
    const [other] = await players('bob');
    expect(await attempt(other.db.ref(stamp).set({ at: TS }))).toBe('denied');
  });

  it('one stamp, one sign-up: another one of the same millisecond can\'t use it too', async () => {
    const [k, next] = [await newCup(), await newCup()];
    const [p] = await players('alice');
    const [first, second] = [cupSignUpUpdate(k, p.uid, TS), without(cupSignUpUpdate(next, p.uid, TS), cupStampPath(p.uid))];
    for (let i = 0; i < 25; i += 1) {
      // Back to back on one connection, most such pairs are handled within one millisecond.
      expect(await Promise.all([first, second].map((update) => attempt(p.db.ref().update(update))))).toEqual(['accepted', 'denied']);
      await s.patch({ [`cup/${k}`]: null, [cupStampPath(p.uid)]: null });
    }
  });

  it('a game that is handed in signs its player up, until the cup\'s end, and only once', async () => {
    const [k, p, b] = [await newCup(), await rated(s, 'alice'), await rated(s, 'bob')];
    const [n, row] = [cupCountPath(k), cupEntryPath(k, p.uid)];
    await others(k, 2);
    await played(p, 1);
    const first = await score(k, p);
    expect(first).toMatchObject({ [row]: TS, [n]: { '.sv': { increment: 1 } } });
    for (const part of [n, row]) expect([part, await send(p.db, without(first, part))]).toEqual([part, 'denied']);
    expect(await send(p.db, without(first, n, row))).toBe('denied'); // as pages did before anybody could sign up
    expect(await send(p.db, { ...first, [n]: 5 })).toBe('denied');
    expect(await send(p.db, first)).toBe('accepted'); // no stamp: a game is no flood
    expect([await entryOf(k, p), await counted(k)]).toEqual([expect.any(Number), 3]);

    // Who is in already hands in the game alone.
    await played(p, 2);
    const second = await score(k, p);
    expect(Object.keys(second)).toEqual([cupRowPath(k, p.uid), cupTopPath(k)]);
    expect(await send(p.db, { ...second, [n]: 4 })).toBe('denied');
    expect(await send(p.db, { ...second, [row]: TS, [n]: 4 })).toBe('denied');
    expect(await send(p.db, second)).toBe('accepted');
    expect(await counted(k)).toBe(3);

    // The hours are over, the results still count.
    await s.patch({ [`config/cups/${k}/to`]: Date.now() - SKEW });
    await played(b, 1);
    expect(await signUp(k, b)).toBe('denied');
    expect(await handIn(k, b)).toBe('accepted');
    expect(await counted(k)).toBe(4);
    // Only with a game: points that were there before don't open it.
    const c = await rated(s, 'carol');
    await had(k, c, { p: 3, w: 1 });
    expect(await signUp(k, c)).toBe('denied');
    expect(await counted(k)).toBe(4);
  });

  it('who has points stays in', async () => {
    const [k, p] = [await newCup(), await rated(s, 'alice')];
    expect(await signUp(k, p)).toBe('accepted');
    await played(p, 1);
    const game = await score(k, p);
    expect(await send(p.db, { ...game, ...cupTakeBackUpdate(k, p.uid) })).toBe('denied'); // nor with the game itself
    expect(await send(p.db, game)).toBe('accepted');
    expect(await takeBack(k, p)).toBe('denied');
    await s.put(cupRowPath(k, p.uid), null); // staff took the points away
    expect(await takeBack(k, p)).toBe('accepted');
    expect(await counted(k)).toBe(0);
  });

  it('at the same moment: a number that somebody read before is refused, the server\'s own count takes everybody', async () => {
    const k = await newCup();
    const [a, b, ...more] = await players('alice', 'bob', ...Array.from({ length: 10 }, () => 'more'));
    const byHand = async (p: Player) => ({ ...cupSignUpUpdate(k, p.uid, TS), [cupCountPath(k)]: ((await count(k)) ?? 0) + 1 });
    const both = [await byHand(a), await byHand(b)]; // neither knows of the other
    const answers = await Promise.all([send(a.db, both[0]), send(b.db, both[1])]);
    expect([...answers].sort()).toEqual(['accepted', 'denied']);
    expect(await counted(k)).toBe(1);
    const late = answers[0] === 'denied' ? a : b;
    expect(await send(late.db, await byHand(late))).toBe('accepted'); // it reads again
    expect(await counted(k)).toBe(2);

    expect(new Set(await Promise.all(more.map((p) => signUp(k, p))))).toEqual(new Set(['accepted']));
    expect(await counted(k)).toBe(12);
    // Some leave while others come.
    const comers = await players(...Array.from({ length: 5 }, () => 'late'));
    expect(new Set(await Promise.all([...more.slice(0, 7).map((p) => takeBack(k, p)), ...comers.map((p) => signUp(k, p))]))).toEqual(new Set(['accepted']));
    expect(await counted(k)).toBe(10);
  });

  it('read: the number by anyone signed in, a row only by its player', async () => {
    const k = await newCup();
    const [p, other] = await players('alice', 'bob');
    expect(await signUp(k, p)).toBe('accepted');
    expect((await assertSucceeds(s.asGuest(uid('guy')).ref(cupCountPath(k)).once('value'))).val()).toBe(1);
    await assertFails(s.anon().ref(cupCountPath(k)).once('value'));
    await assertSucceeds(p.db.ref(cupEntryPath(k, p.uid)).once('value'));
    await assertSucceeds(other.db.ref(cupEntryPath(k, other.uid)).once('value')); // there is none
    for (const [who, db] of Object.entries({ 'other player': other.db, admin: await s.asAdmin(uid('boss')), nobody: s.anon() })) {
      expect([who, await attempt(db.ref(cupEntryPath(k, p.uid)).once('value'))]).toEqual([who, 'denied']);
      expect([who, await attempt(db.ref(`cup/${k}/in`).once('value'))]).toEqual([who, 'denied']);
      expect([who, await attempt(db.ref(`cup/${k}/in`).orderByKey().limitToFirst(1).once('value'))]).toEqual([who, 'denied']);
    }
  });
});
