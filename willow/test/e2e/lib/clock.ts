import type { BrowserContext } from 'playwright-core';

/**
 * Fixed wall-clock start for every deterministic run: 2026-01-01T00:00:00Z.
 * The page sees `Date.now() === DEFAULT_CLOCK_START + 1000` when it loads.
 */
export const DEFAULT_CLOCK_START = Date.UTC(2026, 0, 1, 0, 0, 0);

/**
 * Install Playwright's fake clock on a context and pause it, BEFORE any page of
 * the context navigates. From then on nothing time-based happens in the page
 * (Date.now, setTimeout, setInterval, requestAnimationFrame, performance.now)
 * until the test calls `advance()`.
 *
 * Playwright's clock is per context and starts in "real time" mode; `pauseAt`
 * stops that. It records each call as an init script and replays the log on every
 * new document, so a page that navigates later still lands on the paused clock.
 */
export async function installPausedClock(context: BrowserContext, start: number = DEFAULT_CLOCK_START): Promise<void> {
  await context.clock.install({ time: start });
  // pauseAt must not go backwards; one second of headroom covers the real time
  // that passes between the two calls.
  await context.clock.pauseAt(start + 1000);
}

/**
 * Advance the paused clock by `ms`, firing every timer due on the way, in order,
 * with a real task boundary (so promise continuations run) between timers.
 */
export async function advance(context: BrowserContext, ms: number): Promise<void> {
  await context.clock.runFor(ms);
}
