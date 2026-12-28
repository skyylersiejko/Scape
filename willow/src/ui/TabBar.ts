// A row of tabs: the lobby's own (Play and what stands beside it) and the switch between the chat,
// friends and who is online. Where a bar sits and how it looks is the stylesheet's (lobby.css); this
// module is what it does: one tab is open, the arrow keys, Home and End move along them, and only
// the open one is in the Tab order, as a tab list has it.
import { el } from './dom';
import { iconEl, type IconName } from './icons';

export interface TabItem<T extends string> {
  readonly id: T;
  readonly label: string;
  /** What the tab says instead where there is little room (lobby.css says where). */
  readonly short?: string;
  /** Its picture, for where the word is small (lobby.css: a phone). */
  readonly icon?: IconName;
  /** The id of the element the tab shows; none when it shows several. */
  readonly controls?: string;
}

export interface TabBarOptions<T extends string> {
  /** Every tab the bar may have, in order. show() says which of them it has now. */
  readonly tabs: readonly TabItem<T>[];
  readonly selected: T;
  /** A tab was chosen (by a press, or by the keyboard). Not called for select(). */
  readonly onSelect: (id: T) => void;
  /** The bar's name for a screen reader. */
  readonly label: string;
  readonly class: string;
}

export class TabBar<T extends string> {
  readonly el: HTMLElement;
  private readonly buttons = new Map<T, HTMLButtonElement>();
  private selected: T;

  constructor(private readonly options: TabBarOptions<T>) {
    this.selected = options.selected;
    for (const { id, label, short, icon, controls } of options.tabs) {
      this.buttons.set(id, el('button', {
        class: 'lobby-tab',
        attrs: { type: 'button', role: 'tab', id: `lobby-tab-${id}`, 'aria-controls': controls, 'data-tab': id },
        on: {
          click: () => this.choose(id),
          keydown: (e) => this.key(e, id),
        },
      }, icon && iconEl(icon), short === undefined ? label : [el('span', { class: 'lobby-tab-long' }, label), el('span', { class: 'lobby-tab-short' }, short)]));
    }
    this.el = el('div', { class: options.class, attrs: { role: 'tablist', 'aria-label': options.label } }, [...this.buttons.values()]);
    this.show(options.tabs.map(({ id }) => id));
  }

  /** The tabs the bar has now. With fewer than two there is nothing to choose, and no bar. */
  show(ids: readonly T[]): void {
    for (const [id, button] of this.buttons) button.hidden = !ids.includes(id);
    this.el.hidden = this.ids().length < 2;
    this.paint();
  }

  /** Show `id` as the open tab (the lobby changed it itself): no onSelect. */
  select(id: T): void {
    if (!this.buttons.has(id)) return;
    this.selected = id;
    this.paint();
  }

  /** Puts the keyboard on the open tab. */
  focus(): void {
    this.buttons.get(this.selected)?.focus();
  }

  private ids(): T[] {
    return [...this.buttons].filter(([, button]) => !button.hidden).map(([id]) => id);
  }

  private choose(id: T): void {
    const changed = id !== this.selected;
    this.select(id);
    if (changed) this.options.onSelect(id);
  }

  private key(e: KeyboardEvent, from: T): void {
    const ids = this.ids();
    const at = ids.indexOf(from);
    const to = e.key === 'ArrowRight' ? ids[(at + 1) % ids.length]
      : e.key === 'ArrowLeft' ? ids[(at - 1 + ids.length) % ids.length]
      : e.key === 'Home' ? ids[0]
      : e.key === 'End' ? ids[ids.length - 1]
      : undefined;
    if (to === undefined) return;
    e.preventDefault();
    this.choose(to);
    this.buttons.get(to)?.focus();
  }

  /** One tab is selected and in the Tab order (a roving tabindex); the others are reached by arrows. */
  private paint(): void {
    for (const [id, button] of this.buttons) {
      const on = id === this.selected;
      button.setAttribute('aria-selected', String(on));
      button.tabIndex = on ? 0 : -1;
    }
  }
}
