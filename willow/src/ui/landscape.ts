// The landscape behind the lobby's banner and the start screen: the hill of the game's logo at dusk,
// with a moon and trees. The page draws it itself on a small canvas that the stylesheet scales up, so
// there is no picture to download. Nothing in it is random: the same height gives the same picture.

import { el } from './dom';

const WIDTH = 640;
/** The ground and the sky right above it. A taller picture has more sky. */
const LOW_HEIGHT = 53;
/** Where the moon stands when nobody says otherwise: left of the lobby's logo. */
const MOON_X = 118;

/** Dusk, from the top of the sky down to the horizon. */
const SKY = ['#120830', '#170b3a', '#1e0f48', '#281457', '#351a67', '#472476', '#5e2f84', '#7b3e8e', '#9c5093', '#b96191'];
/** Where the trees stand: none in the middle, where the logo is. */
const TREES = [20, 66, 92, 160, 204, 246, 398, 436, 480, 549, 577, 622];

/** A number from 0 to 1 that looks like chance and is always the same for the same `n`. */
export function chance(n: number): number {
  const x = Math.sin(n * 91.7) * 43758.5;
  return x - Math.floor(x);
}

/**
 * The landscape as a picture of 640 x `height` pixels (at least 53). Where it stands, only its middle may
 * be in view (object-fit: cover), so the moon can be put nearer to it. Only decoration: hidden from screen readers.
 */
export function landscape(height = LOW_HEIGHT, moonX = MOON_X): HTMLCanvasElement {
  const canvas = el('canvas', { class: 'landscape', attrs: { width: WIDTH, height, 'aria-hidden': 'true' } });
  const g = canvas.getContext('2d');
  if (!g) return canvas;
  const px = (color: string, x: number, y: number, wide = 1, high = 1) => {
    g.fillStyle = color;
    g.fillRect(Math.round(x), Math.round(y), wide, high);
  };
  /** How much sky there is above the low picture: everything on the ground is this much further down. */
  const extra = height - LOW_HEIGHT;

  const band = (extra + 40) / SKY.length;
  SKY.forEach((color, i) => px(color, 0, i * band, WIDTH, Math.ceil(band) + 1));
  const stars = Math.round((extra + 20) * 2.6);
  // Fewer of them toward the horizon, where the sky is light.
  for (let i = 0; i < stars; i += 1) px(i % 5 ? '#b9a6e8' : '#ffffff', chance(i) * WIDTH, chance(i + 999) ** 1.8 * (extra + 20));

  for (let y = -6; y <= 6; y += 1) {
    for (let x = -6; x <= 6; x += 1) {
      const far = x * x + y * y;
      if (far < 40) px(far > 27 ? '#e9c98a' : '#ffe9b0', moonX + x, 12 + y);
    }
  }
  for (const [x, y, wide, high] of [[-3, -2, 3, 2], [1, 2, 2, 2], [2, -4, 2, 1]]) px('#e9c98a', moonX + x, 12 + y, wide, high);

  const hill = (top: (x: number) => number, color: string, edge?: string, thick = 1) => {
    for (let x = 0; x < WIDTH; x += 1) {
      const y = extra + top(x);
      px(color, x, y, 1, height);
      if (edge) px(edge, x, y, 1, thick);
    }
  };
  hill((x) => 31 + 5 * Math.sin(x / 41) + 2.5 * Math.sin(x / 13), '#3b2260');
  hill((x) => 37 + 4 * Math.sin(x / 31 + 2) + 1.5 * Math.sin(x / 8), '#1b3f2b', '#23543a');
  const front = (x: number) => 45 + 2.6 * Math.sin(x / 49 + 1) + 1.4 * Math.sin(x / 14);
  hill(front, '#49321b', '#68e246', 2);
  for (let x = 0; x < WIDTH; x += 1) {
    const y = Math.round(extra + front(x));
    px('#41862f', x, y + 2);
    if (chance(x + 7) > 0.82) px('#6b4a27', x, y + 4 + chance(x) * 3);
  }
  for (const x of TREES) {
    const tall = chance(x) > 0.5 ? 1 : 0;
    const y = Math.round(extra + front(x)) - tall;
    px('#2b1a0d', x, y - 8, 2, 9 + tall);
    px('#153a10', x - 5, y - 17, 12, 8);
    px('#153a10', x - 4, y - 19, 10, 11);
    px('#2d6b21', x - 4, y - 18, 8, 5);
    px('#41862f', x - 3, y - 18, 5, 3);
    px('#68e246', x - 2, y - 18, 2, 1);
  }
  return canvas;
}
