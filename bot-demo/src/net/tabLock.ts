// One online tab per browser. All tabs of a browser are the same player (CONTRACT.md §4.1), so two
// that are online would play over each other, and take two of the database's 100 connections. The
// tab that is online holds a lock with the browser. Another one asks the player first (budget.ts
// shows the question) and can take over.
//
// Taking over in the middle of a match must not look like leaving it: the opponent would see the
// player go, and their countdown to a win would start. So the two tabs overlap for a moment:
//   1. The new tab steals the lock. The browser tells the old one, which is covered at once. It
//      writes presence/{me} no more (presence.ts quiet): the rules want a gap between two writes
//      there, and the new tab's first one comes next. And it ends its search, while its connection
//      is still open (cancelSearch): a pairing after the new tab has looked at active/{me} would
//      never be opened, and the opponent would wait for nothing.
//   2. The new tab goes online and announces the player: in the match that active/{me} names, and
//      in presence/{me}. The old tab had the same rows online, so nobody sees a difference.
//   3. It tells the old one that it has arrived.
//   4. The old one waits until the server has its search out of the queue, has the server forget
//      what it would do when this connection closes (mark the player offline), waits for the
//      answer, and closes it. It writes nothing. Its screens do, when they are taken down, but into
//      a connection that never opens again: that page is loaded afresh before it goes online once
//      more.
//   5. It tells the new one that it has gone. A pairing that its search made before it ended is in
//      active/{me} by then, so the new tab looks once more and opens what it finds.
// If the new tab doesn't arrive, the old one leaves like any other, and the player is marked
// offline: then nobody is there.
//
// A tab that was taken over from stays offline until the player wants it back ("Use here"), also
// when it is loaded again (LEFT_KEY). When the player signs in or out, the tab they do it in loads
// again, and so do the others that had signed in (auth.ts followSignIn). The lock must not go to
// whichever asks first: the tab the player is in must stay the online one. So that tab marks itself
// as it goes (keep(), KEEP_KEY), and its next page takes the lock back, as "Use here" would, from a
// tab that got it in between: one that asks every 2 s ("elsewhere", budget.ts), or one that was
// loaded again as well. Alone, it takes the lock as any page that is loaded again.

import type { Uid } from '../game/actions/types';
import { readActiveMatch } from '../match/online/rejoin';
import { matchPresencePath, type MatchId } from './contract';
import type { FirebaseClient } from './firebase';
import { ownPresence } from './presence';

// ── The browser's lock ────────────────────────────────────────────────────────

/** The name of the lock, and of the channel on which the tabs talk. */
export const ONLINE_LOCK = 'scape-online';

/** One holder per browser. */
export interface LockPort {
  /** Takes the lock if it is free, or becomes free within `waitMs`. */
  take(waitMs: number): Promise<boolean>;
  /** Takes it from the tab that has it. */
  steal(): Promise<void>;
  release(): void;
}

/** The Web Locks API. `onLost`: another tab has stolen the lock from this one. */
export function webLock(locks: Pick<LockManager, 'request'>, onLost: () => void): LockPort {
  /** Ends the hold; null while this tab doesn't have the lock. */
  let drop: (() => void) | null = null;

  /** True once this tab has the lock, false when `options.signal` ended the wait. */
  function request(options: LockOptions): Promise<boolean> {
    return new Promise((resolve, reject) => {
      let mine: (() => void) | null = null;
      const held = locks.request(ONLINE_LOCK, options, () => new Promise<void>((done) => {
        drop = mine = done;
        resolve(true);
      }));
      held.catch((error: unknown) => {
        if (mine === null) {
          if (options.signal?.aborted) resolve(false);
          else reject(error);
        } else if (drop === mine) {
          drop = null;
          onLost();
        }
      });
    });
  }

  return {
    async take(waitMs) {
      if (drop) return true;
      const wait = new AbortController();
      const timer = setTimeout(() => wait.abort(), waitMs);
      try {
        return (await request({ signal: wait.signal })) || drop !== null; // stolen meanwhile, by this tab
      } finally {
        clearTimeout(timer);
      }
    },
    async steal() {
      await request({ steal: true });
    },
    release() {
      drop?.();
      drop = null;
    },
  };
}

/** What the tabs say to each other. */
type Message =
  | { readonly t: 'ask' | 'steal'; readonly from: string }
  | { readonly t: 'held'; readonly to: string }
  /** The new tab has announced the player, in this match too if there is one. */
  | { readonly t: 'arrived'; readonly mid: MatchId | null }
  /** The old tab has ended its search and closed its connection. */
  | { readonly t: 'gone' };

export type TabChannel = Pick<BroadcastChannel, 'postMessage' | 'addEventListener'>;

/**
 * The same over a channel, for browsers without Web Locks and for pages that come over plain http
 * from another machine (a phone that tries the dev server). Whoever has the lock answers when
 * another tab asks; no answer means it is free. Two that ask at once: the lower id wins.
 */
export function channelLock(channel: TabChannel, onLost: () => void, id = newId()): LockPort {
  let held = false;
  let refuse: (() => void) | null = null;
  const post = (message: Message) => channel.postMessage(message);

  channel.addEventListener('message', ({ data }: MessageEvent<Message>) => {
    if (data.t === 'ask') {
      if (held || (refuse && id < data.from)) post({ t: 'held', to: data.from });
    } else if (data.t === 'held') {
      if (data.to === id) refuse?.();
    } else if (data.t === 'steal') {
      refuse?.();
      if (!held) return;
      held = false;
      onLost();
    }
  });

  return {
    async take(waitMs) {
      if (held) return true;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          held = true;
          resolve();
        }, waitMs);
        refuse = () => {
          clearTimeout(timer);
          resolve();
        };
        post({ t: 'ask', from: id });
      });
      refuse = null;
      return held;
    },
    async steal() {
      held = true;
      post({ t: 'steal', from: id });
    },
    release() {
      held = false;
    },
  };
}

const newId = (): string => Math.random().toString(36).slice(2);

// ── This tab ──────────────────────────────────────────────────────────────────

/**
 * - `idle`: this tab has not asked for the lock, or has given it back: it is not online
 * - `elsewhere`: another tab has it
 * - `here`: this tab has it and may go online
 * - `left`: another tab has taken over from this one, which stays offline until "Use here" loads
 *   it again; a reload for any other reason keeps it so (LEFT_KEY)
 */
export type TabState = 'idle' | 'elsewhere' | 'here' | 'left';

/** The page's online session, as far as a handover needs it. */
export interface OnlineTab {
  readonly client: FirebaseClient;
  readonly uid: Uid;
  /** Opens the match that was running in the other tab, or that its search made. */
  readonly openMatch: (mid: MatchId) => void;
  /** Stops what still works for the player here (the search, its banner): this tab has left. */
  readonly leave: () => void;
  /**
   * Ends this page's search, if there is one. Called as soon as another tab has taken over, while
   * the connection is still open, so that nobody is paired with it any more. Resolves once the
   * server has the entry out of the queue: a match made with it before then is in active/{me}.
   */
  readonly cancelSearch?: () => Promise<void> | void;
}

export interface TabGuard {
  readonly state: TabState;
  /** Calls `listener` after every change of the state. Returns the function that stops it. */
  subscribe(listener: () => void): () => void;
  /** Asks for the lock: `here` when it is this tab's now, else `elsewhere`. Never rejects. */
  ask(): Promise<void>;
  /** The player wants to go on here: takes over from the other tab. A tab that has left is loaded again for it. */
  useHere(): void;
  /** This tab is offline and doesn't need the lock any more. */
  giveBack(): void;
  /**
   * The page is about to load again for a new player (auth.ts). If this is the online tab, the one
   * the player signed in or out with, its next page stays the online one (KEEP_KEY).
   */
  keep(): void;
  /**
   * The page has signed in and announced itself. After a takeover: announces the player in the
   * running match, tells the other tab to go, and opens that match. Resolves when that is done,
   * which is at once without a takeover, and never in a tab that has left.
   */
  opened(tab: OnlineTab): Promise<void>;
}

/** What a tab keeps through a reload of its own, and no other tab sees: sessionStorage in the browser. */
export type TabStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface TabGuardOptions {
  /** Makes the lock; by default the browser's, or the channel's where there is none. */
  readonly lock?: (onLost: () => void) => LockPort;
  /** null where the browser has none. */
  readonly channel?: TabChannel | null;
  readonly reload?: () => void;
  /** Where this tab keeps USE_HERE_KEY, LEFT_KEY and KEEP_KEY; sessionStorage when omitted, null for nowhere. */
  readonly storage?: TabStorage | null;
}

/** A page that is loaded again may find its own lock not yet released, so a free lock is waited for this long. */
export const TAKE_WAIT_MS = 500;
/** How long the old tab waits for the new one to arrive before it leaves on its own. */
export const ARRIVAL_WAIT_MS = 10_000;
/** The longest the old tab waits for the server's answer before it closes the connection. */
export const LETTING_GO_MS = 2_000;
/** In sessionStorage: this tab is loaded again because the player pressed "Use here". */
export const USE_HERE_KEY = 'scape.use-here';
/**
 * In sessionStorage: another tab has taken over from this one. Once loaded again the tab is `left`
 * at once, and asks for the lock only when the player presses "Use here".
 */
export const LEFT_KEY = 'scape.left';
/**
 * In sessionStorage: when this tab, the online one, began to load again for a new player. Its next
 * page asks for the lock as any other, and if another tab has got it in between, takes it back.
 */
export const KEEP_KEY = 'scape.keep';
/** A page that is loaded again asks at once; a KEEP_KEY older than this is from a load that never asked. */
export const KEEP_MS = 10_000;

export function createTabGuard(options: TabGuardOptions = {}): TabGuard {
  const reload = options.reload ?? (() => location.reload());
  const channel = options.channel === undefined ? browserChannel() : options.channel;
  const marks = tabMarks(options.storage === undefined ? browserStorage : () => options.storage ?? null);
  const lock = (options.lock ?? browserLock(channel))(lost);
  const listeners = new Set<() => void>();

  let state: TabState = 'idle';
  let asking: Promise<void> | null = null;
  let tab: OnlineTab | null = null;
  /** The lock came from another tab, which still waits to hear that this one has arrived. */
  let takeover = false;
  /** The match this tab has opened for the player of the other one: it is opened once. */
  let shown: MatchId | null = null;

  function set(next: TabState): void {
    if (state === next) return;
    state = next;
    for (const listener of [...listeners]) listener();
  }

  // ── Taking over ──

  async function steal(): Promise<void> {
    marks.forget(LEFT_KEY); // the player goes on here
    await lock.steal();
    takeover = true;
    shown = null;
    set('here');
    if (tab) void arrive(tab);
  }

  async function arrive({ client, uid, openMatch }: OnlineTab): Promise<void> {
    takeover = false;
    const db = client.sdk.database;
    let mid: MatchId | null = null;
    try {
      mid = await readActiveMatch({ client, uid });
      if (mid !== null) {
        // As the match session does when it opens, a moment from now (session.ts announce).
        const row = db.ref(client.db, matchPresencePath(mid, uid));
        await db.onDisconnect(row).set({ on: false, at: db.serverTimestamp() });
        await db.set(row, { on: true, at: db.serverTimestamp() });
      }
      const presence = ownPresence(client);
      await presence?.setStatus(mid === null ? presence.getStatus() : 'match');
    } catch (error) {
      console.warn('[scape] taking over from the other tab:', error);
      return; // not told, the other tab leaves on its own
    }
    if (state !== 'here') return; // a third tab has taken over meanwhile
    channel?.postMessage({ t: 'arrived', mid } satisfies Message);
    if (mid !== null) show(mid, openMatch);
  }

  function show(mid: MatchId, openMatch: OnlineTab['openMatch']): void {
    if (mid === shown) return;
    shown = mid;
    openMatch(mid);
  }

  /**
   * The other tab has gone, its search ended: a match that search made after this tab looked is in
   * active/{me} now. Opened here, wherever the player is: the opponent waits for it.
   */
  async function lookAgain({ client, uid, openMatch }: OnlineTab): Promise<void> {
    let mid: MatchId | null;
    try {
      mid = await readActiveMatch({ client, uid });
    } catch (error) {
      console.warn('[scape] looking for a match from the other tab:', error);
      return;
    }
    if (mid !== null && state === 'here') show(mid, openMatch);
  }

  // ── Letting go ──

  /** Set when the other tab has arrived or is overdue: what it has taken over, null for nothing. */
  let takenOver: { readonly mid: MatchId | null } | null | undefined;
  let overdue: ReturnType<typeof setTimeout> | undefined;
  let gone = false;
  /** This page's search has ended, or LETTING_GO_MS has passed since it was asked to end. */
  let searchEnded: Promise<void> = Promise.resolve();

  function lost(): void {
    marks.set(LEFT_KEY); // and so it stays when this tab is loaded again
    overdue = setTimeout(() => letGo(null), ARRIVAL_WAIT_MS);
    quiet(tab);
    set('left');
    searchEnded = endSearch(tab);
  }

  /** The other tab writes the player's row from now on. The end of the search would set the status in it. */
  function quiet(page: OnlineTab | null): void {
    if (page) ownPresence(page.client)?.quiet();
  }

  /** Ends the page's search now, while its connection is open. A server that doesn't answer holds nothing up for long. */
  function endSearch(page: OnlineTab | null): Promise<void> {
    const cancel = page?.cancelSearch;
    if (!cancel) return Promise.resolve();
    const ended = new Promise<void>((resolve) => resolve(cancel())).catch((error: unknown) => {
      console.warn('[scape] ending the search in this tab:', error);
    });
    return Promise.race([ended, new Promise<void>((resolve) => setTimeout(resolve, LETTING_GO_MS))]);
  }

  channel?.addEventListener('message', ({ data }: MessageEvent<Message>) => {
    if (data.t === 'arrived' && state === 'left') letGo({ mid: data.mid });
    else if (data.t === 'gone' && state === 'here' && tab) void lookAgain(tab);
  });

  function letGo(there: { readonly mid: MatchId | null } | null): void {
    clearTimeout(overdue);
    takenOver = there;
    if (gone || !tab) return; // opened() comes back to it
    gone = true;
    void goOffline(tab, there);
  }

  async function goOffline({ client, uid, leave }: OnlineTab, there: { readonly mid: MatchId | null } | null): Promise<void> {
    const db = client.sdk.database;
    await searchEnded; // nobody can be paired with it from now on
    if (there) {
      const forgotten = [
        ownPresence(client)?.handOver(),
        there.mid === null ? null : db.onDisconnect(db.ref(client.db, matchPresencePath(there.mid, uid))).cancel(),
      ];
      const answered = Promise.all(forgotten).catch((error: unknown) => {
        console.warn('[scape] handing over to the other tab:', error);
      });
      await Promise.race([answered, new Promise((resolve) => setTimeout(resolve, LETTING_GO_MS))]);
    }
    db.goOffline(client.db);
    leave();
    channel?.postMessage({ t: 'gone' } satisfies Message);
  }

  return {
    get state() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    ask() {
      if (state === 'here' || state === 'left') return Promise.resolve();
      asking ??= (async () => {
        try {
          const keep = isFresh(marks.take(KEEP_KEY)); // for this load only
          if (marks.take(USE_HERE_KEY) !== null) await steal();
          // Taken over from before this load: whichever tab asks first must not get the lock.
          else if (marks.has(LEFT_KEY)) set('left');
          else if (await lock.take(TAKE_WAIT_MS)) set('here');
          // The player signed in or out here, and another tab got the lock while this one loaded again.
          else if (keep) await steal();
          else set('elsewhere');
        } catch (error) {
          // A browser that can't keep its tabs apart must not keep the player from playing.
          console.warn('[scape] no lock for the one online tab:', error);
          set('here');
        }
      })().finally(() => { asking = null; });
      return asking;
    },
    useHere() {
      if (state === 'left') {
        marks.set(USE_HERE_KEY);
        reload();
      } else if (state === 'elsewhere') {
        steal().catch((error: unknown) => console.warn('[scape] taking over from the other tab:', error));
      }
    },
    giveBack() {
      if (state !== 'here') return;
      takeover = false;
      lock.release();
      set('idle');
    },
    keep() {
      if (state === 'here') marks.set(KEEP_KEY, String(Date.now()));
    },
    async opened(session) {
      tab = session;
      if (state === 'left') {
        // It was taken over while it was still signing in.
        quiet(session);
        searchEnded = endSearch(session);
        if (takenOver !== undefined) letGo(takenOver);
        await new Promise<never>(() => {});
      }
      if (takeover) await arrive(session);
    },
  };
}

// ── The browser ───────────────────────────────────────────────────────────────

function browserChannel(): TabChannel | null {
  return typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(ONLINE_LOCK);
}

function browserLock(channel: TabChannel | null): (onLost: () => void) => LockPort {
  const locks = typeof navigator === 'undefined' ? undefined : (navigator.locks as LockManager | undefined);
  if (locks) return (onLost) => webLock(locks, onLost);
  if (channel) return (onLost) => channelLock(channel, onLost);
  return () => ({ take: async () => true, steal: async () => {}, release: () => {} }); // no way to know of other tabs
}

function browserStorage(): TabStorage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null; // storage switched off: even looking at it throws
  }
}

/**
 * This tab's marks. Where none can be kept, a tab loaded after "Use here" asks once more, and one
 * loaded after it was taken over from, or after the player signed in or out in it, asks for the
 * lock as any other.
 */
function tabMarks(storage: () => TabStorage | null) {
  const get = (key: string): string | null => {
    try {
      return storage()?.getItem(key) ?? null;
    } catch {
      return null;
    }
  };
  const forget = (key: string): void => {
    try {
      storage()?.removeItem(key);
    } catch {
      // Nothing was kept.
    }
  };
  return {
    has: (key: string): boolean => get(key) !== null,
    forget,
    set(key: string, value = '1'): void {
      try {
        storage()?.setItem(key, value);
      } catch {
        // Not kept.
      }
    },
    /** What set(key) kept, once, else null: a tab that the browser copies must not take over as well. */
    take(key: string): string | null {
      const kept = get(key);
      if (kept !== null) forget(key);
      return kept;
    },
  };
}

/** A KEEP_KEY that was set less than KEEP_MS ago. */
function isFresh(kept: string | null): boolean {
  const age = Date.now() - Number(kept);
  return kept !== null && age >= 0 && age < KEEP_MS;
}
