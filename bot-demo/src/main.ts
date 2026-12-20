import './style.css';
import { MATCH_ID_RE, isUid } from './net/contract';
import { ONLINE_UNAVAILABLE_MESSAGE, fetchSdk, onlineAvailable, type FirebaseClient } from './net/firebase';
import type { Matchmaker } from './net/matchmaking';
import type { PresenceHandle } from './net/presence';
import { browserStore } from './net/store';
import { reloadForFiles } from './net/version';
import { PartMissing, part } from './parts/part';
import { StartScreen } from './screens/StartScreen';

// ── App shell: hash router ────────────────────────────────────────────────────
//
//   #/             start screen (also the empty hash)
//   #/willow       local game against Willow (parts/willow.ts); never loads Firebase (a player who
//                  queued in the lobby stays connected through the matchmaker: Willow while you wait)
//   #/lobby        online lobby (LobbyScreen): who is online, and Play Online through the
//                  page's one Matchmaker; Return to match instead while the player has an
//                  unfinished match (active/{me}). The first lobby that opens after sign-in goes
//                  straight to that match (CONTRACT.md §6.10 step 1)
//   #/match/<mid>  online match (OnlineMatchScreen: the match session, then the game screen
//                  in online mode); mid is a 20-character RTDB push id (contract.ts MATCH_ID_RE)
//   #/account, #/profile, #/profile/<uid>, #/leaderboard, #/friends, #/admin
//                  the other online screens. #/profile is the player's own; #/admin shows
//                  staff their tabs and everybody else nothing
//
// This file holds the router and the start screen, and is all that a first visit waits for. Everything
// else is fetched when it is needed first (parts/part.ts): Willow's part as soon as the start screen
// stands, the online part (parts/online.ts) with the first online route.
//
// Hash routes work under /bot-demo/ on the web, in Electron dev (http) and from file://.
// The router owns #app: it destroys the current screen, creates the next one and puts its
// element into #app. Online routes hold the database connection (net/budget.ts) while
// mounted; without emulator config they only show ONLINE_UNAVAILABLE_MESSAGE.

/** A mounted screen. The router puts getElement() into #app and calls destroy() on leaving. */
export interface AppScreen {
  getElement(): HTMLElement;
  destroy(): void;
}

export type Route =
  | { readonly name: 'start' }
  | { readonly name: 'willow' }
  | OnlineRoute;

/** The routes that need the servers (parts/online.ts). A profile without `uid` is the player's own. */
export type OnlineRoute =
  | { readonly name: 'lobby' }
  | { readonly name: 'match'; readonly mid: string }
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

/** What the other online screens and the lobby's feature panels receive. */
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

const willow = part(() => import('./parts/willow'));
const online = part(async () => (await import('./parts/online')).createOnline({
  navigate: navigateTo,
  currentRoute: () => parseRoute(location.hash) ?? { name: 'start' },
}));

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
      openWillow(key, gen);
      break;
    default:
      openOnline(key, gen, route);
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
    screen = message('Something went wrong', 'This screen could not be opened.')();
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
    screen = message('Something went wrong', 'This screen could not be opened.')();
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
  // Willow is meant to work without a network, so her part comes right after this screen.
  if (document.readyState === 'complete') fetchWillow();
  else window.addEventListener('load', fetchWillow, { once: true });
  return new StartScreen({
    onStart: () => navigateTo({ name: 'willow' }),
    onPlayOnline: () => navigateTo({ name: 'lobby' }),
  });
}

function fetchWillow(): void {
  willow.load().catch(() => {}); // Start tries again, and says so
}

function openWillow(key: string, gen: number): void {
  type Willow = NonNullable<typeof willow.here>;
  const create = ({ createWillowScreen }: Willow) => () => createWillowScreen(goStart);
  if (willow.here) {
    mount(key, null, create(willow.here));
    return;
  }
  mount(key, null, message('Scape', 'Loading…'));
  willow.load().then((here) => swap(gen, create(here)), (error: unknown) => cannotOpen(gen, 'Scape', error));
}

/** The heading while an online route connects and when it can't open. */
const ONLINE_TITLES: Readonly<Record<OnlineRoute['name'], string>> = {
  lobby: 'Play Online',
  match: 'Play Online',
  account: 'Account',
  profile: 'Profile',
  leaderboard: 'Leaderboard',
  friends: 'Friends',
  admin: 'Scape', // gives nothing away to players who are not staff
};

/**
 * Holds the connection and shows "Connecting…" until the session is open and the screen's code is
 * here. Leaving meanwhile releases the hold, and swap() then builds nothing.
 */
function openOnline(key: string, gen: number, route: OnlineRoute): void {
  const title = ONLINE_TITLES[route.name];
  if (!onlineAvailable()) {
    mount(key, null, message(title, ONLINE_UNAVAILABLE_MESSAGE));
    return;
  }
  // Taken before mount() releases the last route's: between two online routes nobody lets go.
  let release = online.here?.hold() ?? null;
  const open = () => gen === generation;
  mount(key, () => release?.(), message(title, 'Connecting…'));
  fetchSdk().catch(() => {}); // beside the part, which needs it next and says when it failed
  online.load().then((part) => {
    if (!open()) return null;
    release ??= part.hold();
    return part.open(route, open);
  }).then(
    (create) => create && swap(gen, create),
    (error: unknown) => cannotOpen(gen, title, error),
  );
}

/** A part that couldn't be fetched may have made way for a new version: then the page is loaded again, once. */
async function cannotOpen(gen: number, title: string, error: unknown): Promise<void> {
  const missing = error instanceof PartMissing;
  console.warn(missing ? '[scape] a part of the app could not be loaded:' : '[scape] online play failed to start:', error);
  if (missing && gen === generation && (await reloadForFiles())) return;
  swap(gen, message(title, missing ? "This page couldn't be loaded. Reload the app and try again." : connectErrorText(error)));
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

const message = (title: string, text: string) => () => new MessageScreen(title, text, goStart);

// ── Boot ──────────────────────────────────────────────────────────────────────

const appRoot = typeof document === 'undefined' ? null : document.getElementById('app');
if (appRoot) {
  root = appRoot;
  // Earlier versions kept here what Willow had learned from each game, up to 2 MB of it.
  for (const key of ['willow_ai_model_v1', 'willow_learning_rate']) browserStore()?.removeItem(key);
  window.addEventListener('hashchange', resolveLocation);
  resolveLocation();
}
