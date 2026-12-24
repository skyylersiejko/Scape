// The game's version in the bottom-right corner of every screen (N20.12: tools/versionLabel.ts, src/style.css
// #app-version), as the browser suites check it: what it says, where it stands, how it looks, and that it lies over no
// button, card, field or line of text. The board, lobby and accounts suites ask it on their screens.
import { readFileSync } from 'node:fs';
import type { Page } from 'playwright-core';

/** What the label says: `v` and bot-demo/package.json's version. */
export const VERSION_TEXT = `v${(JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }).version}`;

/**
 * In the page: what is wrong with the label, one line each; nothing when all is well. These windows have no safe
 * area, so it stands 8 px from the right edge and 6 px from the foot. What lies under it counts as the player sees it:
 * a control or a card where its box shows, text where its letters are, nothing that a scrolled box hides. Playwright
 * sends this function as text, so it uses nothing from outside its body.
 */
export function labelProblems(expected: string): string[] {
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

  type Box = { left: number; top: number; right: number; bottom: number };
  const cut = (a: Box, b: Box): Box => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const area = (b: Box): string | null => (b.right - b.left > 0.5 && b.bottom - b.top > 0.5 ? `${Math.round(b.right - b.left)}x${Math.round(b.bottom - b.top)}` : null);
  /** Where `el` can be seen: inside every box above it that cuts off what overflows it. Null when it is hidden. */
  const shown = (el: Element): Box | null => {
    let box: Box = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    for (let up: Element | null = el; up; up = up.parentElement) {
      const s = getComputedStyle(up);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return null;
      if (up !== el && (s.overflowX !== 'visible' || s.overflowY !== 'visible')) box = cut(box, up.getBoundingClientRect());
    }
    return box;
  };
  const what = (el: Element): string => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${el.classList.length ? `.${[...el.classList].slice(0, 2).join('.')}` : ''}`;
  for (const el of document.querySelectorAll('body *')) {
    if (el === label || el.contains(label)) continue;
    const control = el.matches('button, a, input, select, textarea, [role=button], .card');
    const texts = [...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '');
    if (!control && texts.length === 0) continue;
    const view = shown(el);
    if (!view) continue;
    const boxes: Box[] = control ? [el.getBoundingClientRect()] : texts.flatMap((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()];
    });
    const over = boxes.map((box) => area(cut(cut(box, view), at))).find((hit) => hit !== null);
    if (over) out.push(`the label lies over ${what(el)} (${over})`);
  }
  return out;
}

/** labelProblems in `page`, once its typefaces have loaded. */
export async function versionProblems(page: Page): Promise<string[]> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return page.evaluate(labelProblems, VERSION_TEXT);
}
