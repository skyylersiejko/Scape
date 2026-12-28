// @vitest-environment happy-dom
// The pictures that the page draws itself (ui/landscape.ts, ui/portrait.ts, ui/emblem.ts, ui/nightSky.ts,
// ui/pickerFrames.ts): their sizes, that they are decoration only, and that the same call always gives the same picture.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emblem } from '../../src/ui/emblem';
import { landscape } from '../../src/ui/landscape';
import { NightSky } from '../../src/ui/nightSky';
import { framePicker } from '../../src/ui/pickerFrames';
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

describe('the night sky', () => {
  const TICK = 1000 / 12;
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  /** A place, and what the sky's last painting put on it, over the night. */
  function open(moves = true, [clientWidth, clientHeight] = [301, 151]) {
    const painted: Painted = [];
    const nights = vi.fn();
    const context = {
      fillStyle: '', fillRect(x: number, y: number, wide: number, high: number) { painted.push([context.fillStyle, x, y, wide, high]); },
      createImageData: (wide: number, high: number) => ({ data: new Uint8ClampedArray(wide * high * 4) }), putImageData: nights,
      drawImage(picture: HTMLCanvasElement) {
        if (picture.width === 0) throw new Error('InvalidStateError'); // as a browser does
        painted.length = 0;
      },
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never);
    const place = document.createElement('div');
    Object.defineProperties(place, { clientWidth: { value: clientWidth, configurable: true }, clientHeight: { value: clientHeight } });
    const sky = new NightSky();
    sky.show(place, moves);
    return { place, sky, painted, nights, now: () => JSON.stringify(painted) };
  }

  it('covers its place in whole art pixels, and is hidden from screen readers', () => {
    const { sky: { element } } = open();
    expect([element.width, element.height, element.style.width, element.style.height, element.getAttribute('aria-hidden')]).toEqual([101, 51, '303px', '153px', 'true']);
  });

  it('paints its night once for a size, a new canvas\'s own size (300 x 150) too', () => {
    const { place, sky, nights } = open(true, [900, 450]);
    expect([sky.element.width, sky.element.height]).toEqual([300, 150]);
    sky.show(place, true);
    vi.advanceTimersByTime(10 * TICK);
    expect(nights).toHaveBeenCalledOnce();
  });

  it('waits until its place is on the page: a tick before that paints nothing, and is no error', () => {
    const { painted, nights } = open(true, [0, 0]);
    vi.advanceTimersByTime(3 * TICK);
    expect([painted.length, nights.mock.calls.length]).toEqual([0, 0]);
  });

  it('follows its place when that changes its size, and lets go of it at the end', () => {
    let changed = () => {};
    const watched: Element[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(say: () => void) { changed = say; }
      observe(node: Element) { watched.push(node); }
      disconnect() { watched.length = 0; }
    });
    const { place, sky, nights } = open(true, [300, 150]);
    expect(watched).toEqual([place]);
    Object.defineProperty(place, 'clientWidth', { value: 600 });
    changed();
    expect([sky.element.width, sky.element.height, sky.element.style.width]).toEqual([200, 50, '600px']);
    expect(nights).toHaveBeenCalledTimes(2);
    sky.dispose();
    expect(watched).toEqual([]);
  });

  it('is the same sky every time, on whole pixels', () => {
    const { painted, now } = open();
    expect(painted.length).toBeGreaterThan(30);
    expect(open().now()).toBe(now());
    vi.advanceTimersByTime(50 * TICK); // with a shooting star
    expect(painted.flat().filter((n) => typeof n === 'number' && !Number.isInteger(n))).toEqual([]);
  });

  it('lets its stars drift to the left, the nearer the faster, and in again at the right', () => {
    const { painted } = open();
    const stars = (color: string) => painted.filter(([c, , , wide, high]) => c === color && wide === 1 && high === 1).map(([, x]) => x);
    const layers = ['#6a54ad', '#a893e0', '#e6dcff', '#ffffff'];
    const before = layers.map(stars);
    vi.advanceTimersByTime(40 * TICK + 1);
    const moved = layers.map((color, i) => stars(color).map((x, n) => (before[i]![n]! - x + 109) % 109)); // out and in: 4 pixels beyond each edge
    expect(moved.map((all) => [...new Set(all)])).toEqual([[5], [8], [13], [20]]);
  });

  it('stands still when nothing is to move, and while the page is hidden', () => {
    const still = open(false);
    expect(vi.getTimerCount()).toBe(0);
    const moving = open();
    const first = moving.now();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    vi.advanceTimersByTime(30 * TICK);
    expect(moving.now()).toBe(first);
    expect(still.now()).toBe(first);
  });

  it('put in again after a drawing goes on where it was, and leaves nothing behind', () => {
    const { place, sky, now } = open();
    vi.advanceTimersByTime(10 * TICK);
    const then = now();
    place.innerHTML = '<p></p>';
    sky.show(place, true);
    expect([place.firstElementChild === sky.element, now() === then, vi.getTimerCount()]).toEqual([true, true, 1]);
    sky.show(place, false);
    expect(vi.getTimerCount()).toBe(0);
    sky.show(place, true);
    sky.dispose();
    expect([place.childElementCount, vi.getTimerCount()]).toEqual([1, 0]);
  });

  it('without a canvas to draw on there is no picture, and no error', () => {
    const { place, sky } = open();
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
    sky.show(place, true);
    vi.advanceTimersByTime(3 * TICK);
    sky.dispose();
  });
});

it('the frames of the Ancient choice are as large as the stylesheet cuts them', () => {
  const inks = new Set<string>();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ set fillStyle(ink: string) { inks.add(ink); }, fillRect() {} } as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) { return `data:${this.width}x${this.height}`; });
  const picker = document.createElement('div');
  framePicker(picker);
  const size = (name: string) => /data:(\d+)x(\d+)/.exec(picker.style.getPropertyValue(name))!.slice(1).map(Number);
  const css = readFileSync('src/styles/picker.css', 'utf8');
  for (const name of ['--box', '--window']) {
    // A corner of `cut` pixels of the picture is drawn `corner` art pixels large; between two corners is one art pixel.
    const [cut, corner] = new RegExp(`border-image: var\\(${name}\\) (\\d+) / calc\\((\\d+) \\* var\\(--px\\)\\)`).exec(css)!.slice(1).map(Number) as [number, number];
    expect(size(name), name).toEqual([2 * cut + cut / corner, 2 * cut + cut / corner]);
  }
  expect(size('--box-lit')).toEqual(size('--box'));
  expect(size('--arrow')).toEqual([9 * 12, 6 * 12]);
  expect(css).toContain('width: calc(9 * var(--px)); height: calc(6 * var(--px));');
  expect([...inks], "the window's picture ends in a pixel of its ground").toContain(/background: repeating-conic-gradient\((#\w{6}) /.exec(css)![1]);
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
