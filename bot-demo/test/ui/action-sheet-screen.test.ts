// @vitest-environment happy-dom
// The game screen's touch and small-screen changes (p1-mobile), tested through the screen as a
// player meets them: the pause overlay's Resume, the names in the online log, the in-app questions
// (concede, sacrifice the Ancient, Last Breath) and the Ancient picker's way back.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import { createInitialGameState, getPlayerState, lastBreath, sacrificeAncient } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { LocalBotController } from '../../src/match/LocalBotController';
import { BotGameScreen } from '../../src/screens/BotGameScreen';
import type { GameScreenOptions } from '../../src/screens/GameScreen';
import {
  BOT, FakeOnlineController, HOSTILE, HUMAN, SEED, T, genesis, mount, stripBookkeeping, user, withPlayer,
} from '../match/local/fakes';

/** Test setup: move the first `defId` card from `uid`'s deck into `zone`. */
function take(s: GameState, uid: string, defId: string, zone: 'hand' | 'battlefield' | 'yard'): [GameState, CardInstance] {
  const card = getPlayerState(s, uid).deck.find(c => c.defId === defId);
  if (!card) throw new Error(`no ${defId} left in the deck`);
  return [withPlayer(s, uid, p => ({ ...p, deck: p.deck.filter(c => c.id !== card.id), [zone]: [...p[zone], card] })), card];
}

/** Both Ancients chosen through the reducer, then (test setup) the human's play 1 with priority. */
function humanMainPhase(): GameState {
  const ctl = new LocalBotController(genesis(), HUMAN, { now: () => T });
  ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, BOT);
  return { ...ctl.state, currentTurn: HUMAN, priorityPlayer: HUMAN, phase: 'play1', combatStep: 'none' };
}

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';

/** An online match between ANN and BO with both Ancients chosen (online rules). */
function startedOnline(): GameState {
  let s = createInitialGameState('match1', ANN, BO, 100, 100, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  return s;
}

let screen: BotGameScreen | null = null;
/** Where the screen asked to go (its nav callback). */
let navs: string[] = [];

function openLocal(state: GameState): { ctl: LocalBotController; el: HTMLElement } {
  const ctl = new LocalBotController(state, HUMAN, { now: () => Date.now() });
  screen = new BotGameScreen(user(), (to) => { navs.push(to); }, { controller: ctl });
  return { ctl, el: mount(screen.getElement()) };
}

function openOnline(ctl: FakeOnlineController, opts: Omit<GameScreenOptions, 'controller'> = {}): HTMLElement {
  screen = new BotGameScreen(user(ctl.viewerUid), (to) => { navs.push(to); }, { controller: ctl, ...opts });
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
    title: q(box, '.game-question-title')!.textContent,
    yes: q(box, '#btn-question-confirm')!.textContent,
    no: q(box, '#btn-question-cancel')!.textContent,
  };
};
const yes = (el: HTMLElement) => click(q(el, '#btn-question-confirm'));
const no = (el: HTMLElement) => click(q(el, '#btn-question-cancel'));
/** The browser's own dialogs: none of them may open. */
const nativeConfirm = vi.fn(() => true);

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  nativeConfirm.mockClear();
  vi.stubGlobal('confirm', nativeConfirm);
  vi.stubGlobal('alert', () => {});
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
  it('"Resume Game" starts the player\'s clock again, as the settings\' Resume does', () => {
    const { ctl, el } = openLocal(humanMainPhase());
    click(q(el, '#btn-settings'));
    click(q(el, '#btn-settings-pause'));
    expect(q(el, '#btn-pause-resume')).not.toBeNull();

    // Paused: no clock runs, the phase stays.
    vi.advanceTimersByTime(60_000);
    expect(ctl.state.phase).toBe('play1');
    expect(q(el, '#priority-timer')!.style.display).toBe('none');

    click(q(el, '#btn-pause-resume'));
    expect(q(el, '#btn-pause-resume')).toBeNull();
    expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 30s · you');
    // The 30 s window runs out and the phase moves on, as it does when nobody paused.
    vi.advanceTimersByTime(30_000);
    expect(ctl.state.phase).not.toBe('play1');
  });
});

describe('the online log', () => {
  const lines = (s: GameState) => ({
    ...s,
    log: [...s.log, `${ANN} drew 1 card(s).`, `--- Turn 2: ${BO} ---`, `${BO} played a Landscape.`],
  });

  it('names the players: the opponent by name, the viewer by their own name', () => {
    const ctl = new FakeOnlineController(startedOnline(), ANN);
    const el = openOnline(ctl, { opponentName: 'Bo', viewerName: 'Ann' });
    ctl.snapshot(lines(ctl.state));
    expect(logLines(el).slice(-3)).toEqual(['> Ann drew 1 card(s).', '> --- Turn 2: Bo ---', '> Bo played a Landscape.']);
    // The game's own log keeps the ids: only the drawing changes.
    expect(ctl.state.log.slice(-3)).toEqual([`${ANN} drew 1 card(s).`, `--- Turn 2: ${BO} ---`, `${BO} played a Landscape.`]);
  });

  it('calls the viewer "You" without a name, from either seat', () => {
    const ctl = new FakeOnlineController(startedOnline(), BO);
    const el = openOnline(ctl, { opponentName: 'Ann' });
    ctl.snapshot(lines(ctl.state));
    expect(logLines(el).slice(-3)).toEqual(['> Ann drew 1 card(s).', '> --- Turn 2: You ---', '> You played a Landscape.']);
  });

  it('draws a name as text', () => {
    const ctl = new FakeOnlineController(startedOnline(), ANN);
    const el = openOnline(ctl, { opponentName: HOSTILE });
    ctl.snapshot(lines(ctl.state));
    expect(logLines(el).at(-1)).toBe(`> ${HOSTILE} played a Landscape.`);
    expect(q(el, '#game-log img')).toBeNull();
  });

  it('a local game\'s log is drawn as written', () => {
    const { el } = openLocal(humanMainPhase());
    const state = humanMainPhase();
    expect(logLines(el)).toEqual(state.log.slice(-6).map(l => `> ${l}`));
  });
});

describe('the in-app questions', () => {
  it('concede asks in the game, not with the browser\'s confirm; Cancel keeps the game and the settings', () => {
    const { ctl, el } = openLocal(humanMainPhase());
    click(q(el, '#btn-settings'));
    click(q(el, '#btn-settings-concede'));
    expect(question(el)).toEqual({ title: '🏳 Concede this game?', yes: 'Concede', no: 'Cancel' });
    expect(nativeConfirm).not.toHaveBeenCalled();
    // The cancel button has the focus: Enter from the keyboard does not concede.
    expect(document.activeElement?.id).toBe('btn-question-cancel');

    no(el);
    expect(question(el)).toBeNull();
    expect(q(el, '#settings-overlay')).not.toBeNull();
    expect(ctl.state.winner).toBeFalsy();

    click(q(el, '#btn-settings-concede'));
    yes(el);
    expect(ctl.state.winner).toBe(BOT);
    expect(q(el, '#settings-overlay')).toBeNull();
    expect(q(el, '#game-question')).toBeNull();
    expect(q(el, '#win-overlay')).not.toBeNull();
  });

  it('Escape and a press beside the question are Cancel', () => {
    const { ctl, el } = openLocal(humanMainPhase());
    click(q(el, '#btn-settings'));
    click(q(el, '#btn-settings-concede'));
    q(el, '#btn-question-cancel')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(question(el)).toBeNull();
    click(q(el, '#btn-settings-concede'));
    click(q(el, '#game-question'));
    expect(question(el)).toBeNull();
    expect(ctl.state.winner).toBeFalsy();
  });

  it('a right-click on the Ancient asks before sacrificing it', () => {
    const { ctl, el } = openLocal(humanMainPhase());
    const ancient = getPlayerState(ctl.state, HUMAN).ancient!;
    const before = ctl.state;
    rightClick(q(el, `.player-area .ancient-col .card[data-id="${ancient.id}"]`));
    expect(question(el)).toEqual({ title: 'Sacrifice your Ancient?', yes: 'Sacrifice', no: 'Cancel' });
    no(el);
    expect(ctl.state).toBe(before);

    rightClick(q(el, `.player-area .ancient-col .card[data-id="${ancient.id}"]`));
    yes(el);
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(sacrificeAncient(before, HUMAN)));
    expect(getPlayerState(ctl.state, HUMAN).ancient).toBeNull();
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it('Last Breath asks, then exiles the yard', () => {
    let s = humanMainPhase();
    for (let i = 0; i < 10; i++) [s] = take(s, HUMAN, 'landscape', 'yard');
    const { ctl, el } = openLocal(s);
    const before = ctl.state;
    click(q(el, '#btn-last-breath'));
    expect(question(el)).toEqual({ title: '💀 Last Breath', yes: 'Last Breath', no: 'Cancel' });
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
  const picker = () => createInitialGameState('match1', ANN, BO, 100, 100, { seed: SEED, now: Date.now() });

  it('against Willow, Back goes straight back', () => {
    screen = new BotGameScreen(user(), (to) => { navs.push(to); });
    const el = mount(screen.getElement());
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
    expect(q(el, '#game-question-body')!.textContent).toMatch(/ends as no contest/);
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
    expect(q(el, '#game-question-body')!.textContent).toMatch(/staying away loses it/);
    ctl.arrive(BO, { t: 'selectAncient', defId: 'nest_of_swarm' });
    expect(q(el, '.ancient-selection-screen')).toBeNull();
    expect(q(el, '#game-question')).toBeNull();
    expect(navs).toEqual([]);
  });

  it('on a touch screen the subtitle says touch and hold', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)', media: query }));
    screen = new BotGameScreen(user(), () => {});
    const el = mount(screen.getElement());
    expect(q(el, '.ancient-selection-subtitle')!.textContent).toBe(
      'Touch and hold your Ancient during the game to use its ability. Choose wisely.');
  });
});
