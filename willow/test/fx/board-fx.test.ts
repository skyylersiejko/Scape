// @vitest-environment happy-dom
// Sounds and animations on the real game screen: what is played, that the settings switch them off, and that nothing
// that goes wrong in them stops a move.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../src/types';
import { getPlayerState } from '../../src/game/engine';
import { Synth } from '../../src/fx/synth';
import * as derived from '../../src/fx/derive';
import { setSound } from '../../src/fx/settings';
import { SOUNDS } from '../../src/fx/sounds';
import { GameScreen } from '../../src/screens/GameScreen';
import { P1 } from '../reducer/fixtures';
import { position, type Spec } from '../legal/positions';
import { DESKTOP, FakeOnlineController, HUMAN, PHONE, T, genesis, mount, windowSize } from '../match/local/fakes';

let screen: GameScreen | null = null;
let played: string[] = [];
let flown = 0;
function open(spec: Spec) {
  const ctl = new FakeOnlineController(JSON.parse(JSON.stringify(position({ turn: 'me', ...spec }, P1))) as GameState, P1);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  const el = mount(screen.getElement());
  const click = async (sel: string) => {
    el.querySelector<HTMLElement>(sel)!.click();
    await vi.advanceTimersByTimeAsync(0);
  };
  return { ctl, el, click };
}

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  localStorage.clear();
  [played, flown] = [[], 0];
  vi.spyOn(Synth.prototype, 'play').mockImplementation(name => { played.push(name); });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 10, top: 10, width: 70, height: 100 } as DOMRect);
  // Every mark is in one place here, so only what doesn't travel is drawn.
  HTMLElement.prototype.animate = function () { flown++; return {} as Animation; };
});
afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.restoreAllMocks();
  delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
  vi.useRealTimers();
});
const YARD: Spec = { me: { wp: 20, yard: [...Array<string>(10).fill('insect')], field: ['landscape'] }, opp: { field: ['landscape'] } };

describe('a move', () => {
  it('is heard and seen; the layer takes no part in the page', async () => {
    const t = open(YARD);
    await t.click('#btn-last-breath');
    await t.click('#btn-question-confirm');
    expect(getPlayerState(t.ctl.state, P1).willPower).toBe(1);
    expect(played).toEqual(expect.arrayContaining(['press', 'lastBreath']));
    expect(flown).toBeGreaterThan(0);
    expect(document.querySelector('.fx-layer')?.getAttribute('aria-hidden')).toBe('true');
    expect(document.querySelectorAll('.fx-layer [id], .fx-layer [data-id]')).toHaveLength(0);
    screen!.destroy();
    screen = null;
    expect(document.querySelector('.fx-layer')).toBeNull();
  });

  it('goes on when an effect fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(derived, 'derive').mockImplementation(() => { throw new Error('broken'); });
    HTMLElement.prototype.animate = () => { throw new Error('broken'); };
    const t = open(YARD);
    await t.click('#btn-last-breath');
    await t.click('#btn-question-confirm');
    expect(getPlayerState(t.ctl.state, P1).willPower).toBe(1);
    expect(t.el.querySelector('.my-wp-circle')!.textContent).toContain('1');
  });
});

it("on a phone's board a card flies from where it lay in the raised hand to its picture on the stack", async () => {
  windowSize(PHONE);
  try {
    // The top of each picture's flight (its middle less 51 px): the raised hand's card 499, the tucked one's 779, the stack's 199.
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
      const top = this.matches('.hand-card') ? (this.closest('.hand-up') ? 500 : 780) : this.matches('.stack-card-preview') ? 200 : 10;
      return { left: 10, top, width: 70, height: 100 } as DOMRect;
    });
    const flights: string[][] = [];
    HTMLElement.prototype.animate = function (frames) {
      flights.push((frames as Keyframe[]).map(f => /, (\d+)px/.exec(String(f.transform))?.[1] ?? ''));
      return {} as Animation;
    };
    const t = open({ me: { wp: 20, hand: ['grow'], field: ['landscape'] }, opp: { field: ['landscape'] } });
    t.el.querySelector('#hand-cards .card')!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
    expect(t.el.classList.contains('hand-up')).toBe(true);
    await t.click('#hand-cards .card');
    expect(t.ctl.state.stack).toHaveLength(1);
    expect(flights).toContainEqual(['499', '199']);
  } finally {
    windowSize(DESKTOP);
  }
});

describe('the starting jingle', () => {
  /** The Ancient choice of a match against Bo. */
  const choice = () => {
    screen = new GameScreen(() => {}, { controller: new FakeOnlineController(genesis(), HUMAN), opponentName: 'Bo' });
    return mount(screen.getElement());
  };
  const pressed = (hasBeenActive: boolean) => vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { userActivation: { hasBeenActive } }));
  afterEach(() => { vi.unstubAllGlobals(); });

  it('is la, so, do: three different notes', () => {
    expect(SOUNDS.opening.filter(voice => voice.wave === 'square').map(voice => voice.hz)).toEqual([880, 784, 1046.5]);
  });

  it('comes with the Ancients, once', async () => {
    pressed(true);
    const el = choice();
    expect(played, 'not before the Ancients are on the screen').toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(played).toEqual(['opening']);
    el.querySelector<HTMLElement>('.ancient-select-card')!.click();
    await vi.advanceTimersByTimeAsync(1000);
    expect(el.textContent, 'drawn anew').toContain('Waiting for Bo to choose');
    expect(played.filter(name => name === 'opening')).toHaveLength(1);
  });

  it('not with a board, not with the sounds off, not on a page that nobody has pressed, and not once the screen is left', async () => {
    const left = async (go: () => void, afterMs = 1000) => {
      go();
      await vi.advanceTimersByTimeAsync(afterMs);
      screen!.destroy();
    };
    await left(() => open(YARD));
    setSound(false);
    await left(choice);
    setSound(true);
    pressed(false);
    await left(choice);
    pressed(true);
    await left(choice, 50);
    await vi.advanceTimersByTimeAsync(1000);
    expect(played).toEqual([]);
  });
});

describe('the settings', () => {
  it('switch each off at once, keep it, and the volume goes on by a step', async () => {
    const t = open(YARD);
    await t.click('#btn-settings');
    await t.click('#btn-settings-volume');
    expect(t.el.querySelector('#btn-settings-volume')!.textContent).toContain('Volume: 3 of 4');
    await t.click('#btn-settings-motion');
    expect(t.el.classList.contains('is-still') || t.el.querySelector('.is-still') !== null).toBe(true);
    await t.click('#btn-settings-sound');
    expect(t.el.querySelector<HTMLButtonElement>('#btn-settings-volume')!.disabled).toBe(true);
    await t.click('#btn-settings-close');
    [played, flown] = [[], 0];
    await t.click('#btn-last-breath');
    await t.click('#btn-question-confirm');
    expect([getPlayerState(t.ctl.state, P1).willPower, played, flown]).toEqual([1, [], 0]);
  });
});

it('the keyboard stays on a setting that it has pressed', async () => {
  const t = open(YARD);
  await t.click('#btn-settings');
  for (const words of ['3 of 4', '4 of 4', '1 of 4']) {
    t.el.querySelector<HTMLElement>('#btn-settings-volume')!.focus();
    await t.click('#btn-settings-volume');
    expect([document.activeElement?.id, document.activeElement?.textContent?.includes(words)]).toEqual(['btn-settings-volume', true]);
  }
});

it('a match that catches up shows only its last move', async () => {
  const t = open(YARD);
  const fx = (screen as unknown as { fx: { change(c: derived.Change): () => void } }).fx;
  const { state } = t.ctl;
  const after = { ...state, p1State: { ...state.p1State, willPower: 19 } };
  for (let i = 0; i < 6; i++) fx.change({ before: state, after, move: { by: P1, action: { t: 'advancePhase' } }, events: [] })();
  await vi.advanceTimersByTimeAsync(0);
  expect(played).toEqual(['hit']);
});
