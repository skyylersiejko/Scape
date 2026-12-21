// The chat of a match on screen: a button under the opponent's name, what the opponent says in a
// bubble beside it for a few seconds, and behind the button the messages, twelve emotes for
// everybody and a box to type in for premium members (SOCIAL.md §4.12). A player without premium has
// a lock there instead, with the Premium button: it says in place what premium is, since the way to
// the lobby's Premium tab would leave the match. What there is to show comes from net/mchat.ts.
//
// It stays at one place of the screen but lives in two slots of the match chrome. While the match
// is being played it is in `side`, under the board's dialogs. Before that and after it, it is in
// `result`, over them: "good luck" and "good game" are said while a dialog covers the board.
//
// Space passes priority on the board. No key pressed in here gets there, and a button that was
// clicked gives the keyboard back at once, so that Space still passes after "Good game".

import '../styles/chat.css';
import { MatchRoom, chatMutes, type ChatMutes } from '../net/mchat';
import { EMOTES, emoteText, parseEmote, type Emote, type Rings, type ThreadMessage } from '../net/social-contract';
import type { MatchChromeContext, MatchChromeItem, MountedItem } from '../screens/match/chrome';
import { ChatInput, ChatLog, type LogMessage } from './chat-parts';
import { el, setText } from './dom';
import { iconEl } from './icons';
import { MESSAGE_ACTIONS, openActions, type ChatMessage, type MessageActions, type OpenActions } from './message-actions';
import { PREMIUM_TEXT, premiumInfo } from './premium';
import { displayText } from './sanitize';

export const matchChat: MatchChromeItem = { id: 'match-chat', slot: 'side', order: 20, mount: (ctx) => placeChat(ctx, 'side') };
export const matchChatOver: MatchChromeItem = { id: 'match-chat-over', slot: 'result', order: 90, mount: (ctx) => placeChat(ctx, 'result') };

/** What an emote says, on its button and in the chat. */
export const EMOTE_WORDS: Readonly<Record<Emote, string>> = {
  gg: 'Good game', gl: 'Good luck', hf: 'Have fun', wp: 'Well played', hi: 'Hi!', ty: 'Thanks',
  sorry: 'Sorry', oops: 'Oops', nice: 'Nice!', wow: 'Wow!', hmm: 'Hmm…', ouch: 'Ouch!',
};

/** How long the opponent's words stay beside the button. */
export const BUBBLE_MS = 6_000;
/** The open chat ends this far above the hand. */
const ABOVE_HAND_PX = 8;

export interface MatchChatOptions {
  /** The ring sizes that the rules were built with. */
  readonly rings?: Rings;
  readonly mutes?: ChatMutes;
  /** Default: every feature's, MESSAGE_ACTIONS. */
  readonly actions?: readonly MessageActions[];
}

type Slot = 'side' | 'result';
interface OpenChat {
  readonly places: Map<Slot, HTMLElement>;
  /** Moves the chat to the slot it belongs in now, and draws it. */
  update(): void;
  dispose(): void;
}

/** One chat for each match on screen, whichever of its two slots is mounted first. */
const chats = new WeakMap<object, OpenChat>();

export function placeChat(ctx: MatchChromeContext, slot: Slot, options?: MatchChatOptions): MountedItem {
  let chat = chats.get(ctx.session);
  if (!chat) chats.set(ctx.session, (chat = openChat(ctx, options)));
  const { places, update, dispose } = chat;
  const place = el('div', { class: `matchchat-place is-${slot}` });
  places.set(slot, place);
  return {
    el: place,
    update,
    dispose() {
      places.delete(slot);
      if (places.size > 0) return; // the other slot still has it
      chats.delete(ctx.session);
      dispose();
    },
  };
}

function openChat(ctx: MatchChromeContext, { rings, mutes = chatMutes(), actions: features = MESSAGE_ACTIONS }: MatchChatOptions = {}): OpenChat {
  const { session, viewerUid } = ctx;
  const places = new Map<Slot, HTMLElement>();
  const room = new MatchRoom(ctx, session, mutes, rings);
  const opponentName = () => session.opponent.name ?? 'Opponent';
  let unread = 0;
  let bubbleTimer: ReturnType<typeof setTimeout> | undefined;
  let actions: OpenActions<ChatMessage> | null = null;

  const count = el('span', { class: 'matchchat-count', attrs: { hidden: true } });
  const toggle = el('button', {
    class: 'matchchat-toggle',
    attrs: { id: 'btn-match-chat', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'match-chat-panel' },
    on: { click: (event) => (panel.hidden ? open(event.detail === 0) : close()) },
  }, 'Chat', count);
  const bubble = el('div', { class: 'matchchat-bubble', attrs: { id: 'match-chat-bubble', role: 'status' } });

  const log = new ChatLog<LogMessage>({
    id: 'match-chat-log',
    label: 'Messages of this match',
    empty: 'Nothing said yet',
    now: ctx.serverNow,
    draw: drawEmote,
    actionsFor: ({ s, by, name, text, at }) => actions?.actionsFor({ chat: 'match', mid: session.mid, s, by, name, text, at }) ?? [],
  });
  const input = new ChatInput({
    id: 'match-chat',
    label: 'Message to your opponent',
    now: ctx.serverNow,
    send: (text) => room.send(text),
    cancel: () => room.cancel(),
  });
  const emotes = el('div', { class: 'matchchat-emotes', attrs: { id: 'match-chat-emotes', role: 'group', 'aria-label': 'Emotes' } },
    EMOTES.map((emote) => el('button', {
      attrs: { type: 'button', 'data-emote': emote }, on: { click: () => void sendEmote(emote) },
    }, EMOTE_WORDS[emote])));
  const hint = el('p', { class: 'matchchat-hint', attrs: { id: 'match-chat-hint' } });
  const premiumMore = el('div', { class: 'matchchat-premium', attrs: { id: 'match-chat-premium', hidden: true } });
  const premiumButton = el('button', {
    class: 'matchchat-premium-button',
    attrs: { id: 'btn-match-chat-premium', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'match-chat-premium' },
    on: { click: () => showPremium(premiumMore.hidden) },
  }, iconEl('crown'), PREMIUM_TEXT.button);
  const lock = el('div', { class: 'matchchat-lock', attrs: { id: 'match-chat-lock', hidden: true } },
    el('p', { class: 'matchchat-lock-text' }, iconEl('lock', { label: 'Locked' }), el('span', null, PREMIUM_TEXT.lock)),
    premiumButton, premiumMore);
  const note = el('p', { class: 'matchchat-note', attrs: { id: 'match-chat-status', role: 'status' } });
  const mute = el('button', {
    class: 'matchchat-mute', attrs: { id: 'btn-match-chat-mute', type: 'button' }, on: { click: () => room.mute(!room.view.muted) },
  });
  const panel = el('section', { class: 'matchchat-panel', attrs: { id: 'match-chat-panel', 'aria-label': 'Chat with your opponent', hidden: true } },
    el('div', { class: 'matchchat-talk' }, log.el, input.el, hint, lock),
    el('div', { class: 'matchchat-quick' }, emotes, note, mute));
  const root = el('div', {
    class: 'matchchat',
    attrs: { id: 'match-chat' },
    on: {
      keydown: (event) => {
        event.stopPropagation();
        if (event.key === 'Escape' && !panel.hidden) close();
      },
    },
  }, el('div', { class: 'matchchat-bar' }, toggle, bubble), panel);

  const handle = { changed: () => log.refreshActions(), removed: () => {} };
  actions = openActions(features, (feature) => feature.open(ctx, handle));

  function open(byKeyboard: boolean): void {
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    unread = 0;
    hush();
    render();
    fit();
    if (!input.el.hidden && (byKeyboard || !matchMedia('(pointer: coarse)').matches)) input.focus();
    else if (byKeyboard) emotes.querySelector('button')?.focus();
  }

  /** Closes it, and gives the keyboard back to the board. */
  function close(): void {
    if (panel.contains(document.activeElement) || document.activeElement === toggle) (document.activeElement as HTMLElement).blur();
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  }

  async function sendEmote(emote: Emote): Promise<void> {
    note.textContent = '';
    const result = await room.send(emoteText(emote));
    if (!result.ok) note.textContent = result.text;
  }

  function hear({ t }: ThreadMessage): void {
    if (!panel.hidden) return;
    unread += 1;
    clearTimeout(bubbleTimer);
    bubble.replaceChildren(el('span', { class: 'matchchat-says' }, `${displayText(opponentName())}: `), el('bdi', null, wordsOf(t)));
    bubbleTimer = setTimeout(hush, BUBBLE_MS);
    render();
  }

  function hush(): void {
    clearTimeout(bubbleTimer);
    bubble.replaceChildren();
  }

  /** What premium is, under the lock; the lock shows only while the player has none. */
  function showPremium(open: boolean): void {
    premiumMore.hidden = !open;
    premiumButton.setAttribute('aria-expanded', String(open));
    premiumMore.replaceChildren(...(open ? [premiumInfo('match-chat-premium-info', null, ctx.serverNow())] : []));
  }

  function render(): void {
    const view = room.view;
    root.hidden = view.reading === 'failed';
    setText(count, unread > 0 ? String(unread) : null);
    toggle.setAttribute('aria-label', unread > 0 ? `Chat, ${unread} new` : 'Chat');
    if (panel.hidden) return;

    log.show(view.messages.map(({ s, by, t, at }) => ({ s, by, text: t, at, mine: by === viewerUid, name: by === viewerUid ? 'You' : opponentName() })));
    const sendingText = view.sending !== null && parseEmote(view.sending.text) === null;
    emotes.hidden = view.closed !== null;
    for (const button of emotes.querySelectorAll('button')) {
      button.setAttribute('aria-disabled', String(view.sending !== null));
      button.classList.toggle('is-sending', view.sending?.text === emoteText(button.dataset.emote as Emote));
    }
    input.el.hidden = view.closed !== null || (view.missing !== null && !sendingText);
    input.show({ maxLen: view.maxLen, sending: sendingText ? view.sending : null, connected: ctx.presence.isConnected() });
    const locked = input.el.hidden && view.closed === null && view.missing?.what === 'premium';
    if (lock.hidden !== !locked) {
      lock.hidden = !locked;
      if (!locked) showPremium(false);
    }
    setText(hint, view.closed ?? (input.el.hidden && !locked && view.missing!.what !== 'loading' ? view.missing!.text : null));
    mute.textContent = view.muted ? "Show this opponent's messages" : "Mute this opponent's messages";
  }

  /** Never over the hand. After the match there is none to play from. */
  function fit(): void {
    if (panel.hidden) return;
    const hand = session.phase === 'ended' ? null : document.querySelector('#hand-area');
    const bottom = Math.min(window.innerHeight, hand?.getBoundingClientRect().top ?? Infinity) - ABOVE_HAND_PX;
    panel.style.maxHeight = `${Math.max(0, Math.floor(bottom - panel.getBoundingClientRect().top))}px`;
  }

  function arrange(): void {
    const place = places.get(session.phase === 'playing' ? 'side' : 'result') ?? [...places.values()][0];
    if (place && root.parentElement !== place) {
      const focused = root.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
      place.append(root);
      focused?.focus();
      log.moved();
      fit();
    }
    render();
  }

  const offs = [room.subscribe(render), room.onArrival(hear), ctx.presence.onConnectionChange(render)];
  window.addEventListener('resize', fit);
  return {
    places,
    update: arrange,
    dispose() {
      for (const off of offs) off();
      window.removeEventListener('resize', fit);
      clearTimeout(bubbleTimer);
      room.dispose();
      actions?.dispose();
      log.dispose();
      input.dispose();
    },
  };
}

function wordsOf(text: string): string {
  const emote = parseEmote(text);
  return emote ? EMOTE_WORDS[emote] : displayText(text);
}

function drawEmote(text: string): HTMLElement | null {
  const emote = parseEmote(text);
  return emote && el('p', { class: 'chatlog-text matchchat-emote' }, EMOTE_WORDS[emote]);
}
