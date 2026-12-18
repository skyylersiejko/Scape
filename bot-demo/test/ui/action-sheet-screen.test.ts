// @vitest-environment happy-dom
// The game screen's touch and small-screen changes (p1-mobile), tested through the screen as a
// player meets them: the pause overlay's Resume, the names in the online log.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../src/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { LocalBotController } from '../../src/match/LocalBotController';
import { BotGameScreen } from '../../src/screens/BotGameScreen';
import type { GameScreenOptions } from '../../src/screens/GameScreen';
import { BOT, FakeOnlineController, HOSTILE, HUMAN, SEED, T, genesis, mount, user } from '../match/local/fakes';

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

function openLocal(state: GameState): { ctl: LocalBotController; el: HTMLElement } {
  const ctl = new LocalBotController(state, HUMAN, { now: () => Date.now() });
  screen = new BotGameScreen(user(), () => {}, { controller: ctl });
  return { ctl, el: mount(screen.getElement()) };
}

function openOnline(ctl: FakeOnlineController, opts: Omit<GameScreenOptions, 'controller'> = {}): HTMLElement {
  screen = new BotGameScreen(user(ctl.viewerUid), () => {}, { controller: ctl, ...opts });
  return mount(screen.getElement());
}

const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);
const click = (el: HTMLElement | null) => { expect(el, 'element to click').not.toBeNull(); el!.click(); };
const logLines = (el: HTMLElement) => [...el.querySelectorAll('.game-log-entry')].map(e => e.textContent ?? '');

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  vi.stubGlobal('confirm', () => true);
  vi.stubGlobal('alert', () => {});
  localStorage.clear();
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
