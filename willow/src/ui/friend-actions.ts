// What friends adds to the screens of others: "Add friend" and "Block" at a message of the lobby
// chat or of a match (two lines in MESSAGE_ACTIONS), and a button for one player that a list of
// players or a profile can show (mountFriendButton). Also the two small things that the friends
// screens use: a question before an act (askFirst) and a word about how one ended (showNotice).
//
// Names are other players' words: they only ever go into text nodes, through displayText().

import '../styles/friends.css';
import type { Uid } from '../game/actions/types';
import type { OnlineContext } from '../main';
import { isUsername } from '../net/contract';
import { friendsOf, type FriendsResult, type PageFriends, type Relation } from '../net/friends';
import type { MountedItem } from '../screens/match/chrome';
import { el, type Child } from './dom';
import type { ChatHandle, MessageAction, MessageActions } from './message-actions';
import { displayText } from './sanitize';

// ── At a message ──────────────────────────────────────────────────────────────

/** What the actions depend on, so that a chat hears only of changes that matter to them. */
function relationsKey(friends: PageFriends): string {
  const { friends: rows, incoming, sent, blocked, missing } = friends.view;
  return JSON.stringify([rows.map(({ uid }) => uid), incoming.map(({ uid }) => uid), sent.map(({ uid }) => uid), blocked.map(({ uid }) => uid), missing?.what ?? null]);
}

/**
 * Holds the page's friends while a chat is on screen, and tells the chat when its actions change.
 * Nothing stays after the chat: the lobby's friends panel, where there is one, keeps them a while.
 */
function following(ctx: OnlineContext, chat: ChatHandle): { readonly friends: PageFriends; dispose(): void } {
  const friends = friendsOf(ctx);
  const release = friends.hold(false);
  let key = relationsKey(friends);
  const off = friends.subscribe(() => {
    const now = relationsKey(friends);
    if (now === key) return;
    key = now;
    chat.changed();
  });
  return {
    friends,
    dispose() {
      off();
      release();
    },
  };
}

/** "Add friend" at the message of a player with a username who is nothing to this one yet. */
export const addFriendAction: MessageActions = {
  id: 'friends-add',
  open(ctx, chat) {
    const { friends, dispose } = following(ctx, chat);
    return {
      actionsFor(message): readonly MessageAction[] {
        if (message.by === ctx.uid || !isUsername(message.name) || friends.view.missing !== null) return [];
        const relation = friends.relation(message.by);
        if (relation !== 'none' && relation !== 'asked-me') return [];
        const player = { uid: message.by, name: message.name };
        return [{
          id: 'friends-add',
          label: relation === 'asked-me' ? 'Accept friend request' : 'Add friend',
          run: () => void friends.request(player).then(({ text }) => showNotice(text)),
        }];
      },
      dispose,
    };
  },
};

/** "Block" at the message of any other player, guests too. Asks first. */
export const blockAction: MessageActions = {
  id: 'friends-block',
  open(ctx, chat) {
    const { friends, dispose } = following(ctx, chat);
    return {
      actionsFor(message): readonly MessageAction[] {
        if (message.by === ctx.uid || friends.relation(message.by) === 'blocked') return [];
        return [{ id: 'friends-block', label: 'Block', run: () => void blockAsking(friends, { uid: message.by, name: message.name }) }];
      },
      dispose,
    };
  },
};

/** Asks, blocks, and says how it went. null when the player changed their mind. */
export async function blockAsking(friends: PageFriends, player: { readonly uid: Uid; readonly name: string | null }): Promise<FriendsResult | null> {
  const name = el('bdi', null, displayText(player.name ?? 'this player'));
  const yes = await askFirst({
    id: 'friends-block-dialog',
    title: ['Block ', name, '?'],
    text: "You won't see their messages in the lobby chat, and they can't send you friend requests, messages or match chat. If you are friends, that ends too.",
    confirm: 'Block',
  });
  if (!yes) return null;
  const result = await friends.block(player);
  showNotice(result.text);
  return result;
}

/** Asks, ends the friendship, and says how it went. null when the player changed their mind. */
export async function removeAsking(friends: PageFriends, friend: { readonly uid: Uid; readonly name: string | null }): Promise<FriendsResult | null> {
  const yes = await askFirst({
    id: 'friends-remove-dialog',
    title: ['Remove ', el('bdi', null, displayText(friend.name ?? 'this player')), '?'],
    text: 'You will no longer be friends, for either of you. Your messages stay, but neither of you can send new ones.',
    confirm: 'Remove',
  });
  if (!yes) return null;
  const result = await friends.remove(friend.uid);
  showNotice(result.text);
  return result;
}

// ── For one player ────────────────────────────────────────────────────────────

const BUTTON_WORDS: Readonly<Record<Exclude<Relation, 'me'>, string>> = {
  none: 'Add friend',
  'asked-me': 'Accept request',
  sent: 'Request sent',
  friend: 'Friends',
  blocked: 'Blocked',
};

export interface FriendButtonOptions {
  /** Smaller, for a row in a list. */
  readonly compact?: boolean;
  /** Default: the page's, friendsOf(ctx). */
  readonly friends?: PageFriends;
}

/**
 * The button for one player, as far as friends go: "Add friend", "Accept request", and while there
 * is nothing to press, "Request sent", "Friends" or "Blocked". Hidden for the player itself, and
 * while this one can't add friends (friendsOf(ctx).view.missing says why). Pressing it says how it
 * went with showNotice(). Keeps the page's friends up to date until it is disposed.
 */
export function mountFriendButton(
  ctx: OnlineContext,
  player: { readonly uid: Uid; readonly name: string },
  options: FriendButtonOptions = {},
): MountedItem & { readonly el: HTMLButtonElement } {
  const friends = options.friends ?? friendsOf(ctx);
  const release = friends.hold();
  let busy = false;
  const button = el('button', {
    class: ['friends-player-button', options.compact && 'is-compact'],
    attrs: { type: 'button', 'data-uid': player.uid },
    on: { click: () => void press() },
  });

  async function press(): Promise<void> {
    const relation = friends.relation(player.uid);
    if (busy || (relation !== 'none' && relation !== 'asked-me')) return;
    busy = true;
    update();
    const result = await friends.request(player);
    busy = false;
    update();
    showNotice(result.text);
  }

  function update(): void {
    const relation = friends.relation(player.uid);
    button.hidden = relation === 'me' || friends.view.missing !== null;
    if (relation === 'me') return;
    const words = BUTTON_WORDS[relation];
    if (button.textContent !== words) button.textContent = words;
    const idle = relation !== 'none' && relation !== 'asked-me';
    button.disabled = busy;
    button.setAttribute('aria-disabled', String(idle || busy));
    button.classList.toggle('is-idle', idle);
    button.setAttribute('aria-label', `${words}: ${displayText(player.name)}`);
  }

  const off = friends.subscribe(update);
  update();
  return {
    el: button,
    update,
    dispose() {
      off();
      release();
    },
  };
}

// ── Asking first, telling after ───────────────────────────────────────────────

export interface Question {
  /** Of the dialog; its buttons are `btn-${id}-confirm` and `btn-${id}-cancel`. */
  readonly id: string;
  /** Text, or text with names in <bdi>. */
  readonly title: Child;
  readonly text: string;
  /** The word on the button that goes ahead. */
  readonly confirm: string;
  /** The word on the button that doesn't. Default: Cancel. */
  readonly cancel?: string;
}

/** Over everything, the match's chrome (1100) and the match-found banner (10000) too. */
const DIALOG_LAYER = 11_000;

/**
 * A question with two answers, over whatever is on screen: true for `confirm`, false for Cancel,
 * Escape or a press beside it, and when `signal` aborts (what it asked about is gone). While it is
 * open no key reaches anything else, the board's keys neither. Focus goes back where it was.
 */
export function askFirst(question: Question, { signal }: { readonly signal?: AbortSignal } = {}): Promise<boolean> {
  const { id } = question;
  document.getElementById(id)?.closest('.friends-dialog-layer')?.remove(); // one at a time
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let ended = false;
    const end = (answer: boolean) => {
      if (ended) return;
      ended = true;
      window.removeEventListener('keydown', keys, true);
      signal?.removeEventListener('abort', gone);
      layer.remove();
      before?.focus();
      resolve(answer);
    };
    const gone = () => end(false);
    signal?.addEventListener('abort', gone);
    const yes = el('button', { class: 'friends-dialog-yes', attrs: { id: `btn-${id}-confirm`, type: 'button' }, on: { click: () => end(true) } }, question.confirm);
    const no = el('button', { attrs: { id: `btn-${id}-cancel`, type: 'button' }, on: { click: () => end(false) } }, question.cancel ?? 'Cancel');
    const keys = (event: KeyboardEvent) => {
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        end(false);
      } else if (event.key === 'Tab') {
        event.preventDefault(); // the two buttons take turns
        (document.activeElement === no ? yes : no).focus();
      }
    };
    const layer = el('div', {
      class: 'friends-dialog-layer',
      attrs: { style: `z-index:${DIALOG_LAYER}` },
      on: { click: (event) => { if (event.target === layer) end(false); } },
    }, el('div', { class: 'friends-dialog', attrs: { id, role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': `${id}-title`, 'aria-describedby': `${id}-text` } },
      el('h2', { class: 'friends-dialog-title', attrs: { id: `${id}-title` } }, question.title),
      el('p', { class: 'friends-dialog-text', attrs: { id: `${id}-text` } }, question.text),
      el('div', { class: 'friends-dialog-buttons' }, no, yes)));
    window.addEventListener('keydown', keys, true);
    document.body.append(layer);
    no.focus();
  });
}

/** How long a notice stays. */
export const NOTICE_MS = 5_000;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

/** Says how an act ended, for a few seconds, at the foot of the screen. Nothing for ''. */
export function showNotice(text: string): void {
  if (text === '') return;
  let notice = document.getElementById('friends-notice');
  if (!notice) {
    notice = el('p', { class: 'friends-notice', attrs: { id: 'friends-notice', role: 'status', hidden: true } });
    document.body.append(notice);
  }
  notice.textContent = text;
  notice.hidden = false;
  clearTimeout(noticeTimer);
  const shown = notice;
  noticeTimer = setTimeout(() => { shown.hidden = true; }, NOTICE_MS);
}
