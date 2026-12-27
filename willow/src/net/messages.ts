// What the chats share (SOCIAL.md §4.2 and §6): a window on the numbered messages of a ring, and the
// one message that is on its way.
//
// A message is known by its number s, never by its slot: the slots are used again.

import type { FirebaseClient } from './firebase';
import { limitedAct, type ActContext, type ActResult, type LimitedAct, type RingHead, type RingMessage, type Wait } from './rate';
import { ringMessages, type ThreadMessage } from './social-contract';

/** Pauses before reading is tried again after a refusal: a fresh sign-in may still be on its way. */
export const START_AGAIN_MS = [1_000, 3_000, 10_000];

/** Message s of the ring at `path`, as the server has it; null when it is gone. */
export async function messageAt<T extends { readonly s: number }>(client: FirebaseClient, path: string, s: number): Promise<T | null> {
  const { equalTo, get, limitToLast, orderByChild, query, ref } = client.sdk.database;
  const snap = await get(query(ref(client.db, path), orderByChild('s'), equalTo(s), limitToLast(1)));
  return ringMessages<T>(snap.val())[0] ?? null;
}

// ── Reading ───────────────────────────────────────────────────────────────────

export interface Ring<T> {
  readonly path: string;
  /** It holds so many messages. */
  readonly size: number;
  /** So many of the newest ones are kept up to date. */
  readonly window: number;
  /** So many older ones come with each loadMore(). */
  readonly page: number;
  /** Starts something together with the query, and returns what ends it. */
  readonly beside?: () => () => void;
  /** Hears the newest message whenever the window has changed. */
  readonly heard?: (newest: T | undefined) => void;
}

/** Whether loadMore() has something to load. */
export type Older = 'none' | 'some' | 'loading' | 'failed';

/** The newest messages of a ring while somebody looks, and older ones on request. */
export class MessageWindow<T extends { readonly s: number }> {
  private wanted = false;
  private endQuery: (() => void) | null = null;
  /** The query has started and not answered yet. */
  private fresh = false;
  private refusals = 0;
  private again: ReturnType<typeof setTimeout> | undefined;
  private live: T[] | null = null;
  /** What comes before `live`: loaded on request, or pushed out of the window by newer ones. */
  private before: T[] = [];
  private loading: 'loading' | 'failed' | null = null;
  private reachedOldest = false;

  /** `changed` is called for whatever comes from the server. */
  constructor(private readonly client: FirebaseClient, private readonly ring: Ring<T>, private readonly changed: () => void) {}

  /** What is here, the oldest first; null before the first answer. */
  get messages(): readonly T[] | null {
    return this.live && [...this.before, ...this.live];
  }

  get older(): Older {
    const oldest = this.oldest();
    if (this.live?.length !== this.ring.window || this.reachedOldest || oldest === undefined || oldest <= 1) return 'none';
    return this.loading ?? 'some';
  }

  /** The messages can't be read: retry() tries again. */
  get failed(): boolean {
    return this.refusals > START_AGAIN_MS.length;
  }

  /** True while the messages are worth their download: somebody is looking. */
  follow(on: boolean): void {
    this.wanted = on;
    if (!on) this.end();
    else if (!this.endQuery && !this.failed) this.start();
  }

  retry(): void {
    this.refusals = 0;
    this.follow(this.wanted);
  }

  /** The server has cut the query. follow() starts another one. */
  cut(): void {
    this.end();
    this.refusals = 0;
  }

  /** Nobody may read here any more: what was read goes too. */
  clear(): void {
    this.cut();
    [this.live, this.before] = [null, []];
  }

  private start(): void {
    const { limitToLast, onValue, orderByChild, query, ref } = this.client.sdk.database;
    const { path, window, beside } = this.ring;
    clearTimeout(this.again);
    this.fresh = true;
    const offs = [beside?.()];
    this.endQuery = () => { for (const off of offs.splice(0)) off?.(); };
    offs.push(onValue(query(ref(this.client.db, path), orderByChild('s'), limitToLast(window)),
      (snap) => this.heard(ringMessages<T>(snap.val())), (error) => this.refused(error)));
  }

  private end(): void {
    clearTimeout(this.again);
    this.endQuery?.();
    this.endQuery = null;
    this.fresh = false;
  }

  private refused(error: Error): void {
    this.end();
    const pause = START_AGAIN_MS[this.refusals];
    this.refusals += 1;
    if (pause === undefined) console.warn(`[scape] the messages in ${this.ring.path} could not be loaded:`, error);
    else this.again = setTimeout(() => this.start(), pause);
    this.changed();
  }

  /** The window as it is now. A message that has left it was pushed out by newer ones, or deleted. */
  private heard(window: T[]): void {
    const first = window[0]?.s ?? 0;
    // After a break nobody knows what has happened above the window, and a window that isn't full holds all there is.
    const keep = !this.fresh && window.length === this.ring.window;
    this.before = keep ? (this.messages ?? []).filter(({ s }) => s < first).slice(-this.ring.size) : [];
    if (this.before.length === 0) this.reachedOldest = false;
    if (this.fresh) this.loading = null;
    this.live = window;
    this.fresh = false;
    this.refusals = 0;
    this.ring.heard?.(window.at(-1));
    this.changed();
  }

  private oldest(): number | undefined {
    return (this.before[0] ?? this.live?.[0])?.s;
  }

  /** Loads the messages before the oldest one here. */
  async loadMore(): Promise<void> {
    const first = this.oldest();
    if (first === undefined || this.loading === 'loading') return;
    this.loading = 'loading';
    this.changed();
    const { endAt, get, limitToLast, orderByChild, query, ref } = this.client.sdk.database;
    const { path, page } = this.ring;
    try {
      const found = ringMessages<T>((await get(query(ref(this.client.db, path), orderByChild('s'), endAt(first - 1), limitToLast(page)))).val());
      const start = this.oldest();
      if (start !== undefined && start <= first) { // otherwise the list has begun anew meanwhile
        this.before = [...found.filter(({ s }) => s < start), ...this.before];
        this.reachedOldest = found.length < page;
      }
      this.loading = null;
    } catch (error) {
      console.warn(`[scape] older messages in ${path} could not be loaded:`, error);
      this.loading = 'failed';
    }
    this.changed();
  }

  /** Message s is deleted. The window tells by itself; this is for the older ones. */
  forget(s: number): void {
    this.before = this.before.filter((message) => message.s !== s);
    this.changed();
  }
}

// ── Writing ───────────────────────────────────────────────────────────────────

/** A message that is on its way, and what it waits for. */
export interface Sending {
  readonly text: string;
  readonly wait: Wait | null;
}

/** The player's message on its way into a chat: one at a time. */
export class Outgoing {
  private stop: AbortController | null = null;
  private now: Sending | null = null;
  /** Its number, while the server has not taken it. */
  private number: number | null = null;

  constructor(private readonly ctx: ActContext, private readonly changed: () => void) {}

  /** Until the server has taken it, or nothing came of it. */
  get sending(): Sending | null {
    return this.now;
  }

  /** The SDK shows the page its own write at once: this is that message, and the server has not taken it. */
  holds({ s, by }: Pick<ThreadMessage, 's' | 'by'>): boolean {
    return s === this.number && by === this.ctx.uid;
  }

  /** limitedAct() with what is shown meanwhile. While another one is on its way, nothing happens. Never rejects. */
  async send<H extends RingHead>(act: Omit<LimitedAct<H>, 'signal' | 'onWait'> & { readonly message: RingMessage<H> }): Promise<ActResult> {
    if (this.now) return { ok: false, why: 'cancelled', text: '' };
    const { text } = act.message;
    this.now = { text, wait: null };
    this.stop = new AbortController();
    this.changed();
    const result = await limitedAct<H>(this.ctx, {
      ...act,
      signal: this.stop.signal,
      onWait: (wait) => {
        this.now = { text, wait };
        this.changed();
      },
      build: (seen, ts) => {
        this.number = (seen.head?.s ?? 0) + 1;
        return act.build(seen, ts);
      },
    });
    [this.now, this.stop, this.number] = [null, null, null];
    this.changed();
    return result;
  }

  /** Calls off a message that waits. One that is under way can't be taken back. */
  cancel(): void {
    this.stop?.abort();
  }
}
