// What a small thing that floats over the page (the version in the corner, the number of players online at the foot
// of a phone's lobby) covers, as the browser suites check it.
import type { Page } from 'playwright-core';

/**
 * In the page: every button, link, field, card and line of text that the element lies over, one line each; nothing
 * when it covers none. What lies under it counts as the player sees it: a control or a card where its box shows, text
 * where its letters are, nothing that a scrolled box hides. Playwright sends this function as text, so it uses nothing
 * from outside its body.
 */
function covered(selector: string): string[] {
  const top = document.querySelector(selector);
  if (!top) return [`there is no ${selector}`];
  const at = top.getBoundingClientRect();
  const out: string[] = [];

  type Box = { left: number; top: number; right: number; bottom: number };
  const cut = (a: Box, b: Box): Box => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const area = (b: Box): string | null => (b.right - b.left > 0.5 && b.bottom - b.top > 0.5 ? `${Math.round(b.right - b.left)}x${Math.round(b.bottom - b.top)}` : null);
  /** Where `el` can be seen: inside every box above it that cuts off what overflows it. Null when it is hidden, also when it is for a screen reader only. */
  const shown = (el: Element): Box | null => {
    let box: Box = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    for (let up: Element | null = el; up; up = up.parentElement) {
      const s = getComputedStyle(up);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0 || s.clipPath === 'inset(50%)') return null;
      if (up !== el && (s.overflowX !== 'visible' || s.overflowY !== 'visible')) box = cut(box, up.getBoundingClientRect());
    }
    return box;
  };
  const what = (el: Element): string => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${el.classList.length ? `.${[...el.classList].slice(0, 2).join('.')}` : ''}`;
  for (const el of document.querySelectorAll('body *')) {
    if (el === top || el.contains(top) || top.contains(el)) continue;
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
    if (over) out.push(`${selector} lies over ${what(el)} (${over})`);
  }
  return out;
}

export const liesOver = (page: Page, selector: string): Promise<string[]> => page.evaluate(covered, selector);
