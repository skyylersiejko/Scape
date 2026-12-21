// @vitest-environment happy-dom
// The wide board laid out as in Magic (board/wideBoard.ts), Ann's screen of a match against Bo: each side's
// landscapes on its outside and its beings towards the middle, the Ancient with the yard under it at the left
// end and the player's ritual zone at the right end; the player's WP at the foot over the hand; Pass Priority
// at the foot of the stack's column; the cards that a ritual can be formed with glowing gold, and with them
// the ritual zone and the Rituals button; the cards of the hand that can be played marked; a card's box on a
// right-click instead of the browser's menu; and the log one line, opened by its button.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { GameScreen } from '../../src/screens/GameScreen';
import { seen } from '../ui/seen';
import { DESKTOP, FakeOnlineController, PHONE, SEED, T, mount, windowSize, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';
const card = (id: number, defId: string): CardInstance => ({ id: `c${id}`, defId, exhausted: false, counters: 0 });

/** Ann's play 1 with priority: two landscapes and a Merfolk in play, an Ignite and a landscape in hand; Bo has a landscape and an Insect in play and an Ignite in hand. */
function annsTurn(): GameState {
  let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  s = withPlayer(s, ANN, (p) => ({ ...p, hand: [card(9101, 'ignite'), card(9102, 'landscape')], battlefield: [card(9150, 'landscape'), card(9151, 'landscape'), card(9152, 'merfolk')] }));
  s = withPlayer(s, BO, (p) => ({ ...p, hand: [card(9201, 'ignite')], battlefield: [card(9250, 'landscape'), card(9251, 'insect')] }));
  return { ...s, currentTurn: ANN, phase: 'play1', combatStep: 'none', priorityPlayer: ANN, stack: [], p1TurnCount: 1, p2TurnCount: 1 };
}

let screen: GameScreen | null = null;
function open(state: GameState): { el: HTMLElement; ann(action: GameAction): void; bo(action: GameAction): void } {
  screen?.destroy();
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  const by = (uid: string) => (action: GameAction) => {
    const r = ctl.arrive(uid, action);
    if (!r.ok) throw new Error(`${uid}'s ${action.t}: ${r.reason}`);
  };
  return { el: mount(screen.getElement()), ann: by(ANN), bo: by(BO) };
}

const ids = (el: HTMLElement, sel: string) => [...el.querySelectorAll<HTMLElement>(sel)].map((c) => c.dataset.id);
const kinds = (el: HTMLElement, sel: string) => [...el.querySelector(sel)!.children].map((c) => c.classList[0]);
const classes = (el: HTMLElement, sel: string) => [...el.querySelector(sel)?.classList ?? []];
const rightClick = (target: Element | null): MouseEvent => {
  expect(target, 'element to right-click').not.toBeNull();
  const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  target!.dispatchEvent(menu);
  return menu;
};

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  windowSize(DESKTOP);
});
afterEach(() => {
  screen?.destroy();
  screen = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('the wide board, laid out as in Magic', () => {
  it('is the board of a window from 901 px wide and 600 px high', () => {
    for (const [size, wide] of [[[901, 600], true], [[900, 600], false], [[901, 599], false], [PHONE, false]] as const) {
      windowSize(size);
      expect(open(annsTurn()).el.classList.contains('wide'), `${size.join(' x ')}`).toBe(wide);
    }
  });

  it("each side's landscapes lie on its outside, its beings towards the middle", () => {
    const { el } = open(annsTurn());
    expect(kinds(el, '.game-area').filter((k) => k.endsWith('-area') || k.startsWith('center'))).toEqual(['opponent-area', 'center-phase-banner', 'player-area']);
    expect(kinds(el, '.opponent-area .rows').map((k, i) => `${k} ${el.querySelectorAll('.opponent-area .zone-row')[i].classList[1]}`))
      .toEqual(['zone-row landscapes-row', 'zone-row beings-row']);
    expect(kinds(el, '.player-area .rows').map((k, i) => `${k} ${el.querySelectorAll('.player-area .zone-row')[i].classList[1]}`))
      .toEqual(['zone-row beings-row', 'zone-row landscapes-row']);
    expect(ids(el, '.opponent-area .landscapes-row .card')).toEqual(['c9250']);
    expect(ids(el, '.opponent-area .beings-row .card')).toEqual(['c9251']);
    expect(ids(el, '.player-area .beings-row .card')).toEqual(['c9152']);
    expect(ids(el, '.player-area .landscapes-row .card')).toEqual(['c9150', 'c9151']);
  });

  it("the Ancient stands at each side's left end with the yard under it, the player's ritual zone at their right end", () => {
    const { el } = open(annsTurn());
    expect(kinds(el, '.opponent-area .side-grid')).toEqual(['ancient-col', 'rows']);
    expect(kinds(el, '.player-area .side-grid')).toEqual(['ancient-col', 'rows', 'ritual-col']);
    for (const [side, yard] of [['.opponent-area', 'btn-opp-yard'], ['.player-area', 'btn-my-yard']]) {
      expect(kinds(el, `${side} .ancient-col`)).toEqual(['card', 'yard-col']);
      expect(el.querySelector(`${side} .ancient-col > .yard-col > .yard-btn`)!.id).toBe(yard);
    }
    expect(el.querySelector('.player-area .ritual-col > #ritual-zone')).not.toBeNull();
  });

  it("the player's WP stands once, at the foot over the hand with the cards left in the deck; the other player's at the top", () => {
    const s = annsTurn();
    const { el } = open(s);
    expect(el.querySelectorAll('.my-wp-circle')).toHaveLength(1);
    expect(el.querySelector('.hand-area > .my-life > .my-wp-circle .wp-value')!.textContent).toBe(String(s.p1State.willPower));
    expect(el.querySelector('.hand-area > .my-life .my-life-deck')!.textContent).toBe(`${s.p1State.deck.length} in the deck`);
    expect(el.querySelector('.game-info-bar .opp-wp-circle .wp-value')!.textContent).toBe(String(s.p2State.willPower));
  });

  it("Pass Priority stands at the foot of the stack's column, under the stack's cards, and never in the bar", () => {
    let { el } = open(annsTurn());
    const foot = () => [...el.querySelectorAll('.stack-col .stack-foot button')].map((b) => b.id);
    expect(foot()).toEqual(['btn-pass-priority']);
    expect(classes(el, '.stack-col')).not.toContain('has-cards');
    expect(el.querySelector('.action-bar #btn-pass-priority')).toBeNull();
    const bos = open({ ...annsTurn(), currentTurn: BO, phase: 'play2', priorityPlayer: BO });
    el = bos.el;
    expect(el.querySelector('.stack-col')).toBeNull();
    bos.bo({ t: 'playCard', cardId: 'c9201', target: 'opponent' });
    expect(classes(el, '.stack-col')).toContain('has-cards');
    expect(kinds(el, '.stack-col').slice(-2)).toEqual(['stack-list', 'stack-foot']);
    expect(el.querySelectorAll('.stack-col .stack-list .stack-entry')).toHaveLength(1);
    expect(foot()).toEqual(['btn-pass-priority']);
    expect(el.querySelector('.action-bar #btn-pass-priority')).toBeNull();
  });

  it('when a ritual can be formed, the cards for its next place glow, and the ritual zone and the Rituals button with them', () => {
    const { el, ann } = open(annsTurn());
    expect(ids(el, '.card.fits-ritual')).toEqual(['c9150', 'c9151']);
    expect(classes(el, '#ritual-zone')).toContain('ritual-lit');
    expect(classes(el, '#btn-rituals')).toContain('pulse-anim');
    ann({ t: 'ritualAdd', cardId: 'c9150' });
    expect(ids(el, '.card.fits-ritual')).toEqual(['c9151']);
    expect(classes(el, '#ritual-zone')).toEqual(expect.arrayContaining(['ritual-zone-forming', 'ritual-lit']));
    ann({ t: 'ritualAdd', cardId: 'c9151' });
    expect(ids(el, '.card.fits-ritual')).toEqual(['c9101']);
    expect(ids(el, '#hand-cards .card.fits-ritual')).toEqual(['c9101']);
  });

  it("nothing glows when no ritual can be finished: without the Merfolk, or in Bo's turn with an empty ritual zone", () => {
    const noMerfolk = withPlayer(annsTurn(), ANN, (p) => ({ ...p, battlefield: p.battlefield.filter((c) => c.defId !== 'merfolk') }));
    const bosTurn: GameState = { ...annsTurn(), currentTurn: BO, phase: 'play2', priorityPlayer: ANN };
    for (const state of [noMerfolk, bosTurn]) {
      const { el } = open(state);
      expect(el.querySelectorAll('.fits-ritual')).toHaveLength(0);
      expect(classes(el, '#ritual-zone')).not.toContain('ritual-lit');
      expect(classes(el, '#btn-rituals')).not.toContain('pulse-anim');
    }
  });

  it('the cards of the hand that can be played now are marked; none while Bo has priority', () => {
    expect(ids(open(annsTurn()).el, '#hand-cards .card.can-play')).toEqual(['c9101', 'c9102']);
    const played = withPlayer(annsTurn(), ANN, (p) => ({ ...p, willPower: 1 }));
    expect(ids(open({ ...played, p1LandscapesThisTurn: 1 }).el, '#hand-cards .card.can-play')).toEqual(['c9101']);
    expect(ids(open({ ...annsTurn(), priorityPlayer: BO }).el, '#hand-cards .card.can-play')).toEqual([]);
  });

  it("a right-click on a card opens its box: its picture, name, line, text and moves; anywhere else nothing, and never the browser's menu", () => {
    const { el } = open(annsTurn());
    expect(rightClick(el.querySelector('#my-being-zone .card[data-id="c9152"]')).defaultPrevented).toBe(true);
    const box = el.querySelector('#card-sheet')!;
    expect(box.querySelector('.card-sheet-title')!.textContent).toBe('Merfolk');
    expect(seen(box.querySelector('.card-sheet-line'))).toBe('Being · 2/2 · [landscape]2');
    expect(box.querySelector('.card-sheet-picture .card-sheet-image')!.getAttribute('src')).toMatch(/being_two\.png$/);
    expect(box.querySelector('.card-sheet-desc')!.textContent).toBe('Sacrifice or play from your yard as part of a ritual.');
    expect([...box.querySelectorAll('.card-sheet-item')].map((b) => seen(b))).toContain('[ritual] Add to ritual');
    (el.querySelector('#btn-sheet-close') as HTMLElement).click();
    expect(el.querySelector('#card-sheet')).toBeNull();

    rightClick(el.querySelector('#opp-being-zone .card[data-id="c9251"]'));
    expect(el.querySelector('#card-sheet .card-sheet-title')!.textContent).toBe('Insect (opponent)');
    expect(el.querySelectorAll('#card-sheet .card-sheet-item')).toHaveLength(0);
    (el.querySelector('#btn-sheet-close') as HTMLElement).click();

    expect(rightClick(el.querySelector('.center-phase-banner')).defaultPrevented).toBe(true);
    expect(el.querySelector('#card-sheet')).toBeNull();
  });

  it('the log is its last line, and its button opens the lines before it and closes them again', () => {
    const { el } = open(annsTurn());
    const log = () => [classes(el, '.log-bar').includes('is-open'), el.querySelector('#btn-log')!.getAttribute('aria-expanded'), seen(el.querySelector('#btn-log'))];
    expect(log()).toEqual([false, 'false', '[caret-up] Log']);
    (el.querySelector('#btn-log') as HTMLElement).click();
    expect(log()).toEqual([true, 'true', '[caret-down] Log']);
    (el.querySelector('#btn-log') as HTMLElement).click();
    expect(log()).toEqual([false, 'false', '[caret-up] Log']);
  });
});
