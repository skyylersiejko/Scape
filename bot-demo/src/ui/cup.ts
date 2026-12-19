// The Saturday Cup in words: what its clock says, its hours in the player's own time, and the file for
// their calendar. Which cup is on comes from net/cup.ts.

import type { Cup } from '../net/config';
import type { CupsNow, PageCup } from '../net/cup';

/** What the clock counts down to. */
export interface CupClock {
  readonly cup: Cup;
  /** Until it begins; until its hours are over; until the last results have to be in. */
  readonly state: 'next' | 'on' | 'closing';
  /** In ms, at least 0. */
  readonly left: number;
}

export const CUP_CLOCK_TEXT: Readonly<Record<CupClock['state'], string>> = {
  next: 'The Saturday Cup starts in',
  on: 'The Saturday Cup ends in',
  closing: 'The last results count for',
};

/** Null: no cup is planned. */
export function cupClock({ begun, next }: CupsNow, now: number): CupClock | null {
  if (begun && now < begun.to) return { cup: begun, state: 'on', left: begun.to - now };
  if (begun && now <= begun.end) return { cup: begun, state: 'closing', left: begun.end - now };
  return next && { cup: next, state: 'next', left: Math.max(0, next.from - now) };
}

/** "6d 08:59:41", on the last day "08:59:41". A second that has begun counts as a whole one. */
export function leftText(ms: number): string {
  const seconds = Math.ceil(ms / 1_000);
  const two = (n: number) => String(Math.floor(n)).padStart(2, '0');
  const days = Math.floor(seconds / 86_400);
  return `${days > 0 ? `${days}d ` : ''}${two((seconds % 86_400) / 3_600)}:${two((seconds % 3_600) / 60)}:${two(seconds % 60)}`;
}

/** Calls `show` with the clock at once, at every full second and at every change of the cup, until it is stopped. */
export function followCupClock(cup: Pick<PageCup, 'now' | 'subscribe'>, serverNow: () => number, show: (clock: CupClock | null) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    clearTimeout(timer);
    const clock = cupClock(cup.now, serverNow());
    if (clock) timer = setTimeout(tick, clock.left % 1_000 || 1_000);
    show(clock);
  };
  const off = cup.subscribe(tick);
  tick();
  return () => {
    off();
    clearTimeout(timer);
  };
}

/** "Saturday, Dec 26", where the player is. */
export function cupDay({ from }: Cup): string {
  return new Date(from).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}

/** "3 PM" where the player is; with minutes when there are any, and always on a clock of 24 hours. */
export function hourText(ms: number): string {
  const at = new Date(ms);
  const { hourCycle } = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions();
  const isFull = at.getMinutes() === 0 && (hourCycle === 'h12' || hourCycle === 'h11');
  return at.toLocaleTimeString(undefined, { hour: 'numeric', minute: isFull ? undefined : '2-digit' });
}

/** "Saturday, Dec 26, 12 PM to 3 PM". */
export function cupHours(cup: Cup): string {
  return `${cupDay(cup)}, ${hourText(cup.from)} to ${hourText(cup.to)}`;
}

export const CUPS_FILE = 'saturday-cup.ics';
/** A calendar file with every cup whose hours aren't over yet. */
export function cupsFile(calendar: readonly Cup[], now: number): string {
  const utc = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d+/g, '');
  const events = calendar.filter(({ to }) => to > now).flatMap(({ k, from, to }) => [
    'BEGIN:VEVENT', `UID:saturday-cup-${k}@scape`, `DTSTAMP:${utc(now)}`, `DTSTART:${utc(from)}`, `DTEND:${utc(to)}`,
    'SUMMARY:Scape: Saturday Cup', 'DESCRIPTION:Every ranked game that begins in these hours counts.', 'END:VEVENT',
  ]);
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Scape//Saturday Cup//EN', ...events, 'END:VCALENDAR', ''].join('\r\n');
}
