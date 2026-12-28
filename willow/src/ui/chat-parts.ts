// The two parts that every chat on screen has: the messages (ChatLog) and the line to type in
// (ChatInput). The lobby chat and the chat of a match are made of them, and so can a thread of
// private messages be. They draw what they are given and know nothing about the server.
//
// Names and texts are other players' words: they only ever go into text nodes, through
// displayText().

import '../styles/chat.css';
import { timeText, type ActResult, type Wait } from '../net/rate';
import { isMessageText } from '../net/social-contract';
import { el } from './dom';
import { iconEl } from './icons';
import type { MessageAction } from './message-actions';
import { displayText, sendableText } from './sanitize';

// ── Messages ──────────────────────────────────────────────────────────────────

export interface LogMessage {
  /** Its number in its chat. The log knows it by that. */
  readonly s: number;
  readonly name: string;
  /** Whose name that is, for what belongs to it (ui/crown.ts). */
  readonly by: string;
  /** As stored. */
  readonly text: string;
  readonly at: number;
  readonly mine: boolean;
  /** Shows the staff badge. Comes from the stored `st` and from nothing else. */
  readonly staff?: boolean;
}

export interface ChatLogOptions<M extends LogMessage> {
  /** Of the part that scrolls. */
  readonly id: string;
  /** What a screen reader calls it. */
  readonly label: string;
  /** Shown while there is no message at all. */
  readonly empty: string;
  readonly now: () => number;
  /** "Load more" was pressed. */
  readonly onOlder?: () => void;
  /** Draws a message that is more than text (an emote), or returns null. */
  readonly draw?: (text: string) => HTMLElement | null;
  readonly actionsFor?: (message: M) => readonly MessageAction[];
}

/** This near to the end counts as reading along. */
const NEAR_END_PX = 48;

/** The messages of one chat: oldest at the top, the newest in sight as long as the reader is there. */
export class ChatLog<M extends LogMessage> {
  readonly el: HTMLElement;
  private readonly scroller: HTMLElement;
  private readonly list = el('ol', { class: 'chatlog-list' });
  private readonly empty: HTMLElement;
  private readonly olderButton: HTMLButtonElement;
  private readonly newest: HTMLButtonElement;
  private readonly rows = new Map<number, { readonly el: HTMLElement; readonly menu: HTMLElement; readonly message: M }>();
  private readonly sizes: ResizeObserver | null;
  /** The layout that `sizes` has told of last, '' before the first time; null in a browser without it. */
  private size: string | null;
  /** The reader is at the end, so new messages scroll in. */
  private atEnd = true;
  private closeActions: (() => void) | null = null;

  constructor(private readonly options: ChatLogOptions<M>) {
    const { id } = options;
    this.empty = el('p', { class: 'chatlog-empty', attrs: { hidden: true } }, options.empty);
    this.olderButton = el('button', {
      class: 'chatlog-older',
      attrs: { id: `btn-${id}-older`, type: 'button', hidden: true },
      on: {
        click: () => {
          this.atEnd = false; // the reader wants to look back now
          options.onOlder?.();
        },
      },
    });
    this.newest = el('button', {
      class: 'chatlog-newest', attrs: { id: `btn-${id}-newest`, type: 'button', hidden: true }, on: { click: () => this.toEnd() },
    }, 'New messages');
    this.scroller = el('div', {
      class: 'chatlog-scroll',
      attrs: { id, role: 'log', 'aria-label': options.label, tabindex: 0 },
      on: {
        scroll: () => {
          if (this.size !== null && this.size !== this.layout()) return; // the browser did that, to fit a new layout
          const { scrollHeight, scrollTop, clientHeight } = this.scroller;
          this.atEnd = scrollHeight - scrollTop - clientHeight < NEAR_END_PX;
          if (this.atEnd) this.newest.hidden = true;
        },
        keydown: (event) => this.moveAlongMenus(event),
      },
    }, this.olderButton, this.empty, this.list);
    this.el = el('div', { class: 'chatlog' }, this.scroller, this.newest);
    // The log comes into sight, the phone is turned, a keyboard takes half of the screen, the font arrives: the end stays in sight.
    this.sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      this.size = this.layout();
      if (this.atEnd) this.toEnd();
    });
    this.size = this.sizes && '';
    this.sizes?.observe(this.scroller);
    this.sizes?.observe(this.list);
  }

  /** Shows these messages, oldest first. Those that are there already stay as they are. */
  show(messages: readonly M[], older: 'none' | 'some' | 'loading' | 'failed' = 'none'): void {
    const wanted = new Set(messages.map(({ s }) => s));
    const last = Math.max(0, ...this.rows.keys());
    // What the reader looks at stays where it is, whatever comes or goes above it.
    const anchor = this.atEnd ? undefined : ([...this.list.children] as HTMLElement[]).find((row) =>
      wanted.has(Number(row.dataset.s)) && row.offsetTop + row.offsetHeight > this.scroller.scrollTop);
    const anchorTop = anchor?.offsetTop ?? 0;

    const arrived = messages.filter(({ s }) => !this.rows.has(s));
    // A screen reader reads out what people say now, not twenty older messages at once.
    this.scroller.setAttribute('aria-live', this.rows.size > 0 && arrived.every(({ s }) => s > last) ? 'polite' : 'off');
    for (const [s, { el: row }] of this.rows) {
      if (wanted.has(s)) continue;
      row.remove();
      this.rows.delete(s);
    }
    let before = this.list.firstElementChild;
    for (const message of messages) {
      const known = this.rows.get(message.s)?.el;
      if (known) before = known.nextElementSibling;
      else this.list.insertBefore(this.addRow(message), before);
    }

    this.empty.hidden = messages.length > 0 || older !== 'none';
    this.olderButton.hidden = older === 'none';
    this.olderButton.disabled = older === 'loading';
    this.olderButton.textContent = { none: '', some: 'Load more', loading: 'Loading…', failed: "Couldn't load more. Try again" }[older];
    if (this.atEnd) this.toEnd();
    else if (anchor) this.scroller.scrollTop += anchor.offsetTop - anchorTop;
    if (!this.atEnd && arrived.some(({ s }) => s > last)) this.newest.hidden = false;
    this.reachMenusOnce();
  }

  /** actionsFor() answers differently now. */
  refreshActions(): void {
    this.closeActions?.();
    for (const { menu, message } of this.rows.values()) menu.replaceChildren(...this.menuFor(message));
    this.reachMenusOnce();
  }

  /** The log was put somewhere else in the page, which begins at its top again. */
  moved(): void {
    if (this.atEnd) this.toEnd();
  }

  dispose(): void {
    this.sizes?.disconnect();
  }

  private layout(): string {
    const { clientWidth, clientHeight, scrollHeight } = this.scroller;
    return `${clientWidth} ${clientHeight} ${scrollHeight}`;
  }

  private toEnd(): void {
    this.atEnd = true;
    this.newest.hidden = true;
    this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  private addRow(message: M): HTMLElement {
    const menu = el('span', { class: 'chatlog-menu' }, this.menuFor(message));
    const row = el('li', { class: ['chatlog-row', message.mine && 'is-mine'], attrs: { 'data-s': message.s } },
      el('div', { class: 'chatlog-head' },
        el('bdi', { class: 'chatlog-name', attrs: { 'data-name-of': message.by } }, displayText(message.name)),
        message.staff && el('span', { class: 'chatlog-staff' }, 'Staff'),
        el('time', { class: 'chatlog-time', attrs: { datetime: new Date(message.at).toISOString() } }, timeText(message.at, this.options.now())),
        menu),
      this.options.draw?.(message.text) ?? el('p', { class: 'chatlog-text', attrs: { dir: 'auto' } }, displayText(message.text)));
    this.rows.set(message.s, { el: row, menu, message });
    return row;
  }

  /** The More button of a message (its icon: more), or nothing when there is nothing to do with it. */
  private menuFor(message: M): HTMLElement[] {
    const { actionsFor } = this.options;
    if (!actionsFor || actionsFor(message).length === 0) return [];
    const open = el('button', {
      class: 'chatlog-more',
      attrs: { type: 'button', 'aria-expanded': 'false', 'aria-label': `What to do with the message of ${displayText(message.name)}` },
      on: {
        click: () => {
          const wasOpen = open.getAttribute('aria-expanded') === 'true';
          this.closeActions?.();
          if (!wasOpen) this.openActions(message, open, actionsFor(message));
        },
      },
    }, iconEl('more'));
    return [open];
  }

  private menus(): HTMLElement[] {
    return [...this.list.querySelectorAll<HTMLElement>('.chatlog-more')];
  }

  /** The Tab key stops at one of the More buttons, the newest; the arrow keys go from one to the next. */
  private reachMenusOnce(stop = this.menus().at(-1)): void {
    for (const menu of this.menus()) menu.tabIndex = menu === stop ? 0 : -1;
  }

  private moveAlongMenus(event: KeyboardEvent): void {
    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    const menus = this.menus();
    const at = menus.indexOf(event.target as HTMLElement);
    const next = menus[at + step];
    if (step === 0 || at < 0 || !next) return;
    event.preventDefault();
    this.reachMenusOnce(next);
    next.focus();
  }

  private openActions(message: M, open: HTMLElement, actions: readonly MessageAction[]): void {
    const close = () => {
      buttons.remove();
      open.setAttribute('aria-expanded', 'false');
      this.closeActions = null;
    };
    const buttons = el('div', {
      class: 'chatlog-actions',
      on: {
        keydown: (event) => {
          if (event.key !== 'Escape') return;
          event.stopPropagation(); // this closes, and nothing around it
          close();
          open.focus();
        },
      },
    }, actions.map(({ id, label, run }) => el('button', {
      attrs: { type: 'button', 'data-action': id },
      on: {
        click: () => {
          close();
          open.focus();
          run();
        },
      },
    }, label)));
    open.setAttribute('aria-expanded', 'true');
    this.rows.get(message.s)?.el.append(buttons);
    this.closeActions = close;
    buttons.scrollIntoView?.({ block: 'nearest' });
  }
}

// ── Typing ────────────────────────────────────────────────────────────────────

export interface ChatInputOptions {
  /** The elements are `${id}-input`, `btn-${id}-send`, `btn-${id}-cancel`, `${id}-wait` and `${id}-note`. */
  readonly id: string;
  /** In the empty box, and what a screen reader calls it. */
  readonly label: string;
  readonly now: () => number;
  readonly send: (text: string) => Promise<ActResult>;
  /** Calls off a message that waits. */
  readonly cancel: () => void;
  /** Called with what is in the box after every change of it. */
  readonly onType?: (text: string) => void;
}

/** What the box shows besides the text in it. */
export interface ChatInputState {
  readonly maxLen: number;
  /** The message that is on its way. */
  readonly sending: { readonly wait: Wait | null } | null;
  readonly connected: boolean;
}

/** A pause shorter than this is not worth a countdown, nor is an answer that comes this soon worth a word. */
const PATIENCE_MS = 1_200;
/** From here on the box says how much more fits in. */
const SAY_LEFT_BELOW = 40;

/**
 * The box for a message. What the player has typed stays in it until the server has taken it, so
 * nothing is lost, whatever happens on the way.
 */
export class ChatInput {
  readonly el: HTMLFormElement;
  private readonly box: HTMLInputElement;
  private readonly sendButton: HTMLButtonElement;
  private readonly cancelButton: HTMLButtonElement;
  private readonly left = el('span', { class: 'chatline-left', attrs: { hidden: true } });
  /** role="timer": a screen reader doesn't read out every second of it. */
  private readonly wait: HTMLElement;
  private readonly note: HTMLElement;
  private state: ChatInputState = { maxLen: 0, sending: null, connected: true };
  private sendingSince = 0;
  private ticking: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly options: ChatInputOptions) {
    const { id, label } = options;
    this.box = el('input', {
      class: 'chatline-box',
      attrs: { id: `${id}-input`, type: 'text', 'aria-label': label, placeholder: label, autocomplete: 'off', enterkeyhint: 'send', dir: 'auto' },
      on: {
        input: () => {
          this.say('');
          this.typed();
        },
      },
    });
    // The keyboard stays in the box when one of them is pressed.
    const keepFocus = { mousedown: (event: MouseEvent) => event.preventDefault() };
    this.sendButton = el('button', { class: 'btn-green', attrs: { id: `btn-${id}-send`, type: 'submit' }, on: keepFocus }, 'Send');
    this.cancelButton = el('button', {
      attrs: { id: `btn-${id}-cancel`, type: 'button', hidden: true }, on: { ...keepFocus, click: () => options.cancel() },
    }, 'Cancel');
    this.wait = el('p', { class: 'chatline-wait', attrs: { id: `${id}-wait`, role: 'timer', hidden: true } });
    this.note = el('p', { class: 'chatline-note', attrs: { id: `${id}-note`, role: 'status' } });
    this.el = el('form', {
      class: 'chatline',
      attrs: { id: `${id}-form`, novalidate: true },
      on: {
        submit: (event) => {
          event.preventDefault();
          void this.submit();
        },
      },
    }, el('div', { class: 'chatline-row' }, this.box, this.left, this.sendButton, this.cancelButton), this.wait, this.note);
  }

  get text(): string {
    return this.box.value;
  }
  set text(text: string) {
    this.box.value = text;
    this.typed();
  }

  focus(): void {
    this.box.focus();
  }

  show(state: ChatInputState): void {
    if (state.sending && !this.state.sending) this.sendingSince = Date.now();
    this.state = state;
    this.box.maxLength = state.maxLen;
    this.box.readOnly = state.sending !== null;
    this.sendButton.disabled = state.sending !== null;
    clearInterval(this.ticking);
    if (state.sending) this.ticking = setInterval(() => this.drawWait(), 250);
    this.drawWait();
    this.typed(false);
  }

  dispose(): void {
    clearInterval(this.ticking);
  }

  private typed(tell = true): void {
    const left = this.state.maxLen - this.box.value.length;
    this.left.hidden = left >= SAY_LEFT_BELOW || this.box.value === '';
    this.left.textContent = String(left);
    this.left.title = `${left} more ${left === 1 ? 'character fits' : 'characters fit'} in`;
    if (tell) this.options.onType?.(this.box.value);
  }

  /** How long a message still waits, or that nothing has been heard of it. */
  private drawWait(): void {
    const { sending, connected } = this.state;
    const rest = sending?.wait ? sending.wait.until - this.options.now() : 0;
    const waits = rest > PATIENCE_MS || (rest > 0 && !this.cancelButton.hidden);
    this.cancelButton.hidden = !waits;
    this.sendButton.hidden = waits;
    let text = '';
    if (waits) text = `${sending!.wait!.everybody ? 'Slow mode: sending' : 'Sending'} in ${Math.ceil(rest / 1_000)} s`;
    else if (sending && !connected) text = 'The connection is gone. Once it is back, you will see whether this was sent';
    else if (sending && Date.now() - this.sendingSince > PATIENCE_MS) text = 'Sending…';
    this.wait.hidden = text === '';
    if (this.wait.textContent !== text) this.wait.textContent = text;
  }

  private say(text: string): void {
    this.note.textContent = text;
  }

  private async submit(): Promise<void> {
    if (this.state.sending) return;
    const typed = this.box.value;
    const text = sendableText(typed);
    if (text === '') {
      this.text = '';
      this.box.focus();
      return;
    }
    const { maxLen } = this.state;
    const tooLong = text.length > maxLen;
    if (tooLong || !isMessageText(text)) {
      this.say(tooLong ? `A message has at most ${maxLen} characters` : 'There is nothing to see in that message');
      return;
    }
    this.say('');
    const result = await this.options.send(text);
    if (result.ok) {
      if (this.box.value === typed) this.text = '';
    } else {
      this.say(result.text);
    }
  }
}

/** What was typed and not sent, and the box that has it on screen, or had it last. */
interface Draft {
  text: string;
  box: ChatInput | null;
}
const drafts = new WeakMap<object, Map<string, Draft>>();
const unsent = new Set<Draft>();

/** With one of them the page is not finished, also when no box shows it: no update restarts the app by itself then (UpdateBar.ts). */
function keep(draft: Draft, text: string): void {
  draft.text = text;
  if (sendableText(text) === '') unsent.delete(draft);
  else unsent.add(draft);
  document.documentElement.toggleAttribute('data-unfinished', unsent.size > 0);
}

/**
 * A box that keeps what was typed and not sent: the next one with the same `key` begins with it, so it is
 * still there when the player comes back. `owner` is whoever types, for as long as the page is open (its
 * connection).
 */
export function inputWithDraft(owner: object, key: string, options: Omit<ChatInputOptions, 'onType'>): ChatInput {
  const ofOwner = drafts.get(owner) ?? new Map<string, Draft>();
  drafts.set(owner, ofOwner);
  const draft = ofOwner.get(key) ?? { text: '', box: null };
  ofOwner.set(key, draft);

  const input = new ChatInput({
    ...options,
    onType: (text) => {
      if (draft.box === input) keep(draft, text);
    },
    send: async (text) => {
      const result = await options.send(text);
      // The player may have left and come back meanwhile. The box of now doesn't offer it again.
      if (result.ok && draft.box && sendableText(draft.text) === text) draft.box.text = '';
      return result;
    },
  });
  draft.box = input;
  input.text = draft.text;
  return input;
}
