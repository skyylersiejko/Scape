// @vitest-environment happy-dom
// Dragging with the mouse: a card of the hand onto the table or to another place in the hand, a being into the
// fight, a landscape into the ritual zone. Which card goes where, and what is marked on the way; the moves
// themselves are the reducer's. Ann's screen of a match against Bo, on both boards.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, CombatStep, GamePhase, GameState } from '../../src/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { GameScreen } from '../../src/screens/GameScreen';
import { seen } from '../ui/seen';
import { DESKTOP, FakeOnlineController, PHONE, SEED, T, mount, windowSize, withPlayer } from '../match/local/fakes';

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

/** One event of a drag, as it reaches the board. True when the board took it (the browser lets go only there). */
const fire = (at: Element, kind: 'dragstart' | 'dragover' | 'dragleave' | 'drop' | 'dragend'): boolean =>
  !at.dispatchEvent(new Event(kind, { bubbles: true, cancelable: true }));
/** The card from where it lies to `onto`. */
function drag(card: Element, onto: Element): void {
  fire(card, 'dragstart');
  fire(onto, 'dragover');
  fire(onto, 'drop');
  fire(card, 'dragend');
}

beforeEach(() => { vi.useFakeTimers({ now: T }); });
afterEach(() => {
  screen?.destroy();
  screen = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe.each([['the wide board', DESKTOP], ['the phones\' board', PHONE]] as const)('dragging on %s', (_board, size) => {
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
    drag(fight.card(played('pondus')), fight.q('#attack-zone'));
    expect(fight.ctl.acts).toEqual([{ t: 'declareAttackers', cardIds: [played('pondus')], on: true }]);
    screen!.destroy();

    const quiet = open(annsTurn());
    drag(quiet.card(played('landscape')), quiet.q('#ritual-zone'));
    expect(quiet.ctl.acts).toEqual([{ t: 'ritualAdd', cardId: played('landscape') }]);
  });

  it('a card let go outside is forgotten: what comes over the board next is not taken for it', () => {
    const { ctl, q, card } = open(annsTurn());
    for (const id of [held('merfolk'), played('pondus'), played('landscape')]) {
      const from = card(id);
      fire(from, 'dragstart');
      fire(from, 'dragend');
      fire(q('#ritual-zone'), 'drop');
      fire(q('#my-being-zone'), 'drop');
    }
    expect(ctl.acts).toEqual([]);
  });

  it('what is under way is marked, and where it may be let go', () => {
    const { el, q, card } = open(annsTurn());
    const marked = () => [...el.querySelectorAll<HTMLElement>('.dragging, .drag-over, .drag-over-card')]
      .map(m => `${m.id || m.dataset.def}: ${[...m.classList].filter(c => c.startsWith('drag')).join(' ')}`);
    const from = card(held('merfolk'));
    fire(from, 'dragstart');
    expect(marked()).toEqual(['merfolk: dragging']);
    expect(fire(card(played('pondus')), 'dragover')).toBe(true); // the row under it
    expect(marked()).toEqual(['my-being-zone: drag-over', 'merfolk: dragging']);
    fire(card(played('pondus')), 'dragleave');
    expect(fire(q('#game-log'), 'dragover')).toBe(false);
    expect(fire(card(held('insect')), 'dragover')).toBe(true);
    expect(fire(from, 'dragover')).toBe(true);
    expect(marked()).toEqual(['merfolk: dragging', 'insect: drag-over-card']);
    fire(from, 'dragend');
    expect(marked()).toEqual([]);
  });

  it('a board drawn anew meanwhile doesn\'t lose the card', () => {
    const { ctl, q, card } = open(annsTurn());
    fire(card(held('merfolk')), 'dragstart');
    ctl.snapshot({ ...ctl.state, log: [...ctl.state.log] });
    fire(q('#my-being-zone'), 'drop');
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: held('merfolk') }]);
  });
});
