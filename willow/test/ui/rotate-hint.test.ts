// @vitest-environment happy-dom
// The board on a phone: the hint to turn a phone held upright and the zoom lock.
// Whether the hint shows is the stylesheet's (a phone's board, held upright): the browser suite
// (test/e2e/mobile) sees it on the devices; here, what the screen does with it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../src/types';
import { LocalController } from '../../src/match/LocalController';
import { QUIET_PASS_DELAY_MS } from '../../src/match/autoPassSetting';
import { GameScreen } from '../../src/screens/GameScreen';
import { PLAY_ANYWAY_KEY, lockZoom } from '../../src/ui/RotateHint';
import { WILLOW, HUMAN, T, genesis, mount } from '../match/local/fakes';

/** Both Ancients chosen through the reducer, then (test setup) the human's play 1 with priority. */
function humanMainPhase(): GameState {
  const ctl = new LocalController(genesis(), HUMAN, { now: () => T });
  ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, WILLOW);
  return { ...ctl.state, currentTurn: HUMAN, priorityPlayer: HUMAN, phase: 'play1', combatStep: 'none' };
}

const ZOOMABLE = 'width=device-width, initial-scale=1.0, viewport-fit=cover';
let screens: GameScreen[] = [];

function open(state: GameState): { ctl: LocalController; el: HTMLElement } {
  const ctl = new LocalController(state, HUMAN, { now: () => Date.now() });
  const screen = new GameScreen(() => {}, { controller: ctl });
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
  it('is on the board, not on the Ancient picker, and stays through renders', () => {
    const { el } = open(genesis());
    vi.advanceTimersByTime(0); // Willow has chosen hers.
    expect(hint(el)).toBeNull();
    el.querySelector<HTMLElement>('.ancient-select-card')!.click();
    expect(el.querySelector('.center-turn-label')).not.toBeNull();
    const shown = hint(el)!;
    expect(shown.hidden).toBe(false);
    expect(shown.getAttribute('role')).toBe('note'); // a line on the board, no dialog over it
    expect(shown.textContent).toContain('Turn your phone sideways');
    expect(shown.textContent).toContain('your clock keeps running');
    // The next render draws the board anew: the same hint is back on it.
    el.querySelector<HTMLElement>('#btn-settings')!.click();
    expect(hint(el)).toBe(shown);
  });

  it('never pauses: the player\'s 30 s window runs out beside it', () => {
    const { ctl, el } = open(humanMainPhase());
    expect(hint(el)!.hidden).toBe(false);
    expect(el.querySelector('#priority-timer')!.textContent).toBe('30s · you');
    vi.advanceTimersByTime(29_999);
    expect([ctl.state.phase, ctl.state.priorityPlayer]).toEqual(['play1', HUMAN]);
    // The pass is made for the player, and the phase moves on once Willow has passed too.
    vi.advanceTimersByTime(1);
    expect(ctl.state.priorityPlayer).toBe(WILLOW);
    vi.advanceTimersByTime(QUIET_PASS_DELAY_MS);
    expect(ctl.state.phase).not.toBe('play1');
  });

  it('is gone when the game is over: the result is all there is to see', () => {
    const { el } = open(humanMainPhase());
    expect(hint(el)!.hidden).toBe(false);
    for (const button of ['#btn-settings', '#btn-settings-concede', '#btn-question-confirm']) el.querySelector<HTMLElement>(button)!.click();
    expect([el.querySelector('#win-overlay') !== null, hint(el)]).toEqual([true, null]);
  });

  it('its OK hides it, for the next board of the session too', () => {
    const { el } = open(humanMainPhase());
    const ok = el.querySelector<HTMLElement>('#btn-rotate-anyway')!;
    expect(ok.textContent).toBe('OK');
    ok.click();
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
    const { el } = open(genesis());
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
