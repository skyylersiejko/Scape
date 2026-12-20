// The Saturday Cup in words (src/ui/cup.ts): what its clock says and when it ticks, the hours where the
// player is, and the file for their calendar.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Cup } from '../../src/net/config';
import { cupsAt, type CupsNow } from '../../src/net/cup';
import { cupClock, cupDay, cupHours, cupsFile, followCupClock, hourText, leftText, type CupClock } from '../../src/ui/cup';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Noon in Los Angeles. */
const [DEC19, DEC26] = [19, 26].map((day) => Date.UTC(2026, 11, day, 20));
const cup = (k: string, from: number): Cup => ({ k, from, to: from + 3 * HOUR, end: from + 4 * HOUR });
const CUPS = [cup('2026-12-19', DEC19), cup('2026-12-26', DEC26)];

describe('the clock', () => {
  it('until the cup begins, until its hours are over, until the last results are in, and then for the next one', () => {
    const at = (now: number) => {
      const clock = cupClock(cupsAt(CUPS, now), now);
      return clock && [clock.state, clock.cup.k.slice(8), clock.left / 1_000];
    };
    expect(at(DEC19 - 5_000)).toEqual(['next', '19', 5]);
    expect(at(DEC19)).toEqual(['on', '19', 3 * 3_600]);
    expect(at(DEC19 + 3 * HOUR - 1_000)).toEqual(['on', '19', 1]);
    expect(at(DEC19 + 3 * HOUR)).toEqual(['closing', '19', 3_600]);
    expect(at(DEC19 + 4 * HOUR)).toEqual(['closing', '19', 0]);
    expect(at(DEC19 + 4 * HOUR + 1_000)).toEqual(['next', '26', (7 * DAY - 4 * HOUR) / 1_000 - 1]);
    expect(at(DEC26 + DAY)).toBeNull();
  });

  it('stands at 0 in the moment before the page has noticed that the cup is on', () => {
    expect(cupClock(cupsAt(CUPS, DEC19 - 1), DEC19 + 40)).toMatchObject({ state: 'next', left: 0 });
  });

  it('days only when there are some; a second that has begun is a whole one', () => {
    expect([0, 1, 1_000, 61_000, 8 * HOUR + 59 * 60_000 + 41_000, DAY - 1, DAY, 6 * DAY + 8 * HOUR + 1].map(leftText))
      .toEqual(['00:00:00', '00:00:01', '00:00:01', '00:01:01', '08:59:41', '1d 00:00:00', '1d 00:00:00', '6d 08:00:01']);
  });

  describe('followed', () => {
    beforeEach(() => { vi.useFakeTimers({ now: DEC19 - 2_400 }); });
    afterEach(() => { vi.useRealTimers(); });

    it('is shown at once, at every full second and at every change, until it is stopped', async () => {
      const listeners = new Set<() => void>();
      const page = {
        now: cupsAt(CUPS, Date.now()) as CupsNow,
        subscribe(listener: () => void) { listeners.add(listener); return () => void listeners.delete(listener); },
      };
      const shown: string[] = [];
      const stop = followCupClock(page, Date.now, (clock: CupClock | null) => shown.push(clock ? `${clock.state} ${leftText(clock.left)}` : 'none'));
      expect(shown).toEqual(['next 00:00:03']);
      await vi.advanceTimersByTimeAsync(399);
      expect(shown).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(shown.at(-1)).toBe('next 00:00:02');
      await vi.advanceTimersByTimeAsync(2_000);
      page.now = cupsAt(CUPS, Date.now());
      for (const listener of listeners) listener();
      expect(shown.slice(2)).toEqual(['next 00:00:01', 'next 00:00:00', 'on 03:00:00']);
      page.now = cupsAt([], 0);
      for (const listener of listeners) listener();
      expect([shown.at(-1), vi.getTimerCount()]).toEqual(['none', 0]); // nothing to count
      page.now = cupsAt(CUPS, Date.now());
      for (const listener of listeners) listener();
      stop();
      expect([vi.getTimerCount(), listeners.size]).toEqual([0, 0]);
    });
  });
});

describe('the hours where the player is', () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
    vi.restoreAllMocks();
  });
  /** As in a browser whose language is `locale`. */
  function speak(locale: string): void {
    const { DateTimeFormat } = Intl;
    const { toLocaleDateString, toLocaleTimeString } = Date.prototype;
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (_locale, options) { return new DateTimeFormat(locale, options); } as typeof DateTimeFormat);
    vi.spyOn(Date.prototype, 'toLocaleDateString').mockImplementation(function (this: Date, _locale, options) { return toLocaleDateString.call(this, locale, options); });
    vi.spyOn(Date.prototype, 'toLocaleTimeString').mockImplementation(function (this: Date, _locale, options) { return toLocaleTimeString.call(this, locale, options).replace(/\s/g, ' '); });
  }

  it('the day there, and the minutes only where there are some', () => {
    speak('en-US');
    const at = (tz: string) => { process.env.TZ = tz; return cupHours(CUPS[0]); };
    expect(at('America/Los_Angeles')).toBe('Saturday, Dec 19, 12 PM to 3 PM');
    expect(at('Europe/Berlin')).toBe('Saturday, Dec 19, 9 PM to 12 AM');
    expect(at('Asia/Kolkata')).toBe('Sunday, Dec 20, 1:30 AM to 4:30 AM');
  });

  it('on a clock of 24 hours always with the minutes', () => {
    speak('en-GB');
    process.env.TZ = 'Europe/London';
    expect([cupDay(CUPS[0]), hourText(CUPS[0].from), hourText(CUPS[0].to)]).toEqual(['Saturday 19 Dec', '20:00', '23:00']);
  });
});

describe('the calendar file', () => {
  it('one entry for every cup whose hours are not over, in UTC', () => {
    const file = cupsFile([cup('2026-12-12', DEC19 - 7 * DAY), ...CUPS], DEC19 + HOUR + 123);
    const lines = file.split('\r\n');
    expect([lines[0], lines.at(-2), lines.at(-1)]).toEqual(['BEGIN:VCALENDAR', 'END:VCALENDAR', '']);
    const values = (name: string) => lines.filter((line) => line.startsWith(`${name}:`)).map((line) => line.slice(name.length + 1));
    expect([values('DTSTART'), values('DTEND')]).toEqual([['20261219T200000Z', '20261226T200000Z'], ['20261219T230000Z', '20261226T230000Z']]);
    expect([values('UID'), values('DTSTAMP')]).toEqual([['saturday-cup-2026-12-19@scape', 'saturday-cup-2026-12-26@scape'], Array(2).fill('20261219T210000Z')]);
    expect([values('BEGIN').length, values('END').length, Math.max(...lines.map((line) => line.length)) <= 75]).toEqual([3, 3, true]);
    expect(file.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
    expect(cupsFile(CUPS, CUPS[0].to).match(/UID:.*(?=\r)/g)).toEqual(['UID:saturday-cup-2026-12-26@scape']);
  });
});
