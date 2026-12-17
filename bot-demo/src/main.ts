import './style.css';
import type { User } from './types';
import { BotGameScreen } from './screens/BotGameScreen';
import { LobbyScreen } from './screens/LobbyScreen';
import * as lobbyPanels from './screens/lobby/panel-items';
import { mountMatchFoundBanner, type MatchFoundBanner } from './screens/MatchFoundBanner';
import * as matchChromeItems from './screens/match/chrome-items';
import { OnlineMatchScreen } from './screens/OnlineMatchScreen';
import { StartScreen } from './screens/StartScreen';
import {
  getFirebase,
  onlineAvailable,
  retainOnline,
  ONLINE_UNAVAILABLE_MESSAGE,
  type FirebaseClient,
} from './net/firebase';
import { ensureGuest } from './net/auth';
import { MATCH_ID_RE } from './net/contract';
import { createMatchmaker, type Matchmaker } from './net/matchmaking';
import { onlineLimits } from './net/limits';
import { resumeActiveMatch, watchActiveMatch } from './match/online/resilience';
import { startPresence, type PresenceHandle } from './net/presence';
import { serverNow, watchServerTime } from './net/serverTime';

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
//
// Hash routes work under /bot-demo/ on the web, in Electron dev (http) and from file://.
// The router owns #app: it destroys the current screen, creates the next one and puts its
// element into #app. Online routes hold the database connection (retainOnline) while
// mounted; without emulator config they only show ONLINE_UNAVAILABLE_MESSAGE.

/** A mounted screen. The router puts getElement() into #app and calls destroy() on leaving. */
export interface AppScreen {
  getElement(): HTMLElement;
  destroy(): void;
}

export type Route =
  | { readonly name: 'start' }
  | { readonly name: 'willow' }
  | { readonly name: 'lobby' }
  | { readonly name: 'match'; readonly mid: string };

export interface NavigateOptions {
  /** Replace the current history entry instead of adding one. */
  readonly replace?: boolean;
}

export type Navigate = (route: Route, options?: NavigateOptions) => void;

/** What online screens (lobby, match) receive from the shell. */
export interface OnlineContext {
  readonly client: FirebaseClient;
  readonly uid: string;
  /** The guest name published in presence. */
  readonly name: string;
  readonly presence: PresenceHandle;
  readonly serverNow: () => number;
  readonly navigate: Navigate;
}

/** What the lobby's feature panels receive. */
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
  return null;
}

export function routeHash(route: Route): string {
  switch (route.name) {
    case 'start': return '#/';
    case 'willow': return '#/willow';
    case 'lobby': return '#/lobby';
    case 'match': return `#/match/${route.mid}`;
  }
}

function routeKey(route: Route): string {
  return route.name === 'match' ? `match:${route.mid}` : route.name;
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
  const key = routeKey(route);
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
  }
}

function mount(key: string, release: (() => void) | null, create: () => AppScreen): void {
  const previous = mounted;
  mounted = null;
  if (previous) {
    previous.screen.destroy();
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
  mounted.screen.destroy();
  mounted.screen = screen;
  root.replaceChildren(screen.getElement());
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

function createWillowScreen(): AppScreen {
  return new BotGameScreen(guestUser(), (nav: string) => {
    if (nav === 'lobby') goStart();
  });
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
  const release = retainOnline();
  mount(key, release, () => new MessageScreen('Play Online', 'Connecting…', goStart));
  openOnlineSession().then(
    async (session) => {
      if (resume) {
        // Never rejects: when active/{me} cannot be read, the lobby it is.
        const active = await resumeActiveMatch({ client: session.client, uid: session.uid });
        if (active && gen === generation) {
          navigateTo({ name: 'match', mid: active.mid }, { replace: true });
          return;
        }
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
  const ctx: OnlineContext = {
    client: session.client,
    uid: session.uid,
    name: session.name,
    presence: session.presence,
    serverNow,
    navigate: navigateTo,
  };
  if (mid !== null) return new OnlineMatchScreen(ctx, mid, guestUser(), Object.values(matchChromeItems));
  const me = { client: session.client, uid: session.uid };
  return new LobbyScreen(ctx, session.mm, {
    watchActiveMatch: (listener) => watchActiveMatch(me, listener, {
      onError: (error) => console.warn('[scape] lobby: could not read your active match:', error),
    }),
    panels: Object.values(lobbyPanels),
  });
}

// ── Online session (one per page) ─────────────────────────────────────────────

interface OnlineSession {
  readonly client: FirebaseClient;
  readonly uid: string;
  readonly name: string;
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
}

let sessionPromise: Promise<OnlineSession> | null = null;

/**
 * Loads Firebase, signs the guest in and starts server time, presence and matchmaking,
 * once. The session lasts as long as the page (see endOnlineSession).
 */
function openOnlineSession(): Promise<OnlineSession> {
  if (!sessionPromise) {
    const pending = (async (): Promise<OnlineSession> => {
      const client = await getFirebase();
      const me = await ensureGuest(client);
      watchServerTime(client);
      const presence = startPresence(client, { uid: me.uid, name: me.name, status: 'lobby' });
      const mm = createMatchmaker({ client, uid: me.uid, presence, serverNow }, { limits: onlineLimits() });
      const banner = mountMatchFoundBanner(mm, {
        navigate: navigateTo,
        currentRoute: () => parseRoute(location.hash) ?? { name: 'start' },
      });
      document.body.append(banner.element);
      const session: OnlineSession = { client, uid: me.uid, name: me.name, presence, mm, banner };
      window.addEventListener('pagehide', (event) => {
        if (!event.persisted) endOnlineSession(session);
      });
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
 * The page is going away (not into the back/forward cache): stop the banner and the
 * matchmaker. A queue entry left behind goes with its onDisconnect.
 */
function endOnlineSession(session: OnlineSession): void {
  session.banner.destroy();
  session.mm.dispose();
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
  window.addEventListener('hashchange', resolveLocation);
  resolveLocation();
}
