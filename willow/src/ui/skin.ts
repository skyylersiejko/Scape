// Card backs that players make themselves: a pattern, three colors and an emblem, drawn on the grid
// of the game's own back, 41 x 58 pixels. A card back is stored as five characters (contract.ts
// SKIN_RE); whoever reads one has checked it. null is the game's own picture.

import type { SkinPart } from '../net/contract';
import type { AccountStep } from '../net/account';
import { el } from './dom';
import { drawEmblem, emblemHeight, type EmblemName } from './emblem';

const [WIDTH, HEIGHT] = [41, 58];
/** The field inside the frame, where the pattern goes: its corner and its size. */
const FIELD = { left: 3, top: 3, width: 35, height: 51 };

/** Whether the pattern's color is at (x, y) of the field. */
type Pattern = (x: number, y: number) => boolean;

const STARS = [[4, 5], [26, 8], [12, 14], [30, 20], [5, 24], [20, 3], [30, 34], [8, 37], [24, 43], [14, 46], [3, 47], [31, 47], [18, 35]];

/** The first character: what it is called, and how it looks. */
export const SKIN_PATTERNS: ReadonlyArray<readonly [code: string, name: string, at: Pattern]> = [
  ['0', 'Plain', () => false],
  ['1', 'Stripes', (x, y) => (x + y) % 8 < 4],
  ['2', 'Checks', (x, y) => (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 1],
  ['3', 'Dots', (x, y) => (x + (y % 12 < 6 ? 0 : 3)) % 6 < 2 && y % 6 < 2],
  ['4', 'Waves', (x, y) => (y + Math.round(2 * Math.sin(x / 3.2)) + 8) % 8 < 3],
  ['5', 'Bricks', (x, y) => y % 6 === 0 || (x + (y % 12 < 6 ? 0 : 5)) % 10 === 0],
  ['6', 'Zigzag', (x, y) => (y + Math.abs((x % 12) - 6)) % 8 < 3],
  ['7', 'Rings', (x, y) => Math.floor(Math.hypot(x - 17, (y - 25) * 0.9)) % 8 < 3],
  ['8', 'Hills', (x, y) => y > 33 + 5 * Math.sin(x / 5) - 3 * Math.cos(x / 2.6)],
  ['9', 'Stars', (x, y) => STARS.some(([left, top]) => Math.abs(x - left) + Math.abs(y - top) < 2)],
];

/** The second, third and fourth character: the ground, the pattern and the frame. */
export const SKIN_COLORS: ReadonlyArray<readonly [code: string, name: string, color: string]> = [
  ['0', 'Heather', '#5b4067'],
  ['1', 'Night', '#2a1440'],
  ['2', 'Violet', '#7c3aed'],
  ['3', 'Deep blue', '#1f3f8f'],
  ['4', 'Blue', '#2f77b5'],
  ['5', 'Ice', '#a7e6e5'],
  ['6', 'Teal', '#1f8f86'],
  ['7', 'Forest', '#1a4010'],
  ['8', 'Moss', '#41862f'],
  ['9', 'Lime', '#68e246'],
  ['a', 'Gold', '#e9b526'],
  ['b', 'Orange', '#e8632c'],
  ['c', 'Crimson', '#9e1f3a'],
  ['d', 'Pink', '#d86a93'],
  ['e', 'Bark', '#49321b'],
  ['f', 'Stone', '#6b5e70'],
  ['g', 'Bone', '#e6dcc6'],
  ['h', 'Ink', '#15101f'],
];

/** The fifth character. */
export const SKIN_EMBLEMS: ReadonlyArray<readonly [code: string, name: string, emblem: EmblemName | null]> = [
  ['0', 'None', null],
  ['1', 'Leaf', 'leaf'],
  ['2', 'Tree', 'tree'],
  ['3', 'Bug', 'bug'],
  ['4', 'Shroom', 'shroom'],
  ['5', 'Wing', 'wing'],
  ['6', 'Star', 'star'],
  ['7', 'Eye', 'eye'],
  ['8', 'Sword', 'sword'],
  ['9', 'Sun', 'sun'],
  ['a', 'Flame', 'flame'],
  ['b', 'Drop', 'drop'],
  ['c', 'Moon', 'moon'],
  ['d', 'Gem', 'gem'],
  ['e', 'Crown', 'crown'],
];

const row = <T extends readonly [string, ...unknown[]]>(list: readonly T[], code: string): T => list.find(([id]) => id === code)!;

const PARTS: Readonly<Record<SkinPart, readonly [name: string, list: ReadonlyArray<readonly [string, string, unknown]>]>> = {
  pattern: ['Pattern', SKIN_PATTERNS],
  color: ['Color', SKIN_COLORS],
  emblem: ['Emblem', SKIN_EMBLEMS],
};

/** "Pattern: Waves", "Color: Violet". */
export function partName(part: SkinPart, code: string): string {
  const [name, list] = PARTS[part];
  return `${name}: ${row(list, code)[1]}`;
}

/** For a player whose card back nobody else sees yet (account.ts shownSkin): what it still takes. */
export function unseenText(step: AccountStep): string {
  return `Opponents see the original until you have ${step === 'guest' ? 'an account' : 'a username'}.`;
}

/** "Zigzag and Wing"; without an emblem just "Zigzag". */
export function skinName(skin: string | null): string {
  if (skin === null) return 'Original';
  const [pattern, emblem] = [row(SKIN_PATTERNS, skin[0]), row(SKIN_EMBLEMS, skin[4])];
  return emblem[2] ? `${pattern[1]} and ${emblem[1]}` : pattern[1];
}

function draw(g: CanvasRenderingContext2D, skin: string): void {
  const paint = (color: string, x: number, y: number, width = 1, height = 1) => {
    g.fillStyle = color;
    g.fillRect(x, y, width, height);
  };
  const [ground, ink, frame] = [skin[1], skin[2], skin[3]].map((code) => row(SKIN_COLORS, code)[2]);
  const [, , at] = row(SKIN_PATTERNS, skin[0]);
  const [, , emblem] = row(SKIN_EMBLEMS, skin[4]);

  // The outline, the frame in it, and the field's own line.
  paint('#000', 2, 0, 37, 58);
  paint('#000', 0, 2, 41, 53);
  paint('#000', 1, 1, 39, 55);
  paint(frame, 3, 1, 35, 56);
  paint(frame, 1, 3, 39, 52);
  paint(frame, 2, 2, 37, 54);
  paint('#000', 2, 2, 37, 53);

  paint(ground, FIELD.left, FIELD.top, FIELD.width, FIELD.height);
  for (let y = 0; y < FIELD.height; y++) {
    for (let x = 0; x < FIELD.width; x++) if (at(x, y)) paint(ink, FIELD.left + x, FIELD.top + y);
  }

  // The two upper corners, the sides and the top.
  paint('#000', 1, 1, 8, 6);
  paint(frame, 1, 1, 7, 5);
  paint('#000', 32, 1, 8, 6);
  paint(frame, 33, 1, 7, 5);
  paint(frame, 1, 6, 1, 49);
  paint(frame, 39, 6, 1, 49);
  paint('#000', 8, 2, 25, 1);
  paint(frame, 8, 1, 25, 1);

  if (!emblem) return;
  // A round window for the emblem: each ring is three boxes, so its corners are cut.
  const ring = (color: string, left: number, top: number, size: number) => {
    paint(color, left, top, size, size);
    paint(color, left - 1, top + 2, size + 2, size - 4);
    paint(color, left + 2, top - 1, size - 4, size + 2);
  };
  ring('#000', 12, 20, 17);
  ring(frame, 13, 21, 15);
  ring('#120a1c', 14, 22, 13);
  drawEmblem(g, emblem, 15, 29 - Math.floor(emblemHeight(emblem) / 2));
}

/** The small picture of a pattern for the choice of it, 16 x 16 pixels: light on dark, whatever the colors are. */
export function patternPicture(code: string, scale: number): HTMLCanvasElement {
  const [, , at] = row(SKIN_PATTERNS, code);
  // The middle of the rings, and the hills' edge: their upper left corner shows neither.
  const [left, top] = code === '7' ? [9, 17] : code === '8' ? [0, 27] : [0, 0];
  const canvas = el('canvas', { class: 'skin', attrs: { width: 16, height: 16, 'aria-hidden': 'true', style: `width:${16 * scale}px;height:${16 * scale}px` } });
  const g = canvas.getContext('2d');
  if (!g) return canvas;
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      g.fillStyle = at(x + left, y + top) ? '#c9a4ff' : '#3a1470';
      g.fillRect(x, y, 1, 1);
    }
  }
  return canvas;
}

/** A card with this back, every pixel `scale` px wide. Only decoration: hidden from screen readers. */
export function skinPicture(skin: string | null, scale: number): HTMLElement {
  const attrs = { 'aria-hidden': 'true', 'data-skin': skin ?? '', style: `width:${WIDTH * scale}px;height:${HEIGHT * scale}px` };
  if (skin === null) {
    // The card stands 11 pixels from the left and 3 from the top of its picture, which is 64 wide and high.
    return el('span', { class: 'skin', attrs: { ...attrs, style: `${attrs.style};background:url("${ORIGINAL}") ${-11 * scale}px ${-3 * scale}px / ${64 * scale}px` } });
  }
  const canvas = el('canvas', { class: 'skin', attrs: { ...attrs, width: WIDTH, height: HEIGHT } });
  const g = canvas.getContext('2d');
  if (g) draw(g, skin);
  return canvas;
}

const ORIGINAL = `${import.meta.env.BASE_URL}cards/scape_back_logo.png`;
const urls = new Map<string, string>();

/** The address of a picture like the game's own back, card and margins alike, so that it can stand wherever that one does. */
export function skinUrl(skin: string | null): string {
  if (skin === null) return ORIGINAL;
  const known = urls.get(skin);
  if (known !== undefined) return known;
  const scale = 4;
  const canvas = el('canvas', { attrs: { width: 64 * scale, height: 64 * scale } });
  const g = canvas.getContext('2d');
  if (!g) return ORIGINAL;
  g.setTransform(scale, 0, 0, scale, 11 * scale, 3 * scale);
  draw(g, skin);
  const url = canvas.toDataURL();
  urls.set(skin, url);
  return url;
}
