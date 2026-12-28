// @vitest-environment happy-dom
// The wide board laid out as in Magic (board/wideBoard.ts), Ann's screen of a match against Bo: each side's
// landscapes on its outside and its beings towards the middle, its piles (the deck and the yard) and the Ancient
// at the left end, and the player's ritual zone at the right end; what a pile holds in its tip, a tap on a deck
// showing it for two seconds; the player's WP at the foot over the hand; Pass Priority
// at the foot of the stack's column; the cards that a ritual can be formed with glowing gold, and with them
// the ritual zone and the Rituals button; the cards of the hand that can be played marked; a card's box on a
// right-click instead of the browser's menu; and the log one line, opened by its button.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { CARD_DEFS } from '../../src/game/constants';
import { createInitialGameState, getPlayerState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { GameScreen } from '../../src/screens/GameScreen';
import { RITUAL_TIPS_KEY } from '../../src/ui/ritualTips';
import { seen } from '../ui/seen';
import { DESKTOP, FakeOnlineController, PHONE, SEED, T, TABLET, mount, windowSize, withPlayer } from '../match/local/fakes';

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
function open(state: GameState): { el: HTMLElement; ann(action: GameAction): void; bo(action: GameAction): void; ctl: FakeOnlineController } {
  screen?.destroy();
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  const by = (uid: string) => (action: GameAction) => {
    const r = ctl.arrive(uid, action);
    if (!r.ok) throw new Error(`${uid}'s ${action.t}: ${r.reason}`);
  };
  return { el: mount(screen.getElement()), ann: by(ANN), bo: by(BO), ctl };
}

const ids = (el: HTMLElement, sel: string) => [...el.querySelectorAll<HTMLElement>(sel)].map((c) => c.dataset.id);
const kinds = (el: HTMLElement, sel: string) => [...el.querySelector(sel)!.children].map((c) => c.classList[0]);
const pileIds = (el: HTMLElement, side: string) => [...el.querySelectorAll(`${side} .piles > .pile`)].map((p) => p.id);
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
  localStorage.removeItem(RITUAL_TIPS_KEY);
  vi.useRealTimers();
});

describe('the wide board, laid out as in Magic', () => {
  it("is the board of a window from 901 px wide and 600 px high; one narrower than 601 px or lower than 600 has a phone's", () => {
    const sizes = [[[901, 600], 'wide'], [[900, 600], 'small'], [TABLET, 'small'], [[601, 600], 'small'], [[600, 600], 'phone'], [[901, 599], 'phone'], [PHONE, 'phone'], [[844, 390], 'phone']] as const;
    for (const [size, board] of sizes) {
      windowSize(size);
      const { classList } = open(annsTurn()).el;
      expect(classList.contains('wide') ? 'wide' : classList.contains('phone') ? 'phone' : 'small', `${size.join(' x ')}`).toBe(board);
    }
  });

  it("the line between the sides carries its phase's picture itself, whose bar it shows, as the ground does", () => {
    // Not through a custom property: a url() there is read from the style sheet's folder, which the app's relative paths miss.
    const pictures = { replenish: 'lightblue', draw: 'blue', play1: 'green', combat: 'red', play2: 'green', end: 'yellow' } as const;
    for (const [phase, colour] of Object.entries(pictures)) {
      const { el } = open({ ...annsTurn(), phase: phase as GameState['phase'] });
      expect(el.querySelector<HTMLElement>('.center-phase-banner')!.style.backgroundImage, phase).toContain(`arena/Scape_Ground_${colour}.png`);
      expect(el.querySelector<HTMLElement>('.game-area-bg')!.style.backgroundImage, phase).toContain(`arena/Scape_Ground_${colour}.png`);
      expect(el.querySelector('.game-area')!.getAttribute('style') ?? '', phase).not.toContain('url(');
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

  it("each side starts with its Ancient; each player's deck and yard by their hand; the player's ritual zone at their right end", () => {
    const { el } = open(annsTurn());
    expect(kinds(el, '.opponent-area .side-grid')).toEqual(['ancient-col', 'rows']);
    expect(kinds(el, '.player-area .side-grid')).toEqual(['ancient-col', 'rows', 'ritual-col']);
    // The other player's deck and yard small in the bar at the top, before their WP and hand; the player's at the
    // foot, at the left of the hand, the deck in the corner, Discard 3, draw 1 over them.
    expect(pileIds(el, '.game-info-bar .opp-hand-row')).toEqual(['opp-deck', 'btn-opp-yard']);
    expect(kinds(el, '.game-info-bar .opp-hand-row').slice(0, 2)).toEqual(['piles', 'opp-wp-circle']);
    expect(pileIds(el, '.hand-area > .discard-col')).toEqual(['my-deck', 'btn-my-yard']);
    expect([...el.querySelector('.hand-area > .discard-col')!.children].map((c) => c.id || c.classList[0])).toEqual(['piles', 'btn-discard-three']);
    // Each Ancient in its gray zone, under its gray tab (the owner, 24 Dec 2026), as the ritual zone is under its gold one.
    for (const side of ['.opponent-area', '.player-area']) {
      expect(kinds(el, `${side} .ancient-col`)).toEqual(['zone-label', 'ancient-zone']);
      expect(kinds(el, `${side} .ancient-zone`)).toEqual(['card']);
      expect(el.querySelector(`${side} .ancient-tab`)?.textContent).toBe('Ancient');
    }
    expect(el.querySelector('.player-area .ritual-col > #ritual-zone')).not.toBeNull();
    expect(el.querySelectorAll('.pile')).toHaveLength(4);
  });

  it('a deck shows its back, as thick as it is full; a yard its top card; each its number first and what it holds in its tip', () => {
    let s = annsTurn();
    s = withPlayer(s, ANN, (p) => ({ ...p, deck: p.deck.slice(0, 21), yard: [card(9301, 'insect'), card(9302, 'ignite')], exile: [card(9303, 'merfolk')] }));
    s = withPlayer(s, BO, (p) => ({ ...p, deck: p.deck.slice(0, 1), yard: [] }));
    const { el } = open(s);

    const mine = el.querySelector<HTMLElement>('#my-deck')!;
    expect(mine.getAttribute('aria-label')).toBe('Your deck: 21 cards left');
    expect(seen(mine.querySelector('.pile-tip'))).toBe('Your deck: 21 cards left');
    expect(seen(mine.querySelector('.pile-count'))).toBe('[deck]21');
    expect(mine.dataset.thick).toBe('2');
    // No title: the browser's own tip would come late, over the game's.
    expect(el.querySelectorAll('.pile[title]')).toHaveLength(0);
    const theirs = el.querySelector<HTMLElement>('#opp-deck')!;
    expect(theirs.getAttribute('aria-label')).toBe("Bo's deck: 1 card left");
    expect(theirs.dataset.thick).toBe('1');
    // Each deck has its owner's card back: the other player's is the one of their hand.
    expect(theirs.querySelector('.pile-back')!.getAttribute('src')).toBe(el.querySelector('.opp-hand-cards .card-back img')!.getAttribute('src'));

    // The top card of a yard is the last that went there. The yard's number is the first in its text.
    const yard = el.querySelector<HTMLElement>('#btn-my-yard')!;
    expect(yard.querySelector('img.pile-face')!.getAttribute('src')).toBe(CARD_DEFS.ignite.imageUrl);
    expect(/\d+/.exec(yard.textContent!)![0]).toBe('2');
    expect(seen(yard.querySelector('.pile-count'))).toBe('[yard]2');
    expect(seen(yard.querySelector('.pile-exile'))).toBe('[exile]1');
    expect(yard.getAttribute('aria-label')).toBe('Your yard: 2 cards, 1 exiled. A card in it can be cast now. Open it');
    expect(seen(yard.querySelector('.pile-tip'))).toBe('Your yard: 2 cards, 1 exiled · one can be cast now: click to open');
    // An empty one is a place with the yard's sign; the other player's exiled cards have no badge.
    const empty = el.querySelector<HTMLElement>('#btn-opp-yard')!;
    expect(empty.querySelector('.pile-face')).toBeNull();
    expect(seen(empty.querySelector('.pile-empty'))).toBe('[yard]');
    expect(empty.querySelector('.pile-exile')).toBeNull();
    expect(empty.getAttribute('aria-label')).toBe("Bo's yard: 0 cards. Open it");
  });

  it('a tap on a deck shows its tip for two seconds, through a drawing of the board in between', () => {
    const { el } = open(annsTurn());
    const told = () => [...el.querySelectorAll('.pile.is-told')].map((p) => p.id);
    (el.querySelector('#my-deck') as HTMLElement).click();
    expect(told()).toEqual(['my-deck']);
    vi.advanceTimersByTime(1500);
    (el.querySelector('#btn-log') as HTMLElement).click();
    expect(told()).toEqual(['my-deck']);
    vi.advanceTimersByTime(500);
    expect(told()).toEqual([]);
    // The other deck: one at a time, and two seconds again from the last tap.
    (el.querySelector('#opp-deck') as HTMLElement).click();
    vi.advanceTimersByTime(1900);
    (el.querySelector('#opp-deck') as HTMLElement).click();
    vi.advanceTimersByTime(1900);
    expect(told()).toEqual(['opp-deck']);
    vi.advanceTimersByTime(100);
    expect(told()).toEqual([]);
  });

  it.each([['the small board', TABLET], ["a phone's board", PHONE]])("%s has the same piles at the end of each side, a tap on a deck the same, and no deck in the hand's row", (_board, size) => {
    windowSize(size);
    const { el } = open(annsTurn());
    expect(el.querySelector('.game-screen.wide')).toBeNull();
    expect(pileIds(el, '.opponent-area')).toEqual(['opp-deck', 'btn-opp-yard']);
    expect(pileIds(el, '.player-area')).toEqual(['btn-my-yard', 'my-deck']);
    // Beside the hand's cards: no picture of a deck.
    expect(el.querySelector('.hand-area .pile, .hand-area > :not(#hand-cards) img')).toBeNull();
    (el.querySelector('#my-deck') as HTMLElement).click();
    expect(el.querySelector('#my-deck')!.classList.contains('is-told')).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(el.querySelector('#my-deck')!.classList.contains('is-told')).toBe(false);
  });

  it("a yard's window shows its cards from the top of the pile down", () => {
    const s = withPlayer(annsTurn(), ANN, (p) => ({ ...p, yard: [card(9301, 'insect'), card(9302, 'ignite'), card(9303, 'merfolk')] }));
    const { el } = open(s);
    (el.querySelector('#btn-my-yard') as HTMLElement).click();
    expect(ids(el, '#graveyard-overlay .graveyard-grid > .card')).toEqual(['c9303', 'c9302', 'c9301']);
  });

  it("the player's WP stands once, at the foot over the hand with the cards left in the deck; the other player's at the top", () => {
    const s = annsTurn();
    const { el } = open(s);
    expect(el.querySelectorAll('.my-wp-circle')).toHaveLength(1);
    expect(el.querySelector('.hand-area > .my-life > .my-wp-circle .wp-value')!.textContent).toBe(String(s.p1State.willPower));
    expect(el.querySelector('.hand-area > .my-life .my-life-deck')!.textContent).toBe(`${s.p1State.deck.length} in the deck`);
    expect(el.querySelector('.game-info-bar .opp-wp-circle .wp-value')!.textContent).toBe(String(s.p2State.willPower));
  });

  it("Pass Priority stands at the right of the hand, over the log, and never in the bar; the stack's column only with cards", () => {
    let { el } = open(annsTurn());
    const foot = () => [...el.querySelectorAll('.foot-right > button')].map((b) => b.id);
    expect([...el.querySelector('.hand-area > .foot-right')!.children].map((c) => c.id || c.classList[0])).toEqual(['btn-pass-priority', 'log-bar']);
    expect(el.querySelector('.stack-col')).toBeNull();
    expect(el.querySelector('.action-bar #btn-pass-priority')).toBeNull();
    const bos = open({ ...annsTurn(), currentTurn: BO, phase: 'play2', priorityPlayer: BO });
    el = bos.el;
    expect([el.querySelector('.stack-col'), foot()]).toEqual([null, []]);
    bos.bo({ t: 'playCard', cardId: 'c9201', target: 'opponent' });
    expect(kinds(el, '.stack-col')).toEqual(['stack-title', 'stack-list', 'stack-top-line']);
    expect(el.querySelectorAll('.stack-col .stack-pile .stack-entry')).toHaveLength(1);
    expect(foot()).toEqual([]); // whoever casts goes on first
    bos.bo({ t: 'passPriority' });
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

  it('over the zone the ritual its cards make up, as the gold button that forms it in the place of its name, and Undo; under it, what they are on the way to', async () => {
    const { el, ann, ctl } = open(annsTurn());
    /** The row over the zone: its name, or the buttons. */
    const head = () => [...el.querySelectorAll<HTMLElement>('.ritual-col > .ritual-top > .zone-label, .ritual-col > .ritual-top > .ritual-head > button')].map((b) => `${b.id || b.className} ${seen(b)}`);
    const way = () => seen(el.querySelector('.ritual-col > .ritual-way')).replaceAll('\u00a0', ' ');
    expect([head(), way()]).toEqual([['zone-label Ritual'], '']);
    ann({ t: 'ritualAdd', cardId: 'c9150' });
    expect([head(), way()]).toEqual([['zone-label Ritual', 'btn-zone-undo [return] Undo'],
      'On the way: Ignite Surge 1 of 4, next a Landscape · Primal Ignite 1 of 5, next a Landscape · Two for a Card 1 of 2, next another Landscape']);
    // Where the window is small the styles show the names and the numbers only: each ritual's tooltip says where it
    // stands (ui/ritualTips.ts); with the tooltips switched off, the whole line is its title.
    expect([...el.querySelectorAll('.ritual-way > .way-entry')].map((e) => seen(e.firstChild))).toEqual(['Ignite Surge', 'Primal Ignite', 'Two for a Card']);
    expect([...el.querySelectorAll<HTMLElement>('.ritual-way > .way-entry')].map((e) => [e.dataset.ritual, e.dataset.ritualNow])).toEqual([
      ['Ignite Surge', 'On the way: 1 of 4, next a Landscape'],
      ['Primal Ignite', 'On the way: 1 of 5, next a Landscape'],
      ['Two for a Card', 'On the way: 1 of 2, next another Landscape'],
    ]);
    expect(el.querySelector('.ritual-way')?.hasAttribute('title'), 'no title under the tooltips').toBe(false);
    localStorage.setItem(RITUAL_TIPS_KEY, 'off');
    ann({ t: 'ritualAdd', cardId: 'c9151' });
    expect(head()).toEqual(['btn-zone-draw [draw] Draw a card for both', 'btn-zone-undo [return] Undo']);
    expect(way()).toBe('On the way: Ignite Surge 2 of 4, next an Ignite · Primal Ignite 2 of 5, next an Insect');
    expect(el.querySelector('.ritual-way')?.getAttribute('title')).toBe(way());
    localStorage.removeItem(RITUAL_TIPS_KEY);
    ann({ t: 'ritualAdd', cardId: 'c9101' });
    expect([head(), way()]).toEqual([['zone-label Ritual', 'btn-zone-undo [return] Undo'], 'On the way: Ignite Surge 3 of 4, next a Merfolk']);
    ann({ t: 'ritualAdd', cardId: 'c9152' });
    // The ritual waits: nothing has happened yet.
    expect([head(), way(), ctl.state.pendingRitualTarget]).toEqual([['btn-zone-form [ritual] Form Ignite Surge', 'btn-zone-undo [return] Undo'], '', undefined]);
    expect(classes(el, '#ritual-zone')).toContain('ritual-lit');
    (el.querySelector('#btn-zone-form') as HTMLElement).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctl.acts).toEqual([{ t: 'ritualForm' }]);
    expect([ctl.state.pendingRitualTarget?.ritualName, ids(el, '#ritual-zone .card'), head()]).toEqual(['Ignite Surge', [], ['zone-label Ritual']]);
  });

  it('Undo sends every card of the zone back where it came from, in its order', async () => {
    const { el, ann, ctl } = open(annsTurn());
    for (const cardId of ['c9150', 'c9151', 'c9101']) ann({ t: 'ritualAdd', cardId });
    (el.querySelector('#btn-zone-undo') as HTMLElement).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctl.acts).toEqual(['c9150', 'c9151', 'c9101'].map((cardId) => ({ t: 'ritualRemove', cardId })));
    const mine = getPlayerState(ctl.state, ANN);
    expect([mine.ritualZone, mine.battlefield.map((c) => c.id), mine.hand.map((c) => c.id)]).toEqual([[], ['c9152', 'c9150', 'c9151'], ['c9102', 'c9101']]);
    expect(el.querySelector('.ritual-head')).toBeNull();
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
