// What the tests of the chats' screens share: hostile texts, and a layout for happy-dom, which has
// none. Not a test file.
import { expect, vi } from 'vitest';

/** Runs as code wherever it is taken for markup. nothingRan() tells. */
export const MARKUP = '<img src=x onerror="window.hit = 1"><script>window.hit = 1</script><b>bold</b>';
/** Holds a U+202E, which turns the rest of the line around, also after the text. */
export const TURNED = 'harmless\u202egnp.exe';
export const TURNED_SHOWN = 'harmlessgnp.exe';
/** 500 characters of which none can be seen. */
export const UNSEEN = '\u200b\u200c\u200d\u2060\ufeff'.repeat(100);
/** A word with no place to break it. */
export const LONG_WORD = 'W'.repeat(280);

/** No text under `root` has become an element, and none has run. */
export function nothingRan(root: ParentNode): void {
  expect(root.querySelectorAll('img, script, b, iframe, svg, a, style')).toHaveLength(0);
  expect((window as unknown as { hit?: number }).hit).toBeUndefined();
}

export const ROW_PX = 40;
export const VIEW_PX = 200;

/** The log's messages are ROW_PX high each, VIEW_PX are in sight, and it scrolls no further than that. */
export function layOut(scroller: HTMLElement): void {
  const rows = () => [...scroller.querySelectorAll<HTMLElement>('.chatlog-row')];
  const height = () => rows().length * ROW_PX;
  let top = 0;
  Object.defineProperties(scroller, {
    scrollHeight: { get: height },
    clientHeight: { get: () => VIEW_PX },
    scrollTop: {
      get: () => top,
      set: (to: number) => {
        top = Math.max(0, Math.min(to, height() - VIEW_PX));
        scroller.dispatchEvent(new Event('scroll'));
      },
    },
  });
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
    return Math.max(0, rows().indexOf(this)) * ROW_PX;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(ROW_PX);
}

/** Presses the key where the keyboard is. Returns false when somebody has kept it from doing what it does by default. */
export function pressKey(key: string, target: Element = document.activeElement ?? document.body): boolean {
  const init = { key, code: key === ' ' ? 'Space' : key, bubbles: true, cancelable: true };
  const went = target.dispatchEvent(new KeyboardEvent('keydown', init));
  target.dispatchEvent(new KeyboardEvent('keyup', init));
  return went;
}

/** A click with a mouse or a finger: the button has the keyboard first, as in Chrome. */
export function tap(button: HTMLElement): void {
  if (button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail: 1 }))) button.focus();
  button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
}
