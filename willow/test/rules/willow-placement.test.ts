// Placement games against Willow (N20.10; CONTRACT.md §4.12): the ticket rk/wt/{uid}, made in the update that ends a
// ranked search nobody has paired, and the third way to write ratings/{uid}, which counts such a game: one game more
// and the day's count, nothing else. A join deletes a ticket left open; the cup and the achievements about ranked
// games take nothing from these games.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  achievementPath,
  activePath,
  cupEntryPath,
  cupRowPath,
  cupScoreUpdate,
  cupTopPath,
  historyRowPath,
  leaderboardRowPath,
  metaPath,
  rankedQueueEntryPath,
  ratingPath,
  rkPendPath,
  rkWtPath,
  willowPlacementUpdate,
  willowTicketUpdate,
  type RatingRow,
} from '../../src/net/contract';
import { DB_EMU, SKEW, TS, V, newMid, openSuite, uid, upd, type Db, type Suite } from './helpers';
import { CONFIG, SEASON, attempt, awayFromMidnight, changed, queue, rated, today, withConfig, type Rated } from './ranked-world';

const PLACE = CONFIG.elo.place;
const HOUR = 3_600_000;

describe.skipIf(!DB_EMU)('placement games against Willow', () => {
  let s: Suite;
  beforeAll(async () => {
    await awayFromMidnight();
    s = await openSuite('willow-placement');
    await s.seedConfig();
  }, 90_000);
  afterAll(() => s?.close());

  const send = (db: Db, update: Record<string, unknown>) => attempt(upd(db, update));
  /** An account one game short of placed (a real game, lost), its last match named. */
  const inPlacement = (name: string, o: Partial<RatingRow> = {}) =>
    rated(s, name, { r: 1200, g: PLACE - 1, w: 0, l: PLACE - 1, st: -1, bs: 0, best: 1200, dd: 0, dn: 0, m: newMid(), ...o });
  /** The player queued for ranked, then its ticket. */
  const ticketed = async (p: Rated): Promise<void> => {
    await queue(s, p);
    expect(await send(p.db, willowTicketUpdate(p.uid, TS))).toBe('accepted');
  };
  const counted = (p: Rated, row: RatingRow, board: { season: string; name: string } | null = null) =>
    willowPlacementUpdate(p.uid, row, today(), TS, { place: PLACE, board });

  describe('the ticket', () => {
    it('made by its owner in the update that ends a search nobody has paired, while in placement; once', async () => {
      const p = await inPlacement('alice');
      await ticketed(p);
      expect(await s.get(rankedQueueEntryPath(p.uid))).toBeNull();
      const ticket = await s.get(rkWtPath(p.uid));
      expect(ticket).toEqual({ at: expect.any(Number) });
      expect(Math.abs(ticket.at - Date.now())).toBeLessThan(10_000);
      await queue(s, p);
      expect(await send(p.db, willowTicketUpdate(p.uid, TS))).toBe('denied'); // one is open
    });

    it('refused: the entry kept, no entry, paired already, placed, ranked off, banned, in a match, a match unsettled, the day\'s limit', async () => {
      const refused = async (what: string, setUp: (p: Rated) => Promise<unknown>, update?: (p: Rated) => Record<string, unknown>) => {
        const p = await inPlacement('alice');
        await queue(s, p);
        await setUp(p);
        expect([what, await send(p.db, update ? update(p) : willowTicketUpdate(p.uid, TS))]).toEqual([what, 'denied']);
      };
      await refused('the entry kept', async () => {}, (p) => ({ [rkWtPath(p.uid)]: { at: TS } }));
      await refused('no entry', (p) => s.put(rankedQueueEntryPath(p.uid), null));
      await refused('paired already', (p) => s.put(`${rankedQueueEntryPath(p.uid)}/claim`, { m: newMid(), by: uid('bob'), at: Date.now() }));
      await refused('placed', (p) => s.put(`${ratingPath(p.uid)}/g`, PLACE));
      await refused('no rating', (p) => s.put(ratingPath(p.uid), null));
      await refused('banned from ranked', (p) => s.put(`mod/rb/${p.uid}`, { until: Date.now() + HOUR, by: uid('boss'), at: Date.now() }));
      await refused('in a match', (p) => s.put(activePath(p.uid), newMid()));
      await refused('a ranked match unsettled', (p) => s.put(rkPendPath(p.uid), newMid()));
      await refused('the day\'s limit', (p) => s.patch({ [`${ratingPath(p.uid)}/dd`]: today(), [`${ratingPath(p.uid)}/dn`]: CONFIG.limits.rankedPerDay }));
      await refused('the own clock', async () => {}, (p) => ({ ...willowTicketUpdate(p.uid, TS), [rkWtPath(p.uid)]: { at: Date.now() } }));
      await refused('a field too many', async () => {}, (p) => ({ ...willowTicketUpdate(p.uid, TS), [rkWtPath(p.uid)]: { at: TS, x: 1 } }));
      await withConfig(s, 'flags/ranked', false, () => refused('ranked off', async () => {}));
    });

    it('refused: somebody else, a guest, an address that is not verified', async () => {
      const [p, q] = [await inPlacement('alice'), await inPlacement('bob')];
      await queue(s, p);
      for (const db of [q.db, s.asGuest(p.uid), s.asAccount(p.uid, { verified: false }), s.anon()]) expect(await send(db, willowTicketUpdate(p.uid, TS))).toBe('denied');
      expect(await send(p.db, willowTicketUpdate(p.uid, TS))).toBe('accepted');
      expect(await send(q.db, { [rkWtPath(p.uid)]: null })).toBe('denied');
    });

    it('goes without a count by its owner, and with the next ranked join, which can\'t leave it open', async () => {
      const p = await inPlacement('alice');
      await ticketed(p);
      expect(await send(p.db, { [rkWtPath(p.uid)]: null })).toBe('accepted');
      expect(await s.get(ratingPath(p.uid))).toEqual(p.rating); // nothing counted

      await ticketed(p);
      const entry = { at: TS, v: V, r: p.rating.r };
      expect(await attempt(p.db.ref(rankedQueueEntryPath(p.uid)).set(entry))).toBe('denied');
      expect(await send(p.db, { [rankedQueueEntryPath(p.uid)]: entry, [rkWtPath(p.uid)]: null })).toBe('accepted');
      expect(await s.get(rkWtPath(p.uid))).toBeNull();
      // Without a ticket, the join is as it was, with or without the delete.
      await s.put(rankedQueueEntryPath(p.uid), null);
      expect(await send(p.db, { [rankedQueueEntryPath(p.uid)]: entry, [rkWtPath(p.uid)]: null })).toBe('accepted');
    });
  });

  describe('the count', () => {
    it('one game more and the day\'s count, nothing else; the row names no match; the ticket goes', async () => {
      const p = await inPlacement('alice', { g: 0, w: 0, l: 0, st: 0, m: undefined });
      await ticketed(p);
      expect(await send(p.db, counted(p, p.rating))).toBe('accepted');
      const row = await s.get(ratingPath(p.uid));
      expect(row).toEqual({ ...p.rating, g: 1, dd: today(), dn: 1, at: expect.any(Number) });
      expect(Math.abs(row.at - Date.now())).toBeLessThan(10_000);
      expect(await s.get(rkWtPath(p.uid))).toBeNull();
    });

    it('the game that places: on the board at the rating the player has, in the same update', async () => {
      const p = await inPlacement('alice');
      await ticketed(p);
      const board = { season: SEASON, name: p.n };
      expect(await send(p.db, changed(counted(p, p.rating, board), leaderboardRowPath(SEASON, p.uid), { r: 1300 }))).toBe('denied');
      expect(await send(p.db, counted(p, p.rating, board))).toBe('accepted');
      const row = await s.get(ratingPath(p.uid));
      expect(row.g).toBe(PLACE);
      expect(row.m).toBeUndefined(); // it named the last real game before
      expect(await s.get(leaderboardRowPath(SEASON, p.uid))).toEqual({ r: 1200, n: p.n });
    });

    it('refused: no ticket, the ticket kept, a rating, a win, a loss, a streak, a match, two games, placed, another count, the own clock', async () => {
      const p = await inPlacement('alice');
      const path = ratingPath(p.uid);
      expect(await send(p.db, counted(p, p.rating))).toBe('denied'); // no ticket
      await ticketed(p);
      const good = counted(p, p.rating);
      const wrong: Array<[string, Record<string, unknown>]> = [
        ['the ticket kept', Object.fromEntries(Object.entries(good).filter(([k]) => k !== rkWtPath(p.uid)))],
        ...(['r', 'w', 'l', 'st', 'bs', 'best'] as const).map((f): [string, Record<string, unknown>] => [f, changed(good, path, { [f]: p.rating[f] + 1 })]),
        ['a match', changed(good, path, { m: newMid() })],
        ['two games', changed(good, path, { g: p.rating.g + 2 })],
        ['no game', changed(good, path, { g: p.rating.g })],
        ['another day', changed(good, path, { dd: today() - 1 })],
        ['another count', changed(good, path, { dn: 2 })],
        ['the own clock', changed(good, path, { at: Date.now() - SKEW })],
      ];
      for (const [what, update] of wrong) expect([what, await send(p.db, update)]).toEqual([what, 'denied']);
      const q = await inPlacement('bob');
      expect(await send(q.db, good)).toBe('denied'); // somebody else
      await s.put(`mod/rb/${p.uid}`, { until: Date.now() + HOUR, by: uid('boss'), at: Date.now() });
      expect(await send(p.db, good)).toBe('denied'); // banned meanwhile
      await s.put(`mod/rb/${p.uid}`, null);
      expect(await send(p.db, good)).toBe('accepted');

      const placed = await inPlacement('carol', { g: PLACE });
      await s.put(rkWtPath(placed.uid), { at: Date.now() }); // one left over from before
      expect(await send(placed.db, counted(placed, placed.rating))).toBe('denied');
    });
  });

  it('the cup takes nothing from a placement game against Willow', async () => {
    const k = '2031-02-01';
    const now = Date.now();
    await s.put(`config/cups/${k}`, { from: now - HOUR, to: now + HOUR, end: now + 2 * HOUR });
    const p = await inPlacement('alice', { g: 0, w: 0, l: 0, st: 0, m: undefined });
    // A real game in the cup's hours, handed in.
    const mid = newMid();
    const real = { ...p.rating, g: 1, l: 1, st: -1, m: mid, at: 1 };
    await s.patch({
      [ratingPath(p.uid)]: real,
      [metaPath(mid)]: { at: now - 60_000 },
      [historyRowPath(p.uid, mid)]: { o: 'x', n: 'x', w: false, d: 0, r: 1200, why: 'game', at: 1 },
    });
    const score = async () => cupScoreUpdate({ k, uid: p.uid, name: p.n, row: await s.get(cupRowPath(k, p.uid)), top: await s.get(cupTopPath(k)), signedUp: (await s.get(cupEntryPath(k, p.uid))) !== null, rating: await s.get(ratingPath(p.uid)), points: CONFIG.cup }, TS);
    expect(await send(p.db, await score())).toBe('accepted');
    // Then a placement game against Willow: one game more, and nothing to hand in.
    await ticketed(p);
    expect(await send(p.db, counted(p, real))).toBe('accepted');
    expect(await send(p.db, await score())).toBe('denied');
  });

  it('achievements about ranked games count the games against real opponents only', async () => {
    const p = await inPlacement('alice', { g: PLACE, w: 0, l: 0, st: 0, m: undefined });
    const put = (id: 'first' | 'settled') => attempt(p.db.ref(achievementPath(p.uid, id)).set(TS));
    expect(await put('first')).toBe('denied'); // every game was against Willow
    expect(await put('settled')).toBe('denied');
    await s.patch({ [`${ratingPath(p.uid)}/w`]: 1 });
    expect(await put('first')).toBe('accepted');
    expect(await put('settled')).toBe(PLACE <= 1 ? 'accepted' : 'denied');
    await s.patch({ [`${ratingPath(p.uid)}/l`]: PLACE - 1 });
    if (PLACE > 1) expect(await put('settled')).toBe('accepted');
  });
});
