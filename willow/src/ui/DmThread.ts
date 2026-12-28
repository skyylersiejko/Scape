// One thread of private messages on screen: the messages, the line to type in, and what stands in
// the way of writing. The chat dock's windows, the lobby's friends panel and #/friends show it. What
// there is to show comes from net/dm.ts; the messages and the box are ui/chat-parts.ts, as in the
// lobby chat.
//
// The messages are downloaded only while somebody looks: the thread is in sight, the page is
// visible or was a minute ago, and the player has done something in the last ten minutes.

import '../styles/friends.css';
import type { Uid } from '../game/actions/types';
import type { ShellContext } from '../main';
import { accountOf } from '../net/account';
import { DmThread as Thread, type DmHeads, type DmView } from '../net/dm';
import type { PageFriends } from '../net/friends';
import { dmPair, type Rings } from '../net/social-contract';
import type { MountedItem } from '../screens/match/chrome';
import { staffNotice, watchAttention } from './ChatPanel';
import { dmReportAction } from './ReportDialog';
import { ChatLog, inputWithDraft, type LogMessage } from './chat-parts';
import { el, setText } from './dom';
import { gateLine } from './gate';
import { openActions, type OpenActions } from './message-actions';
import { displayText } from './sanitize';

// ── What others can do with a message ─────────────────────────────────────────

/** A message of a thread, as an action gets it. */
export interface DmMessage {
  readonly chat: 'dm';
  /** The thread: dm/{lo}/{hi}. */
  readonly lo: Uid;
  readonly hi: Uid;
  /** The message's number in its thread. */
  readonly s: number;
  readonly by: Uid;
  /** The author's name as the thread shows it. Not sanitized: displayText() it. */
  readonly name: string;
  /** As stored, for a quote. */
  readonly text: string;
  readonly at: number;
}

/** One feature's actions at a private message, as MessageActions are at the chats' messages. */
export interface DmActions {
  /** Unique in DM_ACTIONS, kebab-case. */
  readonly id: string;
  /** Called once for each thread that comes on screen. Disposed with it. */
  open(ctx: ShellContext): OpenActions<DmMessage>;
}

/** Every feature's actions at a private message, in the order of their buttons. One line each, under its feature's comment. */
export const DM_ACTIONS: readonly DmActions[] = [
  // Reports
  dmReportAction,
];

// ── The thread ────────────────────────────────────────────────────────────────

const READING_TEXT: Readonly<Record<DmView['reading'], string | null>> = {
  loading: 'Loading the messages…',
  open: null,
  failed: 'The messages could not be loaded',
};

export interface DmThreadOptions {
  readonly friends: PageFriends;
  /** Where the unread marks are kept; the thread marks what it has shown. */
  readonly heads?: DmHeads | null;
  /** The ring sizes that the rules were built with. */
  readonly rings?: Rings;
  /** Adds a "Back" button. */
  readonly onBack?: () => void;
  /** Whether the thread is in sight now. Default: always. */
  readonly visible?: () => boolean;
  /** The friend's status under the name ("Online"); asked on every update(). */
  readonly status?: () => string;
  /** Default: DM_ACTIONS. */
  readonly actions?: readonly DmActions[];
  /** The first part of the elements' ids; default `dm`. Threads on screen together need one each. */
  readonly id?: string;
  /** While true the page must not change (a match's Chats tab): what is missing has no button then (ui/gate.ts). */
  readonly stays?: () => boolean;
}

export interface MountedThread extends MountedItem {
  readonly el: HTMLElement;
  readonly friend: Uid;
  /** Puts the keyboard into the box. */
  focus(): void;
  /** Call after visible() or status() may answer differently. */
  update(): void;
}

/** The thread with `friend`, a friend or another player. Element ids begin with options.id. */
export function mountDmThread(ctx: ShellContext, friend: { readonly uid: Uid; readonly name: string | null }, options: DmThreadOptions): MountedThread {
  const { friends, heads = null, id = 'dm' } = options;
  const thread = new Thread(ctx, friend.uid, friends, options.rings);
  const account = accountOf(ctx);
  const { lo, hi } = dmPair(ctx.uid, friend.uid);
  const theirName = () => friends.nameOf(friend.uid) ?? friend.name ?? thread.name ?? 'Player';
  const myName = () => account.state.username ?? ctx.presence.name;

  const actions = openActions(options.actions ?? DM_ACTIONS, (feature) => feature.open(ctx));
  const log = new ChatLog<LogMessage>({
    id: `${id}-log`,
    label: `Messages with ${displayText(theirName())}`,
    empty: 'No messages yet. Say hello!',
    now: ctx.serverNow,
    onOlder: () => void thread.loadMore(),
    actionsFor: ({ s, by, name, text, at }) => actions.actionsFor({ chat: 'dm', lo, hi, s, by, name, text, at }),
  });
  const input = inputWithDraft(ctx.client, `dm ${friend.uid}`, {
    id,
    label: `Message to ${displayText(theirName())}`,
    now: ctx.serverNow,
    send: (text) => thread.send(text),
    cancel: () => thread.cancel(),
  });

  const name = el('bdi', { class: 'dm-name', attrs: { id: `${id}-name` } });
  const status = el('span', { class: 'dm-status', attrs: { id: `${id}-friend-status` } });
  const back = options.onBack && el('button', { class: 'dm-back', attrs: { id: `btn-${id}-back`, type: 'button' }, on: { click: options.onBack } }, 'Back');
  const reading = el('p', { class: 'chatbox-status', attrs: { id: `${id}-status`, role: 'status' } });
  const retry = el('button', { attrs: { id: `btn-${id}-retry`, type: 'button' }, on: { click: () => thread.retry() } }, 'Try again');
  const paused = el('p', { class: 'chatbox-hint', attrs: { id: `${id}-paused` } }, "Paused while you're away");
  const gate = gateLine(ctx, id, options.stays);
  const root = el('section', { class: 'dm-thread chatbox', attrs: { id: `${id}-thread`, 'aria-labelledby': `${id}-name`, 'data-uid': friend.uid } },
    el('div', { class: 'dm-bar' }, back, el('div', { class: 'dm-who' }, name, status)),
    staffNotice(`${id}-notice`),
    el('div', { class: 'chatbox-state' }, reading, retry),
    log.el, paused, input.el, gate.el);

  const attention = watchAttention(() => update());
  const looking = () => (options.visible?.() ?? true) && attention.here;

  function render(): void {
    const view = thread.view;
    const open = view.reading === 'open';
    setText(name, displayText(theirName()));
    setText(status, options.status?.() || null);
    setText(reading, READING_TEXT[view.reading]);
    retry.hidden = view.reading !== 'failed';
    log.el.hidden = !open;
    if (open) {
      log.show(view.messages.map(({ s, by, t, at }) => ({ s, by, name: by === ctx.uid ? myName() : theirName(), text: t, at, mine: by === ctx.uid })), view.older);
      const newest = view.messages.at(-1);
      if (newest && looking()) heads?.markRead(friend.uid, newest.s);
    }
    paused.hidden = !open || attention.here;

    // A message that is under way stays in sight, whatever comes up meanwhile.
    const writes = open && (view.missing === null || view.sending !== null);
    input.el.hidden = !writes;
    input.show({ maxLen: view.maxLen, sending: view.sending, connected: ctx.presence.isConnected() });
    gate.show(writes ? null : view.missing);
  }

  function update(): void {
    thread.follow(looking());
    render();
  }

  const off = thread.subscribe(render);
  update();
  return {
    el: root,
    friend: friend.uid,
    focus: () => input.focus(),
    update,
    dispose() {
      off();
      attention.stop();
      thread.dispose();
      actions.dispose();
      log.dispose();
      input.dispose();
    },
  };
}
