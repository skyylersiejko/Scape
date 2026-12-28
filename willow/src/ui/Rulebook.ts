// The rulebook on every page: one button, which the shell keeps (main.ts), and the book that it opens. The book is the
// board's own Rules panel with its search (ui/RulesTab.ts), here without a game: nothing in it can be formed now. It
// is fetched when the button is pressed first.
//
// No screen knows of the button. It stands in the bar that a page has, else at the top right of what the page shows,
// and it is put back when a screen has drawn itself anew. A board has its Rules tab: there the button is gone, until
// the result lies over the board and over that tab.
//
// The open book has a step of its own in the browser's history, on the same address: Back closes the book, and not the
// page under it with, say, a running search.
import { part } from '../parts/part';
import '../styles/rulebook.css';
import { el } from './dom';
import { iconEl } from './icons';
import type { RulesTab } from './RulesTab';

/** The result of a game, over its board. */
const RESULT = '#win-overlay, #no-contest-overlay';
/** What the button stands in: the first of these on the page. On any other page, the app itself. */
const PLACES = [
  '#signin-window', '.lobby-bar-end', '.friends-screen-bar', '.admin-screen .navbar', '.page-card', '.ancient-selection-screen', '.start-screen',
] as const;

/** Whether the history stands on the open book's step. The router (main.ts) puts the next page in its place. */
export const onBookStep = (): boolean => (history.state as { readonly rulebook?: unknown } | null)?.rulebook === true;

/** Puts the button on whatever page `app` shows, from now on. Before the first screen: its keys come before a window's. */
export function addRulebook(app: HTMLElement): void {
  if (onBookStep()) history.back(); // the page was loaded anew with the book open
  const rules = part(() => import('./RulesTab'));
  let tab: RulesTab | null = null;

  const button = el('button', {
    attrs: { id: 'btn-rulebook', type: 'button', title: 'Rulebook', 'aria-haspopup': 'dialog' },
    on: { click: () => open() },
  }, iconEl('book'), el('span', { class: 'rulebook-word' }, 'Rulebook'));
  const book = el('dialog', {
    class: 'rulebook',
    attrs: { id: 'rulebook', 'aria-label': 'Rulebook' },
    on: {
      // Beside the book is the dialog itself. Its close button has closed the tab by now.
      click: ({ target }) => { if (target === book || !tab?.isOpen) book.close(); },
      close: () => {
        tab?.close();
        book.remove(); // a board has a panel with the same ids
        if (onBookStep()) history.back(); // a moment later: a route changed in the same task as a close would be undone
        button.focus();
      },
    },
  });
  const say = (words: string): void => book.replaceChildren(el('p', { class: 'rulebook-says pixel-box', attrs: { role: 'status' } }, words));

  function open(): void {
    if (book.open) return;
    document.body.append(book);
    book.showModal();
    history.pushState({ rulebook: true }, '');
    if (tab) {
      tab.open(false);
      return;
    }
    say('Loading…');
    rules.load().then((here) => {
      tab ??= new here.RulesTab({ now: () => null, busy: () => true });
      book.replaceChildren(tab.element);
      if (book.open) tab.open(false);
    }, () => say("The rulebook couldn't be loaded. Reload the app and try again."));
  }

  function place(): void {
    const at = app.querySelector(RESULT)
      ?? (app.querySelector('.game-screen > .rules-tab') ? null : PLACES.map((one) => app.querySelector(one)).find((one) => one !== null) ?? app);
    if (at === button.parentElement) return;
    if (at === null) {
      button.remove();
      book.close(); // the game has begun
    } else if (at.matches('.lobby-bar-end')) {
      at.prepend(button);
    } else {
      at.append(button);
    }
  }

  // While the book is open the page behind it hears no key: Escape closes the book, and not the window under it.
  window.addEventListener('keydown', (event) => {
    if (!book.open) return;
    event.stopImmediatePropagation();
    if (event.key !== 'Escape') return;
    event.preventDefault();
    book.close();
  }, true);
  window.addEventListener('popstate', () => book.close());
  window.addEventListener('hashchange', () => book.close());
  new MutationObserver(place).observe(app, { childList: true, subtree: true });
}
