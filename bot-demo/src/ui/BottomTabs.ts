// The lobby's tabs on a narrow screen (p1-mobile; retention §6.4): Play, Players, Chat, Friends.
// Between 600 and 900 px they sit under the navbar; below 600 px they are a bar along the bottom
// edge, with Me, which opens the player's own profile. Where the bar sits is the stylesheet's
// (lobby.css); this module is the bar: tabs that say which one is open, and the keyboard's way
// along them (the arrow keys, Home and End), as a tab list has it.
import { el } from './dom';

export interface TabItem<T extends string> {
  readonly id: T;
  readonly label: string;
  /** The id of the element the tab shows. */
  readonly controls: string;
}

export interface BottomTabsOptions<T extends string> {
  readonly tabs: readonly TabItem<T>[];
  readonly selected: T;
  /** A tab was chosen (by a press, or by the keyboard). Not called for select(). */
  readonly onSelect: (id: T) => void;
  /** A button after the tabs that goes somewhere instead of showing a tab ("Me"). */
  readonly extra?: { readonly id: string; readonly label: string; readonly onClick: () => void };
  /** For the bar's own name. Default: "Sections". */
  readonly label?: string;
}

export class BottomTabs<T extends string> {
  readonly el: HTMLElement;
  private readonly buttons = new Map<T, HTMLButtonElement>();
  private selected: T;

  constructor(private readonly options: BottomTabsOptions<T>) {
    this.selected = options.selected;
    const list = el('div', { class: 'lobby-tabs-list', attrs: { role: 'tablist', 'aria-label': options.label ?? 'Sections' } });
    for (const tab of options.tabs) {
      const button = el('button', {
        class: 'lobby-tab',
        attrs: { type: 'button', role: 'tab', id: `lobby-tab-${tab.id}`, 'aria-controls': tab.controls, 'data-tab': tab.id },
        on: {
          click: () => this.choose(tab.id),
          keydown: (e) => this.key(e, tab.id),
        },
      }, tab.label);
      this.buttons.set(tab.id, button);
      list.append(button);
    }
    const extra = options.extra;
    this.el = el('nav', { class: 'lobby-tabs', attrs: { 'aria-label': options.label ?? 'Sections' } },
      list,
      extra ? el('button', {
        class: 'lobby-tab lobby-tab-extra',
        attrs: { type: 'button', id: extra.id },
        on: { click: () => extra.onClick() },
      }, extra.label) : null);
    this.paint();
  }

  /** The tab shown now. */
  get current(): T {
    return this.selected;
  }

  /** Show `id` as the open tab (the lobby changed it itself): no onSelect. */
  select(id: T): void {
    if (!this.buttons.has(id)) return;
    this.selected = id;
    this.paint();
  }

  private choose(id: T): void {
    const changed = id !== this.selected;
    this.select(id);
    if (changed) this.options.onSelect(id);
  }

  private key(e: KeyboardEvent, from: T): void {
    const ids = [...this.buttons.keys()];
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
