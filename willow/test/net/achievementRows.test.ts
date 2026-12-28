// An account's achievements in the database (src/net/achievementRows.ts), against the stand-in servers
// of account-fakes.ts: the page sees its own write at once, and the server may still refuse it. The
// real rules: achievementRows.emulator.test.ts.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Achievements } from '../../src/net/achievements';
import { AccountAchievements, SETTLE_MS, achievementRowsOf } from '../../src/net/achievementRows';
import { ANCIENT_IDS, GIANT_GAIN, NIGHTS_NEEDED, type AchievementId } from '../../src/net/contract';
import { cupOf } from '../../src/net/cup';
import { NO_SKIN, keepSkin, keptSkin } from '../../src/net/skins';
import { memoryStore } from '../../src/net/store';
import { FakeWorld } from './account-fakes';
import { SERVER_TS } from './fakes';

const CONFIG = JSON.parse(readFileSync(new URL('../../tools/config/config.prod.json', import.meta.url), 'utf8')) as { elo: { place: number } };
const NOW = Date.UTC(2026, 11, 19, 15);
const MID = (n: number) => `-Nabcdefghijklmnop${String(n).padStart(2, '0')}`;
const rating = (over: object = {}) => ({ r: 1200, g: 0, w: 0, l: 0, st: 0, bs: 0, best: 1200, dd: 0, dn: 0, at: 1, ...over });

/** A page whose player is me1: an account (or a guest), with these rows in the database. */
async function page(rows: Record<string, unknown> = {}, player: { email?: string } = { email: 'ann@test.invalid' }) {
  const world = new FakeWorld({ uid: 'me1', ...player });
  world.put({ config: CONFIG, ...rows });
  const record = new Achievements(memoryStore());
  const unlocked: AchievementId[] = [];
  record.subscribe((fresh) => unlocked.push(...fresh));
  const reads: string[] = [];
  world.mayRead = (path) => { reads.push(path); return true; };
  const open = async () => {
    const keeper = new AccountAchievements(world.client, 'me1', record);
    opened.push(keeper);
    await later();
    return keeper;
  };
  return { world, record, unlocked, reads, open, written: () => world.log.filter((line) => line.startsWith('set ')).map((line) => line.slice(4)) };
}
const opened: AccountAchievements[] = [];
/** A little more than the page waits before it looks at a change. */
const later = (ms = SETTLE_MS + 50) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => {
  for (const keeper of opened.splice(0)) keeper.stop();
  keepSkin(NO_SKIN);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the rows as they are read', () => {
  it('takes what is a row, and nothing else', () => {
    const rows = { win1: 5, giant: MID(1), silver: '2026-12-19', days: { n: 2, d: 9 } };
    expect(achievementRowsOf({ ...rows, run3: 'soon', gold: '2026-12', cup: 4, ritual: null })).toEqual(rows);
    for (const none of [null, 'x', [], { days: { n: 'two', d: 9 } }, { toString: 5 }]) expect(achievementRowsOf(none)).toEqual({});
  });
});

describe('when the page knows the player', () => {
  it('a guest has no rows: nothing is read, followed or written', async () => {
    const p = await page({ 'ratings/me1': rating({ g: 5, w: 5 }) }, {});
    const keeper = await p.open();
    p.record.unlock('ritual');
    await later();
    expect([p.reads, p.written(), p.world.listenerCount('ratings/me1')]).toEqual([[], [], 0]);
    expect(keeper.counts).toEqual({ rating: null, nights: 0, cup: 0 });
  });

  it('nothing either while nobody knows yet who the player is', async () => {
    const p = await page();
    p.world.user!.getIdTokenResult = () => new Promise(() => {});
    await p.open();
    expect([p.reads, p.world.listenerCount('ratings/me1')]).toEqual([[], 0]);
  });

  it('follows the account once, whatever else changes about it', async () => {
    const p = await page();
    await p.open();
    p.world.put({ 'profiles/me1': { n: 'Fox', k: 'fox', at: 1 } });
    await later();
    expect(p.world.listenerCount('wallet/me1')).toBe(1);
    expect(p.reads.filter((path) => path === 'ach/me1')).toHaveLength(1);
  });

  it('an account: its rows go into the record at once and without a word', async () => {
    const p = await page({ 'ach/me1': { first: 4, win1: 5, ritual: 7, days: { n: 3, d: 9 } }, 'ratings/me1': rating({ g: 4, w: 2, bs: 1, best: 1216 }) });
    const keeper = new AccountAchievements(p.world.client, 'me1', p.record);
    opened.push(keeper);
    await vi.advanceTimersByTimeAsync(0);
    expect(p.record.record).toMatchObject({ of: 'me1', got: { first: 4, win1: 5, ritual: 7 } });
    expect(keeper.counts).toMatchObject({ rating: { r: 1200, g: 4, w: 2, st: 0 }, nights: 3 });
    expect(p.unlocked).toEqual([]);
  });

  it('a guest who makes an account: from then on, and what the guest did goes in', async () => {
    const p = await page({}, {});
    await p.open();
    p.record.unlock('ritual');
    const { auth } = p.world.client.sdk;
    await auth.linkWithCredential(p.world.client.auth.currentUser!, auth.EmailAuthProvider.credential('ann@test.invalid', 'a good one'));
    await later();
    await later();
    expect(p.written()).toEqual(['ach/me1/ritual']);
    expect(p.record.record).toMatchObject({ of: 'me1', got: { ritual: expect.any(Number) } });
    expect(p.unlocked).toEqual(['ritual']); // by the guest, once
  });

  it('the guest\'s card back goes in too: after the row that its emblem asks for, and once there is a username', async () => {
    keepSkin({ of: null, skin: '13463' });
    const p = await page();
    p.record.unlock('willow');
    await p.open();
    expect(p.written()).toEqual(['ach/me1/willow']);
    p.world.put({ 'profiles/me1': { n: 'Fox', k: 'fox', at: 1 } });
    await later();
    expect([p.written(), keptSkin()]).toEqual([['ach/me1/willow', 'profiles/me1/s'], { of: 'me1', skin: '13463' }]);
    await later(60_000);
    expect(p.written()).toHaveLength(2);
  });

  it('a card back that is refused holds up nothing, and stays the guest\'s', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    keepSkin({ of: null, skin: '13469' });
    const p = await page({ 'profiles/me1': { n: 'Fox', k: 'fox', at: 1 } });
    p.world.rule = (writes) => !('profiles/me1/s' in writes);
    await p.open();
    expect([keptSkin(), warn.mock.calls.length]).toEqual([{ of: null, skin: '13469' }, 2]); // when the rows are read, and when the page looks again
    p.record.unlock('ritual');
    await later();
    expect(p.written().filter((path) => path.startsWith('ach/'))).toEqual(['ach/me1/ritual']);
  });
});

describe('what the own rating proves', () => {
  it('writes each row once, with the time of the server, and then tells the player', async () => {
    const p = await page({ 'ratings/me1': rating({ g: 1, w: 1, bs: 1 }) });
    const keeper = await p.open();
    expect(p.written()).toEqual(['ach/me1/first', 'ach/me1/win1']);
    expect(p.world.value('ach/me1')).toEqual({ first: SERVER_TS, win1: SERVER_TS });
    expect(p.unlocked).toEqual(['first', 'win1']);
    p.world.put({ 'ratings/me1': rating({ r: 1244, g: 4, w: 3, st: 2, bs: 3, best: 1260 }) });
    await later();
    expect(p.written().slice(2)).toEqual(['ach/me1/run3']);
    expect(p.unlocked.slice(2)).toEqual(['run3']);
    expect(keeper.counts.rating).toMatchObject({ r: 1244, g: 4, w: 3, st: 2 });
    // Another page of the same player: the rows are there, nothing is left to write.
    p.world.put({ 'ach/me1': { first: 5, win1: 5, run3: 6 } }); // as the server has them by now
    const again = new AccountAchievements(p.world.client, 'me1', p.record);
    opened.push(again);
    await later();
    expect(p.written()).toHaveLength(3);
  });

  it('every number from its own on', async () => {
    const { place } = CONFIG.elo;
    const p = await page({ 'ratings/me1': rating({ g: place - 1, w: 9, bs: 4, best: 1399 }) });
    await p.open();
    expect(p.unlocked).toEqual(['first', 'win1', 'run3']);
    p.world.put({ 'ratings/me1': rating({ g: place, w: 10, bs: 5, best: 1400 }) });
    await later();
    expect(p.unlocked.slice(3)).toEqual(['win10', 'run5', 'settled', 'expert']);
    p.world.put({ 'ratings/me1': rating({ g: 90, w: 50, bs: 5, best: 1600 }) });
    await later();
    expect(p.unlocked.slice(7)).toEqual(['win50', 'master']);
  });

  it('Settled waits for the number of placement games', async () => {
    const p = await page({ config: null, 'ratings/me1': rating({ g: 90, l: 90 }) });
    await p.open();
    expect(p.unlocked).toEqual(['first']);
    p.world.put({ config: CONFIG });
    await later();
    expect(p.unlocked).toEqual(['first', 'settled']);
  });

  it('placement games against Willow (g without w or l) prove neither First nor Settled', async () => {
    const { place } = CONFIG.elo;
    const p = await page({ 'ratings/me1': rating({ g: place }) });
    await p.open();
    expect(p.unlocked).toEqual([]);
    p.world.put({ 'ratings/me1': rating({ g: place + 1, l: 1 }) });
    await later();
    expect(p.unlocked).toEqual(['first']);
  });

  it('a result that the server refuses proves nothing: it is gone again before the page looks', async () => {
    const p = await page({ 'ratings/me1': rating({ g: 3 }), 'ach/me1': { first: 5 } });
    await p.open();
    p.world.put({ 'ratings/me1': rating({ g: 4, w: 1, bs: 1 }) });
    await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
    p.world.put({ 'ratings/me1': rating({ g: 3 }) });
    await later();
    expect(p.written()).toEqual([]);
  });

  it('a row that is refused is not tried again on this page, and holds up no other', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = await page({ 'ratings/me1': rating({ g: 1, w: 1, bs: 1 }) });
    p.world.rule = (writes) => !('ach/me1/first' in writes);
    await p.open();
    expect(p.unlocked).toEqual(['win1']);
    p.world.put({ 'ratings/me1': rating({ g: 2, w: 1 }) });
    await later();
    expect(p.written()).toEqual(['ach/me1/first', 'ach/me1/win1']);
    expect(warned).toHaveBeenCalledOnce();
    warned.mockRestore();
  });

  it('rows that could not be read are read again at the next change', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = await page({ 'ach/me1': { first: 5 } });
    p.world.fail('get ach/me1', new Error('offline'));
    p.world.fail('get ach/me1', new Error('offline'));
    await p.open();
    expect([p.record.record.of, p.written()]).toEqual([null, []]);
    p.world.put({ 'ratings/me1': rating({ g: 1, w: 1 }) });
    await later();
    expect(p.record.record.of).toBe('me1');
    expect(p.written()).toEqual(['ach/me1/win1']);
    warned.mockRestore();
  });
});

describe('days with a ranked win', () => {
  it('one more for every new day of the wallet, and Night shift with the last one needed', async () => {
    const p = await page({ 'wallet/me1': { sp: 40, fw: 20_000, m: MID(1) } });
    const keeper = await p.open();
    expect(p.world.value('ach/me1')).toEqual({ days: { n: 1, d: 20_000 } });
    p.world.put({ 'wallet/me1': { sp: 50, fw: 20_000, m: MID(2) } }); // a second win of that day
    await later();
    expect(keeper.counts.nights).toBe(1);
    for (let n = 2; n <= NIGHTS_NEEDED; n += 1) {
      expect(p.unlocked).toEqual([]);
      p.world.put({ 'wallet/me1/fw': 20_000 + 3 * n });
      await later();
      expect(keeper.counts.nights).toBe(n);
    }
    expect(p.world.value('ach/me1')).toEqual({ days: { n: NIGHTS_NEEDED, d: 20_000 + 3 * NIGHTS_NEEDED }, nights: SERVER_TS });
    expect(p.unlocked).toEqual(['nights']);
  });

  it('a day that another device of the player has counted is not lost and not counted twice', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = await page({ 'ach/me1': { days: { n: 4, d: 20_000 } }, 'wallet/me1': { sp: 40, fw: 20_000, m: MID(1) } });
    const keeper = await p.open();
    p.world.put({ 'ach/me1/days': { n: 5, d: 20_001 } }); // the other device
    const one = (writes: Record<string, unknown>) => (writes['ach/me1/days'] as { n: number; d: number } | undefined);
    let stored = { n: 5, d: 20_001 };
    p.world.rule = (writes) => {
      const days = one(writes);
      if (days && (days.n !== stored.n + 1 || days.d <= stored.d)) return false;
      if (days) stored = days;
      return true;
    };
    p.world.put({ 'wallet/me1/fw': 20_001 });
    await later();
    await later(); // nothing changes meanwhile: after the refusal it reads what is there
    expect(keeper.counts.nights).toBe(5);
    p.world.put({ 'wallet/me1/fw': 20_002 });
    await later();
    expect(keeper.counts.nights).toBe(6);
    expect(p.world.value('ach/me1/days')).toEqual({ n: 6, d: 20_002 });
    warned.mockRestore();
  });

  it('a day that the server refuses is not tried again on this page; the next one is', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = await page({ 'wallet/me1': { sp: 40, fw: 20_000, m: MID(1) } });
    p.world.rule = () => false;
    const keeper = await p.open();
    p.world.put({ 'wallet/me1/sp': 50 });
    await later();
    expect([p.written(), keeper.counts.nights]).toEqual([['ach/me1/days'], 0]);
    p.world.rule = () => true;
    p.world.put({ 'wallet/me1/fw': 20_001 });
    await later();
    expect(p.world.value('ach/me1')).toEqual({ days: { n: 1, d: 20_001 } });
    warned.mockRestore();
  });

  it('none before the first ranked win', async () => {
    const p = await page({ 'wallet/me1': { sp: 10, fw: 0, m: MID(1) } });
    await p.open();
    expect(p.written()).toEqual([]);
  });
});

describe('what one ranked win proves', () => {
  /** `last`: what the last move was, and the seat it came from. This player has seat b. */
  const game = (n: number, over: object = {}, setup: { ancient?: string; last?: { t: string; by: 'a' | 'b' } } = {}) => ({
    [`history/me1/${MID(n)}`]: { o: 'bob1', n: 'Bob', w: true, d: 16, r: 1216, why: 'game', at: n, ...over },
    [`matches/${MID(n)}/meta`]: { a: 'bob1', b: 'me1', mode: 'ranked', v: 3, at: 1 },
    [`matches/${MID(n)}/setup/anc/me1`]: { d: setup.ancient ?? 'misty_isle', at: 1 },
    [`matches/${MID(n)}/result/claim`]: { w: 'me1', why: 'game', by: 'me1', at: 1, seq: 9, h: 'h' },
    [`matches/${MID(n)}/actions/s000009`]: { by: setup.last?.by ?? 'a', a: JSON.stringify({ t: setup.last?.t ?? 'passPriority' }), at: 1, h: 'h' },
  });
  const DONE = { first: 1, win1: 1, run3: 1 };
  const applied = (n: number) => ({ 'ratings/me1': rating({ g: n, w: 1, bs: 1, m: MID(n) }) });

  it('the Ancient it began with, with the match as its proof', async () => {
    const p = await page({ 'ach/me1': DONE, ...game(1), ...applied(1) });
    await p.open();
    expect(p.world.value('ach/me1')).toEqual({ ...DONE, misty_isle: MID(1) });
    expect(p.unlocked).toEqual(['misty_isle']);
  });

  it('Giant slayer from the gain on that it needs', async () => {
    for (const [d, proven] of [[GIANT_GAIN - 1, []], [GIANT_GAIN, ['giant']]] as const) {
      const p = await page({ 'ach/me1': { ...DONE, misty_isle: MID(7) }, ...game(1, { d }), ...applied(1) });
      await p.open();
      expect([d, p.unlocked]).toEqual([d, proven]);
    }
  });

  it('Imagination: begun with it, played to its end, and the last move was its own use of the Ancient', async () => {
    const field = { ancient: 'field_of_imagination', last: { t: 'useAncient', by: 'b' } } as const;
    const cases: Array<[string, boolean, Record<string, unknown>]> = [
      ['all of it', true, game(1, {}, field)],
      ['another Ancient', false, game(1, {}, { ...field, ancient: 'misty_isle' })],
      ['the opponent gave up', false, game(1, { why: 'concede' }, field)],
      ["the opponent's move", false, game(1, {}, { ...field, last: { t: 'useAncient', by: 'a' } })],
      ['another move', false, game(1, {}, { ...field, last: { t: 'playCard', by: 'b' } })],
      ['no last move', false, { ...game(1, {}, field), [`matches/${MID(1)}/result/claim/seq`]: null }],
    ];
    const warned = vi.spyOn(console, 'warn');
    for (const [what, proven, rows] of cases) {
      const p = await page({ 'ach/me1': { ...DONE, misty_isle: MID(7), field_of_imagination: MID(8) }, ...rows, ...applied(1) });
      await p.open();
      expect([what, p.unlocked]).toEqual([what, proven ? ['imagine'] : []]);
    }
    expect(warned).not.toHaveBeenCalled();
    warned.mockRestore();
  });

  it('nothing for a lost game, and no look at the match', async () => {
    const p = await page({ 'ach/me1': DONE, ...game(1, { w: false, d: -30 }), ...applied(1) });
    await p.open();
    expect(p.unlocked).toEqual([]);
    expect(p.reads).toEqual(['ach/me1', `history/me1/${MID(1)}`]);
  });

  it('looks each game up once, and none once nothing is left to prove', async () => {
    const p = await page({ 'ach/me1': DONE, ...game(1), ...game(2, { w: false }), ...applied(1) });
    await p.open();
    p.world.put({ 'ratings/me1/st': 0 });
    await later();
    expect(p.reads.filter((path) => path.startsWith('history/'))).toEqual([`history/me1/${MID(1)}`]);
    p.world.put(applied(2));
    await later();
    expect(p.reads.filter((path) => path.startsWith('history/'))).toHaveLength(2);

    const all = Object.fromEntries([...ANCIENT_IDS, 'giant', 'imagine'].map((id) => [id, MID(7)]));
    const done = await page({ 'ach/me1': { ...DONE, ...all }, ...game(1, { d: 30 }), ...applied(1) });
    await done.open();
    expect(done.reads).toEqual(['ach/me1']);
  });
});

describe('what the Saturday Cup proves', () => {
  const HOUR = 3_600_000;
  const times = (from: number) => ({ from, to: from + 3 * HOUR, end: from + 4 * HOUR });
  const [LAST, TODAY] = [Date.UTC(2026, 11, 12, 20), Date.UTC(2026, 11, 19, 20)];
  const CUPS = { 'config/cups': { '2026-12-12': times(LAST), '2026-12-19': times(TODAY), '2026-12-26': times(TODAY + 168 * HOUR) } };
  const row = (p: number) => ({ 'cup/2026-12-19/s/me1': { n: 'Fox', p, w: 1, l: 0, g: 3, at: 5 } });
  const proofs = (p: Awaited<ReturnType<typeof page>>) => p.written().map((path) => [path, p.world.value(path)]);
  beforeEach(() => { vi.setSystemTime(TODAY + HOUR); });

  it('each badge with the points it asks for, and the cup as its proof', async () => {
    const p = await page({ ...CUPS, ...row(5) });
    const keeper = await p.open();
    expect([p.written(), keeper.counts.cup]).toEqual([[], 5]);
    const told = vi.fn();
    keeper.subscribe(told);
    p.world.put(row(6));
    expect([told.mock.calls.length, keeper.counts.cup]).toEqual([1, 6]);
    await later();
    expect([proofs(p), p.unlocked]).toEqual([[['ach/me1/bronze', '2026-12-19']], ['bronze']]);
    p.world.put(row(20));
    await later();
    expect([proofs(p).slice(1), p.unlocked.slice(1)]).toEqual([[['ach/me1/silver', '2026-12-19'], ['ach/me1/gold', '2026-12-19']], ['silver', 'gold']]);
  });

  it('also when the page is opened again after the cup; the points count until it is over', async () => {
    vi.setSystemTime(TODAY + 3.5 * HOUR);
    const p = await page({ ...CUPS, ...row(12), 'ach/me1': { bronze: '2026-12-12' } });
    const keeper = await p.open();
    expect([proofs(p), keeper.counts.cup]).toEqual([[['ach/me1/silver', '2026-12-19']], 12]);
    await later(HOUR);
    expect(keeper.counts.cup).toBe(0);
    const next = await page({ ...CUPS, ...row(12) });
    expect([(await next.open()).counts.cup, next.written()]).toEqual([0, ['ach/me1/bronze', 'ach/me1/silver']]);
  });

  it('Champion: the first place of the cup that is over, with enough points, and nobody else\'s', async () => {
    const top = (u: string, points: number) => ({ 'cup/2026-12-12/top': { u, n: 'Fox', p: points } });
    for (const [u, points, written] of [['me1', 12, [['ach/me1/champion', '2026-12-12']]], ['me1', 11, []], ['you2', 30, []]] as const) {
      const p = await page({ ...CUPS, ...top(u, points) });
      await p.open();
      expect([u, points, proofs(p)]).toEqual([u, points, written]);
    }
  });
});

describe('what the record hands in', () => {
  it('the own word with the time of the server, and the first online game with its match', async () => {
    const p = await page();
    p.record.unlock('willow', 5);
    p.record.unlock('first', MID(3));
    await p.open();
    expect(p.world.value('ach/me1')).toEqual({ willow: SERVER_TS, first: MID(3) });
    // And whatever comes while the page is open.
    p.record.unlock('times');
    await later();
    expect(p.written().at(-1)).toBe('ach/me1/times');
  });

  it('a match that the database does not know is taken back; the own word stays in the record', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = await page();
    p.record.unlock('ritual', 5);
    p.record.unlock('first', MID(3));
    p.world.rule = () => false;
    await p.open();
    expect(p.record.record.got).toEqual({ ritual: 5 });
    warned.mockRestore();
  });
});

it('does one thing at a time: what changes while an answer is out waits for it', async () => {
  const p = await page({
    'ach/me1': { first: 1, win1: 1 },
    [`history/me1/${MID(1)}`]: { o: 'bob1', n: 'Bob', w: true, d: 30, r: 1230, why: 'game', at: 1 },
    'ratings/me1': rating({ g: 1, w: 1, m: MID(1) }),
  });
  let answer = () => {};
  p.world.holdWrite = new Promise((resolve) => { answer = resolve; });
  await p.open();
  expect(p.written()).toEqual(['ach/me1/giant']);
  p.record.unlock('ritual');
  await later();
  await later();
  expect([p.written(), p.reads.filter((path) => path.startsWith('history/'))]).toEqual([['ach/me1/giant'], [`history/me1/${MID(1)}`]]);
  answer();
  await later();
  expect(p.written()).toEqual(['ach/me1/giant', 'ach/me1/ritual']);
});

it('stops in the middle: the write that is out is the last', async () => {
  const p = await page({ 'ratings/me1': rating({ g: 1, w: 1 }) });
  let answer = () => {};
  p.world.holdWrite = new Promise((resolve) => { answer = resolve; });
  const keeper = await p.open();
  keeper.stop();
  answer();
  await later();
  expect(p.written()).toEqual(['ach/me1/first']);
});

it('stops: no listener is left, nothing is written any more', async () => {
  const p = await page({ 'ratings/me1': rating({ g: 1 }) });
  const keeper = await p.open();
  const told = vi.fn();
  keeper.subscribe(told);
  const before = p.written().length;
  keeper.stop();
  cupOf({ client: p.world.client, uid: 'me1' }).stop(); // the page's, which follows the rating too
  p.record.unlock('ritual');
  p.world.put({ 'ratings/me1': rating({ g: 4, w: 4 }) });
  await later();
  expect([p.written().length - before, told.mock.calls.length]).toEqual([0, 0]);
  for (const path of ['ratings/me1', 'wallet/me1']) expect([path, p.world.listenerCount(path)]).toEqual([path, 0]);
});
