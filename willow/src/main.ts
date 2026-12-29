import './style.css';
import { hearPresses } from './fx/press';
import { hasAccountMark } from './net/accountMark';
import { MATCH_ID_RE, isUid } from './net/contract';
import { ONLINE_UNAVAILABLE_MESSAGE, fetchSdk, resolveOnlineConfig, type FirebaseClient } from './net/firebase';
import type { Challenges } from './net/challenge';
import type { Matchmaker } from './net/matchmaking';
import type { PresenceHandle } from './net/presence';
import { placementWaits } from './net/placementRecord';
import { browserStore } from './net/store';
import { reloadForFiles, wasInLobby } from './net/version';
import { PartMissing, part } from './parts/part';
import { StartScreen, underWindow } from './screens/StartScreen';
import { addRulebook, onBookStep } from './ui/Rulebook';
import { el } from './ui/dom';
import { SignInWindow, closeToHome, markOpenedFromHome } from './ui/signInWindow';

// ── App shell: hash router ────────────────────────────────────────────────────
//
//   #/             start screen (also the empty hash)
//   #/willow       local game against Willow (parts/willow.ts); never loads Firebase (a player who
//                  queued in the lobby stays connected through the matchmaker: Willow while you wait)
//   #/willow/placement
//                  a placement game against Willow (N20.10): the one the lobby has just noted on this
//                  device (net/placementRecord.ts), local too. Without one it leads to the lobby,
//                  which says what became of it; leaving the game leads there as well
//   #/signin       Play Online's window over the start screen (N20.11): the account page's Sign in and
//                  Create account, and at its foot Continue as guest, which leads to the lobby. The start
//                  screen's Play Online opens it for a browser that is not signed in to an account
//                  (net/accountMark.ts); an account goes on to the lobby, and an unfinished match is
//                  resumed from here as from the first lobby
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
// Hash routes work under /willow/ on the web, in Electron dev (http) and in the desktop app (app://scape).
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
  | { readonly name: 'placement' }
  | OnlineRoute;

/** The routes that need the servers (parts/online.ts). A profile without `uid` is the player's own. */
export type OnlineRoute =
  | { readonly name: 'signin' }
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
  /** Challenges between friends, one for the page. Without them (a test) no screen has a key for it. */
  readonly challenges?: Challenges;
}

/** Parses a location hash; null for anything that is not a route. */
export function parseRoute(hash: string): Route | null {
  let path = hash.startsWith('#') ? hash.slice(1) : hash;
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  if (path === '' || path === '/') return { name: 'start' };
  if (path === '/willow') return { name: 'willow' };
  if (path === '/willow/placement') return { name: 'placement' };
  if (path === '/signin') return { name: 'signin' };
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
    case 'placement': return '#/willow/placement';
    case 'lobby': return '#/lobby';
    case 'match': return `#/match/${route.mid}`;
    case 'profile': return route.uid === undefined ? '#/profile' : `#/profile/${route.uid}`;
    case 'signin':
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
    if (options.replace || onBookStep()) location.replace(hash); // a match can begin while the rulebook is open
    else location.hash = hash;
  }
  show(route);
}

function goStart(): void {
  navigateTo({ name: 'start' }, { replace: true });
}

function goLobby(): void {
  navigateTo({ name: 'lobby' }, { replace: true });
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
    case 'placement':
      openPlacement(key, gen);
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
    onPlayOnline: playOnline,
  });
}

/**
 * Play Online: the window with Sign in for a browser that is not signed in to an account (N20.11),
 * else the lobby. A build without online play says so on the lobby's route, as before.
 */
function playOnline(): void {
  if (!resolveOnlineConfig(import.meta.env).ok || hasAccountMark(browserStore())) {
    navigateTo({ name: 'lobby' });
    return;
  }
  navigateTo({ name: 'signin' });
  markOpenedFromHome();
}

/**
 * The window while the page connects: it says so, and Continue as guest and Esc work at once. The
 * account page's forms take its place (parts/online.ts).
 */
function signInConnecting(): AppScreen {
  return underWindow(new SignInWindowScreen());
}

class SignInWindowScreen implements AppScreen {
  private readonly frame = new SignInWindow({
    title: el('h1', { attrs: { id: 'signin-title', tabindex: -1 } }, 'Play Online'),
    content: el('div', { class: 'signin-body' },
      el('p', { class: 'signin-connecting', attrs: { id: 'online-message', role: 'status' } }, 'Connecting…')),
    onContinue: () => navigateTo({ name: 'lobby' }, { replace: true }),
    onClose: () => closeToHome(navigateTo),
  });
  private readonly timer = setTimeout(() => this.frame.focus(), 0); // once the router has put it on the page

  getElement(): HTMLElement {
    return this.frame.element;
  }

  destroy(): void {
    clearTimeout(this.timer);
    this.frame.destroy();
  }
}

function fetchWillow(): void {
  willow.load().catch(() => {}); // Start tries again, and says so
}

function openWillow(key: string, gen: number): void {
  type Willow = NonNullable<typeof willow.here>;
  const create = ({ createWillowScreen }: Willow) => () => createWillowScreen(goStart);
  // Taken before mount() releases the lobby's, as between two online routes.
  const release = mounted?.key === routeHash({ name: 'lobby' }) ? online.here?.besideWillow() ?? null : null;
  if (willow.here) {
    mount(key, release, create(willow.here));
    return;
  }
  mount(key, release, message('Scape', 'Loading…'));
  willow.load().then((here) => swap(gen, create(here)), (error: unknown) => cannotOpen(gen, 'Scape', error));
}

/** Only a placement game that the lobby has noted, once: anything else is the lobby's to settle. */
function openPlacement(key: string, gen: number): void {
  if (!placementWaits(browserStore())) {
    goLobby();
    return;
  }
  type Willow = NonNullable<typeof willow.here>;
  const create = ({ createPlacementScreen }: Willow) => () => createPlacementScreen(goLobby);
  if (willow.here) {
    mount(key, null, create(willow.here));
    return;
  }
  mount(key, null, message('Scape', 'Loading…'));
  willow.load().then((here) => swap(gen, create(here)), (error: unknown) => cannotOpen(gen, 'Scape', error));
}

/** The heading while an online route connects and when it can't open. */
const ONLINE_TITLES: Readonly<Record<OnlineRoute['name'], string>> = {
  signin: 'Play Online',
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
  const config = resolveOnlineConfig(import.meta.env);
  if (!config.ok) {
    console.info('[scape] this build has no online play:', config.reason);
    mount(key, null, message(title, ONLINE_UNAVAILABLE_MESSAGE));
    return;
  }
  // Taken before mount() releases the last route's: between two online routes nobody lets go.
  let release = online.here?.hold() ?? null;
  const open = () => gen === generation;
  mount(key, () => release?.(), route.name === 'signin' ? signInConnecting : message(title, 'Connecting…'));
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

const message = (title: string, text: string) => (): AppScreen => {
  const root = el('div', { class: 'message-screen' },
    el('div', { class: 'pixel-box' },
      el('h1', { attrs: { id: 'online-title' } }, title),
      el('p', { attrs: { id: 'online-message' } }, text),
      el('button', { attrs: { id: 'btn-online-back', type: 'button' }, on: { click: goStart } }, 'Back')));
  return { getElement: () => root, destroy() {} };
};

// ── Boot ──────────────────────────────────────────────────────────────────────

const appRoot = typeof document === 'undefined' ? null : document.getElementById('app');
if (appRoot) {
  root = appRoot;
  hearPresses();
  addRulebook(appRoot);
  // Earlier versions kept here what Willow had learned from each game, up to 2 MB of it.
  for (const key of ['willow_ai_model_v1', 'willow_learning_rate']) browserStore()?.removeItem(key);
  window.addEventListener('hashchange', resolveLocation);
  if (wasInLobby()) location.replace(routeHash({ name: 'lobby' }));
  resolveLocation();
}
