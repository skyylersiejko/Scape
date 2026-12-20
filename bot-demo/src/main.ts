import './style.css';
import type { User } from './types';
import { createInitialGameState } from './game/engine';
import { LocalBotController } from './match/LocalBotController';
import { BOT_USER, BotGameScreen } from './screens/BotGameScreen';
import { LobbyScreen } from './screens/LobbyScreen';
import * as lobbyPanels from './screens/lobby/panel-items';
import { mountMatchFoundBanner, type MatchFoundBanner } from './screens/MatchFoundBanner';
import * as matchChromeItems from './screens/match/chrome-items';
import { OnlineMatchScreen } from './screens/OnlineMatchScreen';
import { StartScreen } from './screens/StartScreen';
import {
  getFirebase,
  onlineAvailable,
  ONLINE_UNAVAILABLE_MESSAGE,
  type FirebaseClient,
} from './net/firebase';
import { accountOf } from './net/account';
import { accountAchievementsOf } from './net/achievementRows';
import { achievementsOfPage, recordFeats } from './net/achievements';
import { ensureGuest } from './net/auth';
import { createOnlinePage } from './net/budget';
import { configOf } from './net/config';
import { MATCH_ID_RE, isUid } from './net/contract';
import { cupOf } from './net/cup';
import { createMatchmaker, type Matchmaker } from './net/matchmaking';
import { onlineLimits } from './net/limits';
import { resolvePending, type PendingResolver } from './match/online/ranked';
import { resumeActiveMatch, watchActiveMatch } from './match/online/resilience';
import { startPresence, type PresenceHandle } from './net/presence';
import { serverNow, watchServerTime } from './net/serverTime';
import { keptSkin } from './net/skins';
import { mountAchievementNotice } from './ui/AchievementNotice';
import { showCrown } from './ui/crown';

// ── App shell: hash router ────────────────────────────────────────────────────
//
//   #/             start screen (also the empty hash)
//   #/willow       local game against Willow; never loads Firebase (a player who queued in
//                  the lobby stays connected through the matchmaker: Willow while you wait)
//   #/lobby        online lobby (LobbyScreen): who is online, and Play Online through the
//                  page's one Matchmaker; Return to match instead while the player has an
//                  unfinished match (active/{me}). The first lobby mount after sign-in goes
//                  straight to that match (CONTRACT.md §6.10 step 1)
//   #/match/<mid>  online match (OnlineMatchScreen: the match session, then the game screen
//                  in online mode); mid is a 20-character RTDB push id (contract.ts MATCH_ID_RE)
//   #/account, #/profile, #/profile/<uid>, #/leaderboard, #/friends, #/admin
//                  online screens whose code is fetched when the route opens (loadScreen), so a
//                  Willow game never downloads it. #/profile is the player's own; #/admin shows
//                  staff their tabs and everybody else nothing
//
// Hash routes work under /bot-demo/ on the web, in Electron dev (http) and from file://.
// The router owns #app: it destroys the current screen, creates the next one and puts its
// element into #app. Online routes hold the database connection (net/budget.ts) while
// mounted; without emulator config they only show ONLINE_UNAVAILABLE_MESSAGE.
//
// The page's one online session (openOnlineSession) signs the player in, then starts presence,
// the page's account (net/account.ts) with its achievements, the matchmaker and the match-found
// banner. Once the running match has been looked for, it also starts the resolver of a ranked result
// that is still open (rk/pend/{me}, CONTRACT.md §6.12). Before any of that, the page's guard
// (net/budget.ts) lets only one tab of the browser be online, gives an idle page's connection back,
// and covers a page that is too old for the servers.

/** A mounted screen. The router puts getElement() into #app and calls destroy() on leaving. */
export interface AppScreen {
  getElement(): HTMLElement;
  destroy(): void;
}

export type Route =
  | { readonly name: 'start' }
  | { readonly name: 'willow' }
  | { readonly name: 'lobby' }
  | { readonly name: 'match'; readonly mid: string }
  | OnDemandRoute;

/** The routes whose screens are fetched when they open. A profile without `uid` is the player's own. */
export type OnDemandRoute =
  | { readonly name: 'account' }
  | { readonly name: 'profile'; readonly uid?: string }
  | { readonly name: 'leaderboard' }
  | { readonly name: 'friends' }
  | { readonly name: 'admin' };

export interface NavigateOptions {
  /** Replace the current history entry instead of adding one. */
  readonly replace?: boolean;
}

export type Navigate = (route: Route, options?: NavigateOptions) => void;

/** What online screens (lobby, match) receive from the shell. */
export interface OnlineContext {
  readonly client: FirebaseClient;
  readonly uid: string;
  /** The name published in presence when the screen opened. `presence.name` follows later changes. */
  readonly name: string;
  readonly presence: PresenceHandle;
  readonly serverNow: () => number;
  readonly navigate: Navigate;
}

/** What the on-demand screens and the lobby's feature panels receive. */
export interface ShellContext extends OnlineContext {
  /** The page's one matchmaker. */
  readonly mm: Matchmaker;
}

/** Parses a location hash; null for anything that is not a route. */
export function parseRoute(hash: string): Route | null {
  let path = hash.startsWith('#') ? hash.slice(1) : hash;
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  if (path === '' || path === '/') return { name: 'start' };
  if (path === '/willow') return { name: 'willow' };
  if (path === '/lobby') return { name: 'lobby' };
  const match = /^\/match\/([^/]+)$/.exec(path);
  if (match && MATCH_ID_RE.test(match[1])) return { name: 'match', mid: match[1] };
  if (path === '/account') return { name: 'account' };
  if (path === '/profile') return { name: 'profile' };
  const profile = /^\/profile\/([^/]+)$/.exec(path);
  if (profile && isUid(profile[1])) return { name: 'profile', uid: profile[1] };
  if (path === '/leaderboard') return { name: 'leaderboard' };
  if (path === '/friends') return { name: 'friends' };
  if (path === '/admin') return { name: 'admin' };
  return null;
}

export function routeHash(route: Route): string {
  switch (route.name) {
    case 'start': return '#/';
    case 'willow': return '#/willow';
    case 'lobby': return '#/lobby';
    case 'match': return `#/match/${route.mid}`;
    case 'profile': return route.uid === undefined ? '#/profile' : `#/profile/${route.uid}`;
    case 'account':
    case 'leaderboard':
    case 'friends':
    case 'admin': return `#/${route.name}`;
  }
}

interface Mounted {
  readonly key: string;
  screen: AppScreen;
  /** Releases this route's connection hold. */
  readonly release: (() => void) | null;
}

let root: HTMLElement | null = null;
let mounted: Mounted | null = null;
let generation = 0;
/** The page's place on the servers: another tab, an old version, nobody here, no connection (net/budget.ts). */
const online = createOnlinePage({ navigate: navigateTo });

function resolveLocation(): void {
  const route = parseRoute(location.hash);
  if (route) {
    show(route);
    return;
  }
  const start: Route = { name: 'start' };
  location.replace(routeHash(start));
  show(start);
}

/** Changes the route and mounts it synchronously (hashchange then finds it mounted). */
function navigateTo(route: Route, options: NavigateOptions = {}): void {
  const hash = routeHash(route);
  if (!parseRoute(hash)) throw new Error(`not a route: ${hash}`);
  if (location.hash !== hash) {
    if (options.replace) location.replace(hash);
    else location.hash = hash;
  }
  show(route);
}

function goStart(): void {
  navigateTo({ name: 'start' }, { replace: true });
}

function show(route: Route): void {
  if (!root) return;
  const key = routeHash(route);
  if (mounted && mounted.key === key) return;
  const gen = ++generation;
  switch (route.name) {
    case 'start':
      mount(key, null, createStartScreen);
      break;
    case 'willow':
      mount(key, null, createWillowScreen);
      break;
    case 'lobby':
      mountOnline(key, gen, null);
      break;
    case 'match':
      mountOnline(key, gen, route.mid);
      break;
    default:
      mountOnDemand(key, gen, route);
  }
}

function mount(key: string, release: (() => void) | null, create: () => AppScreen): void {
  const previous = mounted;
  mounted = null;
  if (previous) {
    close(previous.screen);
    previous.release?.();
  }
  let screen: AppScreen;
  try {
    screen = create();
  } catch (error) {
    console.error('[scape] screen failed to open:', error);
    screen = new MessageScreen('Something went wrong', 'This screen could not be opened.', goStart);
  }
  mounted = { key, screen, release };
  root!.replaceChildren(screen.getElement());
}

/** Replaces the screen of the current route, if the router has not moved on. */
function swap(gen: number, create: () => AppScreen): void {
  if (gen !== generation || !mounted || !root) return;
  let screen: AppScreen;
  try {
    screen = create();
  } catch (error) {
    console.error('[scape] screen failed to open:', error);
    screen = new MessageScreen('Something went wrong', 'This screen could not be opened.', goStart);
  }
  if (gen !== generation) {
    close(screen); // it went to another route while it was being built
    return;
  }
  close(mounted.screen);
  mounted.screen = screen;
  root.replaceChildren(screen.getElement());
}

/** Destroys a screen. One that throws must not keep the next one from opening. */
function close(screen: AppScreen): void {
  try {
    screen.destroy();
  } catch (error) {
    console.error('[scape] screen did not close cleanly:', error);
  }
}

function createStartScreen(): AppScreen {
  return new StartScreen({
    onStart: () => navigateTo({ name: 'willow' }),
    onPlayOnline: () => navigateTo({ name: 'lobby' }),
  });
}

/** The guest the game screen is given, on the Willow route and online. */
function guestUser(): User {
  return {
    uid: `guest_${Date.now()}`,
    username: 'Player',
    rank: 100,
    wins: 0,
    losses: 0,
    online: true,
    lastSeen: Date.now(),
    friends: [],
    avatarColor: '#00ff88',
  };
}

/** A game against Willow. The page's achievements follow it, as they do an online match (screens/match/feats.ts). */
function createWillowScreen(): AppScreen {
  const user = guestUser();
  const controller = new LocalBotController(createInitialGameState('local_bot_game', user.uid, BOT_USER.uid), user.uid);
  recordFeats(controller);
  return new BotGameScreen(user, (nav: string) => {
    if (nav === 'lobby') goStart();
  }, { controller, cardBacks: { mine: keptSkin().skin, theirs: null } });
}

/** `mid` null mounts the lobby, otherwise that match. */
function mountOnline(key: string, gen: number, mid: string | null): void {
  if (!onlineAvailable()) {
    mount(key, null, () => new MessageScreen('Play Online', ONLINE_UNAVAILABLE_MESSAGE, goStart));
    return;
  }
  // Only the lobby mount that signs the guest in resumes an unfinished match: later lobby
  // mounts (e.g. after leaving a match that goes on) offer Return to match instead.
  const resume = mid === null && sessionPromise === null;
  const release = online.hold();
  mount(key, release, () => new MessageScreen('Play Online', 'Connecting…', goStart));
  online.admitted().then(openOnlineSession).then(
    async (session) => {
      // Never rejects: when active/{me} cannot be read, the lobby it is.
      const active = resume ? await resumeActiveMatch({ client: session.client, uid: session.uid }) : null;
      settlePending(session);
      if (active && gen === generation) {
        navigateTo({ name: 'match', mid: active.mid }, { replace: true });
        return;
      }
      swap(gen, () => createOnlineScreen(session, mid));
    },
    (error: unknown) => {
      console.warn('[scape] online play failed to start:', error);
      swap(gen, () => new MessageScreen('Play Online', connectErrorText(error), goStart));
    },
  );
}

function createOnlineScreen(session: OnlineSession, mid: string | null): AppScreen {
  const status = mid === null ? 'lobby' : 'match';
  if (session.presence.getStatus() !== status) void session.presence.setStatus(status);
  const { mm, ...ctx } = shellContext(session);
  const me = { client: session.client, uid: session.uid };
  if (mid !== null) return new OnlineMatchScreen(ctx, mid, guestUser(), Object.values(matchChromeItems), accountOf(me).state);
  return new LobbyScreen(ctx, mm, {
    watchActiveMatch: (listener) => watchActiveMatch(me, listener, {
      onError: (error) => console.warn('[scape] lobby: could not read your active match:', error),
    }),
    panels: Object.values(lobbyPanels),
    news: configOf(session.client),
    cup: cupOf(me),
    account: accountOf(me),
  });
}

function shellContext(session: OnlineSession): ShellContext {
  return {
    client: session.client,
    uid: session.uid,
    name: session.presence.name, // a guest who makes an account gets a username while the page is open
    presence: session.presence,
    serverNow,
    navigate: navigateTo,
    mm: session.mm,
  };
}

// ── On-demand screens ─────────────────────────────────────────────────────────

/** The heading while an on-demand screen connects and when it can't open. */
const ON_DEMAND_TITLES: Readonly<Record<OnDemandRoute['name'], string>> = {
  account: 'Account',
  profile: 'Profile',
  leaderboard: 'Leaderboard',
  friends: 'Friends',
  admin: 'Scape', // gives nothing away to players who are not staff
};

/** Fetches the code of a route's screen. Rejects when offline, or when a new version replaced the files. */
async function loadScreen(route: OnDemandRoute): Promise<(ctx: ShellContext) => AppScreen> {
  switch (route.name) {
    case 'account': {
      const { AccountScreen } = await import('./screens/AccountScreen');
      return (ctx) => new AccountScreen(ctx);
    }
    case 'profile': {
      const { ProfileScreen } = await import('./screens/ProfileScreen');
      return (ctx) => new ProfileScreen(ctx, route.uid ?? ctx.uid);
    }
    case 'leaderboard': {
      const { LeaderboardScreen } = await import('./screens/LeaderboardScreen');
      return (ctx) => new LeaderboardScreen(ctx);
    }
    case 'friends': {
      const { FriendsScreen } = await import('./screens/FriendsScreen');
      return (ctx) => new FriendsScreen(ctx);
    }
    case 'admin': {
      const { AdminScreen } = await import('./screens/AdminScreen');
      return (ctx) => new AdminScreen(ctx);
    }
  }
}

/**
 * Like the lobby: holds the connection and shows "Connecting…" until the session is open and
 * the screen's code is here. Leaving meanwhile releases the hold, and swap() then builds
 * nothing. Presence is left alone: it says 'lobby', or what the matchmaker or a match set.
 */
function mountOnDemand(key: string, gen: number, route: OnDemandRoute): void {
  const title = ON_DEMAND_TITLES[route.name];
  if (!onlineAvailable()) {
    mount(key, null, () => new MessageScreen(title, ONLINE_UNAVAILABLE_MESSAGE, goStart));
    return;
  }
  const release = online.hold();
  mount(key, release, () => new MessageScreen(title, 'Connecting…', goStart));
  const loading = loadScreen(route).catch((error: unknown) => {
    console.warn(`[scape] the code of ${key} could not be loaded:`, error);
    return () => new MessageScreen(title, "This page couldn't be loaded. Reload the app and try again.", goStart);
  });
  online.admitted().then(openOnlineSession).then(
    async (session) => {
      settlePending(session);
      const create = await loading;
      swap(gen, () => create(shellContext(session)));
    },
    (error: unknown) => {
      console.warn('[scape] online play failed to start:', error);
      swap(gen, () => new MessageScreen(title, connectErrorText(error), goStart));
    },
  );
}

// ── Online session (one per page) ─────────────────────────────────────────────

interface OnlineSession {
  readonly client: FirebaseClient;
  readonly uid: string;
  /** Its `name` is the player's name of now: a guest who makes an account gets a username meanwhile. */
  readonly presence: PresenceHandle;
  /**
   * The page's one matchmaker; two for one uid would fight over mm/q/{uid}. It outlives
   * the lobby screen: during "Willow while you wait" it keeps the player queued and holds
   * the connection itself. It sets presence 'queue', 'willow' and 'lobby'; the router
   * sets 'lobby' on every lobby mount and 'match' on the match route.
   */
  readonly mm: Matchmaker;
  /** "Opponent found" for a pairing away from the lobby, on document.body. */
  readonly banner: MatchFoundBanner;
  /**
   * Brings home a ranked result left unsettled (rk/pend/{me}, CONTRACT.md §6.12) while the page
   * lives. Null until the running match has been looked for (settlePending).
   */
  pending: PendingResolver | null;
  /** endOnlineSession() has run: another tab plays on as this player, or the page is going. */
  ended: boolean;
}

let sessionPromise: Promise<OnlineSession> | null = null;

/**
 * Loads Firebase, signs the guest in and starts server time, presence, the account and
 * matchmaking, once. The session lasts as long as the page (see endOnlineSession). The page's
 * guard has admitted it: no other tab of this browser is online.
 */
function openOnlineSession(): Promise<OnlineSession> {
  if (!sessionPromise) {
    const pending = (async (): Promise<OnlineSession> => {
      const client = await getFirebase();
      const me = await ensureGuest(client);
      watchServerTime(client);
      const presence = startPresence(client, { ...me, status: 'lobby' });
      // The page's account follows the profile from now on, so presence carries a username that
      // is chosen in any screen or tab (net/account.ts), not only once the lobby has opened.
      accountOf({ client, uid: me.uid });
      accountAchievementsOf({ client, uid: me.uid });
      showCrown(cupOf({ client, uid: me.uid }));
      const mm = createMatchmaker({ client, uid: me.uid, presence, serverNow }, { limits: onlineLimits() });
      const banner = mountMatchFoundBanner(mm, {
        navigate: navigateTo,
        currentRoute: () => parseRoute(location.hash) ?? { name: 'start' },
      });
      document.body.append(banner.element);
      const session: OnlineSession = { client, uid: me.uid, presence, mm, banner, pending: null, ended: false };
      window.addEventListener('pagehide', (event) => {
        if (!event.persisted) endOnlineSession(session);
      });
      // A tab that took over from another one opens that tab's running match before it goes on.
      await online.opened({ client, uid: me.uid, cancelSearch: () => mm.cancel(), leave: () => endOnlineSession(session) });
      return session;
    })();
    sessionPromise = pending;
    pending.catch(() => {
      if (sessionPromise === pending) sessionPromise = null;
    });
  }
  return sessionPromise;
}

/**
 * Starts the page's one resolver of the ranked lock, on the first online start after the running
 * match was looked for (CONTRACT.md §6.10 step 1, §6.12): the lobby mount that signs the player in
 * reads active/{me} first; a match or another screen as the first route needs no such look. The
 * player of a page never changes without a reload (net/auth.ts), so one resolver lasts as long as
 * the page.
 */
function settlePending(session: OnlineSession): void {
  if (session.ended) return;
  session.pending ??= resolvePending(session.client, { uid: session.uid, serverNow, limits: onlineLimits() });
}

/**
 * The page is going away (not into the back/forward cache), or another tab plays on as this
 * player: stop the banner, the matchmaker and the resolver. A queue entry left behind goes with
 * its onDisconnect.
 */
function endOnlineSession(session: OnlineSession): void {
  if (session.ended) return;
  session.ended = true;
  session.banner.destroy();
  session.mm.dispose();
  session.pending?.stop();
}

function connectErrorText(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : '';
  return `Couldn't reach online play${code ? ` (${code})` : ''}. Go back and try again.`;
}

// ── Message screen ────────────────────────────────────────────────────────────

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { id?: string; className?: string; style?: string; text?: string } = {},
  ...children: Node[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.id) node.id = props.id;
  if (props.className) node.className = props.className;
  if (props.style) node.setAttribute('style', props.style);
  if (props.text !== undefined) node.textContent = props.text;
  node.append(...children);
  return node;
}

function button(id: string, label: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', { id, text: label });
  b.addEventListener('click', onClick);
  return b;
}

function panelPage(...children: Node[]): HTMLElement {
  return el(
    'div',
    { style: 'display:flex;align-items:center;justify-content:center;height:100vh;background:rgba(51, 0, 51);' },
    el(
      'div',
      {
        className: 'pixel-box',
        style: 'display:flex;flex-direction:column;align-items:center;gap:16px;padding:32px 40px;min-width:min(420px,90vw);text-align:center;',
      },
      ...children,
    ),
  );
}

class MessageScreen implements AppScreen {
  private readonly root: HTMLElement;

  constructor(title: string, text: string, onBack: () => void) {
    this.root = panelPage(
      el('h1', { id: 'online-title', text: title }),
      el('p', { id: 'online-message', text }),
      button('btn-online-back', 'Back', onBack),
    );
  }

  getElement(): HTMLElement {
    return this.root;
  }

  destroy(): void {}
}

// ── Boot ──────────────────────────────────────────────────────────────────────

const appRoot = typeof document === 'undefined' ? null : document.getElementById('app');
if (appRoot) {
  root = appRoot;
  mountAchievementNotice(achievementsOfPage());
  window.addEventListener('hashchange', resolveLocation);
  resolveLocation();
}
