// @vitest-environment happy-dom
// Dragging with the mouse: a card of the hand onto the table or to another place in the hand, a being into the
// fight, a landscape into the ritual zone. Which card goes where, what is marked on the way, and the card that goes
// along, held where the pointer took it; the moves themselves are the reducer's. Ann's screen of a match against
// Bo, on every board.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, CombatStep, GamePhase, GameState } from '../../src/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { GameScreen } from '../../src/screens/GameScreen';
import { seen } from '../ui/seen';
import { drag, mouse, moveOver, press, release } from '../ui/drag';
import { DESKTOP, FakeOnlineController, PHONE, SEED, T, TABLET, mount, windowSize, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';
const HAND = ['merfolk', 'landscape', 'insect', 'ignite'];
const IN_PLAY = ['pondus', 'landscape', 'landscape', 'landscape'];
const held = (defId: string): string => `c${9100 + HAND.indexOf(defId)}`;
const played = (defId: string): string => `c${9200 + IN_PLAY.indexOf(defId)}`;

/** Ann's turn, with those cards in her hand and in play. */
function annsTurn(phase: GamePhase = 'play1', combatStep: CombatStep = 'none'): GameState {
  let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  const cards = (defIds: string[], first: number) => defIds.map((defId, i): CardInstance => ({ id: `c${first + i}`, defId, exhausted: false, counters: 0 }));
  s = withPlayer(s, ANN, p => ({ ...p, hand: cards(HAND, 9100), battlefield: cards(IN_PLAY, 9200) }));
  return { ...s, currentTurn: ANN, priorityPlayer: ANN, phase, combatStep, stack: [], p1TurnCount: 1, p2TurnCount: 1 };
}

let screen: GameScreen | null = null;
function open(state: GameState) {
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  const el = mount(screen.getElement());
  const q = (sel: string): HTMLElement => {
    const found = el.querySelector<HTMLElement>(sel);
    if (!found) throw new Error(`${sel} isn't there`);
    return found;
  };
  return {
    ctl, el, q,
    card: (id: string) => q(`.card[data-id="${id}"]`),
    hand: () => [...el.querySelectorAll<HTMLElement>('#hand-cards .card')].map(c => c.dataset.def),
  };
}

/** What a drag has marked on the board: the card under way, and what it is over. */
const marked = (el: Element): string[] => [...el.querySelectorAll<HTMLElement>('.dragging, .drag-over, .drag-over-card')]
  .map(m => `${m.id || m.dataset.def}: ${[...m.classList].filter(c => c.startsWith('drag')).join(' ')}`);
/** Escape, pressed anywhere. */
const escape = (): boolean => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

beforeEach(() => { vi.useFakeTimers({ now: T }); });
afterEach(() => {
  screen?.destroy();
  screen = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe.each([['the wide board', DESKTOP], ['the small board', TABLET], ['a phone\'s board', PHONE]] as const)('dragging on %s', (_board, size) => {
  beforeEach(() => windowSize(size));

  it('a being or a landscape of the hand is played on its own row, and only there', () => {
    const { ctl, q, card } = open(annsTurn());
    drag(card(held('merfolk')), q('#my-landscapes'));
    drag(card(held('landscape')), q('#my-being-zone'));
    expect(ctl.acts).toEqual([]);
    drag(card(held('merfolk')), q('#my-being-zone'));
    drag(card(held('landscape')), q('#my-landscapes'));
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: held('merfolk') }, { t: 'playCard', cardId: held('landscape') }]);
  });

  it('a spell may be let go on any row, and then asks for its target', () => {
    const { ctl, el, q, card } = open(annsTurn());
    drag(card(held('ignite')), q('#my-landscapes'));
    expect([ctl.acts, seen(el.querySelector('#target-overlay .dialog-title'))]).toEqual([[], '[bolt] Choose a Target']);
  });

  it('a card of the hand let go over another one takes its place', () => {
    const { ctl, card, hand } = open(annsTurn());
    drag(card(held('merfolk')), card(held('insect')));
    expect(hand()).toEqual(['landscape', 'insect', 'merfolk', 'ignite']);
    drag(card(held('ignite')), card(held('landscape')));
    expect(hand()).toEqual(['ignite', 'landscape', 'insect', 'merfolk']);
    drag(card(held('insect')), card(held('insect')));
    expect([hand(), ctl.acts]).toEqual([['ignite', 'landscape', 'insect', 'merfolk'], []]);
  });

  it('a being in play goes into the fight, and a landscape into the ritual zone', () => {
    const fight = open(annsTurn('combat', 'attackers'));
    drag(fight.card(played('pondus')), fight.q('[data-drop="attack"]')); // a phone's board has the other side for it
    expect(fight.ctl.acts).toEqual([{ t: 'declareAttackers', cardIds: [played('pondus')], on: true }]);
    screen!.destroy();

    const quiet = open(annsTurn());
    drag(quiet.card(played('landscape')), quiet.q('#ritual-zone'));
    expect(quiet.ctl.acts).toEqual([{ t: 'ritualAdd', cardId: played('landscape') }]);
  });

  it('a card let go outside is forgotten: what comes over the board next is not taken for it', () => {
    const { ctl, q, card } = open(annsTurn());
    for (const id of [held('merfolk'), played('pondus'), played('landscape')]) {
      press(card(id));
      moveOver(q('#game-log'));
      release(q('#game-log'));
      moveOver(q('#ritual-zone'));
      q('#ritual-zone').dispatchEvent(mouse('pointerup', 40, 40));
      q('#my-being-zone').dispatchEvent(mouse('pointerup', 40, 40));
    }
    expect(ctl.acts).toEqual([]);
  });

  it('what is under way is marked, and where it may be let go', () => {
    const { el, q, card } = open(annsTurn());
    const from = card(held('merfolk'));
    press(from);
    expect(marked(el)).toEqual([]); // pressed, not moved yet
    moveOver(card(played('pondus'))); // the row under it
    expect(marked(el)).toEqual(['my-being-zone: drag-over', 'merfolk: dragging']);
    moveOver(q('#game-log'));
    expect(marked(el)).toEqual(['merfolk: dragging']);
    moveOver(card(held('insect')));
    expect(marked(el)).toEqual(['merfolk: dragging', 'insect: drag-over-card']);
    moveOver(from);
    expect(marked(el)).toEqual(['merfolk: dragging']);
    release(from);
    expect([marked(el), el.querySelectorAll('.held-card').length]).toEqual([[], 0]);
  });

  it('a board drawn anew meanwhile doesn\'t lose the card', async () => {
    const { ctl, el, q, card } = open(annsTurn());
    press(card(held('merfolk')));
    moveOver(q('#my-being-zone'));
    ctl.snapshot({ ...ctl.state, log: [...ctl.state.log] });
    await vi.advanceTimersByTimeAsync(0);
    // The card that goes along is still there, and the card's place, drawn anew, still dimmed.
    expect([el.querySelectorAll('.held-card').length, card(held('merfolk')).classList.contains('dragging')]).toEqual([1, true]);
    release(q('#my-being-zone'));
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: held('merfolk') }]);
  });

  it('pressed and let go without moving, a card is clicked, as before', () => {
    const { ctl, el, card } = open(annsTurn());
    press(card(held('merfolk')));
    release(card(held('merfolk')));
    expect([ctl.acts, el.querySelectorAll('.held-card').length]).toEqual([[{ t: 'playCard', cardId: held('merfolk') }], 0]);
  });

  it('on Escape the card goes back, and its release is no click on it', () => {
    const { ctl, el, q, card } = open(annsTurn());
    press(card(held('merfolk')));
    moveOver(q('#my-being-zone'));
    escape();
    expect([marked(el), el.querySelectorAll('.held-card').length]).toEqual([[], 0]);
    moveOver(q('#my-being-zone')); // it doesn't come along again in this press
    release(card(held('merfolk')));
    expect([ctl.acts, marked(el)]).toEqual([[], []]);
  });

  it('a finger doesn\'t drag: it has the card\'s sheet', () => {
    const { el, q, card } = open(annsTurn());
    card(held('merfolk')).dispatchEvent(mouse('pointerdown', 0, 0, 'touch'));
    q('#my-being-zone').dispatchEvent(mouse('pointermove', 40, 40, 'touch'));
    expect([marked(el), el.querySelectorAll('.held-card').length]).toEqual([[], 0]);
    q('#my-being-zone').dispatchEvent(mouse('pointerup', 40, 40, 'touch'));
  });
});

describe('the card under way', () => {
  beforeEach(() => windowSize(DESKTOP));

  it('is a copy of it, in front, held where the pointer took it, and the card keeps its place', () => {
    const { el, q, card } = open(annsTurn());
    const from = card(held('merfolk'));
    // The card's box on the screen: 125 x 175 px, 100 px from the left and 200 px from the top.
    from.getBoundingClientRect = () => ({ left: 100, top: 200, width: 125, height: 175, right: 225, bottom: 375, x: 100, y: 200, toJSON: () => ({}) });
    Object.defineProperty(from, 'offsetWidth', { value: 125 });
    Object.defineProperty(from, 'offsetHeight', { value: 175 });
    from.dispatchEvent(mouse('pointerdown', 147.5, 249)); // 47.5 px in and 49 px down
    q('#my-being-zone').dispatchEvent(mouse('pointermove', 149, 250));
    expect(el.querySelector('.held-card')).toBe(null); // 1.8 px: not yet
    q('#my-being-zone').dispatchEvent(mouse('pointermove', 300, 100));
    const copy = el.querySelector<HTMLElement>('.held-card')!;
    const { left, top, width, height, transformOrigin } = copy.style;
    expect({ left, top, width, height, transformOrigin }).toEqual({ left: '252.5px', top: '51px', width: '125px', height: '175px', transformOrigin: '47.5px 49px' });
    expect([copy.dataset.id, copy.getAttribute('aria-hidden'), copy.dataset.def, copy.parentElement === el]).toEqual([undefined, 'true', 'merfolk', true]);
    expect([el.querySelectorAll('[data-id="' + held('merfolk') + '"]').length, from.classList.contains('dragging')]).toEqual([1, true]);
    q('#my-being-zone').dispatchEvent(mouse('pointermove', 320, 140));
    expect([copy.style.left, copy.style.top]).toEqual(['272.5px', '91px']);
    release(q('#my-being-zone'));
  });
});
