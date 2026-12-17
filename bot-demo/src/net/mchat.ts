// The chat of one match without a screen (SOCIAL.md §4.4 and §6): what the two players have said,
// typed text from accounts and emotes from everybody. ui/MatchChat.ts shows it.
//
// A match keeps at most MCHAT_RING messages, so they are read whole, with one listener for as long
// as the match is on screen. Muting the opponent is this device's own business: nothing is written
// to the server, and the opponent isn't told.

import type { OnlineContext } from '../main';
import type { OnlineMatchSession } from '../match/online/session';
import { browserStore, memoryStore, type KeyValueStore } from '../match/online/storage';
import { watchMissing, type Missing } from './account';
import { configOf, limitsOf, type ConfigWatch } from './config';
import { limitedAct, type ActResult, type Wait } from './rate';
import {
  RINGS,
  mchatHeadPath,
  mchatMessagePath,
  mchatPath,
  mchatUpdate,
  parseEmote,
  ringMessages,
  type Rings,
  type ThreadHead,
  type ThreadMessage,
} from './social-contract';

/** Looks again this often: the chat of a match closes with time alone. */
const LOOK_AGAIN_MS = 15_000;
/** Pauses before reading is tried again after it was refused. */
const START_AGAIN_MS = [1_000, 3_000, 10_000];

/** Everything there is to show. */
export interface MatchRoomView {
  readonly reading: 'loading' | 'open' | 'failed';
  /** Oldest first, without the opponent's while they are muted here. */
  readonly messages: readonly ThreadMessage[];
  /** Why nobody can send anything, not even an emote; null while the chat is open. */
  readonly closed: string | null;
  /** What this player needs before it can type; null when it may. Emotes need nothing. */
  readonly missing: Missing | null;
  /** Longest typed message, in UTF-16 units. */
  readonly maxLen: number;
  readonly muted: boolean;
  /** The message that is on its way, and what it waits for. */
  readonly sending: { readonly text: string; readonly wait: Wait | null } | null;
}

/** What the chat needs to know about its match. */
export type ChatMatch = Pick<OnlineMatchSession, 'mid' | 'meta' | 'opponent'>;

export class MatchRoom {
  private readonly config: ConfigWatch;
  private readonly offs: Array<() => void> = [];
  private readonly listeners = new Set<() => void>();
  private readonly arrivals = new Set<(message: ThreadMessage) => void>();
  private endListener: (() => void) | null = null;
  private startAgain: ReturnType<typeof setTimeout> | undefined;
  private refusals = 0;
  private disposed = false;
  private messages: ThreadMessage[] | null = null;
  /** The number of the opponent's newest message; null before the first answer, so that old messages are no news. */
  private newestTheirs: number | null = null;
  private missing: Missing | null = { what: 'loading', text: 'One moment…', route: null };
  private sending: MatchRoomView['sending'] = null;
  private stopSending: AbortController | null = null;
  /** The number of the player's own message while the server has not taken it. */
  private unconfirmed: number | null = null;

  constructor(
    private readonly ctx: OnlineContext,
    private readonly match: ChatMatch,
    private readonly mutes: ChatMutes = chatMutes(),
    private readonly rings: Rings = RINGS,
  ) {
    this.config = configOf(ctx.client);
    this.offs.push(
      this.config.subscribe(() => this.changed()),
      watchMissing(ctx, 'matchText', (missing) => {
        this.missing = missing;
        this.changed();
      }),
    );
    const timer = setInterval(() => this.changed(), LOOK_AGAIN_MS);
    this.offs.push(() => clearInterval(timer));
    this.start();
  }

  get view(): MatchRoomView {
    const { uid } = this.ctx;
    const muted = this.mutes.has(this.match.opponent.uid);
    return {
      reading: this.messages ? 'open' : this.refusals > START_AGAIN_MS.length ? 'failed' : 'loading',
      messages: (this.messages ?? []).filter(({ s, by }) => (by === uid ? s !== this.unconfirmed : !muted)),
      closed: this.closed(),
      missing: this.missing,
      maxLen: this.config.value.limits.mchatMaxLen ?? 0,
      muted,
      sending: this.sending,
    };
  }

  /** Calls `listener` whenever the view may have changed. Returns the function that stops it. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Calls `listener` with each message that the opponent sends from now on, unless they are muted. */
  onArrival(listener: (message: ThreadMessage) => void): () => void {
    this.arrivals.add(listener);
    return () => void this.arrivals.delete(listener);
  }

  /** Shows the opponent's messages on this device, or doesn't, in this match and in later ones. */
  mute(on: boolean): void {
    this.mutes.set(this.match.opponent.uid, on);
    this.changed();
  }

  /** Ends everything. A message that still waits is called off. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.arrivals.clear();
    this.cancel();
    clearTimeout(this.startAgain);
    this.endListener?.();
    for (const off of this.offs.splice(0)) off();
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private start(): void {
    const { onValue, ref } = this.ctx.client.sdk.database;
    this.endListener = onValue(ref(this.ctx.client.db, mchatPath(this.match.mid)), (snap) => {
      this.refusals = 0;
      this.heard(ringMessages<ThreadMessage>((snap.val() as { m?: unknown } | null)?.m));
    }, (error) => {
      this.endListener = null;
      const pause = START_AGAIN_MS[this.refusals];
      this.refusals += 1;
      this.messages = null;
      if (pause === undefined) console.warn('[scape] the chat of this match could not be read:', error);
      else this.startAgain = setTimeout(() => this.start(), pause);
      this.changed();
    });
  }

  private heard(messages: ThreadMessage[]): void {
    const theirs = messages.filter(({ by }) => by !== this.ctx.uid);
    const known = this.newestTheirs;
    this.messages = messages;
    this.newestTheirs = Math.max(known ?? 0, theirs.at(-1)?.s ?? 0);
    this.changed();
    if (known === null || this.mutes.has(this.match.opponent.uid)) return;
    for (const message of theirs) {
      if (message.s > known) for (const listener of [...this.arrivals]) listener(message);
    }
  }

  private closed(): string | null {
    const limits = limitsOf(this.config.value, 'mchatMs', 'mchatDay', 'mchatMaxLen', 'mchatOpenMs');
    if (!limits) return this.config.settled ? 'The chat is unavailable right now' : 'One moment…';
    const at = this.match.meta()?.at;
    return at !== undefined && this.ctx.serverNow() - at >= limits.mchatOpenMs ? 'The chat of this match is over' : null;
  }

  /**
   * Sends one message: an emote (emoteText()), or text that isMessageText() accepts with the limit
   * `maxLen`. One at a time; `sending` shows it until the server has taken it or nothing came of
   * it. Never rejects.
   */
  async send(text: string): Promise<ActResult> {
    if (this.sending) return { ok: false, why: 'cancelled', text: '' };
    const { client, uid } = this.ctx;
    const { mid } = this.match;
    const { get, ref } = client.sdk.database;
    const typed = parseEmote(text) === null;
    this.sending = { text, wait: null };
    this.stopSending = new AbortController();
    this.changed();
    const result = await limitedAct<ThreadHead>(this.ctx, {
      kind: 'mchat',
      signal: this.stopSending.signal,
      gate: () => this.closed() ?? (typed ? this.missing?.text ?? null : null),
      onWait: (wait) => {
        this.sending = { text, wait };
        this.changed();
      },
      message: {
        text,
        // Both reads are answered by the running listener's copy, which a refusal has just corrected.
        head: async () => (await get(ref(client.db, mchatHeadPath(mid)))).val() as ThreadHead | null,
        read: async (s) => {
          const message = (await get(ref(client.db, mchatMessagePath(mid, s, this.rings)))).val() as ThreadMessage | null;
          return message?.s === s ? message : null;
        },
      },
      build: ({ rates, day, head }, ts) => {
        this.unconfirmed = (head?.s ?? 0) + 1;
        return mchatUpdate({ by: uid, rates, day, mid, t: text, head }, ts, this.rings);
      },
    });
    this.sending = null;
    this.stopSending = null;
    this.unconfirmed = null;
    this.changed();
    return result;
  }

  /** Calls off a message that waits. One that is under way can't be taken back. */
  cancel(): void {
    this.stopSending?.abort();
  }
}

// ── Whom this device has muted ────────────────────────────────────────────────

export const MUTED_STORAGE_KEY = 'scape.chat.muted.v1';
/** The list keeps the last ones only, so that it never grows without end. */
export const MUTED_KEPT = 200;

export interface ChatMutes {
  has(uid: string): boolean;
  set(uid: string, muted: boolean): void;
}

/** Where nothing can be stored, a mute lasts until the page is closed. */
const pageStore = memoryStore();

/** The players whose match chat is muted on this device. */
export function chatMutes(store: KeyValueStore = browserStore() ?? pageStore): ChatMutes {
  let uids = readMuted(store);
  return {
    has: (uid) => uids.includes(uid),
    set(uid, muted) {
      uids = [...readMuted(store).filter((other) => other !== uid), ...(muted ? [uid] : [])].slice(-MUTED_KEPT);
      try {
        store.setItem(MUTED_STORAGE_KEY, JSON.stringify(uids));
      } catch {
        // full or blocked: it holds for this match
      }
    },
  };
}

function readMuted(store: KeyValueStore): string[] {
  try {
    const saved: unknown = JSON.parse(store.getItem(MUTED_STORAGE_KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter((uid): uid is string => typeof uid === 'string') : [];
  } catch {
    return []; // not ours, or storage is blocked
  }
}
