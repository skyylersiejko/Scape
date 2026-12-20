// @vitest-environment happy-dom
// The board on a phone (p1-mobile): the hint to turn a phone held upright and the zoom lock.
// Whether the hint shows is the stylesheet's (portrait, at most 600 px wide): the browser suite
// (test/e2e/mobile) sees it on the devices; here, what the screen does with it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../src/types';
import { LocalBotController } from '../../src/match/LocalBotController';
import { BotGameScreen } from '../../src/screens/BotGameScreen';
import { PLAY_ANYWAY_KEY, lockZoom } from '../../src/ui/RotateHint';
import { BOT, HUMAN, T, genesis, mount, user } from '../match/local/fakes';

/** Both Ancients chosen through the reducer, then (test setup) the human's play 1 with priority. */
function humanMainPhase(): GameState {
  const ctl = new LocalBotController(genesis(), HUMAN, { now: () => T });
  ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, BOT);
  return { ...ctl.state, currentTurn: HUMAN, priorityPlayer: HUMAN, phase: 'play1', combatStep: 'none' };
}

const ZOOMABLE = 'width=device-width, initial-scale=1.0, viewport-fit=cover';
let screens: BotGameScreen[] = [];

function open(state?: GameState): { ctl: LocalBotController | null; el: HTMLElement } {
  const ctl = state ? new LocalBotController(state, HUMAN, { now: () => Date.now() }) : null;
  const screen = new BotGameScreen(user(), () => {}, ctl ? { controller: ctl } : {});
  screens.push(screen);
  return { ctl, el: mount(screen.getElement()) };
}

const hint = (el: HTMLElement) => el.querySelector<HTMLElement>('.rotate-hint');
const viewport = () => document.querySelector<HTMLMetaElement>('meta[name="viewport"]')!.content;

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  sessionStorage.clear();
  localStorage.clear();
  document.head.innerHTML = `<meta name="viewport" content="${ZOOMABLE}">`;
});

afterEach(() => {
  for (const s of screens) s.destroy();
  screens = [];
  vi.useRealTimers();
});

describe('the rotate hint', () => {
  it('is over the board, not over the Ancient picker, and stays through renders', () => {
    const { el } = open();
    expect(hint(el)).toBeNull();
    el.querySelector<HTMLElement>('.ancient-select-card')!.click();
    expect(el.querySelector('.center-turn-label')).not.toBeNull();
    const shown = hint(el)!;
    expect(shown.hidden).toBe(false);
    expect(shown.textContent).toContain('Turn your phone sideways');
    expect(shown.textContent).toContain('your clock keeps running');
    // The next render draws the board anew: the same hint is back on it.
    el.querySelector<HTMLElement>('#btn-settings')!.click();
    expect(hint(el)).toBe(shown);
  });

  it('never pauses: the player\'s 30 s window runs out under it', () => {
    const { ctl, el } = open(humanMainPhase());
    expect(hint(el)!.hidden).toBe(false);
    expect(el.querySelector('#priority-timer')!.textContent).toBe('');
    vi.advanceTimersByTime(30_000);
    expect(ctl!.state.phase).toBe('play1');
    // The clock starts with the player's first window: a move, then the countdown runs out.
    el.querySelector<HTMLElement>('#btn-next-phase')!.click();
    const phase = ctl!.state.phase;
    vi.advanceTimersByTime(31_000);
    expect(ctl!.state.phase).not.toBe(phase);
  });

  it('is gone when the game is over: the result is all there is to see', () => {
    const { el } = open(humanMainPhase());
    expect(hint(el)!.hidden).toBe(false);
    for (const button of ['#btn-settings', '#btn-settings-concede', '#btn-question-confirm']) el.querySelector<HTMLElement>(button)!.click();
    expect([el.querySelector('#win-overlay') !== null, hint(el)]).toEqual([true, null]);
  });

  it('"Play anyway" hides it, for the next board of the session too', () => {
    const { el } = open(humanMainPhase());
    el.querySelector<HTMLElement>('#btn-rotate-anyway')!.click();
    expect(hint(el)!.hidden).toBe(true);
    expect(sessionStorage.getItem(PLAY_ANYWAY_KEY)).toBe('anyway');
    el.querySelector<HTMLElement>('#btn-settings')!.click();
    expect(hint(el)!.hidden).toBe(true);
    screens[0].destroy();
    screens = [];
    const next = open(humanMainPhase()).el;
    expect(hint(next)!.hidden).toBe(true);
  });
});

describe('zoom', () => {
  it('is taken away while a board is on screen and given back when it goes', () => {
    const { el } = open();
    expect(viewport()).toBe('width=device-width, initial-scale=1.0, viewport-fit=cover, maximum-scale=1.0, user-scalable=no');
    expect(el).toBeTruthy();
    screens[0].destroy();
    screens = [];
    expect(viewport()).toBe(ZOOMABLE);
  });

  it('comes back with the last board when two overlap (the next route opens first)', () => {
    const release = lockZoom();
    const again = lockZoom();
    release();
    expect(viewport()).toContain('user-scalable=no');
    release();
    expect(viewport()).toContain('user-scalable=no');
    again();
    expect(viewport()).toBe(ZOOMABLE);
  });
});
