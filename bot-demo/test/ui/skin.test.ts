// @vitest-environment happy-dom
// Card backs that players make (ui/skin.ts): every code that the contract takes can be drawn, and no two
// choices look the same.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SKIN_RE } from '../../src/net/contract';
import { SKIN_COLORS, SKIN_EMBLEMS, SKIN_PATTERNS, partName, patternPicture, skinName, skinPicture, skinUrl, unseenText } from '../../src/ui/skin';

const [WIDTH, HEIGHT] = [41, 58];
/** The canvases of this test are painted into a grid of colors (happy-dom has none to paint on). */
function painted(draw: () => HTMLElement, width = WIDTH, height = HEIGHT): string[] {
  const grid = Array<string>(width * height).fill('');
  const context = {
    fillStyle: '',
    fillRect(left: number, top: number, wide: number, high: number) {
      for (const n of [left, top, wide, high]) if (!Number.isInteger(n)) throw new Error(`not on whole pixels: ${n}`);
      if (left < 0 || top < 0 || left + wide > width || top + high > height) throw new Error(`outside: ${[left, top, wide, high]}`);
      for (let y = top; y < top + high; y++) grid.fill(context.fillStyle, y * width + left, y * width + left + wide);
    },
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never);
  draw();
  vi.restoreAllMocks();
  return grid;
}
const card = (skin: string) => painted(() => skinPicture(skin, 1));
afterEach(() => vi.restoreAllMocks());

describe('a card back', () => {
  it('every one that the rules take can be drawn, and no other is offered', () => {
    const chars = '0123456789abcdefghijklmnopqrstuvwxyzABC'.split('');
    const taken = (place: number) => chars.filter((c) => SKIN_RE.test([...'00000'].map((free, i) => (i === place ? c : free)).join('')));
    expect(SKIN_PATTERNS.map(([code]) => code)).toEqual(taken(0));
    for (const place of [1, 2, 3]) expect(SKIN_COLORS.map(([code]) => code)).toEqual(taken(place));
    expect(SKIN_EMBLEMS.map(([code]) => code)).toEqual(taken(4));
  });

  it('no two patterns, colors or emblems look the same, on whole pixels of the card', () => {
    const looks = (codes: string[]) => new Set(codes.map((code) => card(code).join())).size;
    expect(looks(SKIN_PATTERNS.map(([code]) => `${code}01f0`))).toBe(10);
    expect(looks(SKIN_EMBLEMS.map(([code]) => `001f${code}`))).toBe(14);
    for (const place of [1, 2, 3]) expect(looks(SKIN_COLORS.map(([code]) => [...'20000'].map((c, i) => (i === place ? code : c)).join('')))).toBe(18);
    expect(new Set(SKIN_COLORS.map(([, , color]) => color)).size).toBe(18);
    expect(card('13469')).toEqual(card('13469'));
  });

  it('each color is where it belongs: the ground and the pattern inside, the frame around it', () => {
    const colorOf = (code: string) => SKIN_COLORS.find(([c]) => c === code)![2];
    const grid = card('29c50');
    const at = (x: number, y: number) => grid[y * WIDTH + x];
    expect([at(0, 0), at(1, 30), at(39, 30), at(20, 1), at(20, 56), at(2, 2)]).toEqual(['', colorOf('5'), colorOf('5'), colorOf('5'), colorOf('5'), colorOf('5')]);
    const inside = new Set(Array.from({ length: 35 * 44 }, (_, i) => at(3 + (i % 35), 10 + Math.floor(i / 35))));
    expect(inside).toEqual(new Set([colorOf('9'), colorOf('c')]));
  });

  it('has a name: the pattern, and the emblem when there is one', () => {
    expect([skinName('65f01'), skinName('65f00'), skinName(null)]).toEqual(['Zigzag and Leaf', 'Zigzag', 'Original']);
    expect([partName('pattern', '4'), partName('color', '2'), partName('emblem', 'd')]).toEqual(['Pattern: Waves', 'Color: Violet', 'Emblem: Gem']);
  });

  it('that nobody else sees yet: what it still takes', () => {
    expect([unseenText('guest'), unseenText('username')]).toEqual(['Opponents see the original until you have an account.', 'Opponents see the original until you have a username.']);
  });

  it('is decoration, as large as asked; the original is cut out of its picture at the same size', () => {
    for (const skin of ['13469', null]) {
      const picture = skinPicture(skin, 3);
      expect([picture.getAttribute('aria-hidden'), picture.style.width, picture.style.height]).toEqual(['true', '123px', '174px']);
    }
    const original = skinPicture(null, 3).style.background;
    expect(original).toContain('cards/scape_back_logo.png');
    expect(original).toContain('-33px -9px / 192px');
  });

  it('the picture for the board: drawn once for each code; the original where there is none', () => {
    const original = skinUrl(null);
    expect(original).toMatch(/cards\/scape_back_logo\.png$/);
    expect(skinUrl('13469')).toBe(original); // no canvas to draw on
    const g = { fillStyle: '', fillRect: () => {}, setTransform: vi.fn() };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(g as never);
    const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,x');
    expect([skinUrl('13469'), skinUrl('13469'), skinUrl('2cbe6')]).toEqual(Array(3).fill('data:image/png;base64,x'));
    expect(toDataURL).toHaveBeenCalledTimes(2);
    expect(g.setTransform).toHaveBeenCalledWith(4, 0, 0, 4, 44, 12);
  });

  it('the small picture of each pattern shows it: none but the plain one has a single color', () => {
    for (const [code, name] of SKIN_PATTERNS) {
      const colors = new Set(painted(() => patternPicture(code, 3), 16, 16));
      expect([name, colors.size]).toEqual([name, code === '0' ? 1 : 2]);
    }
    const rings = painted(() => patternPicture('7', 3), 16, 16); // around their middle
    for (let y = 0; y < 16; y++) expect(rings.slice(y * 16 + 1, y * 16 + 16)).toEqual(rings.slice(y * 16 + 1, y * 16 + 16).reverse());
  });
});
