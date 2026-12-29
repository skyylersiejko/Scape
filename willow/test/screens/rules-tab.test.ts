// @vitest-environment happy-dom
// The Rules tab (ui/RulesTab.ts) on Ann's screen of a match against Bo, and in a game against Willow: the tab at
// the left of the play area opens a panel with the search; "?" opens it with the keyboard in the search, Esc or the
// tab close it; what is typed stays through the board's drawings, with the keyboard; the chips show the rituals,
// the rules or the cards, with their counts; a ritual that the player can form now says so, and stops saying it
// once they can't; a phone's book button opens it, and a dialog over the board keeps "?" for itself. Its list is
// made when it first opens. An online match puts its Chats tab under it (SideTab): one panel open at a time.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { LocalController } from '../../src/match/LocalController';
import { GameScreen } from '../../src/screens/GameScreen';
import type { SideTab } from '../../src/ui/RulesTab';
import { find } from '../../src/ui/rulesLookup';
import { seen } from '../ui/seen';
import { WILLOW, DESKTOP, FakeOnlineController, HUMAN, PHONE, SEED, T, TABLET, genesis, mount, windowSize, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';
const card = (id: number, defId: string): CardInstance => ({ id: `c${id}`, defId, exhausted: false, counters: 0 });

/** Ann's play 1 with priority: two landscapes and a Merfolk in play, an Ignite in hand, so Ignite Surge can be formed. */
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
function open(state: GameState): { el: HTMLElement; ann(action: GameAction): void } {
  screen?.destroy();
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  return {
    el: mount(screen.getElement()),
    ann: (action) => {
      const r = ctl.arrive(ANN, action);
      if (!r.ok) throw new Error(`Ann's ${action.t}: ${r.reason}`);
    },
  };
}

const $ = <E extends HTMLElement = HTMLElement>(el: HTMLElement, sel: string): E => {
  const found = el.querySelector<E>(sel);
  expect(found, sel).not.toBeNull();
  return found!;
};
const panel = (el: HTMLElement) => $(el, '#rules-panel');
const search = (el: HTMLElement) => $<HTMLInputElement>(el, '#rules-search');
const press = (key: string, on: EventTarget = document.body): boolean =>
  on.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const type = (el: HTMLElement, words: string): void => {
  const box = search(el);
  box.value = words;
  box.dispatchEvent(new Event('input', { bubbles: true }));
};
/** The entries in the list: what each is, its name or its words, and whether it can be formed now. */
const entries = (el: HTMLElement): string[] => [...el.querySelectorAll('#rules-list .rules-entry')].map((e) =>
  `${e.classList.contains('is-ritual') ? 'ritual' : e.classList.contains('is-rule') ? 'rule' : 'card'}: ${seen(e.querySelector('.rules-name') ?? e.querySelector('.rules-text'))}${e.classList.contains('is-now') ? ' (now)' : ''}`);
const chips = (el: HTMLElement): string[] => [...el.querySelectorAll('.rules-chip')].map((c) => `${c.textContent}${c.getAttribute('aria-pressed') === 'true' ? ' (on)' : ''}`);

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

describe('the Rules tab', () => {
  it('is at the left of the play area in a match, closed, and opens and closes with its tab', () => {
    const { el } = open(annsTurn());
    const tab = $(el, '#btn-rules-tab');
    expect(seen(tab)).toBe('[book]Rules');
    expect([tab.getAttribute('aria-expanded'), panel(el).hidden]).toEqual(['false', true]);
    tab.click();
    expect([tab.getAttribute('aria-expanded'), panel(el).hidden, document.activeElement]).toEqual(['true', false, search(el)]);
    expect(seen($(el, '.rules-foot'))).toBe('The rule book of scapecg.com, word for word. Esc closes.');
    tab.click();
    expect([tab.getAttribute('aria-expanded'), panel(el).hidden]).toEqual(['false', true]);
  });

  it('makes its list when it first opens: until then the board holds none of the rule book', () => {
    const { el } = open(annsTurn());
    expect(el.querySelectorAll('#rules-list .rules-entry')).toHaveLength(0);
    $(el, '#btn-rules-tab').click();
    expect(el.querySelectorAll('#rules-list .rules-entry')).toHaveLength(find([]).length);
  });

  it('is in a game against Willow too', () => {
    const ctl = new LocalController(genesis(), HUMAN, { now: () => Date.now() });
    ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
    ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, WILLOW);
    screen = new GameScreen(() => {}, { controller: ctl });
    const el = mount(screen.getElement());
    $(el, '#btn-rules-tab').click();
    expect(panel(el).hidden).toBe(false);
  });

  it('"?" opens it with the keyboard in the search, where "?" is typed; Esc closes it, and the search keeps its words', () => {
    const { el } = open(annsTurn());
    expect(press('?')).toBe(false);
    expect([panel(el).hidden, document.activeElement]).toEqual([false, search(el)]);
    // In the search the key is the search's.
    expect(press('?', search(el))).toBe(true);
    type(el, 'surge');
    expect(press('Escape', search(el))).toBe(false);
    expect([panel(el).hidden, document.activeElement]).toEqual([true, $(el, '#btn-rules-tab')]);
    press('?');
    expect([search(el).value, entries(el)]).toEqual(['surge', ['ritual: Ignite Surge (now)']]);
  });

  it('leaves "?" and Esc to a window or a dialog over the board', () => {
    const { el } = open(annsTurn());
    $(el, '#btn-settings').click();
    expect(el.querySelector('#settings-overlay')).not.toBeNull();
    press('?');
    expect(panel(el).hidden).toBe(true);
    // A dialog's own Escape is taken by the dialog.
    $(el, '#btn-rules-tab').click();
    const taken = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    taken.preventDefault();
    document.body.dispatchEvent(taken);
    expect(panel(el).hidden).toBe(false);
  });

  it('keeps what is typed, where the caret is and the keyboard through the drawings of the board', () => {
    const { el, ann } = open(annsTurn());
    $(el, '#btn-rules-tab').click();
    type(el, 'ignite');
    search(el).setSelectionRange(3, 3);
    const box = search(el);
    const board = el.querySelector('.game-area');
    ann({ t: 'playCard', cardId: 'c9102' });
    expect(el.querySelector('.game-area')).not.toBe(board); // drawn anew
    expect([search(el), document.activeElement, box.value, box.selectionStart]).toEqual([box, box, 'ignite', 3]);
    expect(el.querySelectorAll('.rules-tab')).toHaveLength(1);
  });

  it('shows the rituals, the rules or the cards, with the count of each for the search', () => {
    const { el } = open(annsTurn());
    $(el, '#btn-rules-tab').click();
    type(el, 'ignite');
    expect(chips(el)).toEqual(['All · 8 (on)', 'Rituals · 6', 'Rules · 1', 'Cards · 1']);
    $(el, '#rules-show-ritual').click();
    expect(chips(el)).toEqual(['All · 8', 'Rituals · 6 (on)', 'Rules · 1', 'Cards · 1']);
    expect(entries(el)).toEqual(['ritual: Ignite Surge (now)', 'ritual: Primal Ignite', 'ritual: Three of a Name', 'ritual: Flame Wave', 'ritual: Storm Flyer', 'ritual: Final Blow']);
    $(el, '#rules-show-card').click();
    expect(entries(el)).toEqual(['card: Ignite']);
    type(el, 'ignite zebra');
    expect(seen($(el, '#rules-list'))).toBe('Nothing here has all of these words.');
  });

  it("marks the search's words, and shows a ritual's cards as icons", () => {
    const { el } = open(annsTurn());
    $(el, '#btn-rules-tab').click();
    type(el, 'surge');
    const surge = $(el, '#rules-list .rules-entry');
    expect([...surge.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['Surge']);
    expect(seen(surge.querySelector('.rules-recipe'))).toBe('[landscape][landscape][ignite][being]Merfolk');
    expect([...surge.querySelectorAll('.rules-recipe img')].map((i) => i.getAttribute('alt'))).toEqual(['Landscape', 'Landscape', 'Ignite', '']);
    expect(seen(surge.querySelector('.rules-now'))).toBe('[check] You can form it now.');
  });

  it('says which rituals can be formed now, and stops when they no longer can', () => {
    const { el, ann } = open(annsTurn());
    $(el, '#btn-rules-tab').click();
    $(el, '#rules-show-ritual').click();
    // Her Ancient and two landscapes, and as many landscapes as WP for Evolve, are there too.
    expect(entries(el).filter((e) => e.endsWith('(now)'))).toEqual([
      'ritual: Ignite Surge (now)', 'ritual: Sac Ancient + 2 Lands (now)', 'ritual: Evolve (now)', 'ritual: Two for a Card (now)',
    ]);
    // The Ignite goes onto the stack: with a card there only two landscapes for a card can still be given up.
    ann({ t: 'playCard', cardId: 'c9101', target: 'opponent' });
    expect(entries(el).filter((e) => e.endsWith('(now)'))).toEqual(['ritual: Two for a Card (now)']);
    // She passes, and Bo has priority: nothing is Ann's to form until it is back.
    ann({ t: 'passPriority' });
    expect(entries(el).filter((e) => e.endsWith('(now)'))).toEqual([]);
  });

  it('a ritual of the stack is not formed: it says that its last card has to be cast', () => {
    // Ann's Grow lies on the stack, and she holds a Cancel: Knowledge Draw is a card away.
    const s = annsTurn();
    const { el, ann } = open(withPlayer(s, ANN, p => ({ ...p, hand: [card(9190, 'grow'), card(9191, 'cancel')] })));
    ann({ t: 'playCard', cardId: 'c9190' });
    $(el, '#btn-rules-tab').click();
    type(el, 'knowledge draw');
    expect(seen($(el, '#rules-list .rules-entry .rules-now'))).toBe('[check] Cast its last card now and it happens.');
  });

  it("marks nothing once the game is over", () => {
    const { el } = open({ ...annsTurn(), winner: ANN, endReason: 'wp' });
    $(el, '#btn-rules-tab').click();
    expect(entries(el).filter((e) => e.endsWith('(now)'))).toEqual([]);
    expect(entries(el).length).toBeGreaterThan(80);
  });

  it.each([['on a phone', PHONE], ['on the small board', TABLET]])("%s: the book button in the board's top bar opens it, its close button closes it", (_board, size) => {
    windowSize(size);
    const { el } = open(annsTurn());
    expect(el.classList.contains('wide')).toBe(false);
    const book = $(el, '.game-info-bar #btn-rules');
    expect(seen(book)).toBe('[book]');
    book.click();
    expect([panel(el).hidden, $(el, '.rules-tab').classList.contains('is-open')]).toEqual([false, true]);
    $(el, '#btn-rules-close').click();
    expect([panel(el).hidden, $(el, '.rules-tab').classList.contains('is-open')]).toEqual([true, false]);
  });

  it('is gone with the game: its key no longer opens anything', () => {
    const { el } = open(annsTurn());
    screen!.destroy();
    screen = null;
    expect(press('?')).toBe(true);
    expect(panel(el).hidden).toBe(true);
  });
});

describe('with a tab under it: an online match\'s Chats tab', () => {
  /** A tab as ChatDock.matchTab() makes one, that tells what was done to it. */
  function sideTab(): SideTab & { readonly done: string[] } {
    const done: string[] = [];
    let opened: (() => void) | null = null;
    const make = (tag: string, id: string) => Object.assign(document.createElement(tag), { id });
    const panel = Object.assign(make('aside', 'side-panel'), { className: 'side-panel', hidden: true });
    return {
      done,
      handle: make('button', 'side-handle'),
      panel,
      barButton: Object.assign(make('button', 'btn-chats'), { className: 'btn-settings' }),
      get isOpen() { return !panel.hidden; },
      toggle(byKeyboard) {
        done.push(`toggle ${byKeyboard}`);
        panel.hidden = !panel.hidden;
        if (!panel.hidden) opened?.();
      },
      close() {
        done.push('close');
        panel.hidden = true;
      },
      attached: (listener) => { opened = listener; },
      dispose: () => void done.push('dispose'),
    };
  }
  function openWith(side: SideTab) {
    screen?.destroy();
    const ctl = new FakeOnlineController(annsTurn(), ANN);
    screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo', side });
    return { el: mount(screen.getElement()), ann: (action: GameAction) => void ctl.arrive(ANN, action) };
  }

  it('its handle stands under the Rules handle and its panel in the same place; one of the two is open at a time', () => {
    const side = sideTab();
    const { el } = openWith(side);
    expect([...$(el, '.rules-handles').children].map((handle) => handle.id)).toEqual(['btn-rules-tab', 'side-handle']);
    expect(side.panel.parentElement).toBe($(el, '.rules-tab'));
    $(el, '#btn-rules-tab').click();
    expect([panel(el).hidden, side.done]).toEqual([false, ['close']]);
    side.toggle(false);
    expect([side.isOpen, panel(el).hidden]).toEqual([true, true]);
    $(el, '#btn-rules-tab').click();
    expect([side.isOpen, panel(el).hidden]).toEqual([false, false]);
  });

  it.each([['on a phone', PHONE], ['on the small board', TABLET]])("%s its button stands before the book in the board's top bar, at every drawing, and opens it", (_board, size) => {
    windowSize(size);
    const side = sideTab();
    const { el, ann } = openWith(side);
    const bar = () => [...el.querySelectorAll('.game-info-bar button')].map((button) => button.id).filter((id) => id === 'btn-chats' || id === 'btn-rules');
    expect(bar()).toEqual(['btn-chats', 'btn-rules']);
    ann({ t: 'playCard', cardId: 'c9102' });
    expect(bar()).toEqual(['btn-chats', 'btn-rules']);
    $(el, '#btn-chats').click();
    expect([side.done, side.isOpen]).toEqual([['toggle false'], true]);
  });

  it('goes with the game', () => {
    const side = sideTab();
    openWith(side);
    screen!.destroy();
    screen = null;
    expect(side.done).toEqual(['dispose']);
  });
});
