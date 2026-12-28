// The presence sweep beside the prune (tools/prune/sweep.mjs, lib/sweep.mjs), without a database:
// which rows it sets offline, the one update it writes for them, its options and its summary.
// The emulator suite (prune.emulator.test.ts) runs it against the real rules, with a player who
// is really online and heals its own row. Nothing here passes --live.
import { describe, expect, it } from 'vitest';
import { HOUR_MS, SWEEP_HOURS, isStale, offlineUpdate, sweep } from '../../tools/prune/lib/sweep.mjs';
import { describe as summarize, parseArgs } from '../../tools/prune/sweep.mjs';

const NOW = Date.UTC(2027, 0, 20, 12);
const MAX = SWEEP_HOURS * HOUR_MS;
const row = (on: unknown, at: unknown, more: Record<string, unknown> = {}) => ({ on, at, n: 'Guest-1234', st: 'lobby', ...more });

describe('which rows go offline', () => {
  it('a row that says online with an at 12 hours old or more, to the millisecond', () => {
    expect(SWEEP_HOURS).toBe(12);
    expect(isStale(row(true, NOW - MAX), NOW, MAX)).toBe(true);
    expect(isStale(row(true, NOW - 30 * 24 * HOUR_MS), NOW, MAX)).toBe(true);
    expect(isStale(row(true, NOW - MAX + 1), NOW, MAX)).toBe(false);
    expect(isStale(row(true, NOW), NOW, MAX)).toBe(false);
  });
  it('never a row that is offline or says so in another way, nor a fragment', () => {
    for (const on of [false, 'true', 1, null, undefined]) expect(isStale(row(on, NOW - 2 * MAX), NOW, MAX), String(on)).toBe(false);
    expect(isStale({ on: false, at: NOW - 2 * MAX }, NOW, MAX)).toBe(false);
    for (const bad of [null, 'online', [true], 7]) expect(isStale(bad, NOW, MAX)).toBe(false);
  });
  it('an online row without a usable time counts as old: the rules stamp every honest write', () => {
    for (const at of [undefined, null, 'yesterday', Number.NaN, Number.POSITIVE_INFINITY]) expect(isStale(row(true, at), NOW, MAX), String(at)).toBe(true);
  });
});

describe('what it writes', () => {
  it('on false and the server time as at, for each row, and nothing else: never the name or the status', () => {
    expect(offlineUpdate(['ghost1', 'ghost2'])).toEqual({
      'presence/ghost1/on': false,
      'presence/ghost1/at': { '.sv': 'timestamp' },
      'presence/ghost2/on': false,
      'presence/ghost2/at': { '.sv': 'timestamp' },
    });
  });
  it('refuses anything but a player id, so no path walks elsewhere', () => {
    for (const bad of ['', 'a/b', '..', 'ghost 1', 'x'.repeat(129)]) expect(() => offlineUpdate([bad]), bad).toThrow(/not a player id/);
  });
});

describe('the run, on a fake database', () => {
  /** presence as the query returns it, and what the run asked for and wrote. */
  function fake(rows: Record<string, unknown>) {
    const asked: Array<{ path: string; opts: unknown }> = [];
    const written: Array<Record<string, unknown>> = [];
    const db = {
      label: 'fake', live: false,
      get: async (path: string, opts?: unknown) => { asked.push({ path, opts }); return rows; },
      remove: async () => { throw new Error('the sweep deletes nothing'); },
      update: async (values: Record<string, unknown>) => { written.push(values); },
    };
    return { db, asked, written };
  }
  const world = {
    ghostOld: row(true, NOW - 3 * 24 * HOUR_MS),
    ghostEdge: row(true, NOW - MAX, { n: 'Willow_fan', st: 'queue' }),
    fresh: row(true, NOW - HOUR_MS),
    offline: row(false, NOW - 3 * 24 * HOUR_MS),
    'bad/key': row(true, NOW - 3 * 24 * HOUR_MS),
  };

  it('reads the online rows in one query and, dry, writes nothing', async () => {
    const { db, asked, written } = fake(world);
    const seen: unknown[] = [];
    const s = await sweep(db, { now: NOW, report: (e: unknown) => void seen.push(e) });
    expect(asked).toEqual([{ path: 'presence', opts: { query: { orderBy: '"on"', equalTo: 'true' } } }]);
    expect(written).toEqual([]);
    expect(s).toEqual({ online: 3, stale: 2, oldest: 3 * 24 * HOUR_MS, swept: 0, stoppedBy: null });
    expect(seen).toEqual([{ kind: 'would', uid: 'ghostEdge', age: MAX }, { kind: 'would', uid: 'ghostOld', age: 3 * 24 * HOUR_MS }]);
  });

  it('with other hours, those of that age: against a script that writes its rows again now and then', async () => {
    const swept = async (hours: number) => {
      const { db, written } = fake(world);
      await sweep(db, { now: NOW, apply: true, hours });
      return written.flatMap((u) => Object.keys(u)).filter((path) => path.endsWith('/on'));
    };
    expect(await swept(13)).toEqual(['presence/ghostOld/on']);
    for (const hours of [1, 0]) expect(await swept(hours)).toEqual(['presence/fresh/on', 'presence/ghostEdge/on', 'presence/ghostOld/on']);
  });

  it('with apply, writes the old ones offline in updates of at most 100 rows, and stops between two', async () => {
    const many: Record<string, unknown> = {};
    for (let i = 0; i < 250; i += 1) many[`ghost${String(i).padStart(3, '0')}`] = row(true, NOW - 2 * MAX);
    const { db, written } = fake({ ...many, fresh: row(true, NOW) });
    const s = await sweep(db, { now: NOW, apply: true });
    expect(s).toMatchObject({ online: 251, stale: 250, swept: 250, stoppedBy: null });
    expect(written.map((u) => Object.keys(u).length)).toEqual([200, 200, 100]);
    expect(written.flatMap((u) => Object.keys(u))).not.toContain('presence/fresh/on');

    let asked = 0;
    const again = fake(many);
    const stopped = await sweep(again.db, { now: NOW, apply: true, shouldStop: () => ++asked > 1 });
    expect(stopped).toMatchObject({ swept: 100, stoppedBy: 'stopped' });
    expect(again.written).toHaveLength(1);
  });

  it('an empty database, or no presence at all', async () => {
    expect(await sweep(fake(null as never).db, { now: NOW, apply: true })).toEqual({ online: 0, stale: 0, oldest: 0, swept: 0, stoppedBy: null });
  });
});

describe('the command', () => {
  it('without options it is a dry run on the emulator of the app\'s emulator mode', () => {
    expect(parseArgs([], {})).toEqual({ apply: false, list: false, project: 'demo-scape-fb', emulator: '127.0.0.1:9100', hours: 12 });
    expect(parseArgs([], { FIREBASE_DATABASE_EMULATOR_HOST: '127.0.0.1:9101' }).emulator).toBe('127.0.0.1:9101');
    expect(parseArgs(['--apply', '--list', '--hours', '0', '--project', 'demo-scape-x', '--emulator', 'localhost:9200'], {}))
      .toEqual({ apply: true, list: true, hours: 0, project: 'demo-scape-x', emulator: 'localhost:9200' });
    expect(() => parseArgs(['--project'], {})).toThrow(/needs a value/);
    for (const hours of ['-1', '1.5', 'all']) expect(() => parseArgs(['--hours', hours], {}), hours).toThrow(/--hours needs a whole number of at least 0/);
    expect(() => parseArgs(['--days', '1'], {})).toThrow(/unknown option --days/);
    expect(() => parseArgs(['apply'], {})).toThrow(/unknown option apply/);
  });

  it('says what it would do, what it did, and how to go on', () => {
    const s = { online: 40, stale: 3, oldest: 50 * HOUR_MS, swept: 0, stoppedBy: null };
    const hours = SWEEP_HOURS;
    expect(summarize(s, { apply: false, hours }).split('\n')).toEqual([
      'Would set 3 rows offline that say online for 12 hours or more (the oldest 50 hours).',
      'Found 40 rows that say online.',
      'Nothing was written. Add --apply to set them offline.',
    ]);
    expect(summarize({ ...s, stale: 1, swept: 1 }, { apply: true, hours }).split('\n')).toEqual([
      'Set 1 of 1 row offline that said online for 12 hours or more (the oldest 50 hours).',
      'Found 40 rows that say online.',
    ]);
    expect(summarize({ online: 1, stale: 0, oldest: 0, swept: 0, stoppedBy: null }, { apply: false, hours }).split('\n')).toEqual([
      'Would set 0 rows offline that say online for 12 hours or more.',
      'Found 1 row that says online.',
    ]);
    expect([1, 0].map((other) => summarize({ ...s, swept: 3 }, { apply: true, hours: other }).split('\n')[0])).toEqual([
      'Set 3 of 3 rows offline that said online for 1 hour or more (the oldest 50 hours).',
      'Set 3 of 3 rows offline that said online (the oldest 50 hours).',
    ]);
    expect(summarize({ ...s, swept: 100, stale: 250, stoppedBy: 'stopped' }, { apply: true, hours }).split('\n').at(-1))
      .toBe('Stopped. Run the same command again to go on.');
  });
});
