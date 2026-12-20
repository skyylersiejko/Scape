// One thread of private messages on screen: the messages, the line to type in, and what stands in
// the way of writing. The lobby's friends panel and #/friends show it. What there is to show comes
// from net/dm.ts; the messages and the box are ui/chat-parts.ts, as in the lobby chat.
//
// The messages are downloaded only while somebody looks: the thread is in sight, the page is
// visible or was a minute ago, and the player has done something in the last ten minutes.

import '../styles/friends.css';
import type { Uid } from '../game/actions/types';
import type { ShellContext } from '../main';
import { accountOf } from '../net/account';
import { DmThread as Thread, type DmHeads, type DmView } from '../net/dm';
import type { FirebaseClient } from '../net/firebase';
import type { PageFriends } from '../net/friends';
import type { ActResult } from '../net/rate';
import { dmPair, type Rings } from '../net/social-contract';
import type { MountedItem } from '../screens/match/chrome';
import { staffNotice, watchAttention } from './ChatPanel';
import { dmReportAction } from './ReportDialog';
import { ChatInput, ChatLog, setText, type LogMessage } from './chat-parts';
import { el } from './dom';
import type { MessageAction } from './message-actions';
import { displayText, sendableText } from './sanitize';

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
  open(ctx: ShellContext): {
    /** The actions for this message, in the order of their buttons. Called often: answer from what is at hand. */
    actionsFor(message: DmMessage): readonly MessageAction[];
    dispose(): void;
  };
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

/** What was typed to each friend and not sent, so that it is still there when the player comes back. */
const drafts = new WeakMap<FirebaseClient, Map<Uid, { text: string; box: ChatInput | null }>>();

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
}

export interface MountedThread extends MountedItem {
  readonly el: HTMLElement;
  readonly friend: Uid;
  /** Puts the keyboard into the box. */
  focus(): void;
  /** Call after visible() or status() may answer differently. */
  update(): void;
}

type Row = LogMessage & { readonly by: Uid };

/** The thread with `friend`. Element ids begin with `dm-`: one thread on screen at a time. */
export function mountDmThread(ctx: ShellContext, friend: { readonly uid: Uid; readonly name: string | null }, options: DmThreadOptions): MountedThread {
  const { friends, heads = null } = options;
  const thread = new Thread(ctx, friend.uid, friends, options.rings);
  const account = accountOf(ctx);
  const { lo, hi } = dmPair(ctx.uid, friend.uid);
  const theirName = () => friends.nameOf(friend.uid) ?? friend.name ?? 'Friend';
  const myName = () => account.state.username ?? ctx.presence.name;

  const byFriend = drafts.get(ctx.client) ?? new Map<Uid, { text: string; box: ChatInput | null }>();
  drafts.set(ctx.client, byFriend);
  const draft = byFriend.get(friend.uid) ?? { text: '', box: null };
  byFriend.set(friend.uid, draft);

  const opened = (options.actions ?? DM_ACTIONS).flatMap(({ id, open }) => {
    const actions = guarded(id, () => open(ctx));
    return actions ? [{ id, actions }] : [];
  });
  const actionsFor = ({ s, by, name, text, at }: Row): MessageAction[] =>
    opened.flatMap(({ id, actions }) => guarded(id, () => [...actions.actionsFor({ chat: 'dm', lo, hi, s, by, name, text, at })]) ?? []);

  const log = new ChatLog<Row>({
    id: 'dm-log',
    label: `Messages with ${displayText(theirName())}`,
    empty: 'No messages yet. Say hello!',
    now: ctx.serverNow,
    onOlder: () => void thread.loadMore(),
    actionsFor: opened.length > 0 ? actionsFor : undefined,
  });
  const input = new ChatInput({
    id: 'dm',
    label: `Message to ${displayText(theirName())}`,
    now: ctx.serverNow,
    send,
    cancel: () => thread.cancel(),
    onType: (text) => {
      if (draft.box === input) draft.text = text;
    },
  });
  draft.box = input;
  input.text = draft.text;

  const name = el('bdi', { class: 'dm-name', attrs: { id: 'dm-name' } });
  const status = el('span', { class: 'dm-status', attrs: { id: 'dm-friend-status' } });
  const back = options.onBack && el('button', { class: 'dm-back', attrs: { id: 'btn-dm-back', type: 'button' }, on: { click: options.onBack } }, 'Back');
  const reading = el('p', { class: 'chatbox-status', attrs: { id: 'dm-status', role: 'status' } });
  const retry = el('button', { attrs: { id: 'btn-dm-retry', type: 'button' }, on: { click: () => thread.retry() } }, 'Try again');
  const paused = el('p', { class: 'chatbox-hint', attrs: { id: 'dm-paused' } }, "Paused while you're away");
  const gateText = el('p', { class: 'chatbox-gate-text', attrs: { id: 'dm-gate' } });
  const gateButton = el('button', {
    attrs: { id: 'btn-dm-gate', type: 'button' },
    on: {
      click: () => {
        const route = thread.view.missing?.route;
        if (route) ctx.navigate(route);
      },
    },
  });
  const gate = el('div', { class: 'chatbox-gate' }, gateButton, gateText);
  const root = el('section', { class: 'dm-thread chatbox', attrs: { id: 'dm-thread', 'aria-labelledby': 'dm-name', 'data-uid': friend.uid } },
    el('div', { class: 'dm-bar' }, back, el('div', { class: 'dm-who' }, name, status)),
    staffNotice('dm-notice'),
    el('div', { class: 'chatbox-state' }, reading, retry),
    log.el, paused, input.el, gate);

  const attention = watchAttention(() => update());
  const looking = () => (options.visible?.() ?? true) && attention.here;

  async function send(text: string): Promise<ActResult> {
    const result = await thread.send(text);
    // The player may have gone to another thread and back meanwhile. The box of now doesn't offer it again.
    if (result.ok && draft.box && sendableText(draft.text) === text) draft.box.text = '';
    return result;
  }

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
    const wanted = writes || view.missing?.what === 'loading' ? null : view.missing;
    gate.hidden = wanted === null;
    if (wanted) {
      const { phase } = ctx.mm.state();
      const searching = phase === 'joining' || phase === 'searching';
      setText(gateButton, wanted.route ? wanted.text : null);
      setText(gateText, !wanted.route ? wanted.text : searching ? 'Going there ends your search' : null);
    }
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
      for (const { id, actions } of opened.splice(0)) guarded(id, () => actions.dispose());
      log.dispose();
      input.dispose();
      if (draft.box === input) draft.box = null;
    },
  };
}

/** A feature that throws is logged and left out, and the thread goes on. */
function guarded<T>(id: string, call: () => T): T | undefined {
  try {
    return call();
  } catch (error) {
    console.error(`[scape] dm action ${id} failed:`, error);
    return undefined;
  }
}
