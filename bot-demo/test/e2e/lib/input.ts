import type { Locator, Page } from 'playwright-core';

export interface ClickVisibleOptions {
  button?: 'left' | 'right' | 'middle';
  /** 2 = double-click. */
  clickCount?: 1 | 2;
  timeout?: number;
}

/** Fractions of the element's box tried in order: centre first, then towards the edges. */
const GRID = [0.5, 0.3, 0.7, 0.15, 0.85, 0.05, 0.95];

/** How often an element that a redraw keeps replacing is measured before giving up. */
const MEASURE_TRIES = 5;

/**
 * Click an element where a person could: at the first point of its box (centre
 * first) where the element itself, not something drawn over it, would receive
 * the click. Playwright's own `click()` only tries the centre, and in the game's
 * layout the action bar overlaps the middle of the being row.
 *
 * The point is found with `document.elementFromPoint`; the click itself is a
 * normal Playwright click at that position, with its usual actionability checks.
 * Deterministic for a fixed viewport, since nothing moves while the clock is paused.
 *
 * Online, the game screen redraws its whole tree whenever a move arrives, so the element can be
 * replaced between finding it and measuring it. A replaced element has no box, which looks like
 * "covered" but isn't: the new one is found and measured instead.
 */
export async function clickVisible(target: Locator, opts: ClickVisibleOptions = {}): Promise<void> {
  const timeout = opts.timeout ?? 10_000;
  await target.scrollIntoViewIfNeeded({ timeout });
  const measure = () => target.evaluate((el, grid) => {
    if (!el.isConnected) return 'replaced' as const;
    const r = el.getBoundingClientRect();
    for (const fy of grid) {
      for (const fx of grid) {
        const x = r.left + r.width * fx;
        const y = r.top + r.height * fy;
        const hit = document.elementFromPoint(x, y);
        // Playwright counts from inside the border. On a card of a full row that decides whether it or its neighbor is hit.
        if (hit && (hit === el || el.contains(hit))) return { x: x - r.left - el.clientLeft, y: y - r.top - el.clientTop };
      }
    }
    return null;
  }, GRID, { timeout });
  let position = await measure();
  for (let tries = 1; position === 'replaced' && tries < MEASURE_TRIES; tries += 1) position = await measure();
  if (position === 'replaced') throw new Error(`Cannot click ${target}: it is not attached to the DOM`);
  if (!position) throw new Error(`Cannot click ${target}: every point of it is covered by another element`);
  const options = { position, timeout, button: opts.button ?? 'left' as const };
  if (opts.clickCount === 2) await target.dblclick(options);
  else await target.click(options);
}

/**
 * The second click of an action whose first, a right-click, opened the card's box: the box's item.
 * When the board changed in between and the item is gone, the box is closed again and the action
 * counts as not done, so that it is decided again.
 */
export async function clickInBox(page: Page, item: string, timeout: number): Promise<boolean> {
  try {
    await clickVisible(page.locator(item), { timeout });
    return true;
  } catch {
    await clickVisible(page.locator('#card-sheet-close'), { timeout }).catch(() => {});
    return false;
  }
}
