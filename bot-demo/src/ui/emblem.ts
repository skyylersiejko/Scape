// The game's small pictures, those of the achievements and the card backs: drawn pixel by pixel from
// the rows below, so there is nothing to download and they stay sharp at every size. In a row, 1 is the
// outline, 2 the main color, 3 the light one, 4 the second color, and everything else is left open.

import { el } from './dom';

const WIDTH = 11;
/** Outline, main color, light color, second color. */
type Colors = readonly [string, string, string, string];

const GREEN: Colors = ['#12310b', '#41862f', '#68e246', '#6b4a27'];
const RED: Colors = ['#3a0712', '#c22a3c', '#ff7a4d', '#ffd24a'];
const BLUE: Colors = ['#0c2340', '#2f77b5', '#a7e6e5', '#ffffff'];
const GOLD: Colors = ['#3d2a00', '#d99a14', '#ffe27a', '#e0335a'];
const VIOLET: Colors = ['#1d0b3a', '#7c3aed', '#c9a4ff', '#ffd700'];
const BONE: Colors = ['#2b2230', '#b9a98c', '#f3ead2', '#8a5a3a'];
const TEAL: Colors = ['#06302f', '#1f8f86', '#7df0dc', '#f3ead2'];
/** What is still locked. */
const GREY: Colors = ['#120a20', '#4c3b6e', '#75619c', '#5f4c86'];

const EMBLEMS = {
  leaf: { colors: GREEN, rows: ['.........11', '......11221', '....1122231', '...12222321', '..122223221', '..12223221.', '.122232221.', '.12232221..', '.1232221...', '.123211....', '.1211......', '11.........'] },
  eye: { colors: VIOLET, rows: ['...11111...', '.112222211.', '12233333221', '12331113321', '1231114.321', '12311111321', '12331113321', '12233333221', '.112222211.', '...11111...'] },
  sun: { colors: GOLD, rows: ['.....1.....', '.1...1...1.', '..1.111.1..', '...12221...', '..1223321..', '11123333.11', '..1223321..', '...12221...', '..1.111.1..', '.1...1...1.', '.....1.....'] },
  flame: { colors: RED, rows: ['.....1.....', '....121....', '....1221...', '..1.1221.1.', '.12112211.1', '.1221222121', '.1222322221', '12223332221', '12233433221', '12234443221', '.1234443.21', '.122344321.', '..1111111..'] },
  drop: { colors: BLUE, rows: ['.....1.....', '....121....', '....121....', '...12221...', '...12221...', '..1222221..', '.122222221.', '.123222221.', '12332222221', '12332222221', '.123322221.', '..1222221..', '...11111...'] },
  star: { colors: GOLD, rows: ['.....1.....', '....121....', '....131....', '...12321...', '11112321111', '12223332221', '.122333221.', '..1233321..', '..1223221..', '.122212221.', '.12211.1221', '.111...111.'] },
  moon: { colors: BONE, rows: ['...1111....', '.11222.....', '.1223......', '1223.......', '1233.......', '1233.......', '1233.......', '12233....1.', '.12333.111.', '.1223333221', '..11222211.', '....1111...'] },
  crown: { colors: GOLD, rows: ['.....1.....', '1...121...1', '11..131..11', '121.131.121', '12212321221', '12323332321', '12333333321', '12333333321', '.111111111.', '.124242421.', '.111111111.'] },
  shroom: { colors: RED, rows: ['...11111...', '.112222211.', '12233222221', '12332223321', '12222222331', '12332222221', '.111111111.', '...14441...', '...14441...', '...14441...', '..1444441..', '..1111111..'] },
  wing: { colors: TEAL, rows: ['.......111.', '.....11221.', '...1122321.', '..12233221.', '.122332221.', '.1233222121', '1223322121.', '123322121..', '12322121...', '1222121....', '.11111.....'] },
  gem: { colors: VIOLET, rows: ['..1111111..', '.122333221.', '12233333221', '12333333321', '11111111111', '.122332221.', '..1233221..', '..1223221..', '...12321...', '....121....', '.....1.....'] },
  sword: { colors: BONE, rows: ['.........11', '........131', '.......1321', '......1321.', '.....1321..', '....1321...', '1..1321....', '11.121.....', '.1121......', '..141......', '.14111.....', '141..1.....', '11.........'] },
  tree: { colors: GREEN, rows: ['...11111...', '.112232211.', '12223322221', '12333222321', '12232223321', '12222332221', '.122222221.', '..1114111..', '....141....', '....141....', '...14441...', '...11111...'] },
  bug: { colors: RED, rows: ['...1...1...', '....1.1....', '...11111...', '.1.12221.1.', '..1233321..', '11123132.11', '..1231321..', '1.1233321.1', '.11221221.1', '..1222221..', '.1.11111.1.'] },
  lock: { colors: GOLD, rows: ['...11111...', '..1122211..', '..12...21..', '..12...21..', '.111111111.', '.122222221.', '.122111221.', '.122212221.', '.122222221.', '.111111111.'] },
} as const;
export type EmblemName = keyof typeof EMBLEMS;

/** The emblem with every pixel `scale` px wide, in its colors or in grey. Only decoration: hidden from screen readers. */
export function emblem(name: EmblemName, scale: number, inGrey = false): HTMLCanvasElement {
  const { rows } = EMBLEMS[name];
  const canvas = el('canvas', {
    class: 'emblem',
    attrs: { width: WIDTH, height: rows.length, 'aria-hidden': 'true', 'data-emblem': name, style: `width:${WIDTH * scale}px;height:${rows.length * scale}px` },
  });
  const g = canvas.getContext('2d');
  if (g) drawEmblem(g, name, 0, 0, inGrey);
  return canvas;
}

/** Draws the emblem on a canvas, its upper left pixel at (left, top). */
export function drawEmblem(g: CanvasRenderingContext2D, name: EmblemName, left: number, top: number, inGrey = false): void {
  const { colors, rows } = EMBLEMS[name];
  rows.forEach((row, y) => [...row].forEach((pixel, x) => {
    const color = (inGrey ? GREY : colors)[Number(pixel) - 1];
    if (color === undefined) return;
    g.fillStyle = color;
    g.fillRect(left + x, top + y, 1, 1);
  }));
}

export const emblemHeight = (name: EmblemName): number => EMBLEMS[name].rows.length;
