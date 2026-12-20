// @vitest-environment happy-dom
// The pictures that the page draws itself (ui/landscape.ts, ui/portrait.ts, ui/emblem.ts): their
// sizes, that they are decoration only, and that the same call always gives the same picture.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emblem } from '../../src/ui/emblem';
import { landscape } from '../../src/ui/landscape';
import { portrait } from '../../src/ui/portrait';

/** What was painted on a canvas: [color, x, y, width, height]. */
type Painted = Array<[string, number, number, number, number]>;

/** The canvases of this test are painted into a list (happy-dom has none to paint on). */
function painting(draw: () => HTMLCanvasElement): { canvas: HTMLCanvasElement; painted: Painted } {
  const painted: Painted = [];
  const context = { fillStyle: '', fillRect(x: number, y: number, wide: number, high: number) { painted.push([context.fillStyle, x, y, wide, high]); } };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never);
  const canvas = draw();
  vi.restoreAllMocks();
  return { canvas, painted };
}
afterEach(() => vi.restoreAllMocks());

describe('the landscape', () => {
  it('is 640 wide, as high as asked, and hidden from screen readers', () => {
    const { canvas } = painting(() => landscape());
    expect([canvas.width, canvas.height, canvas.getAttribute('aria-hidden')]).toEqual([640, 53, 'true']);
    expect(painting(() => landscape(225)).canvas.height).toBe(225);
  });

  it('is the same picture every time, on whole pixels', () => {
    const { painted } = painting(() => landscape(225, 190));
    expect(painted.length).toBeGreaterThan(1_000);
    expect(painting(() => landscape(225, 190)).painted).toEqual(painted);
    expect(painted.filter(([, x, y]) => !Number.isInteger(x) || !Number.isInteger(y))).toEqual([]);
  });

  it('has no tree in the middle, where the logo stands', () => {
    const trunks = painting(() => landscape()).painted.filter(([color]) => color === '#2b1a0d').map(([, x]) => x);
    expect(trunks).toHaveLength(12);
    expect(trunks.filter((x) => Math.abs(x - 320) < 70)).toEqual([]);
  });

  it('without a canvas to draw on there is no picture, and no error', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    expect(landscape().className).toBe('landscape');
  });
});

describe('portraits and emblems', () => {
  it('a portrait is a cut of the card\'s picture, in whole pixels of it', () => {
    const face = portrait('pondus', 72);
    expect([face.getAttribute('aria-hidden'), face.style.width, face.style.height]).toEqual(['true', '72px', '72px']);
    expect(face.style.backgroundImage).toContain('/cards/');
    const scale = (element: HTMLElement) => Number.parseFloat(element.style.backgroundSize) ;
    expect(scale(portrait('pondus', 48)) * 1.5).toBeCloseTo(scale(face));
  });

  it('an emblem is as big as its scale says', () => {
    const size = (scale: number) => { const { canvas } = painting(() => emblem('leaf', scale)); return canvas.style.width || String(canvas.width); };
    expect(Number.parseFloat(size(4))).toBeCloseTo(Number.parseFloat(size(2)) * 2);
    expect(painting(() => emblem('sun', 3)).painted).not.toEqual(painting(() => emblem('eye', 3)).painted);
  });

  it('an emblem in grey is the same picture without its colors', () => {
    const colors = (inGrey: boolean) => new Set(painting(() => emblem('moon', 3, inGrey)).painted.map(([color]) => color));
    const pixels = (inGrey: boolean) => painting(() => emblem('moon', 3, inGrey)).painted.map(([, x, y]) => [x, y]);
    expect(pixels(true)).toEqual(pixels(false));
    expect([...colors(true)].filter((color) => colors(false).has(color))).toEqual([]);
  });
});
