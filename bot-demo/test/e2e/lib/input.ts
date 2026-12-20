import type { Locator } from 'playwright-core';

export interface ClickVisibleOptions {
  button?: 'left' | 'right' | 'middle';
  /** 2 = double-click. */
  clickCount?: 1 | 2;
  timeout?: number;
}

/** Fractions of the element's box tried in order: centre first, then towards the edges. */
const GRID = [0.5, 0.3, 0.7, 0.15, 0.85, 0.05, 0.95];

/**
 * Click an element where a person could: at the first point of its box (centre
 * first) where the element itself, not something drawn over it, would receive
 * the click. Playwright's own `click()` only tries the centre, and in the game's
 * layout the action bar overlaps the middle of the being row.
 *
 * The point is found with `document.elementFromPoint`; the click itself is a
 * normal Playwright click at that position, with its usual actionability checks.
 * Deterministic for a fixed viewport, since nothing moves while the clock is paused.
 */
export async function clickVisible(target: Locator, opts: ClickVisibleOptions = {}): Promise<void> {
  const timeout = opts.timeout ?? 10_000;
  await target.scrollIntoViewIfNeeded({ timeout });
  const position = await target.evaluate((el, grid) => {
    const r = el.getBoundingClientRect();
    for (const fy of grid) {
      for (const fx of grid) {
        const x = r.left + r.width * fx;
        const y = r.top + r.height * fy;
        const hit = document.elementFromPoint(x, y);
        if (hit && (hit === el || el.contains(hit))) return { x: x - r.left, y: y - r.top };
      }
    }
    return null;
  }, GRID, { timeout });
  if (!position) throw new Error(`Cannot click ${target}: every point of it is covered by another element`);
  const options = { position, timeout, button: opts.button ?? 'left' as const };
  if (opts.clickCount === 2) await target.dblclick(options);
  else await target.click(options);
}
