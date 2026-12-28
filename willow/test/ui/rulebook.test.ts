// @vitest-environment happy-dom
// The rulebook on every page (ui/Rulebook.ts): where the shell's one button stands, and that a board, which has a Rules
// tab of its own, has none until its result lies over it; the book that it opens, with its search and without a game;
// Escape, a tap beside it, its close button, Back and another page close it, and the keyboard goes back to the button;
// its step in the browser's history, of which nothing is left; and Play Online's window under it hears no key meanwhile.
// Every online route: test/shell/routes.test.ts. That the button lies on nothing, and Back in a real browser: the
// mobile browser suite (test/e2e/mobile/).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { addRulebook, onBookStep } from '../../src/ui/Rulebook';
import { SignInWindow } from '../../src/ui/signInWindow';
import { el } from '../../src/ui/dom';

const net = vi.hoisted(() => ({
  /** What fetching the Rules tab waits for, or fails with. */
  code: (async () => {}) as () => Promise<void>,
}));
vi.mock('../../src/ui/RulesTab', async (importOriginal) => {
  await net.code();
  return importOriginal();
});

const $ = <E extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<E>(selector);
/** The page's changes are followed a moment after them. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const button = () => $('#btn-rulebook')!;
const panel = () => $('#rulebook #rules-panel');
const press = (key: string, on: EventTarget = document.activeElement ?? document.body) =>
  on.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

/** Presses the button and waits for the book. */
async function open(): Promise<void> {
  button().click();
  await vi.waitFor(() => expect(panel()?.hidden).toBe(false));
}

let app: HTMLElement;

/** The app with nothing in it but `page`. */
async function start(page?: HTMLElement): Promise<void> {
  app = el('div', { attrs: { id: 'app' } });
  document.body.replaceChildren(app);
  addRulebook(app);
  if (page) app.append(page);
  await settled();
}

// The code is fetched once, so this comes before any other test that opens the book.
it('a book that cannot be fetched says so, and the next press tries again', async () => {
  await start(el('div', { class: 'start-screen' }));
  net.code = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module'));
  button().click();
  expect($('#rulebook')!.textContent).toBe('Loading…');
  await vi.waitFor(() => expect($('#rulebook')!.textContent).toBe("The rulebook couldn't be loaded. Reload the app and try again."));
  $('#rulebook p')!.click(); // there is nothing else in it to press
  expect($('#rulebook')).toBeNull();

  net.code = async () => {};
  await open();
  press('Escape');
});

describe('the button', () => {
  beforeEach(() => start());

  it('is a real button with a name, and says what it opens', async () => {
    app.append(el('div', { class: 'start-screen' }));
    await settled();
    expect([button().tagName, button().getAttribute('type'), button().textContent, button().getAttribute('aria-haspopup')]).toEqual(['BUTTON', 'button', 'Rulebook', 'dialog']);
  });

  it.each([
    ['the lobby, before what is at the end of its bar', '<div class="lobby-screen"><nav class="navbar lobby-navbar"><div class="lobby-bar-end"><i></i></div></nav></div>', '.lobby-bar-end', 0],
    ['the friends', '<header class="friends-screen-bar"><i></i></header>', '.friends-screen-bar', 1],
    ['the staff\'s tabs', '<div class="admin-screen"><nav class="navbar"><i></i></nav></div>', '.navbar', 1],
    ['a page with a card', '<div class="page"><main class="page-card"><i></i></main></div>', '.page-card', 1],
    ['the picker, which scrolls', '<div class="game-screen"><div class="ancient-selection-screen"><i></i></div></div>', '.ancient-selection-screen', 1],
    ['Play Online\'s window, not the start screen behind it', '<div class="start-screen"></div><div id="signin-window"><i></i></div>', '#signin-window', 1],
    ['any other page', '<div class="message-screen"></div>', '#app', 1],
  ])('stands on %s', async (_, html, place, at) => {
    app.innerHTML = html;
    await settled();
    expect(document.querySelectorAll('#btn-rulebook')).toHaveLength(1);
    expect(button().parentElement).toBe($(place));
    expect([...$(place)!.children].indexOf(button())).toBe(at);
  });

  it('is put back when the page has drawn itself anew', async () => {
    for (const name of ['one', 'two', 'three']) {
      app.innerHTML = `<div class="page"><main class="page-card" id="${name}"></main></div>`;
      await settled();
      expect(button().parentElement!.id).toBe(name);
    }
  });

  it('is not on a board, which has its Rules tab, until the result lies over both', async () => {
    app.innerHTML = '<div class="game-screen"><div class="ancient-selection-screen"></div></div>';
    await settled();
    await open();
    // The Ancients are chosen: the board, and the player looks at it.
    $('.game-screen')!.innerHTML = '<div class="game-area"></div><div class="rules-tab"></div>';
    await settled();
    expect([$('#btn-rulebook'), $('#rulebook')]).toEqual([null, null]);
    for (const result of ['win-overlay', 'no-contest-overlay']) {
      $('.game-screen')!.innerHTML = `<div class="rules-tab"></div><div class="overlay" id="${result}"></div>`;
      await settled();
      expect(button().parentElement!.id).toBe(result);
    }
  });
});

describe('the book', () => {
  beforeEach(async () => {
    await start(el('div', { class: 'start-screen' }));
    button().focus();
  });
  afterEach(() => window.dispatchEvent(new HashChangeEvent('hashchange'))); // it closes

  it('is the board\'s Rules panel, with the keyboard in its search, and nothing in it can be formed', async () => {
    await open();
    expect($('#rulebook')!.getAttribute('aria-label')).toBe('Rulebook');
    expect(document.activeElement).toBe($('#rules-search'));
    const all = document.querySelectorAll('#rules-list .rules-entry').length;
    expect(all).toBeGreaterThan(50);
    expect(document.querySelectorAll('#rules-list .is-now')).toHaveLength(0);
    $<HTMLInputElement>('#rules-search')!.value = 'priority';
    $('#rules-search')!.dispatchEvent(new Event('input', { bubbles: true }));
    expect(document.querySelectorAll('#rules-list .rules-entry').length).toBeLessThan(all);
  });

  it.each([
    ['Escape', () => press('Escape')],
    ['a tap beside it', () => $('#rulebook')!.click()],
    ['its close button', () => $('#btn-rules-close')!.click()],
    ['Back', () => history.back()],
  ])('%s closes it on the same page, and the keyboard is back on the button', async (_, close) => {
    const page = location.href;
    await open();
    expect([location.href, onBookStep()]).toEqual([page, true]);
    close();
    expect($('#rulebook')).toBeNull();
    expect(document.activeElement).toBe(button());
    expect([location.href, onBookStep()]).toEqual([page, false]); // Back leaves the page now, as it did before
    await open(); // and it opens again
    expect(document.activeElement).toBe($('#rules-search'));
  });

  it('a page loaded anew with the book open is not left on the book\'s step', async () => {
    history.pushState({ rulebook: true }, ''); // what the browser keeps
    await start(el('div', { class: 'start-screen' }));
    expect([$('#rulebook'), onBookStep()]).toEqual([null, false]);
  });

  it('a tap in it does not', async () => {
    await open();
    $('#rules-show-ritual')!.click();
    $('#rules-list')!.click();
    expect($('#rules-show-ritual')!.getAttribute('aria-pressed')).toBe('true');
    expect(panel()!.hidden).toBe(false);
  });

  it('closes when the player goes to another page', async () => {
    await open();
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect($('#rulebook')).toBeNull();
  });

  it('keeps every key from the page behind it: Escape closes the book, and only then the window', async () => {
    const [closed, heard] = [vi.fn(), vi.fn()];
    const frame = new SignInWindow({ title: el('h1', { attrs: { id: 'title' } }, 'Play Online'), content: el('input'), onContinue: () => {}, onClose: closed });
    document.addEventListener('keydown', heard);
    try {
      app.replaceChildren(frame.element);
      await settled();
      expect(button().parentElement).toBe($('#signin-window'));
      await open();
      // Tab stays the browser's: the window would put the keyboard back into itself.
      expect(press('Tab')).toBe(true);
      expect(document.activeElement).toBe($('#rules-search'));
      expect(press('Escape')).toBe(false);
      expect([$('#rulebook'), closed.mock.calls.length, heard.mock.calls.length]).toEqual([null, 0, 0]);
      // The button is one of the window's own: Tab goes from it to the window's first control.
      expect(document.activeElement).toBe(button());
      press('Tab');
      expect(document.activeElement).toBe($('#signin-window input'));
      press('Escape');
      expect(closed).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('keydown', heard);
      frame.destroy();
    }
  });
});

describe('the pages without a server', () => {
  /** What opens the rules here. The board has two of its own, for its two sizes, of which it shows one. */
  const ways = () => [
    ...[...document.querySelectorAll('#btn-rulebook')].map(() => 'the button'),
    ...($('.game-screen > .rules-tab') && !$('.game-screen > .overlay') ? ['the board'] : []),
  ];

  beforeAll(async () => {
    vi.stubEnv('VITE_FB_MODE', '');
    location.hash = '';
    document.body.innerHTML = '<div id="app"></div>';
    await import('../../src/main');
  });

  it('a page that comes while the book is open takes its step in the history', async () => {
    await settled();
    await open();
    const replace = vi.spyOn(location, 'replace');
    $('#btn-play')!.click(); // as when a match begins
    await vi.waitFor(() => expect($('#rulebook')).toBeNull());
    await settled();
    expect(replace.mock.calls).toEqual([['#/willow']]);
    expect([location.hash, onBookStep()]).toEqual(['#/willow', false]);
    replace.mockRestore();
    location.hash = '';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await vi.waitFor(() => expect($('#btn-play')).not.toBeNull());
  });

  it('each has one way to the rules: the start, a message, the picker, the board, the result', async () => {
    await settled();
    expect(ways()).toEqual(['the button']);
    location.hash = '#/lobby';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await settled();
    expect([$('#online-message') !== null, ways()]).toEqual([true, ['the button']]);

    location.hash = '#/willow';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await vi.waitFor(() => expect($('.ancient-select-card')).not.toBeNull());
    await settled();
    expect(ways()).toEqual(['the button']);

    $('.ancient-select-card')!.click();
    await vi.waitFor(() => expect($('#btn-settings')).not.toBeNull());
    await settled();
    expect(ways()).toEqual(['the board']);

    for (const id of ['btn-settings', 'btn-settings-concede', 'btn-question-confirm']) $(`#${id}`)!.click();
    await vi.waitFor(() => expect($('#win-overlay')).not.toBeNull());
    await settled();
    expect(ways()).toEqual(['the button']);
    expect(button().parentElement!.id).toBe('win-overlay');
  });
});
