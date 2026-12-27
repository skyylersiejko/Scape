// @vitest-environment happy-dom
// The lines of the blocks, over the board (screens/board/blockLines.ts): from a being the player has picked to the
// pointer, from a blocker to the attacker it blocks, and how often they are drawn. Nothing here has a layout, so
// every card gets a place of its own by its id.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { Uid } from '../../src/game/actions/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { GameScreen } from '../../src/screens/GameScreen';
import { FakeOnlineController, SEED, T, mount, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';
const beings = (from: number, ...defs: string[]): CardInstance[] => defs.map((defId, i) => ({ id: `c${from + i}`, defId, exhausted: false, counters: 0 }));

/** Ann's beings are c100, c101 …, Bo's c200, c201 …; a card's middle is at [its number, 10 times its last digit + 5]. */
const middle = (id: string): [number, number] => [Number(id.slice(1)), Number(id.slice(-1)) * 10 + 5];

/** A match in combat, with `turn` attacking with everything they have. */
function combat(turn: Uid, step: GameState['combatStep'], blocks: Record<string, string> = {}): GameState {
  let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  const mine = beings(100, 'merfolk', 'insect');
  const theirs = beings(200, 'pondus', 'insect');
  const side = (uid: Uid, row: CardInstance[]) => {
    s = withPlayer(s, uid, (p) => ({ ...p, battlefield: row, attackers: turn === uid ? row.map((c) => c.id) : [], blockers: turn === uid ? {} : blocks }));
  };
  side(ANN, mine);
  side(BO, theirs);
  return { ...s, currentTurn: turn, priorityPlayer: turn === ANN ? BO : ANN, phase: 'combat', combatStep: step, stack: [] };
}

let screen: GameScreen | null = null;
let measured = 0;

function open(state: GameState): { ctl: FakeOnlineController; el: HTMLElement } {
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  return { ctl, el: mount(screen.getElement()) };
}

const pointer = (x: number, y: number) => document.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y }));
/** Until the browser has drawn its next picture. */
const frame = () => vi.advanceTimersByTimeAsync(40);

/** What is drawn: "line 100,5 > 200,5 solid #00ffff", "ring 200,5 #00ffff", "dot 7,8 #00ffff". */
function drawn(el: HTMLElement): string[] {
  const svg = el.querySelectorAll('#block-svg');
  expect(svg.length).toBeLessThan(2);
  return [...(svg[0]?.children ?? [])].map((shape) => {
    const a = (name: string) => shape.getAttribute(name);
    return shape.localName === 'line'
      ? `line ${a('x1')},${a('y1')} > ${a('x2')},${a('y2')} ${a('stroke-dasharray') ? 'dashed' : 'solid'} ${a('stroke')}`
      : a('fill') === 'none' ? `ring ${a('cx')},${a('cy')} ${a('stroke')}` : `dot ${a('cx')},${a('cy')} ${a('fill')}`;
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  localStorage.clear();
  measured = 0;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const id = (this as HTMLElement).dataset?.id;
    if (id) measured += 1;
    const [x, y] = id ? middle(id) : [0, 0];
    return new DOMRect(x - 3, y - 4, 6, 8);
  });
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the lines of the blocks', () => {
  it('a being picked to block has a dashed line to the pointer, and it follows', async () => {
    const { el } = open(combat(BO, 'blocks'));
    pointer(7, 8);
    await frame();
    expect(drawn(el)).toEqual([]);

    el.querySelector<HTMLElement>('#my-being-zone .card[data-id="c101"]')!.click();
    expect(drawn(el)).toEqual(['line 101,15 > 7,8 dashed #00ffff', 'dot 7,8 #00ffff']);
    pointer(50, 60);
    await frame();
    expect(drawn(el)).toEqual(['line 101,15 > 50,60 dashed #00ffff', 'dot 50,60 #00ffff']);

    el.querySelector<HTMLElement>('#my-being-zone .card[data-id="c101"]')!.click(); // not that one after all
    expect(drawn(el)).toEqual([]);
  });

  it("the player's blocks are solid lines with a ring around the attacker, from the block until the damage", async () => {
    const { ctl, el } = open(combat(BO, 'blocks', { c100: 'c200' }));
    expect(drawn(el)).toEqual(['line 100,5 > 200,5 solid #00ffff', 'ring 200,5 #00ffff']);

    el.querySelector<HTMLElement>('#my-being-zone .card[data-id="c101"]')!.click();
    el.querySelector<HTMLElement>('#opp-being-zone .card[data-id="c201"]')!.click();
    await frame();
    expect(drawn(el)).toEqual([
      'line 100,5 > 200,5 solid #00ffff', 'ring 200,5 #00ffff', 'line 101,15 > 201,15 solid #00ffff', 'ring 201,15 #00ffff',
    ]);

    // They stay until the damage, also once the player is done blocking.
    await ctl.act({ t: 'finishBlocks' });
    expect(ctl.state.combatStep).toBe('pre-damage');
    expect(drawn(el)).toHaveLength(4);
    ctl.snapshot({ ...combat(BO, 'none'), phase: 'play2' });
    expect(drawn(el)).toEqual([]);
  });

  it('a block has no line any more when its attacker has left play', () => {
    const { ctl, el } = open(combat(BO, 'pre-damage', { c100: 'c200' }));
    expect(drawn(el)).toHaveLength(2);
    ctl.snapshot(withPlayer(ctl.state, BO, (p) => ({ ...p, battlefield: p.battlefield.filter((c) => c.id !== 'c200'), yard: p.battlefield.filter((c) => c.id === 'c200') })));
    expect(drawn(el)).toEqual([]);
  });

  it('a blocker that goes to another attacker takes its line along, though no card looks different', () => {
    const { ctl, el } = open(combat(BO, 'blocks', { c100: 'c200' }));
    const board = el.querySelector('.game-area');
    ctl.snapshot(combat(BO, 'blocks', { c100: 'c201' }));
    expect(drawn(el)).toEqual(['line 100,5 > 201,15 solid #00ffff', 'ring 201,15 #00ffff']);
    expect(el.querySelector('.game-area')).toBe(board);
  });

  it("the other player's blocks are orange, from their blocks on", () => {
    const { ctl, el } = open(combat(ANN, 'blocks', { c200: 'c100' }));
    const theirs = ['line 200,5 > 100,5 solid #ff8c00', 'ring 100,5 #ff8c00'];
    expect(drawn(el)).toEqual(theirs);
    ctl.snapshot(combat(ANN, 'pre-damage', { c200: 'c100' }));
    expect(drawn(el)).toEqual(theirs);
    ctl.snapshot({ ...combat(ANN, 'none', { c200: 'c100' }), phase: 'play2' });
    expect(drawn(el)).toEqual([]);
  });

  it('a pointer that moves draws them once a frame, and looks for no card while there are none', async () => {
    const { el } = open(combat(BO, 'blocks', { c100: 'c200' }));
    measured = 0;
    for (let x = 1; x <= 50; x += 1) pointer(x, 9);
    expect(measured).toBe(0);
    await frame();
    expect(measured).toBe(2); // the blocker and its attacker

    el.querySelector<HTMLElement>('#my-being-zone .card[data-id="c101"]')!.click();
    for (let x = 1; x <= 50; x += 1) pointer(x, 9);
    await frame();
    expect(drawn(el).slice(0, 2)).toEqual(['line 101,15 > 50,9 dashed #00ffff', 'dot 50,9 #00ffff']);

    screen!.destroy();
    measured = 0;
    pointer(3, 3);
    await frame();
    expect(measured).toBe(0);
  });

  it('outside of a fight nothing is looked for', async () => {
    open({ ...combat(BO, 'none'), phase: 'play1' });
    measured = 0;
    pointer(3, 3);
    await frame();
    expect(measured).toBe(0);
  });
});
