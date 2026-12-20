// @vitest-environment happy-dom
// The start screen's Willow widget asks and tells in the game's own dialog (ui/CardActionSheet.ts),
// never with the browser's confirm() or alert(), which stop the page's clocks (retention §6.5):
// before a reset, and when a file to load is not a model. The game's settings do the same
// (test/match/local/screen-local.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WillowAI } from '../../src/game/ai';
import { StartScreen } from '../../src/screens/StartScreen';

const actions = { onStart: vi.fn(), onPlayOnline: vi.fn() };
let screen: StartScreen | null = null;
/** The browser's own dialogs: none of them may open. */
const native = vi.fn();
/** What the file dialog gives when the Load button opens it. */
let picked = '';

function open(): void {
  screen = new StartScreen(actions);
  document.body.replaceChildren(screen.getElement());
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const games = () => /Games\s*(\d+)/.exec($('#willow-widget')!.textContent!)![1];
/** The dialog on screen: its title, its line and its buttons, or null. */
const dialog = () => {
  const box = $('#game-question');
  return box && {
    title: box.querySelector('.game-question-title')!.textContent,
    body: box.querySelector('.game-question-body')!.textContent,
    buttons: [...box.querySelectorAll('button')].map((b) => b.textContent),
  };
};

/** A model that has learned from `n` games. */
function learned(n: number): string {
  const model = JSON.parse(new WillowAI().exportModel());
  return JSON.stringify({ ...model, gp: n });
}

beforeEach(() => {
  native.mockClear();
  vi.stubGlobal('alert', native);
  vi.stubGlobal('confirm', native);
  vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
    Object.defineProperty(this, 'files', { value: [new File([picked], 'willow.json')] });
    this.onchange!(new Event('change'));
  });
  new WillowAI().importModel(learned(3));
});

afterEach(() => {
  expect(native).not.toHaveBeenCalled();
  screen?.destroy();
  screen = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the start screen's Willow widget", () => {
  it('asks before a reset: no keeps the model, yes resets it', () => {
    open();
    expect(games()).toBe('3');
    $('#btn-w-reset')!.click();
    expect(dialog()).toEqual({
      title: 'Reset all Willow learning data?', body: 'This cannot be undone.', buttons: ['Cancel', 'Reset'],
    });
    // The no button has the focus, so Enter never resets by accident.
    expect(document.activeElement?.id).toBe('btn-question-cancel');
    $('#btn-question-cancel')!.click();
    expect(dialog()).toBeNull();
    expect(games()).toBe('3');

    // Escape and a press beside the dialog are a no too.
    $('#btn-w-reset')!.click();
    $('#btn-question-cancel')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(dialog()).toBeNull();
    $('#btn-w-reset')!.click();
    $('#game-question')!.click();
    expect(dialog()).toBeNull();
    expect(games()).toBe('3');

    $('#btn-w-reset')!.click();
    $('#btn-question-confirm')!.click();
    expect(dialog()).toBeNull();
    expect(games()).toBe('0');
    expect(new WillowAI().getStats().gamesPlayed).toBe(0);
  });

  it('says so in one button when a file is not a model, and keeps the one she had', async () => {
    open();
    picked = '{"v":0}';
    $('#btn-w-import')!.click();
    await vi.waitFor(() => expect(dialog()).toEqual({
      title: 'Invalid or incompatible Willow model file.', body: 'Willow keeps the model she had.', buttons: ['OK'],
    }));
    expect(document.activeElement?.id).toBe('btn-question-confirm');
    $('#btn-question-confirm')!.click();
    expect(dialog()).toBeNull();
    expect(games()).toBe('3');
  });

  it.each([
    ['a part that is empty', { qt: null }],
    ['a part that is missing', { lp: undefined }],
    ['a part of another kind', { gp: 'many' }],
    ['a damaged entry', { lp: [null] }],
  ])('refuses a damaged file (%s); what is damaged in the browser itself counts as no model', async (_name, damage) => {
    open();
    picked = JSON.stringify({ ...JSON.parse(learned(7)), ...damage });
    $('#btn-w-import')!.click();
    await vi.waitFor(() => expect(dialog()?.title).toBe('Invalid or incompatible Willow model file.'));
    $('#btn-question-confirm')!.click();
    expect(games()).toBe('3');
    screen!.destroy();

    for (const key of Object.keys(localStorage)) localStorage.setItem(key, picked);
    open();
    expect(games()).toBe('0');
  });

  it('loads a model without a word, as before', async () => {
    open();
    picked = learned(7);
    $('#btn-w-import')!.click();
    await vi.waitFor(() => expect(games()).toBe('7'));
    expect(dialog()).toBeNull();
  });
});
