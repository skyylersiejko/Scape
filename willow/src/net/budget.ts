// The page's place on the servers. The free plan has room for 100 connections, so a page
// that nobody uses gives its own back, a browser has one online tab (tabLock.ts), and a page that
// gets no connection says so. parts/online.ts asks here instead of taking the connection itself:
//
//   const online = createOnlinePage({ navigate: navigateTo });   // one per page
//   const release = online.hold();       // an online route opens; release() when it closes
//   await online.admitted();             // before anything of that route uses the database
//   await online.opened({ client, uid, cancelSearch, leave });   // once, when the page has signed in
//
// Whatever keeps the player from going on is said in one cover over the whole page, with what they
// can do about it: another tab is online, this page is too old (version.ts), the connection was
// given back, or there is none. Over a running match the match screen says it itself
// (ui/match/ConnectionBanner.ts). The start screen and a game against Willow need no connection
// and are never covered. A game that was begun in the lobby keeps one all the same, so that friends
// can challenge the player there (holdBeside(), N35), and gives it back after the same times.

import type { Navigate } from '../main';
import '../styles/match-status.css';
import { el } from '../ui/dom';
import { updateBar, type UpdateBar } from '../ui/UpdateBar';
import { beforePlayerReload, endPlayer, playerChanged } from './auth';
import { configOf } from './config';
import { isConnectionReleased, onlineHolds, retainOnline, type FirebaseClient } from './firebase';
import { ownPresence } from './presence';
import { createTabGuard, type TabGuard } from './tabLock';
import { appUpdates, isDesktopApp, isOutdated, pageIsThere, takeUpdate, updateHelp } from './version';
import { waitingMatch } from './waitingMatch';

/** With nothing pressed for this long, the connection is given back. */
export const IDLE_MS = 10 * 60_000;
/** And after this long in the background. */
export const HIDDEN_MS = 5 * 60_000;
/** Without a connection for this long, the servers count as out of reach. */
export const NO_CONNECTION_MS = 15_000;
/** How long "Retry" waits for a connection before it loads the page again. */
export const RETRY_MS = 5_000;
/** The cover stays this long after the press that ended it, so that the press does nothing below it. */
const PRESS_MS = 400;
/** The other tab's lock is tried again this often while the question is on the screen. */
const ASK_AGAIN_MS = 2_000;
/** A page that was left before it had signed in keeps the lock at most this long. */
const SIGN_IN_MS = 10_000;
/** How often the times above are looked at. */
const TICK_MS = 1_000;

// ── What else the page does ───────────────────────────────────────────────────

/** The match on the screen. `live`: it is not over. `board`: it is drawn, so its own words are there. */
export interface MatchOnScreen {
  readonly live: boolean;
  readonly board: boolean;
}

let matchOnScreen: (() => MatchOnScreen) | null = null;

/** For the match screen: what it shows, as long as it is open. Returns the function that ends it. */
export function showingMatch(view: () => MatchOnScreen): () => void {
  matchOnScreen = view;
  return () => {
    if (matchOnScreen === view) matchOnScreen = null;
  };
}

// ── The page ──────────────────────────────────────────────────────────────────

/** What the page passes once it has signed in. */
export interface SignedIn {
  readonly client: FirebaseClient;
  readonly uid: string;
  /**
   * This page can't play any more (too old), or another tab has taken over: take the player out of
   * the queue. Resolves once the server has removed the entry.
   */
  readonly cancelSearch: () => Promise<void> | void;
  /** Another tab goes on as this player: stop the search here and take its banner down. */
  readonly leave: () => void;
}

export interface OnlinePage {
  /** An online route has opened. Call the returned function when it closes. */
  hold(): () => void;
  /**
   * Stays online beside a screen that needs no connection: a game against Willow. It gives the
   * connection back after the same times as an online route and takes it again with the next press,
   * but nothing covers that screen, and nothing loads the page again under it.
   */
  holdBeside(): () => void;
  /** Resolves when the page may use its connection: no other tab has it, or the player has chosen this one. */
  admitted(): Promise<void>;
  /**
   * The page has signed in and announced the player. Resolves at once, or, if the player has come
   * here from another tab, when that one knows that it may go; their match is then open already.
   */
  opened(session: SignedIn): Promise<void>;
}

export interface OnlinePageOptions {
  readonly navigate: Navigate;
  /** Stand-ins for tests. `guard` is given the page's way of loading itself afresh, for "Use here" in a tab that has left. */
  readonly guard?: (afresh: () => void) => TabGuard;
  readonly reload?: () => void;
  readonly canReload?: () => Promise<boolean>;
}

export function createOnlinePage(options: OnlinePageOptions): OnlinePage {
  const { navigate } = options;
  const reload = options.reload ?? (() => location.reload());
  const canReload = options.canReload ?? pageIsThere;

  /** Made with the first online route: a page that stays with Willow needs none of this. */
  let guard: TabGuard | null = null;
  /** Online routes that are open. While the router changes between two of them there are both. */
  let routes = 0;
  /** Those of them that need no connection (holdBeside()). */
  let beside = 0;
  /** This page's own hold on the connection (firebase.ts). Searches and matches have theirs. */
  let release: (() => void) | null = null;
  let waiting: Array<() => void> = [];
  let session: SignedIn | null = null;

  let connected = false;
  /** Since when a connection has been wanted and missing. */
  let missingSince = 0;
  let engine: number | null = null;

  let lastPress = 0;
  /** The last time a search or a match needed the connection. */
  let lastNeeded = 0;
  let hiddenSince: number | null = null;
  let resting = false;
  /** Coming back from that, since then. */
  let wokenAt: number | null = null;
  let retrying = false;
  let leftRouteAt = 0;
  let askedAt = 0;
  let ticker: ReturnType<typeof setInterval> | null = null;
  /** afresh() has loaded the page again. */
  let reloading = false;

  const cover = createCover({
    willow: () => navigate({ name: 'willow' }),
    act: () => {
      const shown = cover.kind;
      const mid = matchBelow();
      if (shown === 'elsewhere' || shown === 'left') guard?.useHere();
      else if (shown === 'outdated' && mid !== null) navigate({ name: 'match', mid });
      else if (shown === 'outdated' && engine !== null) takeUpdate(engine, reload);
      else if (shown === 'unreachable') void retry();
    },
  });
  // The desktop app's own update: the cover's words follow it at once.
  appUpdates()?.subscribe(() => { if (cover.kind === 'outdated') draw(Date.now()); });

  // ── The connection ──

  /** Takes the connection for the open route, once no other tab has it. */
  async function take(): Promise<void> {
    if (session && playerChanged(session.client)) {
      if (routes > beside) endPlayer(session.client); // somebody else has signed in: everything here is the player before's
      return;
    }
    askedAt = Date.now();
    await guard!.ask();
    if (routes > 0 && !resting && !release && guard!.state === 'here') {
      release = retainOnline();
      missingSince = Date.now();
      for (const admit of waiting.splice(0)) admit();
    }
    look();
  }

  /**
   * Loads a page that another tab has taken over from afresh, once, however often it is asked: "Use
   * here" and the next online route may come together. When the player has changed since (another
   * tab signed in or out), auth.ts loads the page for the new one (endPlayer) and this gives way: a
   * second load at the same moment would cut the first one off.
   */
  function afresh(): void {
    if (session && playerChanged(session.client)) {
      endPlayer(session.client);
    } else if (!reloading) {
      reloading = true;
      reload();
    }
  }

  function rest(): void {
    release?.();
    release = null;
    wokenAt = null;
    resting = true;
  }

  function wake(): void {
    wokenAt = missingSince = Date.now();
    setTimeout(look, PRESS_MS);
    resting = false;
    draw(Date.now());
    void take();
  }

  /** A search, a match or somebody else's hold: the connection is in use, whoever is looking. */
  const inUse = (): boolean => onlineHolds() > (release ? 1 : 0);

  /**
   * Tries again. The SDK does that by itself, but ever less often, and not at all once the server
   * has turned it away: only a page that is loaded again gets another try then.
   */
  async function retry(): Promise<void> {
    retrying = true;
    look();
    if (session && !playerChanged(session.client)) {
      const { db, sdk: { database } } = session.client;
      database.goOffline(db);
      database.goOnline(db);
      for (let waited = 0; waited < RETRY_MS && !connected; waited += 250) await sleep(250);
    }
    if (!connected && (await canReload()) && routes > 0) reload();
    retrying = false;
    look();
  }

  // ── Looking at the clock ──

  function look(): void {
    const now = Date.now();
    if (inUse()) lastNeeded = now;
    if (routes > 0) {
      if (guard!.state === 'elsewhere' && !document.hidden && now - askedAt >= ASK_AGAIN_MS) void take();
      if (release && !resting && guard!.state === 'here') {
        const idle = now - Math.max(lastPress, lastNeeded) >= IDLE_MS;
        const hidden = hiddenSince !== null && now - Math.max(hiddenSince, lastNeeded) >= HIDDEN_MS;
        if (idle || hidden) rest();
      }
    }
    const wanted = routes > 0 && !resting;
    if (guard?.state === 'here' && !wanted && onlineHolds() === 0
        && (isConnectionReleased() || (!session && now - leftRouteAt >= SIGN_IN_MS))) {
      guard.giveBack();
    }
    draw(now);
    const needed = routes > 0 || guard?.state === 'here';
    if (needed) ticker ??= setInterval(look, TICK_MS);
    else if (ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
  }

  function draw(now: number): void {
    const kind = routes > beside ? kindAt(now) : null;
    if (kind === 'outdated' && cover.kind !== kind) {
      void session?.cancelSearch(); // it must not open a match under this
      appUpdates()?.look();
    }
    cover.show(kind, kind === null ? null : wordsOf(kind, engine, retrying, matchBelow() !== null));
  }

  /** What stands in the way now, the most important first. */
  function kindAt(now: number): CoverKind | null {
    const state = guard!.state;
    if (state === 'left' || state === 'elsewhere') return state;
    const match = matchOnScreen?.() ?? null;
    if (isOutdated(engine) && !match?.live && !match?.board) return 'outdated';
    if (resting) return 'resting';
    const missing = connected ? 0 : now - missingSince;
    if (missing >= NO_CONNECTION_MS && !match?.board) return 'unreachable';
    if (wokenAt !== null && (!connected || now - wokenAt < PRESS_MS)) return 'waking';
    wokenAt = null;
    return null;
  }

  // ── The player ──

  function onPress(): void {
    lastPress = Date.now();
    if (resting) wake();
  }

  function onKey(event: KeyboardEvent): void {
    if (cover.kind !== null) cover.keep(event);
    onPress();
  }

  function onVisibility(): void {
    if (document.hidden) {
      hiddenSince = Date.now();
    } else {
      hiddenSince = null;
      lastPress = Date.now();
      if (resting) wake();
    }
    look();
  }

  /** Follows the player while an online route is open. */
  function follow(on: boolean): void {
    const change = on ? 'addEventListener' : 'removeEventListener';
    for (const type of ['pointerdown', 'pointermove', 'wheel'] as const) window[change](type, onPress, { capture: true, passive: true });
    window[change]('keydown', onKey as EventListener, true);
    document[change]('visibilitychange', onVisibility);
  }

  function firstGuard(): TabGuard {
    const made = (options.guard ?? ((again) => createTabGuard({ reload: again })))(afresh);
    made.subscribe(() => {
      // Once another tab has taken over, this page keeps its hold for good: firebase.ts opens the
      // connection again for the first hold after the last one, and this one must stay closed.
      if (made.state === 'left' && !isConnectionReleased()) release ??= retainOnline();
      if (made.state === 'here' && routes > 0) void take();
      look();
    });
    return made;
  }

  /** `needed`: the route can do nothing without the connection. */
  function openRoute(needed: boolean): () => void {
    guard ??= firstGuard();
    if (routes === 0) follow(true);
    if (routes === 0 || (needed && routes === beside)) {
      lastPress = missingSince = Date.now();
      hiddenSince = document.hidden ? Date.now() : null;
      resting = false;
    }
    routes += 1;
    if (!needed) beside += 1;
    else if (guard.state === 'left') afresh(); // a page that another tab has taken over from starts afresh
    void take();
    look();
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      routes -= 1;
      if (!needed) beside -= 1;
      if (routes > 0) {
        look(); // what covers the page may be another matter now
        return;
      }
      leftRouteAt = Date.now();
      wokenAt = null;
      follow(false);
      if (guard!.state !== 'left') {
        release?.();
        release = null;
      }
      look();
    };
  }

  return {
    hold: () => openRoute(true),
    holdBeside: () => openRoute(false),
    admitted() {
      if (release && guard?.state === 'here') return Promise.resolve();
      return new Promise((resolve) => waiting.push(resolve));
    },
    async opened(signedIn) {
      session = signedIn;
      const { client, uid, leave, cancelSearch } = signedIn;
      // The tab the player signs in or out with stays the online one through the load that follows.
      beforePlayerReload(client, () => guard?.keep());
      ownPresence(client)?.onConnectionChange((on) => {
        if (connected && !on) missingSince = Date.now();
        connected = on;
        look();
      });
      configOf(client).subscribe((config) => {
        engine = config.engine;
        if (isOutdated(engine)) {
          appUpdates()?.look(); // during a match too: it is fetched meanwhile
          if (routes <= beside) void session?.cancelSearch(); // at Willow, where nothing is covered: the lobby says it afterwards
        }
        look();
      });
      // A takeover ends the search here at once (tabLock.ts lost()), and the tab that took over
      // opens a match it made just before.
      await guard?.opened({ client, uid, leave, cancelSearch, openMatch: (mid) => navigate({ name: 'match', mid }, { replace: true }) });
    },
  };
}

/**
 * The player's match that still goes on under the cover of an app that is too old: that version plays it to its end, so
 * the way back comes first and no restart by itself. In a browser "Reload to update" leads back into it.
 */
const matchBelow = () => (isDesktopApp() ? waitingMatch() : null);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── The cover ─────────────────────────────────────────────────────────────────

/**
 * - `elsewhere`: another tab of this browser is online
 * - `left`: another tab has taken over from this one
 * - `outdated`: the servers need a newer version of the page
 * - `resting`: nobody was here, so the connection was given back
 * - `waking`: somebody is here again
 * - `unreachable`: there is no connection
 */
export type CoverKind = 'elsewhere' | 'left' | 'outdated' | 'resting' | 'waking' | 'unreachable';

export interface CoverWords {
  readonly title: string;
  readonly text: string;
  /** The button that does something about it; null where nothing is to be pressed. */
  readonly button: string | null;
  /** Offers Willow, which needs no connection. */
  readonly willow: boolean;
  /** Something is under way: the buttons wait. */
  readonly busy?: boolean;
}

export function wordsOf(kind: CoverKind, engine: number | null = null, retrying = false, inMatch = false): CoverWords {
  switch (kind) {
    case 'elsewhere':
      return {
        title: 'Scape is open in another tab',
        text: 'Only one tab can play online at a time. If you go on here, the other one stops, and a match that is running there moves here with you.',
        button: 'Use here',
        willow: true,
      };
    case 'left':
      return {
        title: 'Opened in another tab',
        text: 'You play online in the other tab now. This one is offline until you want to go on here.',
        button: 'Use here',
        willow: true,
      };
    case 'outdated':
      return {
        title: 'There is a new version of Scape',
        willow: true,
        ...(inMatch
          ? { text: 'Your match still goes on with this one. After it you need the new one to play online.', button: 'Return to match' }
          : updateHelp(engine ?? 0)),
      };
    case 'resting':
      return {
        title: 'Offline to save server slots',
        text: `Nothing was pressed here for ${IDLE_MS / 60_000} minutes, so somebody else can have your place. Press a key or touch the screen to come back. It takes a few seconds.`,
        button: null,
        willow: false,
      };
    case 'waking':
      return { title: 'Coming back…', text: 'Connecting to the servers again.', button: null, willow: false };
    case 'unreachable':
      return {
        title: "Can't reach the servers",
        text: retrying
          ? 'Trying again…'
          : 'They may be full, or your internet connection is down. Try again in a minute, or play Willow meanwhile.',
        button: 'Retry',
        willow: true,
        busy: retrying,
      };
  }
}

/**
 * One cover over the whole page, under which nothing can be pressed or reached with a key. The
 * first button has the focus. In the desktop app the one of a page that is too old has the bar of
 * the app's update, which restarts it, and goes with the cover.
 */
function createCover({ act, willow }: { readonly act: () => void; readonly willow: () => void }) {
  const title = el('h1', { attrs: { id: 'online-cover-title' } });
  const text = el('p', { attrs: { id: 'online-cover-text', role: 'status' } }); // it changes while it is read
  const button = el('button', { class: 'btn-green', attrs: { id: 'btn-online-cover', type: 'button' }, on: { click: act } });
  const toWillow = el('button', { attrs: { id: 'btn-online-cover-willow', type: 'button' }, on: { click: willow } }, 'Play Willow');
  const actions = el('div', { class: 'online-cover-actions' }, button, toWillow);
  const root = el('div', {
    class: 'online-cover',
    attrs: { id: 'online-cover', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'online-cover-title', 'aria-describedby': 'online-cover-text' },
  }, el('div', { class: 'pixel-box online-cover-box' }, title, text, actions));
  const below = () => document.getElementById('app');
  let kind: CoverKind | null = null;
  let update: UpdateBar | null = null;

  return {
    get kind() {
      return kind;
    },
    show(next: CoverKind | null, words: CoverWords | null): void {
      if (words) {
        if (title.textContent !== words.title) title.textContent = words.title;
        if (text.textContent !== words.text) text.textContent = words.text;
        button.textContent = words.button ?? '';
        if (words.button === null && document.activeElement === button) toWillow.focus(); // or the keys would lead nowhere
        button.hidden = words.button === null;
        toWillow.hidden = !words.willow;
        button.disabled = toWillow.disabled = words.busy ?? false;
      }
      if (next === kind) return;
      kind = next;
      root.dataset.cover = next ?? '';
      below()?.toggleAttribute('inert', next !== null);
      update?.dispose();
      update?.el.remove();
      update = next === 'outdated' ? updateBar({ onCover: true, isBusy: () => matchBelow() !== null }) : null;
      if (update) actions.before(update.el);
      if (next === null) {
        root.remove();
        return;
      }
      if (!root.isConnected) document.body.append(root);
      [button, toWillow].find((b) => !b.hidden)?.focus();
    },
    /** Keeps Space and Enter for the cover's own buttons: the board below hears keys on document. */
    keep(event: KeyboardEvent): void {
      if (event.code !== 'Space' && event.code !== 'Enter' && event.code !== 'NumpadEnter') return;
      if (event.target instanceof Node && root.contains(event.target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
  };
}
