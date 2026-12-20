// This device's own connection during a match. Once it has been gone for a second, the board is
// covered and takes nothing until the connection is back and the moves that were missed are in.
// The words say how long it has been and what it means for the match. After the match there is
// nothing left to protect, so then it is only a line.
//
// On an iPhone or iPad it also says, once per device, why Scape has to stay open: iOS stops
// pages in the background, and after abandonMs away the opponent can claim the win.
import type { OnlineMatchSession } from '../../match/online/session';
import { browserStore, memoryStore, type KeyValueStore } from '../../match/online/storage';
import { isRankedMeta } from '../../net/contract';
import type { MatchChromeItem, MountedItem } from '../../screens/match/chrome';
import '../../styles/match-status.css';
import { el } from '../dom';

/** A shorter gap is not worth a word. */
export const OFFLINE_AFTER_MS = 1_000;
/** How long "Back online" stays. */
export const BACK_ONLINE_MS = 2_000;
/** The way out appears only now, so that nobody presses it when the cover comes up under the pointer. */
export const EXIT_AFTER_MS = 10_000;
/** Set once the note for iPhones and iPads has been read on this device. */
export const IOS_NOTE_STORAGE_KEY = 'scape.ios-note.v1';

export const connectionBanner: MatchChromeItem = {
  id: 'connection',
  slot: 'result', // over the game's dialogs: choosing a target is a move too
  order: 10,
  mount: (ctx) => mountConnection(ctx.session, {
    store: browserStore() ?? pageStore,
    ios: isIos(navigator),
    toLobby: () => ctx.navigate({ name: 'lobby' }, { replace: true }),
  }),
};

const pageStore = memoryStore();

/** The OnlineMatchSession members this item uses. */
export type ConnectionSession = Pick<OnlineMatchSession, 'phase' | 'isConnected' | 'limits' | 'catchUp' | 'picks' | 'meta'>;

export interface ConnectionOptions {
  /** Remembers that the note for iPhones and iPads was read. */
  readonly store: Pick<KeyValueStore, 'getItem' | 'setItem'>;
  readonly ios: boolean;
  readonly toLobby: () => void;
}

export function mountConnection(session: ConnectionSession, { store, ios, toLobby }: ConnectionOptions): MountedItem {
  /** Date.now() when the connection went; null while it is there. A sleeping phone counts too. */
  let lostAt: number | null = null;
  let catchingUp = false;
  /** Tells a catch-up that a new loss has overtaken from the one that counts. */
  let attempt = 0;
  let noteRead = !ios || readMark(store);
  let tickTimer: ReturnType<typeof setTimeout> | undefined;
  let backTimer: ReturnType<typeof setTimeout> | undefined;

  const clock = el('span', { class: 'match-clock', attrs: { 'aria-live': 'off' } });
  const words = el('p');
  const exit = el('button', { attrs: { id: 'btn-offline-lobby', type: 'button' }, on: { click: toLobby } }, 'Exit to Lobby');
  const offline = el('div', { class: 'match-notice match-offline', attrs: { id: 'match-offline', hidden: true } },
    el('strong', null, 'Reconnecting… ', clock), words, exit);
  const back = el('div', { class: 'match-notice is-good', attrs: { id: 'match-online-again', hidden: true } },
    el('strong', null, 'Back online'));
  const note = el('div', { class: 'match-notice is-info', attrs: { id: 'match-ios-note', hidden: true } },
    el('p', null, iosNote(session)),
    el('button', { attrs: { id: 'btn-ios-note-ok', type: 'button' }, on: { click: understood } }, 'OK'));
  // A screen reader announces what appears in here. The clock is left out of that.
  const root = el('div', { class: 'match-notices', attrs: { role: 'status' } }, offline, back, note);

  const keys = keysOff(offline);

  function update(): void {
    if (!session.isConnected) {
      attempt += 1;
      catchingUp = false;
      if (lostAt === null) {
        lostAt = Date.now();
        hideBack();
        tick();
      }
    } else if (lostAt !== null && !catchingUp) {
      catchingUp = true;
      const mine = ++attempt;
      void session.catchUp().then(() => {
        if (mine === attempt) restored();
      });
    }
    draw();
  }

  /** Connected, and everything that happened meanwhile is on the board. */
  function restored(): void {
    const told = gone() >= OFFLINE_AFTER_MS;
    lostAt = null;
    catchingUp = false;
    clearTimeout(tickTimer);
    if (told) {
      back.hidden = false;
      backTimer = setTimeout(hideBack, BACK_ONLINE_MS);
    }
    draw();
  }

  function hideBack(): void {
    clearTimeout(backTimer);
    back.hidden = true;
  }

  const gone = (): number => (lostAt === null ? 0 : Date.now() - lostAt);

  /** Draws, and again at each full second without a connection. */
  function tick(): void {
    draw();
    if (lostAt !== null) tickTimer = setTimeout(tick, 1000 - (gone() % 1000));
  }

  function draw(): void {
    const away = gone();
    const shown = away >= OFFLINE_AFTER_MS;
    const covers = shown && session.phase !== 'ended';
    if (shown) {
      say(clock, clockText(away, Math.floor));
      const text = covers ? offlineText(session, away) : '';
      say(words, text);
      words.hidden = text === '';
      exit.hidden = !covers || away < EXIT_AFTER_MS;
    }
    offline.hidden = !shown;
    offline.classList.toggle('is-covering', covers);
    keys.hold(covers);
    note.hidden = noteRead || shown || session.phase === 'ended';
  }

  function understood(): void {
    noteRead = true;
    setMark(store);
    draw();
  }

  return {
    el: root,
    update,
    dispose() {
      attempt += 1;
      clearTimeout(tickTimer);
      clearTimeout(backTimer);
      keys.hold(false);
    },
  };
}

// ── Words ─────────────────────────────────────────────────────────────────────

/** What a lost connection means for a match that is not over, `awayMs` after it went. */
export function offlineText(session: Pick<ConnectionSession, 'phase' | 'limits' | 'picks' | 'meta'>, awayMs: number): string {
  if (session.phase === 'picking') {
    if (session.picks().mine !== null) return "Your Ancient is chosen. The match starts when you're back and your opponent has chosen too.";
    return isRankedMeta(session.meta())
      ? "Choose your Ancient as soon as you're back. A player who doesn't choose in time loses the match."
      : "Choose your Ancient as soon as you're back. If a player doesn't choose in time, nobody wins the match.";
  }
  const limit = clockText(session.limits.abandonMs);
  return awayMs < session.limits.abandonMs
    ? `Your moves wait until you're back. After about ${limit} offline your opponent can claim the win.`
    : `You have been offline for more than ${limit}, so your opponent can claim the win now. If they haven't, the match goes on when you're back.`;
}

/** Why Scape has to stay open on an iPhone or iPad. */
export function iosNote(session: Pick<ConnectionSession, 'limits' | 'meta'>): string {
  return 'Keep Scape open during a match. iPhones and iPads pause it in the background: '
    + `after about ${clockText(session.limits.abandonMs)} away your opponent can claim the win, `
    + `and if you miss the choice of your Ancient, ${isRankedMeta(session.meta()) ? 'you lose the match' : 'the match ends with no winner'}.`;
}

/** 90_000 → "1:30". Rounds up, so that a countdown reaches 0:00 only when it is over. */
export function clockText(ms: number, round: (seconds: number) => number = Math.ceil): string {
  const seconds = Math.max(0, round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Sets a text only when it changes, so that a screen reader does not hear the same words every second. */
export function say(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

// ── Keys ──────────────────────────────────────────────────────────────────────

/**
 * The cover stops the pointer. While hold(true) is on, this stops the keys that could still move:
 * Space is the board's own key, and Enter presses the button that was pressed last. The box's own
 * button and text fields keep them.
 */
function keysOff(box: HTMLElement) {
  let held = false;
  const onKey = (event: KeyboardEvent): void => {
    if (event.code !== 'Space' && event.code !== 'Enter' && event.code !== 'NumpadEnter') return;
    const { target } = event;
    if (target instanceof HTMLElement && (box.contains(target) || target.matches('input, textarea, [contenteditable]'))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  return {
    hold(on: boolean): void {
      if (on === held) return;
      held = on;
      for (const type of ['keydown', 'keyup'] as const) {
        if (on) window.addEventListener(type, onKey, true);
        else window.removeEventListener(type, onKey, true);
      }
    },
  };
}

// ── This device ───────────────────────────────────────────────────────────────

/** iPhones, iPods and iPads. An iPad calls itself a Mac, but no Mac has a touch screen. */
export function isIos(device: Pick<Navigator, 'userAgent' | 'platform' | 'maxTouchPoints'>): boolean {
  return /iPhone|iPad|iPod/.test(device.userAgent) || (device.platform === 'MacIntel' && device.maxTouchPoints > 1);
}

function readMark(store: ConnectionOptions['store']): boolean {
  try {
    return store.getItem(IOS_NOTE_STORAGE_KEY) !== null;
  } catch {
    return false; // storage is blocked: the note comes with every match
  }
}

function setMark(store: ConnectionOptions['store']): void {
  try {
    store.setItem(IOS_NOTE_STORAGE_KEY, '1');
  } catch {
    // full or blocked: read for this match
  }
}
