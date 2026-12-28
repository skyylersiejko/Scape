// The game's version in the bottom-right corner of every screen (N20.12: tools/versionLabel.ts, src/style.css
// #app-version), as the browser suites check it: what it says, where it stands, how it looks, and that it lies over no
// button, card, field or line of text. The board, lobby and accounts suites ask it on their screens.
import { readFileSync } from 'node:fs';
import type { Page } from 'playwright-core';
import { liesOver } from './liesOver.ts';

/** What the label says: `v` and willow/package.json's version. */
export const VERSION_TEXT = `v${(JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }).version}`;

/**
 * In the page: what is wrong with the label, one line each; nothing when all is well. These windows have no safe
 * area, so it stands 8 px from the right edge and 6 px from the foot. Playwright sends this function as text, so it
 * uses nothing from outside its body.
 */
function labelProblems(expected: string): string[] {
  const out: string[] = [];
  const label = document.getElementById('app-version');
  if (!label) return ['there is no version label'];
  if (label.textContent !== expected) out.push(`the label says ${JSON.stringify(label.textContent)}, not ${expected}`);
  const style = getComputedStyle(label);
  if (style.position !== 'fixed' || style.pointerEvents !== 'none') out.push(`the label is ${style.position} and takes clicks: ${style.pointerEvents}`);
  if (!style.fontFamily.includes('Press Start 2P') || style.fontSize !== '12px' || style.color !== 'rgb(255, 224, 102)') {
    out.push(`the label is ${style.fontSize} ${style.fontFamily} in ${style.color}`);
  }
  if (!document.fonts.check("12px 'Press Start 2P'")) out.push("the label's typeface has not loaded");
  const at = label.getBoundingClientRect();
  const [right, bottom] = [innerWidth - at.right, innerHeight - at.bottom];
  if (Math.abs(right - 8) > 1 || Math.abs(bottom - 6) > 1) out.push(`the label stands ${Math.round(right)} px from the right and ${Math.round(bottom)} px from the foot`);
  return out;
}

/** What is wrong with the label in `page`, once its typefaces have loaded: how it looks, and what it lies over. */
export async function versionProblems(page: Page): Promise<string[]> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return [...await page.evaluate(labelProblems, VERSION_TEXT), ...await liesOver(page, '#app-version')];
}
