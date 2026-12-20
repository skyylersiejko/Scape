// The lines of the blocks, over the board: from a blocker to the attacker it blocks, the viewer's in
// cyan and the other player's in orange, and from the being the viewer has picked to the pointer.
import type { CardId, Uid } from '../../game/actions/types';
import { getOpponentState, getPlayerState } from '../../game/engine';
import type { GameState } from '../../types';

const MINE = '#00ffff';
const THEIRS = '#ff8c00';

interface Point { readonly x: number; readonly y: number }

/** From the middle of one card to the middle of another, or to the pointer. */
interface Line { readonly from: CardId; readonly to: CardId | 'pointer'; readonly color: string }

/** The lines that `gs` has for the viewer `uid`, whose being `picked` waits for its attacker. */
function linesOf(gs: GameState, uid: Uid, picked: CardId | null): Line[] {
  if (gs.phase !== 'combat') return [];
  const mine = getPlayerState(gs, uid);
  const lines = (blockers: Readonly<Record<CardId, CardId>>, color: string): Line[] =>
    Object.entries(blockers).map(([from, to]) => ({ from, to, color }));
  // The viewer's own only while they can still be changed.
  const blocking = gs.combatStep === 'blocks' && gs.currentTurn !== uid;
  return [
    ...(blocking && picked !== null && mine.battlefield.some((c) => c.id === picked) ? [{ from: picked, to: 'pointer', color: MINE } as const] : []),
    ...(blocking ? lines(mine.blockers, MINE) : []),
    ...lines(getOpponentState(gs, uid).blockers, THEIRS),
  ];
}

function shape(name: 'svg' | 'line' | 'circle', attributes: Record<string, string | number>): SVGElement {
  const el = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, String(value));
  return el;
}

/** The lines over the cards in `root`. They follow the pointer until `dispose`. */
export class BlockLines {
  private lines: readonly Line[] = [];
  private pointer: Point | null = null;
  /** The frame that draws them again, when one is asked for. */
  private frame: number | null = null;

  constructor(private readonly root: HTMLElement) {
    document.addEventListener('mousemove', this.follow);
  }

  /** Draws the lines of `gs` over the board as it stands now. */
  show(gs: GameState, uid: Uid, picked: CardId | null): void {
    this.lines = linesOf(gs, uid, picked);
    this.draw();
  }

  dispose(): void {
    document.removeEventListener('mousemove', this.follow);
    if (this.frame !== null) cancelAnimationFrame(this.frame);
  }

  /** The pointer moves more often than the screen is drawn, and a line needs the places of its cards. */
  private readonly follow = (e: MouseEvent): void => {
    this.pointer = { x: e.clientX, y: e.clientY };
    if (this.lines.length === 0 || this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.draw();
    });
  };

  private draw(): void {
    this.root.querySelector('#block-svg')?.remove();
    const shapes = this.lines.flatMap((line) => this.shapesOf(line));
    if (shapes.length === 0) return;
    const svg = shape('svg', { id: 'block-svg' });
    svg.append(...shapes);
    this.root.append(svg);
  }

  private shapesOf({ from, to, color }: Line): SVGElement[] {
    const a = this.middleOf(from);
    const b = to === 'pointer' ? this.pointer : this.middleOf(to);
    if (!a || !b) return [];
    const line = { x1: a.x, y1: a.y, x2: b.x, y2: b.y, stroke: color, 'stroke-width': 3, 'stroke-linecap': 'round' };
    return to === 'pointer'
      ? [shape('line', { ...line, 'stroke-dasharray': '6,4' }), shape('circle', { cx: b.x, cy: b.y, r: 6, fill: color, opacity: 0.7 })]
      : [shape('line', line), shape('circle', { cx: b.x, cy: b.y, r: 8, fill: 'none', stroke: color, 'stroke-width': 2 })];
  }

  private middleOf(cardId: CardId): Point | null {
    const r = this.root.querySelector(`[data-id="${cardId}"]`)?.getBoundingClientRect();
    return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  }
}
