// The Rules tab at the left edge of the play area, in every game (styles/rules.css). It opens a panel over the
// left of the board with a search through the rule book of scapecg.com, the rituals and the cards
// (ui/rulesLookup.ts). The stack and Pass Priority, at the right, stay in view and in use, and the panel stays
// open while the game goes on. "?" opens it with the keyboard in the search; Esc, its close button or the tab
// close it. A phone has no room for the tab: the book button in the board's top bar opens the panel over the
// whole screen (screens/GameScreen.ts).
//
// The screen's owner may put one more tab under it (SideTab: an online match's Chats tab, ui/ChatDock.ts). Its
// handle stands under the Rules handle and its panel opens in the same place; one of the two panels is open at
// a time.
//
// The board is drawn anew at every move. The tab is no part of it: the screen keeps this element through every
// drawing, so that a search being typed keeps its words, its caret and the keyboard.
import '../styles/rules.css';
import { el, say } from './dom';
import { iconEl, iconUrl, type IconName } from './icons';
import { find, formable, marked, wordsOf, type Entry, type EntryKind, type Now, type Recipe } from './rulesLookup';

type Show = 'all' | EntryKind;
const SHOWS: ReadonlyArray<readonly [show: Show, words: string]> = [['all', 'All'], ['ritual', 'Rituals'], ['rule', 'Rules'], ['card', 'Cards']];

/** What the screen tells the tab. */
export interface RulesHost {
  /** The game as the player has it now; null once it is over, when nothing more is formed. */
  now(): Now | null;
  /** Something over the board has the keyboard (a dialog, a window): "?" is not for the tab then. */
  busy(): boolean;
}

/** A tab under the Rules tab, from the screen's owner (an online match's Chats tab). */
export interface SideTab {
  /** Under the Rules handle, on the wide board. */
  readonly handle: HTMLElement;
  /** In the Rules panel's place. Its class has side-panel. */
  readonly panel: HTMLElement;
  /** The small board's button in its top bar, where there is no room for the handle; the screen puts it there at every drawing. */
  readonly barButton: HTMLElement;
  readonly isOpen: boolean;
  toggle(byKeyboard: boolean): void;
  close(): void;
  /** `opened` is called whenever its panel opens, so that the Rules panel closes. */
  attached(opened: () => void): void;
  /** The screen is going: the tab leaves it. */
  dispose(): void;
}

/** Whether a key pressed on `target` is typed into it. */
const typing = (target: EventTarget | null): boolean =>
  target instanceof Element && target.matches('input, select, textarea, [contenteditable]');

/** A finger is the pointer: the keyboard that a search field brings up would cover the panel. */
const byFinger = (): boolean => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

/** Every icon the list can show: the cards of each ritual, and the mark of one that can be formed now. */
const listIcons = (): Set<IconName> => new Set<IconName>(['check', ...find([]).flatMap(e => e.recipe.flatMap(card => (card === 'or' ? [] : [card.icon])))]);
/** Those icons, fetched with the first tab of the page and kept, so that the panel's first opening finds them there. */
let fetchedIcons: readonly HTMLImageElement[] | null = null;

/** The pieces of `text` with the words of a search marked. */
const withMarks = (text: string, words: readonly string[]): Array<string | HTMLElement> =>
  marked(text, words).map(([piece, mark]) => (mark ? el('mark', null, piece) : piece));

/** A ritual's cards as icons, in their order. A card by its name or power has it written beside the icon. */
const recipeEl = (recipe: Recipe, words: readonly string[]): HTMLElement => el('p', { class: 'rules-recipe' },
  recipe.map(card => (card === 'or'
    ? el('span', { class: 'rules-or' }, 'or')
    : el('span', { class: 'rules-card', attrs: { title: card.words } },
      iconEl(card.icon, { size: 32, label: card.named ? undefined : card.words }),
      card.named && el('span', { class: 'rules-card-name' }, withMarks(card.words, words))))));

/** An entry of the list: what it is, its name, a ritual's cards, its words, and whether the player can form it now. */
const entryEl = (entry: Entry, words: readonly string[], now: boolean): HTMLElement => el('article', { class: ['rules-entry', `is-${entry.kind}`, now && 'is-now'] },
  el('p', { class: 'rules-meta' }, withMarks(entry.meta, words)),
  entry.title && el('h3', { class: 'rules-name' }, withMarks(entry.title, words)),
  entry.recipe.length > 0 && recipeEl(entry.recipe, words),
  el('p', { class: 'rules-text' }, withMarks(entry.text, words)),
  now && el('p', { class: 'rules-now' }, iconEl('check'), ' You can form it now.'));

export class RulesTab {
  /** The tab and its panel, which the screen keeps through the board's drawings. */
  readonly element: HTMLElement;
  private readonly handle: HTMLButtonElement;
  /** The handles: the Rules handle, and a SideTab's under it. */
  private readonly handles: HTMLElement;
  private readonly panel: HTMLElement;
  private side: SideTab | null = null;
  private readonly search: HTMLInputElement;
  private readonly chips: ReadonlyMap<Show, HTMLButtonElement>;
  private readonly list: HTMLElement;
  private show: Show = 'all';
  /** The rituals that the player can form now, as the list marks them: taken afresh after a move, not at every key. */
  private can: ReadonlySet<string> = new Set();

  constructor(private readonly host: RulesHost) {
    this.handle = el('button', {
      class: 'rules-handle',
      attrs: { id: 'btn-rules-tab', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'rules-panel', title: 'Rules (?)' },
      on: { click: (e) => this.toggle(e.detail === 0) },
    }, iconEl('book'), el('span', { class: 'rules-handle-words' }, 'Rules'));
    this.search = el('input', {
      attrs: { id: 'rules-search', type: 'search', placeholder: 'Search rules, rituals, cards', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Search the rules' },
      on: { input: () => this.draw() },
    });
    const chips = SHOWS.map(([show, words]) => [show, el('button', {
      class: 'rules-chip',
      attrs: { id: `rules-show-${show}`, type: 'button', 'aria-pressed': String(show === this.show) },
      on: { click: () => this.showOnly(show) },
    }, words)] as const);
    this.chips = new Map(chips);
    this.list = el('div', { class: 'rules-list', attrs: { id: 'rules-list' } });
    this.panel = el('aside', { class: 'rules-panel side-panel pixel-box', attrs: { id: 'rules-panel', 'aria-label': 'Rules', hidden: true } },
      el('div', { class: 'rules-head' },
        el('h2', { class: 'rules-title' }, iconEl('book'), ' Rules'),
        el('button', { class: 'rules-close', attrs: { id: 'btn-rules-close', type: 'button', title: 'Close (Esc)' }, on: { click: () => this.close() } },
          iconEl('close', { label: 'Close the rules' }))),
      el('label', { class: 'rules-search' }, iconEl('search'), this.search),
      el('div', { class: 'rules-chips', attrs: { role: 'group', 'aria-label': 'Show' } }, chips.map(([, chip]) => chip)),
      this.list,
      el('p', { class: 'rules-foot' }, 'The rule book of scapecg.com, word for word.', el('span', { class: 'rules-esc' }, ' Esc closes.')));
    this.handles = el('div', { class: 'rules-handles' }, this.handle);
    this.element = el('div', { class: 'rules-tab' }, this.handles, this.panel);
    document.addEventListener('keydown', this.onKey);
    // The list is made when the panel opens, as it is the whole rule book; only its icons come now.
    fetchedIcons ??= [...listIcons()].map(name => Object.assign(new Image(), { src: iconUrl(name) }));
  }

  /** Puts `side`'s handle under the Rules handle and its panel in the Rules panel's place. */
  attach(side: SideTab): void {
    this.side = side;
    this.handles.append(side.handle);
    this.element.append(side.panel);
    side.attached(() => this.close());
  }

  get isOpen(): boolean {
    return !this.panel.hidden;
  }

  /** Opens the panel, with the keyboard in its search unless a finger opened it. */
  open(byKeyboard: boolean): void {
    if (!this.isOpen) {
      this.side?.close();
      this.panel.hidden = false;
      this.element.classList.add('is-open');
      this.handle.setAttribute('aria-expanded', 'true');
      this.can = this.formable();
      this.draw();
    }
    if (byKeyboard || !byFinger()) this.search.focus();
  }

  /** Closes the panel. Its search keeps its words for the next time. The keyboard, if it was in the panel, goes to the tab. */
  close(): void {
    if (!this.isOpen) return;
    const active = document.activeElement;
    const inside = active instanceof HTMLElement && this.panel.contains(active);
    if (inside) active.blur();
    this.panel.hidden = true;
    this.element.classList.remove('is-open');
    this.handle.setAttribute('aria-expanded', 'false');
    // A phone has no tab: there the keyboard goes nowhere.
    if (inside && (this.handle.checkVisibility?.() ?? true)) this.handle.focus();
  }

  toggle(byKeyboard: boolean): void {
    if (this.isOpen) this.close();
    else this.open(byKeyboard);
  }

  /** After a move: the marks of the rituals that can be formed now. A move that changes none of them leaves the list as it is. */
  update(): void {
    if (!this.isOpen) return;
    const can = this.formable();
    if (key(can) === key(this.can)) return;
    this.can = can;
    this.draw();
  }

  /** Takes the tab's key away from the page: the game is left. */
  dispose(): void {
    document.removeEventListener('keydown', this.onKey);
  }

  private readonly onKey = (e: KeyboardEvent): void => {
    // A dialog has taken its own Escape. While the Ancients are picked the tab isn't on the screen.
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || !this.element.isConnected) return;
    if (e.key === 'Escape' && this.isOpen) {
      e.preventDefault();
      this.close();
    } else if (e.key === '?' && !typing(e.target) && !this.host.busy()) {
      e.preventDefault();
      this.open(true);
    }
  };

  private showOnly(show: Show): void {
    this.show = show;
    for (const [one, chip] of this.chips) chip.setAttribute('aria-pressed', String(one === show));
    this.draw();
  }

  private formable(): Set<string> {
    const now = this.host.now();
    return now ? formable(now) : new Set();
  }

  /** The list for the search's words and the chip that is on, and each chip's count. */
  private draw(): void {
    const words = wordsOf(this.search.value);
    const found = find(words);
    for (const [show, chip] of this.chips) {
      const n = show === 'all' ? found.length : found.filter(e => e.kind === show).length;
      say(chip, `${SHOWS.find(([one]) => one === show)![1]} · ${n}`);
    }
    const shown = found.filter(e => this.show === 'all' || e.kind === this.show);
    this.list.replaceChildren(...(shown.length > 0
      ? shown.map(e => entryEl(e, words, e.kind === 'ritual' && this.can.has(e.title)))
      : [el('p', { class: 'rules-none' }, 'Nothing here has all of these words.')]));
  }
}

const key = (names: ReadonlySet<string>): string => [...names].sort().join('|');
