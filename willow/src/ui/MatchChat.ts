// The chat of a match on screen: a button, and behind it the messages, twelve emotes for everybody and
// a box to type in for premium members (SOCIAL.md §4.12). A player without premium has a lock there
// instead, with the Premium button: it says in place what premium is, since the way to the lobby's
// Premium tab would leave the match. What there is to show comes from net/mchat.ts.
//
// While the match is being played it belongs to the player's ritual zone (styles/slate.css). What either
// player says stands in the zone, behind its cards, for a few seconds (ChatSlate.ts); the tab counts what is new
// until the chat is opened, and then the new words come up there once more.
// The button is a tab at the zone's left side; one press brings the emotes out beside it, one press on an
// emote sends it, and they are gone again. The list of all messages, and the box to type in where a
// keyboard would cover the zone, are the other face of the same panel. The words are kept in the zone by the
// board (match/chrome.ts, MatchBoard). The tab and the panel are not on the board, which is drawn anew at
// every move: they stand over it, in the slot `side` of the match chrome, where nothing takes a pressed
// button or the keyboard away from them, and are told where the zone is.
//
// Before the match and after it a dialog covers the board, and "good luck" and "good game" are said over
// it: then the chat is in the slot `result`, a button at the edge of the screen with what the opponent says
// in a bubble beside it for a few seconds, and the panel shows everything at once.
//
// Space passes priority on the board. No key pressed in here gets there, and a button that was
// clicked gives the keyboard back at once, so that Space still passes after "Good game".

import '../styles/chat.css';
import '../styles/slate.css';
import { MatchRoom, chatMutes, type ChatMutes } from '../net/mchat';
import { EMOTES, emoteText, parseEmote, type Emote, type Rings, type ThreadMessage } from '../net/social-contract';
import type { MatchChromeContext, MatchChromeItem, MountedItem } from '../screens/match/chrome';
import { ChatSlate } from './ChatSlate';
import { ChatInput, ChatLog, type LogMessage } from './chat-parts';
import { byFinger, el, say, setText } from './dom';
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
/** How long the zone says why something wasn't sent. */
const REFUSED_MS = 6_000;
/** For so long after the tab has brought the panel out, a press where the tab lies is one on the tab. */
const SECOND_TAP_MS = 600;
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
/** Beside the ritual zone the panel shows one of its two halves: the emotes, or the messages with the box to type in. */
type Face = 'quick' | 'talk';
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
  /** What is said, for the board's ritual zone; null where there is no board. */
  const slate = ctx.board ? new ChatSlate() : null;
  const onSlate = () => slate !== null && session.phase === 'playing';
  let face: Face = 'quick';
  /** The numbers of the opponent's messages since the chat was open last. */
  let unread: number[] = [];
  let bubbleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Why the last emote wasn't sent, for a while. */
  let refused: string | null = null;
  let refusedTimer: ReturnType<typeof setTimeout> | undefined;
  let wasMuted = false;
  let openedAt = -Infinity;
  let actions: OpenActions<ChatMessage> | null = null;

  const count = el('span', { class: 'matchchat-count', attrs: { hidden: true } });
  const toggle = el('button', {
    class: 'matchchat-toggle',
    // A card let go on the tab goes where the tab hangs: into the ritual zone (screens/board/dragging.ts).
    attrs: { id: 'btn-match-chat', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'match-chat-panel', 'data-drop': slate && 'ritual' },
    on: { click: (event) => (panel.hidden ? open(event.detail === 0) : close()), animationend: () => toggle.classList.remove('is-new') },
  }, el('span', { class: 'matchchat-toggle-words' }, 'Chat'), count);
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
      attrs: { type: 'button', 'data-emote': emote }, on: { click: (event) => void sendEmote(emote, event.detail === 0) },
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
    slate && el('p', { class: 'matchchat-lock-short' }, iconEl('lock', { label: 'Locked' }), PREMIUM_TEXT.lockShort),
    premiumButton, premiumMore);
  const note = el('p', { class: 'matchchat-note', attrs: { id: 'match-chat-status', role: 'status' } });
  const mute = el('button', {
    class: 'matchchat-mute', attrs: { id: 'btn-match-chat-mute', type: 'button' }, on: { click: () => room.mute(!room.view.muted) },
  });
  /** To the panel's other half. Only beside the ritual zone: elsewhere both are there at once. */
  const turn = el('button', { class: 'matchchat-turn', attrs: { id: 'btn-match-chat-turn', type: 'button' }, on: { click: (event) => turnTo(face === 'quick' ? 'talk' : 'quick', event.detail === 0) } });
  const panel = el('section', { class: 'matchchat-panel', attrs: { id: 'match-chat-panel', 'aria-label': 'Chat with your opponent', hidden: true } },
    el('div', { class: 'matchchat-talk' }, log.el, input.el, hint, lock),
    el('div', { class: 'matchchat-quick' }, emotes, note, slate && turn, mute));
  // On the smallest phones it comes out over a part of the tab (slate.css): a quick second tap puts it away and says nothing.
  panel.addEventListener('click', (event) => {
    if (event.detail === 0 || performance.now() - openedAt > SECOND_TAP_MS) return;
    const { left, top, right, bottom } = toggle.getBoundingClientRect();
    if (event.clientX <= left || event.clientX >= right || event.clientY <= top || event.clientY >= bottom) return;
    event.stopPropagation();
    close();
  }, true);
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
    openedAt = performance.now();
    toggle.setAttribute('aria-expanded', 'true');
    toggle.classList.remove('is-new');
    showFace('quick');
    if (unread.length > 0) slate?.again(unread[0]);
    unread = [];
    hush();
    render();
    fit();
    // By a finger, beside the zone, the box to type in is on the other face.
    const types = !input.el.hidden && !(onSlate() && byFinger());
    if (types && (byKeyboard || !byFinger())) input.focus();
    else if (byKeyboard) emotes.querySelector('button')?.focus();
  }

  function showFace(next: Face): void {
    face = next;
    panel.dataset.face = next;
    if (next === 'quick' && onSlate()) showPremium(false);
  }

  /** The panel's other half, for a player who wants more than an emote. */
  function turnTo(next: Face, byKeyboard: boolean): void {
    showFace(next);
    render();
    fit();
    log.moved();
    if (next === 'talk' && !input.el.hidden && !byFinger()) input.focus();
    else if (byKeyboard) turn.focus();
  }

  /** Closes it, and gives the keyboard back to the board. */
  function close(): void {
    if (panel.contains(document.activeElement) || document.activeElement === toggle) (document.activeElement as HTMLElement).blur();
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  }

  async function sendEmote(emote: Emote, byKeyboard: boolean): Promise<void> {
    if (room.view.sending) return; // one at a time: the buttons say so
    note.textContent = '';
    refuse(null);
    const sent = room.send(emoteText(emote));
    // Beside the zone it stands there at once, and the panel lies over the player's side: it goes.
    if (onSlate()) {
      close();
      if (byKeyboard) toggle.focus();
    }
    const result = await sent;
    if (result.ok) return;
    note.textContent = result.text;
    refuse(result.text || null); // called off: there is nothing to say
  }

  /** Says in the zone for a while why something wasn't sent; the panel, which says it too, is closed by then. */
  function refuse(why: string | null): void {
    clearTimeout(refusedTimer);
    refused = why;
    if (why !== null) {
      refusedTimer = setTimeout(() => refuse(null), REFUSED_MS);
      if (onSlate()) { // for a screen reader; after the match the same line is seen beside the button
        clearTimeout(bubbleTimer);
        bubble.replaceChildren(why);
        bubbleTimer = setTimeout(hush, REFUSED_MS);
      }
    }
    write();
  }

  function hear({ s, t }: ThreadMessage): void {
    // The list says it, to the eye and to a screen reader. The emotes don't: beside the zone the words are in the zone.
    if (!panel.hidden && !(onSlate() && face === 'quick')) return;
    if (panel.hidden) {
      unread.push(s);
      if (onSlate()) lightTab();
    }
    clearTimeout(bubbleTimer);
    bubble.replaceChildren(el('span', { class: 'matchchat-says' }, `${displayText(opponentName())}: `), el('bdi', null, wordsOf(t)));
    bubbleTimer = setTimeout(hush, BUBBLE_MS);
    render();
  }

  function hush(): void {
    clearTimeout(bubbleTimer);
    bubble.replaceChildren();
  }

  /** Once for each new message, as the Chats tab does (chats.css). */
  function lightTab(): void {
    toggle.classList.remove('is-new');
    void toggle.offsetWidth; // the light begins anew
    toggle.classList.add('is-new');
  }

  /** What premium is, under the lock; the lock shows only while the player has none. */
  function showPremium(open: boolean): void {
    if (open) showFace('talk'); // there is room for it beside the zone
    premiumMore.hidden = !open;
    premiumButton.setAttribute('aria-expanded', String(open));
    premiumMore.replaceChildren(...(open ? [premiumInfo('match-chat-premium-info', null, ctx.serverNow())] : []));
  }

  /** What is said, in the ritual zone. What the player has just sent stands there before the server has it; what a muted player said doesn't come up later. */
  function write(): void {
    if (!slate) return;
    const { reading, messages, muted, sending } = room.view;
    if (wasMuted && !muted) slate.skip();
    wasMuted = muted;
    const line = (s: number | null, text: string, mine: boolean) =>
      ({ s, name: mine ? 'You' : displayText(opponentName()), words: wordsOf(text), emote: parseEmote(text) !== null, mine });
    slate.show(reading === 'loading' ? null : [
      ...messages.map(({ s, by, t }) => line(s, t, by === viewerUid)),
      ...(sending ? [line(null, sending.text, true)] : []),
    ], refused ?? (muted ? `${displayText(opponentName())} is muted` : null));
  }

  function render(): void {
    const view = room.view;
    root.hidden = view.reading === 'failed';
    setText(count, unread.length > 0 ? String(unread.length) : null);
    toggle.setAttribute('aria-label', unread.length > 0 ? `Chat, ${unread.length} new` : 'Chat');
    write();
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
    // Beside the zone there is room for the first word only (slate.css).
    mute.replaceChildren(!view.muted ? 'Mute' : onSlate() ? 'Unmute' : 'Show', el('span', { class: 'matchchat-mute-whom' }, " this opponent's messages"));
    say(turn, face === 'talk' ? 'Emotes' : byFinger() ? 'More' : 'History'); // by a finger, the line to type in is there too
  }

  /** Never over the hand. After the match there is none to play from. */
  function fit(): void {
    if (panel.hidden) return;
    const hand = session.phase === 'ended' ? null : document.querySelector('#hand-area');
    const bottom = Math.min(window.innerHeight, hand?.getBoundingClientRect().top ?? Infinity) - ABOVE_HAND_PX;
    panel.style.maxHeight = `${Math.max(0, Math.floor(bottom - panel.getBoundingClientRect().top))}px`;
  }

  /** Where the ritual zone is on the screen now: the tab stands at its left side and the panel comes out beside it (slate.css). */
  function stand(): void {
    const zone = onSlate() ? slate!.el.parentElement : null;
    const side = zone?.closest('.player-area');
    const box = zone?.getBoundingClientRect();
    if (!side || !box || box.width === 0) return; // the board isn't on the page yet
    // A tablet's board scrolls under its bars: the tab stays in sight at their edge.
    const field = zone!.closest('.game-area')!.getBoundingClientRect();
    const top = field.height === 0 ? box.top : Math.min(Math.max(box.top, field.top), field.bottom - toggle.offsetHeight);
    const place = { x: box.left, y: top, foot: box.bottom, side: Math.max(side.getBoundingClientRect().top, field.height === 0 ? 0 : field.top) };
    for (const [name, px] of Object.entries(place)) root.style.setProperty(`--zone-${name}`, `${px}px`);
    fit();
  }

  function arrange(): void {
    const place = places.get(session.phase === 'playing' ? 'side' : 'result') ?? [...places.values()][0];
    if (place && root.parentElement !== place) {
      const focused = root.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
      // Over the board only what is in use stays open: half a message being typed.
      if (onSlate() && !panel.hidden) {
        if (focused && input.el.contains(focused)) showFace('talk');
        else close();
      }
      place.append(root);
      focused?.focus();
      log.moved();
      stand();
      fit();
    }
    render();
  }

  /** The emotes lie over the player's own side: a press beside them is for the board, and they go. */
  const pressed = ({ target }: Event): void => {
    if (onSlate() && face === 'quick' && !panel.hidden && !(target instanceof Node && root.contains(target))) close();
  };

  const offs = [room.subscribe(render), room.onArrival(hear), ctx.presence.onConnectionChange(render)];
  window.addEventListener('resize', fit);
  document.addEventListener('pointerdown', pressed, true);
  if (slate) ctx.board!.layInRitualZone(slate.el, stand);
  return {
    places,
    update: arrange,
    dispose() {
      for (const off of offs) off();
      window.removeEventListener('resize', fit);
      document.removeEventListener('pointerdown', pressed, true);
      if (slate) ctx.board!.layInRitualZone(null);
      slate?.dispose();
      clearTimeout(refusedTimer);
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
