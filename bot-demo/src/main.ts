import './style.css';
import type { User } from './types';
import { BotGameScreen } from './screens/BotGameScreen';
import { StartScreen } from './screens/StartScreen';
import {
  getFirebase,
  onlineAvailable,
  retainOnline,
  ONLINE_UNAVAILABLE_MESSAGE,
  type FirebaseClient,
} from './net/firebase';
import { ensureGuest } from './net/auth';
import { startPresence, subscribeOnline, type OnlineSnapshot, type PresenceHandle } from './net/presence';
import { serverNow, watchServerTime } from './net/serverTime';

// ── App shell: hash router ────────────────────────────────────────────────────
//
//   #/             start screen (also the empty hash)
//   #/willow       local game against Willow; never loads Firebase
//   #/lobby        online lobby (placeholder until the lobby screen lands)
//   #/match/<mid>  online match (placeholder until the match screens land); mid is a
//                  20-character RTDB push id (contract.ts MATCH_ID_RE)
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

/** contract.ts MATCH_ID_RE: match ids are RTDB push ids. */
const MATCH_ID = /^[-0-9A-Za-z_]{20}$/;

/** Parses a location hash; null for anything that is not a route. */
export function parseRoute(hash: string): Route | null {
  let path = hash.startsWith('#') ? hash.slice(1) : hash;
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  if (path === '' || path === '/') return { name: 'start' };
  if (path === '/willow') return { name: 'willow' };
  if (path === '/lobby') return { name: 'lobby' };
  const match = /^\/match\/([^/]+)$/.exec(path);
  if (match && MATCH_ID.test(match[1])) return { name: 'match', mid: match[1] };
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

function createWillowScreen(): AppScreen {
  const guest: User = {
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

  return new BotGameScreen(guest, (nav: string) => {
    if (nav === 'lobby') goStart();
  });
}

/** `mid` null mounts the lobby, otherwise that match. */
function mountOnline(key: string, gen: number, mid: string | null): void {
  if (!onlineAvailable()) {
    mount(key, null, () => new MessageScreen('Play Online', ONLINE_UNAVAILABLE_MESSAGE, goStart));
    return;
  }
  const release = retainOnline();
  mount(key, release, () => new MessageScreen('Play Online', 'Connecting…', goStart));
  openOnlineSession().then(
    (session) => swap(gen, () => {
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
      return mid === null ? new LobbyPlaceholder(ctx) : new MatchPlaceholder(ctx, mid);
    }),
    (error: unknown) => {
      console.warn('[scape] online play failed to start:', error);
      swap(gen, () => new MessageScreen('Play Online', connectErrorText(error), goStart));
    },
  );
}

// ── Online session (one per page) ─────────────────────────────────────────────

interface OnlineSession {
  readonly client: FirebaseClient;
  readonly uid: string;
  readonly name: string;
  readonly presence: PresenceHandle;
}

let sessionPromise: Promise<OnlineSession> | null = null;

/** Loads Firebase, signs the guest in and starts server time and presence, once. */
function openOnlineSession(): Promise<OnlineSession> {
  if (!sessionPromise) {
    const pending = (async (): Promise<OnlineSession> => {
      const client = await getFirebase();
      const me = await ensureGuest(client);
      watchServerTime(client);
      const presence = startPresence(client, { uid: me.uid, name: me.name, status: 'lobby' });
      return { client, uid: me.uid, name: me.name, presence };
    })();
    sessionPromise = pending;
    pending.catch(() => {
      if (sessionPromise === pending) sessionPromise = null;
    });
  }
  return sessionPromise;
}

function connectErrorText(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : '';
  return `Couldn't reach online play${code ? ` (${code})` : ''}. Go back and try again.`;
}

// ── Placeholder screens ───────────────────────────────────────────────────────

/** If the database has not connected after this long, say so (D2 §5.8). */
const UNREACHABLE_AFTER_MS = 15000;
const UNREACHABLE_TEXT = 'Servers are full or unreachable; play Willow offline';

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

export function formatOnlineCount(snapshot: OnlineSnapshot): string {
  return `${snapshot.capped ? `${snapshot.limit}+` : snapshot.count} online`;
}

/** Title and live online count. Replaced by the `lobby` agent's LobbyScreen. */
class LobbyPlaceholder implements AppScreen {
  private readonly root: HTMLElement;
  private readonly cleanups: Array<() => void> = [];

  constructor(ctx: OnlineContext) {
    const count = el('p', { id: 'lobby-online-count', text: 'Counting players…' });
    const connection = el('p', { id: 'lobby-connection', style: 'color:var(--text-dim)', text: 'Connecting…' });
    this.root = panelPage(
      el('h1', { id: 'lobby-title', text: 'Online Lobby' }),
      count,
      el('p', { id: 'lobby-you', text: `You are ${ctx.name}` }),
      connection,
      button('btn-lobby-back', 'Back', () => ctx.navigate({ name: 'start' }, { replace: true })),
    );

    this.cleanups.push(subscribeOnline(
      ctx.client,
      (snapshot) => { count.textContent = formatOnlineCount(snapshot); },
      { onError: () => { count.textContent = "Couldn't load who is online"; } },
    ));

    const unreachable = setTimeout(() => {
      if (!ctx.presence.isConnected()) connection.textContent = UNREACHABLE_TEXT;
    }, UNREACHABLE_AFTER_MS);
    this.cleanups.push(() => clearTimeout(unreachable));
    this.cleanups.push(ctx.presence.onConnectionChange((connected) => {
      if (connected) connection.textContent = 'Connected';
      else if (connection.textContent !== UNREACHABLE_TEXT) connection.textContent = 'Connecting…';
    }));
  }

  getElement(): HTMLElement {
    return this.root;
  }

  destroy(): void {
    for (const cleanup of this.cleanups.splice(0)) cleanup();
  }
}

/** Stand-in for the online match screen (match agents replace it). */
class MatchPlaceholder implements AppScreen {
  private readonly root: HTMLElement;

  constructor(ctx: OnlineContext, mid: string) {
    this.root = panelPage(
      el('h1', { id: 'match-title', text: 'Online Match' }),
      el('p', { id: 'match-id', text: `Match ${mid}` }),
      el('p', { style: 'color:var(--text-dim)', text: 'Online matches arrive in a later Phase 0 step.' }),
      button('btn-match-lobby', 'Back to Lobby', () => ctx.navigate({ name: 'lobby' }, { replace: true })),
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
