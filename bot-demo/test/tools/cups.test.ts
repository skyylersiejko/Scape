// The calendar of the Saturday Cup (tools/config/lib/cups.mjs): which Saturdays, at what time, and that
// the game reads it as it is.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readConfig } from '../../src/net/config';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { cupCalendar } from '../../tools/config/lib/cups.mjs';

const HOUR = 3_600_000;
const SATURDAY = Date.UTC(2026, 11, 19);
const keys = (now: number, weeks?: number) => Object.keys(cupCalendar(now, weeks));

describe('the calendar', () => {
  it('the last Saturday and those to come, today among them', () => {
    expect(keys(SATURDAY - HOUR, 2)).toEqual(['2026-12-12', '2026-12-19', '2026-12-26']);
    expect(keys(SATURDAY, 2)).toEqual(['2026-12-12', '2026-12-19', '2026-12-26']);
    expect(keys(SATURDAY + 24 * HOUR - 1, 2)).toEqual(['2026-12-12', '2026-12-19', '2026-12-26']);
    expect(keys(SATURDAY + 24 * HOUR, 2)).toEqual(['2026-12-19', '2026-12-26', '2027-01-02']);
    expect(keys(SATURDAY)).toHaveLength(14);
  });

  it('noon to 3 PM in Los Angeles, in winter and in summer, and an hour more for the results', () => {
    const clock = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', hour: 'numeric', minute: '2-digit' });
    const cups = Object.entries(cupCalendar(Date.UTC(2027, 1, 1), 60)); // past both changes of the clocks
    expect(new Set(cups.map(([, { from, to }]) => `${clock.format(from)} to ${clock.format(to)}`))).toEqual(new Set(['Sat 12:00 PM to Sat 3:00 PM']));
    expect(new Set(cups.map(([, { from, to, end }]) => [(to - from) / HOUR, (end - to) / HOUR].join()))).toEqual(new Set(['3,1']));
    expect(new Set(cups.map(([k, { from }]) => new Date(from).toISOString().replace(k, '')))).toEqual(new Set(['T20:00:00.000Z', 'T19:00:00.000Z']));
  });

  it('the game takes every one of them', () => {
    const cups = cupCalendar(SATURDAY);
    expect(readConfig({ ...productionConfig(), cups }).cups?.calendar).toEqual(Object.entries(cups).map(([k, cup]) => ({ k, ...cup })));
  });
});

describe('the command', () => {
  const run = (...args: string[]) => execFileSync(process.execPath, [fileURLToPath(new URL('../../tools/config/cups.mjs', import.meta.url)), ...args], { encoding: 'utf8', stdio: 'pipe' });

  it('prints it from a day on, or from today on', () => {
    expect(JSON.parse(run('2026-12-19'))).toEqual(cupCalendar(SATURDAY));
    expect(Object.keys(JSON.parse(run()))).toHaveLength(14);
  });

  it('says how to call it when it can\'t read the day', () => {
    for (const args of [['tomorrow'], ['1'], ['12/19/2026'], ['2026-12-19', '2']]) expect(() => run(...args)).toThrow('usage');
  });
});
