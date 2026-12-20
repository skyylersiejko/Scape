// @vitest-environment happy-dom
// The space bar on the match screen (src/ui/keyboard.ts): it passes priority, and a button, a box or a
// list that the player went to with the keyboard keeps it. A button that was clicked with the mouse
// gives the focus back. What a browser then does with the key is tested in a real one
// (test/e2e/board/keyboard.e2e.test.ts): here a press that nobody took reads "left alone".
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../src/types';
import type { Uid } from '../../src/game/actions/types';
import { GameScreen } from '../../src/screens/GameScreen';
import { P1, P2 } from '../reducer/fixtures';
import { position, type Spec } from '../legal/positions';
import { FakeOnlineController, T, mount } from '../match/local/fakes';
import { tap } from '../ui/chat-fixtures';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';

const seated = (spec: Spec, me: Uid, them: Uid): GameState =>
  JSON.parse(JSON.stringify(position({ turn: 'me', ...spec }, P1)).replaceAll(`"${P1}"`, `"${me}"`).replaceAll(`"${P2}"`, `"${them}"`)) as GameState;

let screen: GameScreen | null = null;

function open(spec: Spec = {}) {
  const ctl = new FakeOnlineController(seated(spec, ANN, BO), ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  const el = mount(screen.getElement());
  const $ = (sel: string) => {
    const found = el.querySelector<HTMLElement>(sel);
    expect(found, sel).not.toBeNull();
    return found!;
  };
  return { ctl, el, $, sent: () => ctl.acts.map((move) => move.t) };
}

/** The key where the focus is: 'taken' when the page has kept it from what had the focus. */
const space = (): 'taken' | 'left alone' =>
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true })) ? 'left alone' : 'taken';

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  localStorage.clear();
});
afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.useRealTimers();
});

describe('the space bar', () => {
  it('passes priority, wherever on the board the pointer was last', () => {
    const { sent } = open();
    expect(document.activeElement).toBe(document.body);
    expect([space(), sent()]).toEqual(['taken', ['passPriority']]);
  });

  it('is for the button that has the focus, and nothing is passed', () => {
    const { $, sent } = open();
    $('#btn-settings').focus();
    expect([space(), sent()]).toEqual(['left alone', []]);
  });

  it('after a click with the mouse it passes again: the button has given the focus back', () => {
    const { ctl, $, sent } = open({ me: { field: ['landscape'] } });
    ctl.mode = { refuse: 'not now' }; // the answer is on its way, so the button is still there
    const button = $('#btn-end-turn');
    tap(button);
    expect([button.isConnected, document.activeElement === document.body]).toEqual([true, true]);
    expect([space(), sent()]).toEqual(['taken', ['endTurn', 'passPriority']]);
  });

  it('a button pressed with a key keeps the focus', () => {
    const { ctl, $ } = open({ me: { field: ['landscape'] } });
    ctl.mode = { refuse: 'not now' };
    const button = $('#btn-end-turn');
    button.focus();
    button.click(); // as Enter does it: detail is 0
    expect(document.activeElement).toBe(button);
  });

  it('is for the list, the box and the button of a dialog', async () => {
    const { $, sent } = open({ me: { field: ['insect', 'insect'], yard: ['merfolk'] } });
    $('#btn-rituals').click();
    await vi.advanceTimersByTimeAsync(0);
    $('#btn-ritual-cultivate').click();
    await vi.advanceTimersByTimeAsync(0);
    for (const sel of ['#cultivate-yard-select', '.sac-being-cb', '#btn-cultivate-confirm']) {
      $(sel).focus();
      expect([document.activeElement === $(sel), space()], sel).toEqual([true, 'left alone']);
    }
    expect(sent()).toEqual([]);
  });

  it('is typed in a field, wherever on the page that stands', () => {
    const { sent } = open();
    const fields = [document.createElement('input'), document.createElement('textarea'), document.createElement('div')];
    fields[2].setAttribute('contenteditable', 'true');
    for (const field of fields) {
      document.body.append(field);
      field.focus();
      expect([document.activeElement === field, space()], field.tagName).toEqual([true, 'left alone']);
    }
    expect(sent()).toEqual([]);
  });

  it('closes the turn popup', () => {
    const { ctl, el, sent } = open({ turn: 'opp' });
    ctl.snapshot({ ...ctl.state, currentTurn: ANN });
    expect(el.querySelector('#turn-popup-overlay')).not.toBeNull();
    expect(space()).toBe('taken');
    expect([el.querySelector('#turn-popup-overlay'), sent()]).toEqual([null, []]);
  });

  it('a click with the mouse in an open dialog leaves the focus there', async () => {
    const { $ } = open();
    $('#btn-settings').click();
    await vi.advanceTimersByTimeAsync(0);
    const button = document.createElement('button');
    $('.overlay .dialog').append(button);
    tap(button);
    expect(document.activeElement).toBe(button);
  });
});
