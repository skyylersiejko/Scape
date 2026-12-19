// The calendar of the Saturday Cup, /config/cups (docs/multiplayer/CONTRACT.md §4.14).
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SATURDAY = 6;

/** Noon in Los Angeles on the UTC day that begins at `day`: 20:00 UTC, in summer time 19:00. */
function noonOf(day) {
  const clock = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' });
  return day + (24 - Number(clock.format(day + 12 * HOUR))) * HOUR;
}

/**
 * `weeks` Saturdays from the UTC day of `now` on, and the one before them: the game shows the winner of
 * the last cup all week. Noon to 3 PM in Los Angeles, and an hour more for the results.
 * @param {number} now
 * @returns {NonNullable<import('../../../src/net/contract.ts').ScapeConfig['cups']>}
 */
export function cupCalendar(now, weeks = 13) {
  const today = Math.floor(now / DAY) * DAY;
  const first = today + (SATURDAY - new Date(today).getUTCDay()) * DAY;
  return Object.fromEntries(Array.from({ length: weeks + 1 }, (_, i) => {
    const day = first + (i - 1) * 7 * DAY;
    const from = noonOf(day);
    return [new Date(day).toISOString().slice(0, 10), { from, to: from + 3 * HOUR, end: from + 4 * HOUR }];
  }));
}
