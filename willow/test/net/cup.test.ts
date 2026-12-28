// The Saturday Cup as a page knows it (src/net/cup.ts): the calendar at each of its moments, and the
// page that follows the player's points and hands in their games, against the stand-in servers of
// account-fakes.ts, which may refuse a write. The real rules: cup.emulator.test.ts, test/rules/cup.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import type { Cup } from '../../src/net/config';
import { newCupRow } from '../../src/net/contract';
import { CUP_TRIES, cupOf, cupRowOf, cupsAt } from '../../src/net/cup';
import { FakeWorld } from './account-fakes';
import { serverValue } from './fakes';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
/** Noon of three Saturdays in Los Angeles. */
const [DEC12, DEC19, DEC26] = [12, 19, 26].map((day) => Date.UTC(2026, 11, day, 20));
const times = (from: number) => ({ from, to: from + 3 * HOUR, end: from + 4 * HOUR });
const CUPS = { '2026-12-12': times(DEC12), '2026-12-19': times(DEC19), '2026-12-26': times(DEC26) };
const calendar: Cup[] = Object.entries(CUPS).map(([k, cup]) => ({ k, ...cup }));
const points = { win: 3, run: 4, loss: 1 };

describe('the calendar', () => {
  it('at each of its moments: what is on, what comes, what is over, and when that changes', () => {
    const at = (now: number) => {
      const { begun, next, over, until } = cupsAt(calendar, now);
      return [begun?.k.slice(8) ?? null, next?.k.slice(8) ?? null, over?.k.slice(8) ?? null, until];
    };
    expect(at(DEC12 - 1)).toEqual([null, '12', null, DEC12]);
    expect(at(DEC12)).toEqual(['12', '19', null, DEC12 + 3 * HOUR]);
    expect(at(DEC12 + 3 * HOUR - 1)).toEqual(['12', '19', null, DEC12 + 3 * HOUR]);
    expect(at(DEC12 + 3 * HOUR)).toEqual(['12', '19', null, DEC12 + 4 * HOUR + 1]);
    expect(at(DEC12 + 4 * HOUR)).toEqual(['12', '19', null, DEC12 + 4 * HOUR + 1]); // a result may still come in
    expect(at(DEC12 + 4 * HOUR + 1)).toEqual(['12', '19', '12', DEC19]);
    expect(at(DEC19)).toEqual(['19', '26', '12', DEC19 + 3 * HOUR]);
    expect(at(DEC26 + WEEK)).toEqual(['26', null, '26', null]);
  });

  it('an empty one has nothing', () => {
    expect(cupsAt([], DEC19)).toEqual({ begun: null, next: null, over: null, until: null });
  });
});

describe('a row', () => {
  it('as it is read: whole, or none', () => {
    const row = { n: 'Fox', p: 3, w: 1, l: 0, g: 13, at: 5 };
    expect(cupRowOf({ ...row, x: 1 })).toEqual(row);
    for (const raw of [null, 'x', 3, [], { ...row, n: 3 }, ...['n', 'p', 'w', 'l', 'g', 'at'].map((key) => ({ ...row, [key]: undefined })), { ...row, p: '3' }]) expect([raw, cupRowOf(raw)]).toEqual([raw, null]);
  });

  it('after one more game: a win, from the third in a row on more, a loss', () => {
    const row = (over: object = {}) => ({ n: 'Fox', p: 6, w: 2, l: 0, g: 13, at: 5, ...over });
    expect(newCupRow(null, { g: 14, st: 9 }, points)).toEqual({ p: 3, w: 1, l: 0, g: 14 });
    expect(newCupRow(row({ p: 3, w: 1 }), { g: 14, st: 9 }, points)).toEqual({ p: 6, w: 2, l: 0, g: 14 });
    expect(newCupRow(row(), { g: 14, st: 3 }, points)).toEqual({ p: 10, w: 3, l: 0, g: 14 });
    expect(newCupRow(row(), { g: 14, st: 2 }, points)).toEqual({ p: 9, w: 3, l: 0, g: 14 });
    expect(newCupRow(row(), { g: 14, st: -1 }, points)).toEqual({ p: 7, w: 2, l: 1, g: 14 });
    expect(newCupRow(null, { g: 1, st: -5 }, points)).toEqual({ p: 1, w: 0, l: 1, g: 1 });
  });
});

// ── The page ──────────────────────────────────────────────────────────────────

/** As the database: the server's time and what is added to a number are worked out. */
class World extends FakeWorld {
  override put(writes: Record<string, unknown>): void {
    super.put(Object.fromEntries(Object.entries(writes).map(([path, value]) => [path, serverValue(value, this.value(path), Date.now())])));
  }
}
const M = (n: number) => `-Nabcdefghijklmnop${String(n).padStart(2, '0')}`;
const FOX = { 'profiles/me1': { n: 'Fox', k: 'fox', at: 1 } };
/** The own rating after a game that was applied `at`: the run after it, and the number of games. */
const rating = (m: number, st: number, g = 13, at = Date.now()) => ({ 'ratings/me1': { r: 1200, g, w: 1, l: 1, st, bs: 1, best: 1200, dd: 1, dn: 1, at, m: M(m) } });
/** A ranked win or loss, applied now, of a match that was paired a minute ago. */
const game = (m: number, st: number, o: { g?: number; pairedAt?: number; why?: string } = {}) => ({
  ...rating(m, st, o.g),
  [`matches/${M(m)}/meta/at`]: o.pairedAt ?? Date.now() - 60_000,
  [`history/me1/${M(m)}/why`]: o.why ?? 'game',
});

const opened: Array<() => void> = [];
async function page(rows: Record<string, unknown> = {}, player: { email?: string } = { email: 'ann@test.invalid' }) {
  const world = new World({ uid: 'me1', ...player });
  world.put({ 'config/cups': CUPS, 'config/cup': points, ...rows });
  const reads: string[] = [];
  world.mayRead = (path) => { if (!path.startsWith('profiles')) reads.push(path); return true; };
  const open = async () => {
    const ctx = { client: world.client, uid: 'me1' };
    const cup = cupOf(ctx);
    opened.push(() => { cup.stop(); accountOf(ctx).stop(); });
    await later();
    return cup;
  };
  return { world, reads, open, sent: () => world.log.filter((line) => line.startsWith('update ')).map((line) => line.slice(7).split(' ')), row: (k = '2026-12-19') => world.value(`cup/${k}/s/me1`) };
}
const later = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const [ROW, TOP] = ['cup/2026-12-19/s/me1', 'cup/2026-12-19/top'];
/** The player's sign-up and how many have signed up. */
const [ENTRY, COUNT] = ['cup/2026-12-19/in/me1', 'cup/2026-12-19/n'];

beforeEach(() => { vi.useFakeTimers({ now: DEC19 + HOUR }); });
afterEach(() => {
  for (const stop of opened.splice(0)) stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('what the page knows', () => {
  it('the cup that is on, the player\'s row in it and the last winner, and it says when they change', async () => {
    const p = await page({ ...FOX, [ROW]: { n: 'Fox', p: 6, w: 2, l: 0, g: 12, at: 5 }, 'cup/2026-12-12/top': { u: 'u7', n: 'Thistle', p: 31 } });
    const listens = vi.spyOn(p.world.client.sdk.database, 'onValue');
    const cup = await p.open();
    expect([cup.now.begun?.k, cup.mine?.p, cup.winner]).toEqual(['2026-12-19', 6, { u: 'u7', n: 'Thistle', p: 31 }]);
    let heard = 0;
    const off = cup.subscribe(() => { heard += 1; });
    p.world.put({ [`${ROW}/p`]: 9 });
    expect([cup.mine?.p, heard]).toEqual([9, 1]);
    const asked = listens.mock.calls.length;
    p.world.put({ 'config/cups/2027-01-02': times(DEC26 + WEEK) }); // nothing that concerns this cup
    await later();
    expect([cup.mine?.p, heard, listens.mock.calls.length, p.reads]).toEqual([9, 2, asked, ['cup/2026-12-12/top']]);
    off();
    p.world.put({ [`${ROW}/p`]: 12 });
    expect([cup.mine?.p, heard]).toEqual([12, 2]);
  });

  it('when a cup is over, its winner; when the next one begins, the row in that one', async () => {
    const p = await page({ ...FOX, [ROW]: { n: 'Fox', p: 6, w: 2, l: 0, g: 12, at: 5 }, [TOP]: { u: 'me1', n: 'Fox', p: 6 } });
    const cup = await p.open();
    let heard: unknown;
    cup.subscribe(() => { heard = cup.winner?.p; });
    expect([cup.winner, cup.now.over?.k]).toEqual([null, '2026-12-12']); // nobody played in that one
    await later(3 * HOUR);
    expect([cup.winner, cup.now.over?.k]).toEqual([null, '2026-12-12']); // the last moment for a result
    await later(1);
    expect([cup.winner, cup.now.over?.k, cup.mine?.p, heard]).toEqual([{ u: 'me1', n: 'Fox', p: 6 }, '2026-12-19', 6, 6]);
    await later(WEEK - 4 * HOUR);
    expect([cup.now.begun?.k, cup.mine, p.world.listenerCount(ROW), p.world.listenerCount('cup/2026-12-26/s/me1')]).toEqual(['2026-12-26', null, 0, 1]);
  });

  it('a new calendar counts at once, and without points there is no cup', async () => {
    const p = await page(FOX);
    const cup = await p.open();
    const timers = vi.getTimerCount();
    p.world.put({ 'config/cups': { '2026-12-20': times(DEC19 + DAY) } });
    expect([cup.now.begun, cup.now.next?.k, vi.getTimerCount()]).toEqual([null, '2026-12-20', timers]);
    p.world.put({ 'config/cup': null });
    expect([cup.now, vi.getTimerCount()]).toEqual([{ begun: null, next: null, over: null, until: null }, timers - 1]);
  });

  it('a cup in two months begins on time, though no timer can wait so long', async () => {
    const waits = vi.spyOn(globalThis, 'setTimeout');
    const p = await page({ ...FOX, 'config/cups': { '2027-02-27': times(DEC19 + 10 * WEEK) } });
    const cup = await p.open();
    await later(10 * WEEK - HOUR - 1);
    expect([cup.now.begun, cup.now.next?.k]).toEqual([null, '2027-02-27']);
    await later(1);
    expect(cup.now.begun?.k).toBe('2027-02-27');
    expect(Math.max(...waits.mock.calls.map(([, ms]) => ms ?? 0))).toBeLessThan(2 ** 31);
  });

  it('the points of one cup are never those of the next, however slow the answer is, and a game waits for it', async () => {
    const p = await page({ ...FOX, [ROW]: { n: 'Fox', p: 31, w: 8, l: 0, g: 12, at: 5 } });
    const next = 'cup/2026-12-26/s/me1';
    p.world.slow.add(next);
    const cup = await p.open();
    await later(WEEK);
    expect([cup.now.begun?.k, cup.mine]).toEqual(['2026-12-26', undefined]);
    p.world.put(game(1, 9));
    await later();
    expect(p.sent()).toEqual([]);
    p.world.put({ [next]: null });
    await later();
    expect([p.sent().length, p.row('2026-12-26')]).toEqual([1, expect.objectContaining({ p: 3, w: 1, g: 13 })]);
  });

  it('a guest sees the cup and its winner, and has no row', async () => {
    const p = await page({ 'cup/2026-12-12/top': { u: 'u7', n: 'Thistle', p: 31 }, ...game(1, 1) }, {});
    const cup = await p.open();
    expect([cup.now.begun?.k, cup.mine, cup.winner?.n, p.world.listenerCount(ROW), p.world.listenerCount('ratings/me1'), p.sent()]).toEqual(['2026-12-19', undefined, 'Thistle', 0, 0, []]);
  });

  it('a winner that can\'t be read is nobody, and a broken one too', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const top = { u: 'u7', n: 'Thistle', p: 31 };
    for (const broken of [{ u: undefined }, { u: 7 }, { n: undefined }, { p: undefined }, { p: '31' }]) {
      const p = await page({ 'cup/2026-12-12/top': { ...top, ...broken } });
      expect([broken, (await p.open()).winner]).toEqual([broken, null]);
    }
    expect(warn).not.toHaveBeenCalled();
    const p = await page({ 'cup/2026-12-12/top': top });
    const cup = await p.open();
    expect(cup.winner).toEqual(top);
    p.world.mayRead = () => false;
    await later(WEEK); // another cup is over, and nobody knows who won it
    expect(cup.winner).toBeNull();
    expect(warn).toHaveBeenCalledWith('[scape] cup: the last winner could not be read:', expect.anything());
  });

  it('one page has one, and after its end nothing is followed', async () => {
    const p = await page(FOX);
    const cup = await p.open();
    expect(cupOf({ client: p.world.client, uid: 'me1' })).toBe(cup);
    const timers = vi.getTimerCount();
    cup.stop();
    expect([p.world.listenerCount(ROW), p.world.listenerCount('ratings/me1'), vi.getTimerCount()]).toEqual([0, 0, timers - 1]);
    p.world.put({ ...game(1, 1) });
    await later(WEEK);
    expect(p.sent()).toEqual([]);
  });
});

describe('handing a game in', () => {
  it('right after it was applied: the points and the first place, in one update', async () => {
    const p = await page({ ...FOX, [ENTRY]: 5, [COUNT]: 4 });
    const cup = await p.open();
    p.world.put(game(1, 1));
    await later();
    expect(p.sent()).toEqual([[ROW, TOP]]);
    expect(p.row()).toEqual({ n: 'Fox', p: 3, w: 1, l: 0, g: 13, at: DEC19 + HOUR });
    expect(p.world.value(TOP)).toEqual({ u: 'me1', n: 'Fox', p: 3 });
    expect(cup.mine?.p).toBe(3);
  });

  it('the first one signs up a player who has not done so, and nobody twice', async () => {
    const p = await page({ ...FOX, [COUNT]: 4 });
    await p.open();
    p.world.put(game(1, 1));
    await later();
    expect([p.sent(), p.world.value(ENTRY), p.world.value(COUNT)]).toEqual([[[ROW, TOP, ENTRY, COUNT]], DEC19 + HOUR, 5]);
    p.world.put(game(2, 2, { g: 14 }));
    await later();
    expect([p.sent().slice(1), p.world.value(COUNT)]).toEqual([[[ROW, TOP]], 5]);
  });

  it('signed up in another tab at the same moment: it reads again, and then only the points are missing', async () => {
    const p = await page(FOX);
    await p.open();
    p.world.rule = (writes) => {
      p.world.taken = { [ENTRY]: 7, [COUNT]: 1 };
      return !(ENTRY in writes);
    };
    p.world.put(game(1, 1));
    await later(1_000);
    expect([p.sent(), p.world.value(ENTRY), p.world.value(COUNT)]).toEqual([[[ROW, TOP, ENTRY, COUNT], [ROW, TOP]], 7, 1]);
  });

  it('each game once; the next one counts on', async () => {
    const p = await page(FOX);
    await p.open();
    p.world.put(game(1, 1));
    await later();
    p.world.put({ 'config/sp': { game: 5, firstWin: 5 } }); // the page looks again
    p.world.put(rating(1, 1));
    await later();
    expect(p.sent()).toHaveLength(1);
    p.world.put(game(2, 2, { g: 14 }));
    await later();
    p.world.put(game(3, 3, { g: 15 }));
    await later();
    expect([p.sent().length, p.row()]).toEqual([3, { n: 'Fox', p: 10, w: 3, l: 0, g: 15, at: DEC19 + HOUR }]);
  });

  it('the first place stays with somebody who has as many points', async () => {
    const p = await page({ ...FOX, [ENTRY]: 5, [TOP]: { u: 'u7', n: 'Thistle', p: 3 } });
    await p.open();
    p.world.put(game(1, 1));
    await later();
    expect(p.sent()).toEqual([[ROW]]);
    p.world.put(game(2, 2, { g: 14 }));
    await later();
    expect(p.world.value(TOP)).toEqual({ u: 'me1', n: 'Fox', p: 6 });
  });

  it('at the start of the page, for a game that another page applied', async () => {
    const p = await page({ ...FOX, ...game(1, -1) });
    await p.open();
    expect(p.row()).toMatchObject({ p: 1, w: 0, l: 1 });
  });

  it('a loss only when it was played to its end, a win however it ended', async () => {
    for (const why of ['concede', 'time', 'afk', 'abandon', 'ruled']) {
      const lost = await page({ ...FOX, ...game(1, -1, { why }) });
      await lost.open();
      expect([why, lost.sent()]).toEqual([why, []]);
      const won = await page({ ...FOX, ...game(1, 1, { why }) });
      await won.open();
      expect([why, won.sent().length]).toEqual([why, 1]);
    }
  });

  it('only a game that was paired in the hours, and it asks once', async () => {
    for (const [pairedAt, count] of [[DEC19 - 1, 0], [DEC19, 1], [DEC19 + 3 * HOUR - 1, 1], [DEC19 + 3 * HOUR, 0], [null, 0]] as const) {
      vi.setSystemTime(DEC19 + 3.5 * HOUR);
      const p = await page({ ...FOX, ...game(1, 1), [`matches/${M(1)}/meta/at`]: pairedAt });
      await p.open();
      p.world.put(rating(1, 1));
      await later();
      expect([pairedAt, p.sent().length, p.reads.filter((path) => path.startsWith('matches/')).length]).toEqual([pairedAt, count, 1]);
    }
  });

  it('nothing is read for a game that was applied before the cup began, or after its end', async () => {
    const early = await page({ ...FOX, ...game(1, 1), ...rating(1, 1, 13, DEC19 - 1) });
    await early.open();
    vi.setSystemTime(DEC19 + 4 * HOUR + 1);
    const late = await page({ ...FOX, ...game(1, 1) });
    await late.open();
    for (const p of [early, late]) expect([p.sent(), p.reads.filter((path) => path.startsWith('matches/'))]).toEqual([[], []]);
    vi.setSystemTime(DEC19 + 4 * HOUR);
    const last = await page({ ...FOX, ...game(1, 1, { pairedAt: DEC19 }) });
    await last.open();
    expect(last.sent()).toHaveLength(1);
  });

  it('not without a username or a rating with a match, and as soon as there is one', async () => {
    const p = await page(game(1, 1));
    await p.open();
    expect(p.sent()).toEqual([]);
    p.world.put(FOX);
    await later();
    expect([p.sent().length, p.world.listenerCount('ratings/me1')]).toEqual([1, 1]);
  });

  it('a rating without a game, or a damaged one, asks for nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const right = game(1, 1);
    for (const broken of [{ g: 0, st: 0, m: undefined }, { g: undefined }, { g: '13' }, { st: undefined }, { at: undefined }, { m: undefined }, { m: 'x' }]) {
      const p = await page({ ...FOX, ...right, 'ratings/me1': { ...(right as { 'ratings/me1': object })['ratings/me1'], ...broken } });
      await p.open();
      expect([broken, p.sent(), p.reads.filter((path) => path.startsWith('matches/'))]).toEqual([broken, [], []]);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('another player takes the first place at the same moment: it reads again and tries again', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const p = await page({ ...FOX, [ENTRY]: 5 });
    await p.open();
    let refused = 0;
    p.world.rule = (writes) => {
      if (refused > 0) return true;
      refused += 1;
      p.world.taken = { [TOP]: { u: 'u7', n: 'Thistle', p: 6 } };
      return TOP in writes ? false : true;
    };
    p.world.put(game(1, 1));
    await later();
    expect([p.sent(), p.row()]).toEqual([[[ROW, TOP]], null]);
    await later(499);
    expect(p.sent()).toHaveLength(1);
    await later(1);
    expect([p.sent(), p.row()]).toEqual([[[ROW, TOP], [ROW]], expect.objectContaining({ p: 3 })]);
    expect(p.world.value(TOP)).toEqual({ u: 'u7', n: 'Thistle', p: 6 });
  });

  it('another page of the player was faster: nothing more to do', async () => {
    const p = await page(FOX);
    await p.open();
    const theirs = { n: 'Fox', p: 3, w: 1, l: 0, g: 13, at: 9 };
    p.world.rule = () => {
      p.world.taken = { [ROW]: theirs };
      return false;
    };
    p.world.put(game(1, 1));
    await later(10_000);
    expect([p.sent().length, p.row()]).toEqual([1, theirs]);
  });

  it('a server that keeps refusing: some tries, one warning, and the next game is tried again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = await page(FOX);
    await p.open();
    p.world.rule = () => false;
    p.world.put(game(1, 1));
    await later(60_000);
    expect([p.sent().length, warn.mock.calls.length]).toEqual([CUP_TRIES, 1]);
    p.world.put({ 'config/sp': { game: 5, firstWin: 5 } });
    await later(60_000);
    expect(p.sent()).toHaveLength(CUP_TRIES);
    p.world.rule = () => true;
    p.world.put(game(2, 2, { g: 14 }));
    await later();
    expect(p.row()).toMatchObject({ p: 3, w: 1, g: 14 });
  });

  it('what can\'t be read is tried again when something changes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = await page(FOX);
    await p.open();
    p.world.fail(`get matches/${M(1)}/meta/at`, new Error('offline'));
    p.world.put(game(1, 1));
    await later();
    expect([p.sent(), warn.mock.calls.length]).toEqual([[], 1]);
    p.world.put(rating(1, 1));
    await later();
    expect(p.sent()).toHaveLength(1);
  });

  it('a game that comes while the last one is under way is handed in after it', async () => {
    const p = await page(FOX);
    await p.open();
    let answer!: () => void;
    p.world.holdWrite = new Promise((resolve) => { answer = resolve; });
    p.world.put(game(1, 1));
    await later();
    p.world.put(game(2, 2, { g: 14 }));
    await later();
    expect(p.sent()).toHaveLength(1);
    answer();
    await later();
    expect([p.sent().length, p.row()]).toEqual([2, expect.objectContaining({ p: 6, w: 2, g: 14 })]);
  });

  it('a result that the server takes back is let go without a word, and counts once it is there for good', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const takenBack = { 'ratings/me1': rating(9, 1, 12, DEC19 - 1)['ratings/me1'] };
    for (const [st, points] of [[1, 3], [-1, 1]] as const) {
      const p = await page({ ...FOX, ...takenBack });
      await p.open();
      // The page shows a result of its own that the server refuses. A refused loss left no row in the history.
      p.world.rule = () => { p.world.put(takenBack); return false; };
      p.world.mayRead = (path) => { if (path.startsWith('history/')) p.world.put(takenBack); return true; };
      p.world.put({ ...game(1, st), [`history/me1/${M(1)}/why`]: null });
      await later(60_000);
      expect([st, p.sent().length, p.row()]).toEqual([st, st > 0 ? 1 : 0, null]);
      p.world.rule = () => true;
      p.world.mayRead = () => true;
      p.world.put(game(1, st));
      await later();
      expect([st, p.row()]).toEqual([st, expect.objectContaining({ p: points, g: 13 })]);
    }
    expect(warn).not.toHaveBeenCalled();
  });
});
