// The game's small pictures: a sun, a leaf, an eye, drawn pixel by pixel from the rows below, so
// there is nothing to download and they stay sharp at every size. In a row, 1 is the outline, 2 the
// main color, 3 the light one, 4 the second color, and everything else is left open.

import { el } from './dom';

const WIDTH = 11;
/** Outline, main color, light color, second color. */
type Colors = readonly [string, string, string, string];

const GREEN: Colors = ['#12310b', '#41862f', '#68e246', '#6b4a27'];
const GOLD: Colors = ['#3d2a00', '#d99a14', '#ffe27a', '#e0335a'];
const VIOLET: Colors = ['#1d0b3a', '#7c3aed', '#c9a4ff', '#ffd700'];

const EMBLEMS = {
  leaf: { colors: GREEN, rows: ['.........11', '......11221', '....1122231', '...12222321', '..122223221', '..12223221.', '.122232221.', '.12232221..', '.1232221...', '.123211....', '.1211......', '11.........'] },
  eye: { colors: VIOLET, rows: ['...11111...', '.112222211.', '12233333221', '12331113321', '1231114.321', '12311111321', '12331113321', '12233333221', '.112222211.', '...11111...'] },
  sun: { colors: GOLD, rows: ['.....1.....', '.1...1...1.', '..1.111.1..', '...12221...', '..1223321..', '11123333.11', '..1223321..', '...12221...', '..1.111.1..', '.1...1...1.', '.....1.....'] },
} as const;
export type EmblemName = keyof typeof EMBLEMS;

/** The emblem with every pixel `scale` px wide. Only decoration: hidden from screen readers. */
export function emblem(name: EmblemName, scale: number): HTMLCanvasElement {
  const { colors, rows } = EMBLEMS[name];
  const canvas = el('canvas', {
    class: 'emblem',
    attrs: { width: WIDTH, height: rows.length, 'aria-hidden': 'true', 'data-emblem': name, style: `width:${WIDTH * scale}px;height:${rows.length * scale}px` },
  });
  const g = canvas.getContext('2d');
  if (!g) return canvas;
  rows.forEach((row, y) => [...row].forEach((pixel, x) => {
    const color = colors[Number(pixel) - 1];
    if (color === undefined) return;
    g.fillStyle = color;
    g.fillRect(x, y, 1, 1);
  }));
  return canvas;
}
