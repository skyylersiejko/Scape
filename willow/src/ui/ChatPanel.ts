// The lobby chat on screen, in the lobby's tab `chat`: everybody reads, accounts write. What there
// is to show and whether this player may write comes from net/chat.ts; the messages and the box to
// type in are ui/chat-parts.ts.
//
// The messages are downloaded only while somebody looks at them: the tab is open, the page is
// visible or was a minute ago, and the player has done something in the last ten minutes.

import { LobbyChat, type Reading } from '../net/chat';
import type { Rings } from '../net/social-contract';
import type { LobbyPanel, LobbyPanelContext } from '../screens/lobby/panels';
import type { MountedItem } from '../screens/match/chrome';
import { ChatLog, inputWithDraft, type LogMessage } from './chat-parts';
import { el, setText } from './dom';
import { gateLine } from './gate';
import { MESSAGE_ACTIONS, openActions, type ChatMessage, type MessageActions, type OpenActions } from './message-actions';

export const lobbyChatPanel: LobbyPanel = {
  id: 'lobby-chat',
  place: 'chat',
  order: 10,
  mount: (ctx) => mountLobbyChat(ctx),
};

const READING_TEXT: Readonly<Record<Reading, string | null>> = {
  loading: 'Loading the messages…',
  open: null,
  accounts: 'Only players with an account can read the chat right now',
  closed: 'The chat is closed right now',
  failed: 'The messages could not be loaded',
};

/** Against messages that pretend to come from staff: the lobby chat and every private thread say it once. */
export const STAFF_NOTICE = 'Staff never ask for your password';

/** That line, quiet, under the chat's heading. It is always there and never changes, so nothing moves for it. */
export function staffNotice(id: string): HTMLElement {
  return el('p', { class: 'chatbox-notice', attrs: { id } }, STAFF_NOTICE);
}

export interface LobbyChatOptions {
  /** The ring sizes that the rules were built with. */
  readonly rings?: Rings;
  /** Default: every feature's, MESSAGE_ACTIONS. */
  readonly actions?: readonly MessageActions[];
}

export function mountLobbyChat(ctx: LobbyPanelContext, options: LobbyChatOptions = {}): MountedItem {
  const chat = new LobbyChat(ctx, options.rings);
  let actions: OpenActions<ChatMessage> | null = null;

  const log = new ChatLog<LogMessage>({
    id: 'lobby-chat-log',
    label: 'Lobby chat',
    empty: 'No messages yet. Say hello!',
    now: ctx.serverNow,
    onOlder: () => void chat.loadMore(),
    actionsFor: ({ s, by, name, text, at, staff }) => actions?.actionsFor({ chat: 'lobby', s, by, name, text, at, staff }) ?? [],
  });
  const input = inputWithDraft(ctx.client, 'lobby', {
    id: 'lobby-chat',
    label: 'Message to everybody',
    now: ctx.serverNow,
    send: (text) => chat.post(text),
    cancel: () => chat.cancel(),
  });
  const handle = { changed: () => log.refreshActions(), removed: (s: number) => chat.forget(s) };
  actions = openActions(options.actions ?? MESSAGE_ACTIONS, (feature) => feature.open(ctx, handle));

  const status = el('p', { class: 'chatbox-status', attrs: { id: 'lobby-chat-status', role: 'status' } });
  const retry = el('button', { attrs: { id: 'btn-lobby-chat-retry', type: 'button' }, on: { click: () => chat.retry() } }, 'Try again');
  const paused = el('p', { class: 'chatbox-hint', attrs: { id: 'lobby-chat-paused' } }, "Paused while you're away");
  const slow = el('p', { class: 'chatbox-hint', attrs: { id: 'lobby-chat-slow' } });
  const gate = gateLine(ctx, 'lobby-chat');
  const root = el('section', { class: 'lobby-panel chatbox', attrs: { id: 'lobby-chat', 'aria-labelledby': 'lobby-chat-heading' } },
    el('h2', { class: 'lobby-panel-header', attrs: { id: 'lobby-chat-heading' } }, 'Lobby Chat'),
    staffNotice('lobby-chat-notice'),
    el('div', { class: 'chatbox-state' }, status, retry),
    log.el, paused, slow, input.el, gate.el);

  const attention = watchAttention(() => update());

  function render(): void {
    const view = chat.view;
    const open = view.reading === 'open';
    setText(status, READING_TEXT[view.reading]);
    retry.hidden = view.reading !== 'failed';
    log.el.hidden = !open;
    if (open) log.show(view.messages.map((m) => ({ s: m.s, by: m.by, name: m.n, text: m.t, at: m.at, mine: m.by === ctx.uid, staff: m.st === true })), view.older);
    paused.hidden = !open || attention.here;

    // A post that is under way stays in sight, whatever comes up meanwhile.
    const writes = open && (view.missing === null || view.sending !== null);
    input.el.hidden = !writes;
    input.show({ maxLen: view.maxLen, sending: view.sending, connected: ctx.presence.isConnected() });
    setText(slow, writes && view.slowGapMs !== null ? `Slow mode: one message every ${Math.ceil(view.slowGapMs / 1_000)} s, for everybody together` : null);
    gate.show(writes || view.reading === 'closed' ? null : view.missing);
  }

  function update(): void {
    chat.follow(ctx.visible && attention.here);
    render();
  }

  chat.subscribe(render);
  return {
    el: root,
    update,
    dispose() {
      attention.stop();
      chat.dispose();
      actions.dispose();
      log.dispose();
      input.dispose();
    },
  };
}

// ── Is anybody there? ─────────────────────────────────────────────────────────

/** A hidden page counts as looked at for this long. */
export const HIDDEN_MS = 60_000;
/** So does a page on which nobody has pressed, moved or turned anything. */
export const IDLE_MS = 600_000;

/** Scrolling isn't one: the log scrolls by itself when a message comes. */
const SIGNS_OF_LIFE = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart', 'focus'] as const;

/**
 * Follows whether somebody is looking at the page. `here` is true at first; `listener` hears of
 * every change. The first sign of life after a break counts at once.
 */
export function watchAttention(listener: () => void): { readonly here: boolean; stop(): void } {
  let here = true;
  let lastSign = Date.now();
  let hiddenSince = document.hidden ? Date.now() : null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const look = () => {
    clearTimeout(timer);
    const now = Date.now();
    const left = Math.min(lastSign + IDLE_MS, hiddenSince === null ? Infinity : hiddenSince + HIDDEN_MS) - now;
    if (left > 0) timer = setTimeout(look, left);
    if (here === (left > 0)) return;
    here = left > 0;
    listener();
  };
  const sign = () => {
    lastSign = Date.now();
    if (!here) look();
  };
  const turned = () => {
    hiddenSince = document.hidden ? Date.now() : null;
    if (!document.hidden) lastSign = Date.now();
    look();
  };

  look();
  for (const type of SIGNS_OF_LIFE) window.addEventListener(type, sign, { capture: true, passive: true });
  document.addEventListener('visibilitychange', turned);
  return {
    get here() { return here; },
    stop() {
      clearTimeout(timer);
      for (const type of SIGNS_OF_LIFE) window.removeEventListener(type, sign, { capture: true });
      document.removeEventListener('visibilitychange', turned);
    },
  };
}
