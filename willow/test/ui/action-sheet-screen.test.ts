// @vitest-environment happy-dom
// What the game screen does for touch and small screens, tested through the screen as a
// player meets them: the pause overlay's Resume, the names in the online log, the in-app questions
// (concede, Last Breath), the Ancient picker's way back, and the card action sheet with its gestures
// (touch and hold, a finger's tap), whose items must give exactly the state the mouse's way to the
// same move gives.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import {
  addToRitualZone, createInitialGameState, getPlayerState, lastBreath, removeFromRitualZone, ritualDraw,
  sacAncientAndLandscapes, sacrificeLandscape,
} from '../../src/game/engine';
import { CARD_DEFS } from '../../src/game/constants';
import { applyAction } from '../../src/game/reducer';
import { LocalController } from '../../src/match/LocalController';
import { QUIET_PASS_DELAY_MS } from '../../src/match/autoPassSetting';
import { setMotion } from '../../src/fx/settings';
import { GameScreen, type GameScreenOptions } from '../../src/screens/GameScreen';
import { seen } from './seen';
import { LONG_PRESS_MS, SHEET_GUARD_MS } from '../../src/ui/CardActionSheet';
import {
  WILLOW, FakeOnlineController, HOSTILE, HUMAN, SEED, T, genesis, mount, stripBookkeeping, withPlayer,
} from '../match/local/fakes';

/** Test setup: move the first `defId` card from `uid`'s deck into `zone`. */
function take(s: GameState, uid: string, defId: string, zone: 'hand' | 'battlefield' | 'yard' | 'ritualZone'): [GameState, CardInstance] {
  const card = getPlayerState(s, uid).deck.find(c => c.defId === defId);
  if (!card) throw new Error(`no ${defId} left in the deck`);
  return [withPlayer(s, uid, p => ({ ...p, deck: p.deck.filter(c => c.id !== card.id), [zone]: [...p[zone], card] })), card];
}

/** Both Ancients chosen through the reducer, then (test setup) the human's play 1 with priority. */
function humanMainPhase(ancient = 'nest_of_swarm'): GameState {
  const ctl = new LocalController(genesis(), HUMAN, { now: () => T });
  ctl.actNow({ t: 'selectAncient', defId: ancient });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, WILLOW);
  return { ...ctl.state, currentTurn: HUMAN, priorityPlayer: HUMAN, phase: 'play1', combatStep: 'none' };
}

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';

/** An online match between ANN and BO with both Ancients chosen (online rules). */
function startedOnline(): GameState {
  let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  return s;
}

let screen: GameScreen | null = null;
/** Where the screen asked to go (its nav callback). */
let navs: string[] = [];

function openLocal(state: GameState): { ctl: LocalController; el: HTMLElement } {
  const ctl = new LocalController(state, HUMAN, { now: () => Date.now() });
  screen = new GameScreen((to) => { navs.push(to); }, { controller: ctl });
  return { ctl, el: mount(screen.getElement()) };
}

function openOnline(ctl: FakeOnlineController, opts: Omit<GameScreenOptions, 'controller'> = {}): HTMLElement {
  screen = new GameScreen((to) => { navs.push(to); }, { controller: ctl, ...opts });
  return mount(screen.getElement());
}

const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);
const click = (el: HTMLElement | null) => { expect(el, 'element to click').not.toBeNull(); el!.click(); };
const logLines = (el: HTMLElement) => [...el.querySelectorAll('.game-log-entry')].map(e => e.textContent ?? '');
const rightClick = (el: HTMLElement | null) => {
  expect(el, 'element to right-click').not.toBeNull();
  el!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
};
const space = () => document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }));
/** The question on screen: its title and its two buttons' texts, or null. */
const question = (el: HTMLElement) => {
  const box = q(el, '#game-question');
  return box && {
    title: seen(q(box, '.dialog-title')),
    yes: q(box, '#btn-question-confirm')!.textContent,
    no: q(box, '#btn-question-cancel')!.textContent,
  };
};
const yes = (el: HTMLElement) => click(q(el, '#btn-question-confirm'));
const no = (el: HTMLElement) => click(q(el, '#btn-question-cancel'));
/** The browser's own dialogs: none of them may open. */
const nativeConfirm = vi.fn(() => true);
const nativeAlert = vi.fn();

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  nativeConfirm.mockClear();
  nativeAlert.mockClear();
  vi.stubGlobal('confirm', nativeConfirm);
  vi.stubGlobal('alert', nativeAlert);
  localStorage.clear();
  navs = [];
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the pause overlay', () => {
  it('"Open Settings" shows them over the pause, and closing them leads back to it', () => {
    const { el } = openLocal(humanMainPhase());
    click(q(el, '#btn-settings'));
    click(q(el, '#btn-settings-pause'));
    click(q(el, '#btn-pause-settings'));
    expect([...el.querySelectorAll('.overlay')].at(-1)!.id).toBe('settings-overlay');
    expect(seen(q(el, '#btn-settings-pause'))).toBe('[play] Resume Game');
    click(q(el, '#btn-settings-close'));
    expect([...el.querySelectorAll('.overlay')].map((o) => o.id)).toEqual(['pause-overlay']);
  });

  it('"Resume Game" starts the player\'s clock again, as the settings\' Resume does', () => {
    const { ctl, el } = openLocal(humanMainPhase());
    click(q(el, '#btn-settings'));
    click(q(el, '#btn-settings-pause'));
    expect(q(el, '#btn-pause-resume')).not.toBeNull();

    // Paused: no clock runs, the phase stays.
    vi.advanceTimersByTime(60_000);
    expect(ctl.state.phase).toBe('play1');
    expect(q(el, '#priority-timer')!.hidden).toBe(true);

    click(q(el, '#btn-pause-resume'));
    expect(q(el, '#btn-pause-resume')).toBeNull();
    expect(q(el, '#priority-timer')!.textContent).toBe('30s · you');
    // The 30 s window runs out, as it does when nobody paused: the pass is made for the player, and once
    // Willow has passed too the phase moves on.
    vi.advanceTimersByTime(29_999);
    expect(ctl.state.priorityPlayer).toBe(HUMAN);
    vi.advanceTimersByTime(1);
    expect(ctl.state.priorityPlayer).toBe(WILLOW);
    vi.advanceTimersByTime(QUIET_PASS_DELAY_MS);
    expect(ctl.state.phase).not.toBe('play1');
  });
});

describe('the game log', () => {
  const lines = (s: GameState) => ({
    ...s,
    log: [...s.log, `${ANN} drew 1 card(s).`, `--- Turn 2: ${BO} ---`, `${BO} played a Landscape.`],
  });

  it('names the opponent and calls the viewer "You"', () => {
    const ctl = new FakeOnlineController(startedOnline(), ANN);
    const el = openOnline(ctl, { opponentName: 'Bo' });
    ctl.snapshot(lines(ctl.state));
    expect(logLines(el).slice(-3)).toEqual(['> You drew 1 card.', "> Turn 2: Bo's turn", '> Bo played a Landscape.']);
    // The game's own log keeps the ids: only the drawing changes.
    expect(ctl.state.log.slice(-3)).toEqual([`${ANN} drew 1 card(s).`, `--- Turn 2: ${BO} ---`, `${BO} played a Landscape.`]);
  });

  it('does so from the other seat too', () => {
    const ctl = new FakeOnlineController(startedOnline(), BO);
    const el = openOnline(ctl, { opponentName: 'Ann' });
    ctl.snapshot(lines(ctl.state));
    expect(logLines(el).slice(-3)).toEqual(['> Ann drew 1 card.', '> Turn 2: your turn', '> You played a Landscape.']);
  });

  it('draws a name as text', () => {
    const ctl = new FakeOnlineController(startedOnline(), ANN);
    const el = openOnline(ctl, { opponentName: HOSTILE });
    ctl.snapshot(lines(ctl.state));
    expect(logLines(el).at(-1)).toBe(`> ${HOSTILE} played a Landscape.`);
    expect(q(el, '#game-log img')).toBeNull();
  });

  it('a local game\'s log names Willow the same way', () => {
    const { el } = openLocal({ ...humanMainPhase(), log: [`--- Turn 1: ${HUMAN} ---`, `${WILLOW} played a Landscape.`] });
    expect(logLines(el)).toEqual(['> Turn 1: your turn', '> Willow played a Landscape.']);
  });
});

describe('the in-app questions', () => {
  it('concede asks in the game, not with the browser\'s confirm; Cancel keeps the game and the settings', () => {
    const { ctl, el } = openLocal(humanMainPhase());
    click(q(el, '#btn-settings'));
    click(q(el, '#btn-settings-concede'));
    expect(question(el)).toEqual({ title: '[flag] Concede this game?', yes: 'Concede', no: 'Cancel' });
    expect(nativeConfirm).not.toHaveBeenCalled();
    // The cancel button has the focus: Enter from the keyboard does not concede.
    expect(document.activeElement?.id).toBe('btn-question-cancel');

    no(el);
    expect(question(el)).toBeNull();
    expect(q(el, '#settings-overlay')).not.toBeNull();
    expect(ctl.state.winner).toBeFalsy();

    click(q(el, '#btn-settings-concede'));
    yes(el);
    expect(ctl.state.winner).toBe(WILLOW);
    expect(q(el, '#settings-overlay')).toBeNull();
    expect(q(el, '#game-question')).toBeNull();
    expect(q(el, '#win-overlay')).not.toBeNull();
  });

  it('Escape and a press beside the question are Cancel', () => {
    const { ctl, el } = openLocal(humanMainPhase());
    click(q(el, '#btn-settings'));
    click(q(el, '#btn-settings-concede'));
    q(el, '#btn-question-cancel')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect([question(el), q(el, '#settings-overlay')]).toEqual([null, expect.anything()]); // the settings under it stay
    click(q(el, '#btn-settings-concede'));
    click(q(el, '#game-question'));
    expect(question(el)).toBeNull();
    expect(ctl.state.winner).toBeFalsy();
  });

  it('a right-click on the Ancient opens its box and gives nothing up: the Ancient goes when it is used', () => {
    const { ctl, el } = openLocal(humanMainPhase());
    const before = ctl.state;
    rightClick(q(el, `.player-area .ancient-col .card[data-id="${getPlayerState(before, HUMAN).ancient!.id}"]`));
    expect([question(el), ctl.state]).toEqual([null, before]);
    expect([...el.querySelectorAll<HTMLElement>('#card-sheet .card-sheet-item')].map(b => b.dataset.item)).toEqual(['use-ancient']);
  });

  it('Last Breath asks, then exiles the yard', () => {
    let s = humanMainPhase();
    for (let i = 0; i < 10; i++) [s] = take(s, HUMAN, 'landscape', 'yard');
    const { ctl, el } = openLocal(s);
    const before = ctl.state;
    click(q(el, '#btn-last-breath'));
    expect(question(el)).toEqual({ title: '[skull] Last Breath', yes: 'Last Breath', no: 'Cancel' });
    expect(ctl.state).toBe(before);
    yes(el);
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(lastBreath(before, HUMAN)));
    expect(getPlayerState(ctl.state, HUMAN).willPower).toBe(1);
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it('under a question, Space does not pass priority', async () => {
    const s = startedOnline();
    const ctl = new FakeOnlineController(s, s.currentTurn);
    const el = openOnline(ctl, { opponentName: 'Bo' });
    click(q(el, '#btn-settings'));
    click(q(el, '#btn-settings-concede'));
    space();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctl.acts).toEqual([]);
    no(el);
    click(q(el, '#btn-settings-close'));
    space();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctl.acts).toEqual([{ t: 'passPriority' }]);
  });

  it('the Ancient and two landscapes: a wrong count is said in the dialog, not with the browser\'s alert', () => {
    let s = humanMainPhase();
    let l1: CardInstance;
    let l2: CardInstance;
    [s, l1] = take(s, HUMAN, 'landscape', 'battlefield');
    [s, l2] = take(s, HUMAN, 'landscape', 'battlefield');
    const { ctl, el } = openLocal(s);
    const before = ctl.state;
    click(q(el, '#btn-rituals'));
    click(q(el, '#btn-ritual-sac-ancient'));
    const check = (id: string) => { (q(el, `.sac-land-cb[value="${id}"]`) as unknown as HTMLInputElement).checked = true; };
    check(l1.id);
    click(q(el, '#btn-sac-ancient-confirm'));
    expect(nativeAlert).not.toHaveBeenCalled();
    expect(q(el, '#sac-ancient-overlay [role="alert"]')?.textContent).toBe('It costs 2 landscapes, and you have ticked 1.');
    expect(ctl.state).toBe(before);

    // The dialog stays open: the second landscape, and the sacrifice goes through.
    check(l2.id);
    click(q(el, '#btn-sac-ancient-confirm'));
    expect(q(el, '#sac-ancient-overlay')).toBeNull();
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(sacAncientAndLandscapes(before, HUMAN, [l1.id, l2.id])));
  });

  it('online, concede on yes sends the concede', async () => {
    const s = startedOnline();
    const ctl = new FakeOnlineController(s, ANN);
    const el = openOnline(ctl, { opponentName: 'Bo' });
    click(q(el, '#btn-settings'));
    click(q(el, '#btn-settings-concede'));
    // The question is gone at once, before the move comes back.
    yes(el);
    expect(q(el, '#game-question')).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctl.acts).toEqual([{ t: 'concede' }]);
    expect(ctl.state.winner).toBe(BO);
  });
});

describe('the Ancient picker', () => {
  const picker = () => createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });

  it('against Willow, Back goes straight back', () => {
    const { el } = openLocal(genesis());
    expect(q(el, '#btn-picker-back')!.textContent).toBe('← Back');
    click(q(el, '#btn-picker-back'));
    expect(navs).toEqual(['lobby']);
    expect(q(el, '#game-question')).toBeNull();
  });

  it('online, Leave match asks first: Stay keeps the picker, Leave goes to the lobby', () => {
    const ctl = new FakeOnlineController(picker(), ANN);
    const el = openOnline(ctl, { opponentName: 'Bo' });
    click(q(el, '#btn-picker-back'));
    expect(question(el)).toEqual({ title: 'Leave this match?', yes: 'Leave', no: 'Stay' });
    expect(q(el, '.dialog-text')!.textContent).toMatch(/ends as no contest/);
    no(el);
    expect(question(el)).toBeNull();
    expect(q(el, '.ancient-selection-screen')).not.toBeNull();
    expect(navs).toEqual([]);

    click(q(el, '#btn-picker-back'));
    yes(el);
    expect(navs).toEqual(['lobby']);
  });

  it('online, after the pick the question says what staying away costs; it goes when the board comes', async () => {
    const ctl = new FakeOnlineController(picker(), ANN);
    const el = openOnline(ctl, { opponentName: 'Bo' });
    click(q(el, '.ancient-select-card[data-id="misty_isle"]'));
    await vi.advanceTimersByTimeAsync(0);
    click(q(el, '#btn-picker-back'));
    expect(q(el, '.dialog-text')!.textContent).toMatch(/staying away loses it/);
    ctl.arrive(BO, { t: 'selectAncient', defId: 'nest_of_swarm' });
    expect(q(el, '.ancient-selection-screen')).toBeNull();
    expect(q(el, '#game-question')).toBeNull();
    expect(navs).toEqual([]);
  });

  it('has no words on how an Ancient is used', () => {
    const { el } = openLocal(genesis());
    expect(q(el, '.ancient-selection-subtitle')).toBeNull();
    expect(q(el, '.ancient-selection-screen')!.textContent).not.toMatch(/your Ancient, then|Touch and hold|leaves the game/);
  });

  it('stands under a night sky that goes on through every drawing, until the board comes', async () => {
    const painting = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');
    const ctl = new FakeOnlineController(picker(), ANN);
    const el = openOnline(ctl, { opponentName: 'Bo' });
    const sky = q(el, '.night-sky');
    expect(sky).not.toBeNull();
    expect(el.firstElementChild, 'behind the rest').toBe(sky);
    click(q(el, '.ancient-select-card[data-id="misty_isle"]'));
    await vi.advanceTimersByTimeAsync(0);
    expect(q(el, '.ancient-selection-subtitle')!.textContent).toBe('Waiting for Bo to choose…');
    expect(el.firstElementChild).toBe(sky);
    await vi.advanceTimersByTimeAsync(200);
    expect(painting.mock.contexts).toContain(sky);

    ctl.arrive(BO, { t: 'selectAncient', defId: 'nest_of_swarm' });
    expect(q(el, '.night-sky')).toBeNull();
    painting.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(painting.mock.contexts, 'painted on, where nobody sees it').not.toContain(sky);
    painting.mockRestore();
  });

  it('with the animations off it stands still, sky and all', () => {
    const timers = () => {
      const { el } = openLocal(genesis());
      const before = vi.getTimerCount();
      const still = el.classList.contains('is-still');
      screen!.destroy();
      expect(q(el, '.night-sky')).toBeNull();
      return { still, sky: before - vi.getTimerCount() };
    };
    const moving = timers();
    setMotion(false);
    const quiet = timers();
    expect([moving.still, quiet.still]).toEqual([false, true]);
    expect(moving.sky - quiet.sky, "the sky's own timer").toBe(1);
  });

  it.each(['against Willow', 'online'])('%s the hand stands under the Ancients, and nothing of the other one', (kind) => {
    const online = kind === 'online';
    const s = online ? picker() : genesis();
    const el = online ? openOnline(new FakeOnlineController(s, ANN), { opponentName: 'Bo' }) : openLocal(s).el;
    const shown = [...el.querySelectorAll<HTMLElement>('.ancient-selection-screen .card')].map(c => c.dataset.id);
    expect(shown).toHaveLength(7);
    expect(shown).toEqual(getPlayerState(s, online ? ANN : HUMAN).hand.map(c => c.id));
    expect(q(el, '.ancient-selection-grid')!.nextElementSibling).toBe(q(el, '.ancient-selection-hand'));
  });

  it('a finger\'s tap on a card of the hand says what it does, and then the Ancient can be chosen', () => {
    const { ctl, el } = openLocal(genesis());
    const [first] = getPlayerState(ctl.state, HUMAN).hand;
    tap(q(el, `.ancient-selection-hand .card[data-id="${first.id}"]`));
    vi.advanceTimersByTime(SHEET_GUARD_MS);
    expect(q(el, '#card-sheet-title')!.textContent).toBe(CARD_DEFS[first.defId].name);
    expect(q(el, '.card-sheet-desc')!.textContent).toBe(CARD_DEFS[first.defId].description);
    expect(items(el)).toEqual([]);
    click(q(el, '#btn-sheet-close'));
    expect(q(el, '#card-sheet')).toBeNull();
    click(q(el, '.ancient-select-card[data-id="misty_isle"]'));
    expect(q(el, '.ancient-selection-screen')).toBeNull();
  });
});

// ── The card action sheet ────────────────────────────────────────────────────────────────────

const pointer = (target: Element, type: string, init: PointerEventInit = {}) =>
  target.dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, pointerId: 7, isPrimary: true, pointerType: 'touch', clientX: 40, clientY: 40, ...init,
  }));

/**
 * Touch and hold `card` until the sheet opens, then lift. The board is drawn again under the
 * finger, so the lift and the click a browser may send after it land on the sheet; the click
 * must not count. Then wait out the sheet's guard.
 */
function hold(el: HTMLElement, card: HTMLElement | null, init: PointerEventInit = {}): void {
  expect(card, 'card to hold').not.toBeNull();
  pointer(card!, 'pointerdown', init);
  vi.advanceTimersByTime(LONG_PRESS_MS);
  const under = q(el, '#card-sheet') ?? el;
  pointer(under, 'pointerup', init);
  under.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  vi.advanceTimersByTime(SHEET_GUARD_MS);
}

/** A finger's tap: down, up, click. */
function tap(card: HTMLElement | null): void {
  expect(card, 'card to tap').not.toBeNull();
  pointer(card!, 'pointerdown');
  pointer(card!, 'pointerup');
  card!.click();
}

/** The sheet's items by their labels, or null without a sheet. */
const items = (el: HTMLElement) => {
  const sheet = q(el, '#card-sheet');
  return sheet && [...sheet.querySelectorAll<HTMLElement>('.card-sheet-item')].map(b => seen(b));
};
const choose = (el: HTMLElement, item: string) => click(q(el, `#card-sheet .card-sheet-item[data-item="${item}"]`));
const landscapeEl = (el: HTMLElement, id: string) => q(el, `#my-landscapes .card[data-id="${id}"]`);
const ancientEl = (el: HTMLElement, s: GameState) => q(el, `.player-area .ancient-col .card[data-id="${getPlayerState(s, HUMAN).ancient!.id}"]`);

/** A main phase with two landscapes in play. */
function withLandscapes(ancient?: string): { s: GameState; land: CardInstance } {
  let s = humanMainPhase(ancient);
  let land: CardInstance;
  [s, land] = take(s, HUMAN, 'landscape', 'battlefield');
  [s] = take(s, HUMAN, 'landscape', 'battlefield');
  return { s, land };
}

describe('the card action sheet', () => {
  it('touch and hold a landscape: its Sacrifice gives +1 WP', () => {
    const { s, land } = withLandscapes();
    const { ctl, el } = openLocal(s);
    const before = ctl.state;
    hold(el, landscapeEl(el, land.id));
    expect(items(el)).toEqual(['[flame] Sacrifice (+1 WP)', '[ritual] Add to ritual', '[info] Card details']);
    expect(q(el, '#card-sheet-title')!.textContent).toBe('Landscape');
    choose(el, 'sacrifice-landscape');
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(sacrificeLandscape(before, HUMAN, land.id)));
    expect(getPlayerState(ctl.state, HUMAN).willPower).toBe(getPlayerState(before, HUMAN).willPower + 1);
    expect(q(el, '#card-sheet')).toBeNull();
  });

  it('the click after the hold is not a tap, and the hold does not raise the browser\'s menu', () => {
    const { s, land } = withLandscapes();
    const { ctl, el } = openLocal(s);
    const card = landscapeEl(el, land.id)!;
    pointer(card, 'pointerdown');
    // Android's context menu (to the board a right-click, which opens the box at once) is the browser's, not the game's.
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    card.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
    expect(ctl.state).toBe(s);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    const sheet = q(el, '#card-sheet')!;
    pointer(sheet, 'pointerup');
    sheet.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    vi.advanceTimersByTime(SHEET_GUARD_MS);
    // The click that ended the hold did not close the sheet (a press beside it would).
    expect(q(el, '#card-sheet')).not.toBeNull();
    expect(ctl.state).toBe(s);
  });

  it('a mouse\'s hold and click do not open it; its right-click does, with the details, without the browser\'s menu, and at once', () => {
    const { s, land } = withLandscapes();
    const { ctl, el } = openLocal(s);
    const card = landscapeEl(el, land.id)!;
    pointer(card, 'pointerdown', { pointerType: 'mouse' });
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);
    pointer(card, 'pointerup', { pointerType: 'mouse' });
    card.click();
    expect(q(el, '#card-sheet')).toBeNull();
    pointer(card, 'pointerdown', { pointerType: 'mouse', button: 2 });
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    card.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
    expect(ctl.state).toBe(s);
    expect(q(el, '#card-sheet .card-sheet-desc')).not.toBeNull();
    expect(items(el)).toEqual(['[flame] Sacrifice (+1 WP)', '[ritual] Add to ritual']);
    // A mouse's button leaves no second press behind: the box takes the first one.
    choose(el, 'sacrifice-landscape');
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(sacrificeLandscape(s, HUMAN, land.id)));
  });

  it('a finger that moves (scrolls) or lifts early does not open it', () => {
    const { s, land } = withLandscapes();
    const { el } = openLocal(s);
    const card = landscapeEl(el, land.id)!;
    pointer(card, 'pointerdown');
    pointer(card, 'pointermove', { clientX: 40, clientY: 52 });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(q(el, '#card-sheet')).toBeNull();
    pointer(card, 'pointerup');
    pointer(card, 'pointerdown');
    vi.advanceTimersByTime(LONG_PRESS_MS - 50);
    pointer(card, 'pointerup');
    vi.advanceTimersByTime(100);
    expect(q(el, '#card-sheet')).toBeNull();
  });

  it('a tap opens it on cards without a tap action (landscape, Ancient, ritual zone), not on the hand', () => {
    let s = humanMainPhase();
    let land: CardInstance;
    let inZone: CardInstance;
    [s, land] = take(s, HUMAN, 'landscape', 'battlefield');
    [s, inZone] = take(s, HUMAN, 'landscape', 'ritualZone');
    const { ctl, el } = openLocal(s);
    tap(landscapeEl(el, land.id));
    expect(items(el)).not.toBeNull();
    vi.advanceTimersByTime(SHEET_GUARD_MS);
    click(q(el, '#btn-sheet-close'));
    expect(q(el, '#card-sheet')).toBeNull();

    tap(ancientEl(el, s));
    expect(items(el)).toEqual(['[ancient] Use Ancient', '[info] Card details']);
    vi.advanceTimersByTime(SHEET_GUARD_MS);
    click(q(el, '#btn-sheet-close'));

    const before = ctl.state;
    tap(q(el, `#ritual-zone .card[data-id="${inZone.id}"]`));
    vi.advanceTimersByTime(SHEET_GUARD_MS);
    expect(items(el)).toContain('[return] Return from ritual');
    choose(el, 'ritual-remove');
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(removeFromRitualZone(before, HUMAN, inZone.id)));

    // A hand card's tap is still its tap (it plays, selects or does nothing as before): no sheet.
    tap(q(el, '#hand-cards .hand-card'));
    expect(q(el, '#card-sheet')).toBeNull();
  });

  it.each(['landscape', 'merfolk'])('two of one name in the ritual zone (%s): the sheet of either takes the card for both', (defId) => {
    let s = humanMainPhase();
    let first: CardInstance;
    [s, first] = take(s, HUMAN, defId, 'ritualZone');
    [s] = take(s, HUMAN, defId, 'ritualZone');
    const { ctl, el } = openLocal(s);
    tap(q(el, `#ritual-zone .card[data-id="${first.id}"]`));
    vi.advanceTimersByTime(SHEET_GUARD_MS);
    expect(items(el)).toEqual(['[draw] Draw a card for both', '[return] Return from ritual', '[info] Card details']);
    choose(el, 'ritual-draw');
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(ritualDraw(s, HUMAN)));
  });

  it('Add to ritual gives what the drop on the ritual zone gives', () => {
    const { s, land } = withLandscapes();
    const { ctl, el } = openLocal(s);
    hold(el, landscapeEl(el, land.id));
    choose(el, 'ritual-add');
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(addToRitualZone(s, HUMAN, land)));
  });

  it('a click on the Ancient opens its box without using it, and its Use Ancient gives what the finger\'s gives', () => {
    const viaMouse = (() => {
      const { ctl, el } = openLocal(humanMainPhase());
      vi.advanceTimersByTime(LONG_PRESS_MS + SHEET_GUARD_MS);
      const before = ctl.state;
      click(ancientEl(el, ctl.state));
      expect(ctl.state).toBe(before);
      expect(items(el)).toContain('[ancient] Use Ancient');
      choose(el, 'use-ancient');
      const state = ctl.state;
      screen!.destroy();
      return state;
    })();
    const { ctl, el } = openLocal(humanMainPhase());
    hold(el, ancientEl(el, ctl.state));
    choose(el, 'use-ancient');
    expect(getPlayerState(ctl.state, HUMAN).ancient).toBeNull();
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(viaMouse));
  });

  it('Use Ancient opens Smoldering Volcano\'s target picker, and Cavern of the See\'s question before the hand', () => {
    let opened = openLocal(humanMainPhase('smoldering_volcano'));
    hold(opened.el, ancientEl(opened.el, opened.ctl.state));
    choose(opened.el, 'use-ancient');
    expect([...opened.el.querySelectorAll('.overlay .dialog-title')].map(t => seen(t))).toEqual(['[volcano] Smoldering Volcano']);
    screen!.destroy();

    opened = openLocal(humanMainPhase('cavern_of_the_see'));
    hold(opened.el, ancientEl(opened.el, opened.ctl.state));
    expect(items(opened.el)!.filter(i => i === '[ancient] Use Ancient')).toHaveLength(1);
    choose(opened.el, 'use-ancient');
    expect(q(opened.el, '#card-sheet')).toBeNull();
    expect(question(opened.el)).toEqual({ title: '[search] Use Cavern of the See?', yes: 'Look', no: 'Cancel' });
    expect(q(opened.el, '#cavern-overlay')).toBeNull();
    yes(opened.el);
    expect(q(opened.el, '#cavern-overlay')).not.toBeNull();
  });

  /** The human's main phase with these cards as their hand. */
  function holding(...defIds: string[]): { s: GameState; hand: CardInstance[] } {
    let s = withPlayer(humanMainPhase(), HUMAN, p => ({ ...p, hand: [] }));
    for (const defId of defIds) [s] = take(s, HUMAN, defId, 'hand');
    return { s, hand: getPlayerState(s, HUMAN).hand };
  }

  it('Discard 3, draw 1 opens the form with the card ticked', () => {
    const { s, hand: [, pondus] } = holding('merfolk', 'pondus', 'spike');
    const { el } = openLocal(s);
    hold(el, q(el, `#hand-cards .card[data-id="${pondus.id}"]`));
    // Nothing else to do with a being of the hand here but play it: what it says is open at once.
    expect(items(el)).toEqual(['[play] Play it', '[discard] Discard 3, draw 1']);
    expect(q(el, '.card-sheet-desc')).not.toBeNull();
    choose(el, 'discard-three');
    expect(q(el, '#card-sheet')).toBeNull();
    expect([...el.querySelectorAll<HTMLInputElement>('#discard-three-overlay input:checked')].map(b => b.value)).toEqual([pondus.id]);
  });

  it('a Cancel is exiled for a new Ancient', () => {
    const { s, hand: [cancel] } = holding('cancel');
    const { ctl, el } = openLocal(s);
    hold(el, q(el, `#hand-cards .card[data-id="${cancel.id}"]`));
    expect(items(el)).toContain('[ancient] Exile it for a new Ancient');
    choose(el, 'exile-cancel');
    expect(getPlayerState(ctl.state, HUMAN)).toMatchObject({ exile: [{ id: cancel.id }], needsNewAncient: true });
    expect(q(el, '.btn-ancient-choice')).not.toBeNull();
  });

  it('it says what a card costs now: a second Grow of a turn twice as much', () => {
    const { s, hand: [grow] } = holding('grow');
    const line = (state: GameState) => {
      const { el } = openLocal(state);
      hold(el, q(el, `#hand-cards .card[data-id="${grow.id}"]`));
      const said = [q(el, '.card-sheet-line')!.textContent, q(el, `#hand-cards .card[data-id="${grow.id}"] .card-cost`)!.textContent];
      screen!.destroy();
      return said;
    };
    expect(line(s)).toEqual(['Spell · 3 WP', '3WP']);
    expect(line(withPlayer(s, HUMAN, p => ({ ...p, castThisTurn: ['grow'] })))).toEqual(['Spell · 6 WP', '6WP']);
    screen = null;
  });

  it('Attack and Don\'t attack give what a click on the being gives', () => {
    let s = humanMainPhase();
    let being: CardInstance;
    [s, being] = take(s, HUMAN, 'merfolk', 'battlefield');
    s = { ...s, phase: 'combat', combatStep: 'attackers' };
    const viaMouse = (() => {
      const { ctl, el } = openLocal(s);
      click(q(el, `#my-being-zone .card[data-id="${being.id}"]`));
      const state = ctl.state;
      screen!.destroy();
      return state;
    })();
    expect(getPlayerState(viaMouse, HUMAN).attackers).toEqual([being.id]);
    const { ctl, el } = openLocal(s);
    hold(el, q(el, `#my-being-zone .card[data-id="${being.id}"]`));
    expect(items(el)).toContain('[attack] Attack');
    choose(el, 'attack');
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(viaMouse));
    hold(el, q(el, `#attack-zone .card[data-id="${being.id}"]`));
    expect(items(el)).toContain("[hand] Don't attack");
    expect(items(el)).not.toContain('[attack] Attack');
    choose(el, 'no-attack');
    expect(getPlayerState(ctl.state, HUMAN).attackers).toEqual([]);
  });

  it("Don't block takes back what a click on the being and then on its attacker gave", () => {
    let s = humanMainPhase();
    let mine: CardInstance;
    let theirs: CardInstance;
    [s, mine] = take(s, HUMAN, 'merfolk', 'battlefield');
    [s, theirs] = take(s, WILLOW, 'merfolk', 'battlefield');
    s = withPlayer({ ...s, currentTurn: WILLOW, priorityPlayer: HUMAN, phase: 'combat', combatStep: 'blocks' }, WILLOW, p => ({ ...p, attackers: [theirs.id] }));
    const { ctl, el } = openLocal(s);
    click(q(el, `#my-being-zone .card[data-id="${mine.id}"]`));
    click(q(el, `#opp-being-zone .card[data-id="${theirs.id}"]`));
    expect(getPlayerState(ctl.state, HUMAN).blockers).toEqual({ [mine.id]: theirs.id });
    hold(el, q(el, `.card[data-id="${mine.id}"]`));
    expect(items(el)).toContain("[hand] Don't block");
    choose(el, 'no-block');
    expect(getPlayerState(ctl.state, HUMAN).blockers).toEqual({});
  });

  it('Card details: the card\'s text; the opponent\'s cards show only that', () => {
    const { s, land } = withLandscapes();
    const { el } = openLocal(s);
    hold(el, landscapeEl(el, land.id));
    choose(el, 'details');
    expect(q(el, '.card-sheet-desc')!.textContent).not.toBe('');
    // The other items stay; "Card details" itself is open.
    expect(items(el)).toEqual(['[flame] Sacrifice (+1 WP)', '[ritual] Add to ritual']);
    click(q(el, '#btn-sheet-close'));

    const theirs = getPlayerState(s, WILLOW).ancient!;
    hold(el, q(el, `.opponent-area .card[data-id="${theirs.id}"]`));
    expect(q(el, '#card-sheet-title')!.textContent).toBe('Misty Isle (opponent)');
    expect(items(el)).toEqual([]);
    expect(q(el, '.card-sheet-desc')).not.toBeNull();
  });

  it('a press right after it opened (the second tap of a double tap) chooses nothing', () => {
    const { s, land } = withLandscapes();
    const { ctl, el } = openLocal(s);
    tap(landscapeEl(el, land.id));
    choose(el, 'sacrifice-landscape');
    expect(ctl.state).toBe(s);
    expect(q(el, '#card-sheet')).not.toBeNull();
    vi.advanceTimersByTime(SHEET_GUARD_MS);
    choose(el, 'sacrifice-landscape');
    expect(ctl.state).not.toBe(s);
  });

  it('under the sheet Space does not pass; Escape closes it', async () => {
    const s = startedOnline();
    const ctl = new FakeOnlineController(s, s.currentTurn);
    const el = openOnline(ctl, { opponentName: 'Bo' });
    const mine = getPlayerState(s, s.currentTurn).ancient!;
    hold(el, q(el, `.player-area .card[data-id="${mine.id}"]`));
    expect(q(el, '#card-sheet')).not.toBeNull();
    space();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctl.acts).toEqual([]);
    q(el, '#btn-sheet-close')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(q(el, '#card-sheet')).toBeNull();
  });

  it('online it offers what the reducer accepts online, and the move goes out as the mouse\'s would', async () => {
    let s = startedOnline();
    const me = s.currentTurn;
    s = { ...s, phase: 'play1', priorityPlayer: me };
    let land: CardInstance;
    [s, land] = take(s, me, 'landscape', 'battlefield');
    [s] = take(s, me, 'landscape', 'battlefield');
    const ctl = new FakeOnlineController(s, me);
    const el = openOnline(ctl, { opponentName: 'Bo' });
    hold(el, q(el, `#my-landscapes .card[data-id="${land.id}"]`));
    choose(el, 'sacrifice-landscape');
    await vi.advanceTimersByTimeAsync(0);
    expect(ctl.acts).toEqual([{ t: 'sacrificeLandscape', cardId: land.id }]);
  });

  it('stays current: it closes when its card leaves the board, and when the match ends', () => {
    let s = startedOnline();
    const me = s.currentTurn;
    let land: CardInstance;
    [s, land] = take(s, me, 'landscape', 'battlefield');
    const ctl = new FakeOnlineController(s, me);
    const el = openOnline(ctl, { opponentName: 'Bo' });
    hold(el, q(el, `#my-landscapes .card[data-id="${land.id}"]`));
    expect(q(el, '#card-sheet')).not.toBeNull();
    ctl.snapshot(withPlayer(ctl.state, me, p => ({ ...p, battlefield: p.battlefield.filter(c => c.id !== land.id) })));
    expect(q(el, '#card-sheet')).toBeNull();

    hold(el, q(el, `.player-area .card[data-id="${getPlayerState(s, me).ancient!.id}"]`));
    expect(q(el, '#card-sheet')).not.toBeNull();
    ctl.arrive(me === ANN ? BO : ANN, { t: 'concede' });
    expect(q(el, '#card-sheet')).toBeNull();
    expect(q(el, '#win-overlay')).not.toBeNull();
  });

  it('a hold under way ends with the screen', () => {
    const { s, land } = withLandscapes();
    const { el } = openLocal(s);
    pointer(landscapeEl(el, land.id)!, 'pointerdown');
    screen!.destroy();
    screen = null;
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(q(el, '#card-sheet')).toBeNull();
  });
});
