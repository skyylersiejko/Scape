import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLOSED_CONFIG, CONFIG_WAIT_MS, applyConfigOf, configOf, limitsOf, readConfig, watchConfig, type ClientConfig } from '../../src/net/config';
import { RANK_TITLES, configPath, type ScapeConfig } from '../../src/net/contract';
import { rankedStakes } from '../../src/net/elo';
import { productionConfig, testConfig } from '../../tools/config/lib/config.mjs';
import { fakeDatabase } from './fakes';

const CONFIG = configPath();

/** A copy of the production values with one part changed by `edit`, as the database would return it. */
function rawConfig(edit: (c: any) => void = () => {}): unknown {
  const copy = JSON.parse(JSON.stringify(productionConfig()));
  edit(copy);
  return copy;
}

/** The names of the parts that differ from the complete production config. */
function closedParts(config: ClientConfig): string[] {
  const whole = readConfig(rawConfig());
  return (Object.keys(whole) as Array<keyof ClientConfig>).filter((k) => JSON.stringify(config[k]) !== JSON.stringify(whole[k]));
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('readConfig', () => {
  it.each([['production', productionConfig()], ['test', testConfig()]] as Array<[string, ScapeConfig]>)(
    'reads every value of the %s config',
    (_name, config) => {
      const { version, cup, ...rest } = config;
      expect(readConfig(JSON.parse(JSON.stringify(config)))).toEqual({ engine: version.engine, news: [], cups: { points: cup, calendar: [] }, ...rest });
    },
  );

  it('is closed for nothing, and for anything that is not /config', () => {
    for (const raw of [null, undefined, 0, 1, true, '', 'config', [], [1, 2], {}, { flags: null, elo: 'x', limits: [], titles: 5 }]) {
      expect(readConfig(raw), JSON.stringify(raw)).toEqual(CLOSED_CONFIG);
    }
  });

  it('a missing or broken part closes that part and no other', () => {
    const cases: Array<[string, (c: any) => void, string[]]> = [
      ['no season', (c) => delete c.season, ['season']],
      ['a season key that would read back as an array', (c) => { c.season.k = '1'; }, ['season']],
      ['a season without a name', (c) => delete c.season.name, ['season']],
      ['no Elo table', (c) => delete c.elo.rows, ['elo']],
      ['an empty Elo table', (c) => { c.elo.rows = {}; }, ['elo']],
      ['a hole in the Elo table', (c) => delete c.elo.rows.r16, ['elo']],
      ['two rows that overlap', (c) => { c.elo.rows.r16.hi += 1; }, ['elo']],
      ['a row that ends before it begins', (c) => { c.elo.rows = { r00: { lo: 5, hi: 5, g: 16 } }; }, ['elo']],
      ['a row without its gain', (c) => delete c.elo.rows.r03.g, ['elo']],
      ['a row with a text bound', (c) => { c.elo.rows.r03.lo = '-337'; }, ['elo']],
      ['a row under another name', (c) => { c.elo.rows.x = c.elo.rows.r32; delete c.elo.rows.r32; }, ['elo']],
      ['no placement games', (c) => delete c.elo.place, ['elo']],
      ['a rating floor with a fraction', (c) => { c.elo.floor = 0.5; }, ['elo']],
      ['half of sp', (c) => delete c.sp.firstWin, ['sp']],
      ['less than no SP for a game', (c) => { c.sp.game = -10; }, ['sp']],
      ['no version', (c) => delete c.version, ['engine']],
      ['a piece of news that is none', (c) => { c.news = { n0: { t: 5 } }; }, []],
      ['one limit missing', (c) => delete c.limits.chatMs, ['limits']],
    ];
    for (const [name, edit, parts] of cases) expect(closedParts(readConfig(rawConfig(edit))), name).toEqual(parts);
    expect(readConfig(rawConfig((c) => delete c.shop.ink)).shop, 'without one price nothing is for sale').toBeNull();
    for (const points of ['win', 'run', 'loss']) expect(readConfig(rawConfig((c) => delete c.cup[points])).cups, `no cup without its points for a ${points}`).toBeNull();
  });

  it('the calendar of the cups: the earliest first, and what is no cup is left out', () => {
    const cup = (from: number, over: object = {}) => ({ from, to: from + 3, end: from + 4, ...over });
    const calendar = {
      '2026-12-26': cup(200), '2026-12-19': cup(100), '2027-01-02': cup(300, { to: 300 }), '2027-01-09': cup(400, { end: 402 }),
      '2027-01-16': { from: 500, to: 503 }, '2027-01-23': 600, 'saturday': cup(700), '2027-01-30': cup(800, { from: '800' }), '2027-02-06': cup(900, { end: 903 }),
      '2027-02-13': cup(1_000, { to: '1003' }), '2027-02-20': cup(1_100, { end: '1104' }),
    };
    expect(readConfig(rawConfig((c) => { c.cups = calendar; })).cups?.calendar).toEqual([
      { k: '2026-12-19', from: 100, to: 103, end: 104 }, { k: '2026-12-26', from: 200, to: 203, end: 204 }, { k: '2027-02-06', from: 900, to: 903, end: 903 },
    ]);
    expect(readConfig(rawConfig((c) => { delete c.cup; c.cups = calendar; })).cups, 'without points no game counts').toBeNull();
  });

  it('a switch is on only when it is exactly true, and an unknown chatRead lets nobody read', () => {
    for (const value of [undefined, null, false, 'true', 1, {}]) {
      const { flags } = readConfig(rawConfig((c) => { c.flags = { ranked: value, chat: value, dm: value, chatRead: value, challenge: value }; }));
      expect(flags, String(value)).toEqual({ ranked: false, chat: false, dm: false, chatRead: 'none', challenge: false });
    }
    for (const mode of ['all', 'accounts', 'none'] as const) {
      expect(readConfig(rawConfig((c) => { c.flags.chatRead = mode; })).flags.chatRead).toBe(mode);
    }
    expect(readConfig(rawConfig((c) => { c.flags.chatRead = 'everyone'; })).flags.chatRead).toBe('none');
  });

  it('keeps the good titles, and falls back on the built-in ones', () => {
    expect(readConfig(rawConfig((c) => delete c.titles)).titles).toEqual(RANK_TITLES);
    expect(readConfig(rawConfig((c) => { c.titles = { t0: { min: 0, name: '' }, t1: { name: 'No minimum' } }; })).titles).toEqual(RANK_TITLES);
    expect(readConfig(rawConfig((c) => { c.titles = { t0: { min: 0, name: 'Seed' }, t1: { min: 'x', name: 'Bad' } }; })).titles)
      .toEqual({ t0: { min: 0, name: 'Seed' } });
  });

  it('the table it returns answers every rating difference a pairing can have', () => {
    const { elo, limits } = readConfig(rawConfig());
    for (let d = -limits.maxGap!; d <= limits.maxGap!; d++) {
      const stakes = rankedStakes(elo!.rows, 1200 + d, 1200);
      expect(stakes && stakes.sa + stakes.sb, String(d)).toBe(32);
    }
  });
});

describe('limitsOf and applyConfigOf', () => {
  it('give the values a feature asks for, or null as soon as one is missing', () => {
    const whole = readConfig(rawConfig());
    expect(limitsOf(whole, 'chatMs', 'chatDay')).toEqual({ chatMs: 2_000, chatDay: 200 });
    expect(limitsOf(whole, 'chatMinAgeMs')).toEqual({ chatMinAgeMs: 0 }); // 0 is a value
    const part = readConfig(rawConfig((c) => delete c.limits.chatDay));
    expect(limitsOf(part, 'chatMs', 'chatDay')).toBeNull();
    expect(limitsOf(part, 'chatMs')).toEqual({ chatMs: 2_000 });
    expect(limitsOf(CLOSED_CONFIG, 'dmMs')).toBeNull();
    // Names every object inherits are not limits.
    expect(limitsOf(whole, 'toString' as never)).toBeNull();
  });

  it('a rating change needs the season, the Elo numbers and the prices', () => {
    const { elo, season, sp } = readConfig(rawConfig());
    expect(applyConfigOf(readConfig(rawConfig()))).toEqual({ elo, season, sp });
    for (const part of ['elo', 'season', 'sp']) expect(applyConfigOf(readConfig(rawConfig((c) => delete c[part]))), part).toBeNull();
  });
});

describe('watchConfig', () => {
  it('is closed and unsettled until the first answer, then follows every change', () => {
    const db = fakeDatabase();
    const watch = watchConfig(db.client);
    const seen: boolean[] = [];
    watch.subscribe((c) => seen.push(c.flags.chat));
    expect([watch.settled, watch.value, seen]).toEqual([false, CLOSED_CONFIG, []]);

    db.emit(CONFIG, rawConfig());
    expect([watch.settled, watch.value.flags.chat]).toEqual([true, true]);
    db.emit(CONFIG, rawConfig((c) => { c.flags.chat = false; }));
    expect(watch.value.flags.chat).toBe(false);
    expect(seen).toEqual([true, false]);
  });

  it('tells a new listener the current value at once, and a stopped one nothing more', () => {
    const db = fakeDatabase();
    const watch = watchConfig(db.client);
    db.emit(CONFIG, rawConfig());
    const listener = vi.fn();
    const first = watch.subscribe(listener);
    const second = watch.subscribe(listener); // the same function, its own subscription
    expect(listener).toHaveBeenCalledTimes(2);
    first();
    db.emit(CONFIG, rawConfig());
    expect(listener).toHaveBeenCalledTimes(3);
    second();
    db.emit(CONFIG, rawConfig());
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('one failing listener does not keep the news from the others, and one may stop another', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = fakeDatabase();
    const watch = watchConfig(db.client);
    const late = vi.fn();
    const after = vi.fn();
    watch.subscribe(() => { throw new Error('broken panel'); });
    watch.subscribe(() => stopLate());
    const stopLate = watch.subscribe(late);
    watch.subscribe(after);
    db.emit(CONFIG, rawConfig());
    expect(late).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('a refusal settles it closed, and says so once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = fakeDatabase();
    const watch = watchConfig(db.client);
    const listener = vi.fn();
    watch.subscribe(listener);
    db.fail(CONFIG, new Error('permission_denied at /config'));
    expect([watch.settled, watch.value]).toEqual([true, CLOSED_CONFIG]);
    expect(listener).toHaveBeenCalledExactlyOnceWith(CLOSED_CONFIG);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a database without /config settles it closed, without a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = fakeDatabase();
    const watch = watchConfig(db.client);
    db.emit(CONFIG, null);
    expect([watch.settled, watch.value]).toEqual([true, CLOSED_CONFIG]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('first() waits for the answer, but not for ever', async () => {
    vi.useFakeTimers();
    const db = fakeDatabase();
    const watch = watchConfig(db.client);
    const answered = watch.first();
    const impatient = watch.first(100);
    await vi.advanceTimersByTimeAsync(100);
    expect(await impatient).toBe(CLOSED_CONFIG);
    await vi.advanceTimersByTimeAsync(CONFIG_WAIT_MS - 101);
    db.emit(CONFIG, rawConfig());
    expect((await answered).flags.ranked).toBe(true);
    expect(await watch.first()).toBe(watch.value); // settled: at once
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stop() ends the database listener and every subscription', () => {
    const db = fakeDatabase();
    const watch = watchConfig(db.client);
    const listener = vi.fn();
    watch.subscribe(listener);
    watch.stop();
    watch.stop();
    expect(db.listenerCount(CONFIG)).toBe(0);
    db.emit(CONFIG, rawConfig());
    expect(listener).not.toHaveBeenCalled();
    expect(watch.value).toBe(CLOSED_CONFIG);
  });

  it('configOf gives every caller of one client the same watch, with one listener', () => {
    const [one, two] = [fakeDatabase(), fakeDatabase()];
    expect(configOf(one.client)).toBe(configOf(one.client));
    expect(one.listenerCount(CONFIG)).toBe(1);
    expect(configOf(two.client)).not.toBe(configOf(one.client));
  });
});
