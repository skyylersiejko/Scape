// @vitest-environment happy-dom
// The blockers of a fight on the wide board (screens/board/blockers.ts): each stands in front of the attacker it
// blocks until the damage, its place in its row kept, the player's under it, the other player's over it; clear of
// whose turn it is and of the buttons, and apart from each other. Nothing here has a layout: each card, place and
// button gets a box of its own.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { Uid } from '../../src/game/actions/types';
import { createInitialGameState, getPlayerState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { GameScreen } from '../../src/screens/GameScreen';
import { spread } from '../../src/screens/board/blockers';
import { DESKTOP, FakeOnlineController, PHONE, SEED, T, TABLET, mount, windowSize, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';
const beings = (from: number, ...defs: string[]): CardInstance[] => defs.map((defId, i) => ({ id: `c${from + i}`, defId, exhausted: false, counters: 0 }));

/** A fight in which `turn` attacks with everything. Ann has c100 merfolk, c101 insect, c102 pondus; Bo c200 pondus, c201 insect, c202 merfolk. */
function combat(turn: Uid, step: GameState['combatStep'], blocks: Record<string, string> = {}): GameState {
  let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  for (const [uid, row] of [[ANN, beings(100, 'merfolk', 'insect', 'pondus')], [BO, beings(200, 'pondus', 'insect', 'merfolk')]] as const) {
    s = withPlayer(s, uid, (p) => ({ ...p, battlefield: row, attackers: turn === uid ? row.map((c) => c.id) : [], blockers: turn === uid ? {} : blocks }));
  }
  return { ...s, currentTurn: turn, priorityPlayer: turn === ANN ? BO : ANN, phase: 'combat', combatStep: step, stack: [] };
}

let screen: GameScreen | null = null;
function open(state: GameState): { ctl: FakeOnlineController; el: HTMLElement } {
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  return { ctl, el: mount(screen.getElement()) };
}

/** What a row shows: a card by its id, "[id]" for one that has left its place, "(place)" where an attacker of the player's stood. */
const row = (el: HTMLElement, sel: string): string[] => [...el.querySelector(sel)!.children].map((c) => {
  const inside = c.querySelector<HTMLElement>(':scope > .card');
  return inside ? `[${inside.dataset.id}]` : (c as HTMLElement).dataset.id ?? '(place)';
});
/** Where the card `id` stands once it is moved: its left and top edge. Its place is at its own box. */
const at = (el: HTMLElement, id: string): [number, number] => {
  const [x, y] = el.querySelector<HTMLElement>(`.being-slot > [data-id="${id}"]`)!.style.translate.split(' ').map(parseFloat);
  return [placeX(id) + x, placeY(id) + y];
};

// Each card is 100 wide and 140 high, 200 px from the next; Bo's row at 100, Ann's at 400.
const placeX = (id: string): number => 300 + (Number(id.slice(1)) % 100) * 200;
const placeY = (id: string): number => (id.startsWith('c1') ? annsRowAt : 100);
let annsRowAt = 400;
let rowsEnd = 2200;
let buttonsAt = 5000;

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  localStorage.clear();
  windowSize(DESKTOP);
  annsRowAt = 400;
  rowsEnd = 2200;
  buttonsAt = 5000;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const id = (this as HTMLElement).dataset?.id ?? this.querySelector<HTMLElement>(':scope > .card')?.dataset.id;
    if (this.matches('.fan')) return new DOMRect(200, 0, rowsEnd - 200, 140);
    if (this.matches('.center-turn-label')) return new DOMRect(100, 300, 150, 30);
    if (this.matches('.action-bar')) return new DOMRect(buttonsAt, 300, 200, 40);
    return id ? new DOMRect(placeX(id), placeY(id), 100, 140) : new DOMRect(0, 0, 0, 0);
  });
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('a blocker on the wide board', () => {
  it('leaves its place for the attacker the player gives it, and stands right under that one', async () => {
    const { el } = open(combat(BO, 'blocks'));
    expect(row(el, '#my-being-zone')).toEqual(['c100', 'c101', 'c102']);
    el.querySelector<HTMLElement>('#my-being-zone [data-id="c100"]')!.click();
    expect(row(el, '#my-being-zone')).toEqual(['c100', 'c101', 'c102']); // only picked
    el.querySelector<HTMLElement>('#opp-being-zone [data-id="c202"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(row(el, '#my-being-zone')).toEqual(['[c100]', 'c101', 'c102']);
    // Bo's Merfolk is at 700, its foot at 240; the blocker lies over a tenth of it.
    expect(at(el, 'c100')).toEqual([700, 226]);
    expect(el.querySelectorAll('[data-id="c100"]')).toHaveLength(1);
  });

  it('can be picked where it stands, and goes to another attacker', async () => {
    const { ctl, el } = open(combat(BO, 'blocks', { c100: 'c202' }));
    el.querySelector<HTMLElement>('[data-id="c100"]')!.click();
    expect(el.querySelector('[data-id="c100"]')!.classList.contains('selected')).toBe(true);
    el.querySelector<HTMLElement>('#opp-being-zone [data-id="c200"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(getPlayerState(ctl.state, ANN).blockers).toEqual({ c100: 'c200' });
    expect(at(el, 'c100')).toEqual([300, 226]);
  });

  it('stands there until the damage, also after Done Blocking, and is back in its row then', async () => {
    const { ctl, el } = open(combat(BO, 'blocks', { c100: 'c202' }));
    await ctl.act({ t: 'finishBlocks' });
    expect(ctl.state.combatStep).toBe('pre-damage');
    expect(row(el, '#my-being-zone')).toEqual(['[c100]', 'c101', 'c102']);
    ctl.snapshot({ ...combat(BO, 'none'), phase: 'play2' });
    expect(row(el, '#my-being-zone')).toEqual(['c100', 'c101', 'c102']);
  });

  it('goes back when its attacker leaves play before the damage', () => {
    const { ctl, el } = open(combat(BO, 'pre-damage', { c100: 'c202' }));
    expect(row(el, '#my-being-zone')[0]).toBe('[c100]');
    ctl.snapshot(withPlayer(ctl.state, BO, (p) => ({ ...p, battlefield: p.battlefield.filter((c) => c.id !== 'c202') })));
    expect(row(el, '#my-being-zone')[0]).toBe('c100');
  });

  it('stays in its row while the attacker it blocks lies in the player\'s ritual zone, which is no row, and the board is drawn on', () => {
    const into = (s: GameState, uid: Uid, id: string) =>
      withPlayer(s, uid, (p) => ({ ...p, battlefield: p.battlefield.filter((c) => c.id !== id), ritualZone: p.battlefield.filter((c) => c.id === id) }));
    // Ann's Insect, which Bo's Pondus blocks. His Insect stands in front of her Merfolk as ever.
    const mine = open(into(combat(ANN, 'pre-damage', { c200: 'c101', c201: 'c100' }), ANN, 'c101')).el;
    expect(row(mine, '#opp-being-zone')).toEqual(['[c200]', '[c201]', 'c202']);
    expect([mine.querySelector<HTMLElement>('.being-slot > [data-id="c200"]')!.style.translate, at(mine, 'c201')[0]]).toEqual(['', 300]);
    screen!.destroy();
    // What lies in the other player's ritual zone is drawn in their row.
    expect(at(open(into(combat(BO, 'pre-damage', { c100: 'c202' }), BO, 'c202')).el, 'c100')).toEqual([700, 226]);
  });

  it("the other player's stands right over the player's attacker in the attack zone", () => {
    const { el } = open(combat(ANN, 'pre-damage', { c200: 'c101' }));
    expect(row(el, '#opp-being-zone')).toEqual(['[c200]', 'c201', 'c202']);
    expect(row(el, '#attack-zone')).toEqual(['c100', 'c101', 'c102']);
    // Ann's Insect is at 500, its head at 400.
    expect(at(el, 'c200')).toEqual([500, 274]);
  });

  it('two in front of one attacker stand beside each other, around its middle', () => {
    const { el } = open(combat(BO, 'blocks', { c100: 'c201', c102: 'c201' }));
    expect([at(el, 'c100')[0], at(el, 'c102')[0]]).toEqual([461, 539]);
  });

  it('never stands over the buttons, nor over whose turn it is', () => {
    buttonsAt = 720;
    // Ten cards in Ann's yard, before the damage: Last Breath in the line between the two sides. Pass Priority stands at the foot, apart.
    const yard = beings(900, ...Array<string>(10).fill('landscape'));
    const { el } = open(withPlayer(combat(BO, 'pre-damage', { c100: 'c202', c102: 'c201' }), ANN, (p) => ({ ...p, yard })));
    expect([...el.querySelectorAll('.action-bar button')].map((b) => b.id)).toEqual(['btn-last-breath']);
    expect(at(el, 'c100')[0]).toBe(610); // 10 px left of the buttons
    expect(at(el, 'c102')[0]).toBe(500);
  });

  it("stands no further out than the other player's row goes", () => {
    rowsEnd = 750;
    const { el } = open(combat(BO, 'blocks', { c100: 'c202' }));
    expect(at(el, 'c100')[0]).toBe(650);
  });

  it('covers less than a quarter of its attacker, also where the rows are close', () => {
    // Bo's attackers have their foot at 240: 34 px of 140 is the most.
    annsRowAt = 270;
    expect(at(open(combat(BO, 'blocks', { c100: 'c202' })).el, 'c100')).toEqual([700, 206]);
    screen!.destroy();
    // Ann's have their head at 150; Bo's blocker ends 34 px under it.
    annsRowAt = 150;
    expect(at(open(combat(ANN, 'pre-damage', { c200: 'c101' })).el, 'c200')).toEqual([500, 44]);
  });

  it.each([['on a phone', PHONE], ['on the small board', TABLET]])('%s it stays in its row', (_board, size) => {
    windowSize(size);
    const { el } = open(combat(BO, 'blocks', { c100: 'c202' }));
    expect(row(el, '#my-being-zone')).toEqual(['c100', 'c101', 'c102']);
    expect(el.querySelector('[data-id="c100"]')!.classList.contains('blocker')).toBe(true);
  });
});

describe('spread', () => {
  it('leaves alone what is far enough apart', () => expect(spread([10, 100, 300], 0, 500, 50)).toEqual([10, 100, 300]));
  it('moves those that are too close apart, around their middle', () => expect(spread([100, 100, 400], 0, 500, 50)).toEqual([75, 125, 400]));
  it('keeps them between the ends', () => {
    expect(spread([0, 0], 20, 500, 50)).toEqual([20, 70]);
    expect(spread([480, 490], 0, 500, 50)).toEqual([450, 500]);
  });
  it('without room for that it gives each the same part of what there is', () => expect(spread([5, 5, 5], 0, 40, 50)).toEqual([0, 20, 40]));
  it('one alone, and none', () => {
    expect(spread([900], 0, 500, 50)).toEqual([500]);
    expect(spread([], 0, 500, 50)).toEqual([]);
  });
});
