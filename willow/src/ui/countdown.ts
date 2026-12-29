// The time that is left, as a clock on the page: "0:45", down to "0:00".

import { clockText } from './clockText';
import { el, say } from './dom';

const TICK_MS = 250;

/** Counts down to `until`, by the clock `now`, for as long as the element is on the page. */
export function countdown(until: number, now: () => number, className: string): HTMLElement {
  const clock = el('span', { class: className, attrs: { role: 'timer' } }, clockText(until - now()));
  let shown = false;
  const ticking = setInterval(() => {
    shown ||= clock.isConnected;
    if (shown && !clock.isConnected) clearInterval(ticking);
    else say(clock, clockText(until - now()));
  }, TICK_MS);
  return clock;
}
