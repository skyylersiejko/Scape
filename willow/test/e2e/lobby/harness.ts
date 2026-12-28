// Visual harness for the online lobby, opened by lobby.e2e.test.ts.
//
// Mounts LobbyScreen with a fake Matchmaker and a fake online feed (no Firebase, no
// network), or, for state=banner, a real Willow game with the match-found banner over it.
// Served by the e2e dev server at <base>test/e2e/lobby/index.html?state=<state>, with state
// one of idle, joining, searching, paired, error, active, banner, and:
//   &ranked=1   the search is a ranked one
//   &placement=1  the player is in placement, at game 5 of 10: a ranked search offers a game against Willow (N20.10)
//   &counted=1  and the lobby opens with such a game just counted
//   &online=<n> so many players are online (default 8, the player among them)
//   &news=<n>   so many pieces of news (0-5), the second as long as the rules allow
//   &cup=1      the clock of the next Saturday Cup on the banner, with how many have signed up
//   &full=1     stand-ins in every place that the lobby's features fill: all tabs, chat, past games, friends
// Times come from the page clock, which the test pauses. window.__lobbyHarness records what the
// screen asked for: the matchmaker's calls and the routes it navigated to.

import '../../../src/style.css';
import { createInitialGameState } from '../../../src/game/engine';
import type { Navigate, OnlineContext, Route } from '../../../src/main';
import { LocalController } from '../../../src/match/LocalController';
import { NEWS_SLOTS, NEWS_TEXT_MAX, NEWS_TITLE_MAX } from '../../../src/net/contract';
import type { FirebaseClient } from '../../../src/net/firebase';
import type { Matchmaker, MatchmakingState } from '../../../src/net/matchmaking';
import type { NewsItem } from '../../../src/net/news';
import type { LobbyPlacement } from '../../../src/net/willowPlacement';
import type { OnlineUser, PresenceHandle, PresenceStatus } from '../../../src/net/presence';
import { WILLOW_USER, GameScreen } from '../../../src/screens/GameScreen';
import { LobbyScreen, type SubscribeOnline } from '../../../src/screens/LobbyScreen';
import { playCard, tile } from '../../../src/screens/lobby/boxes';
import type { LobbyPanel, LobbyPlace } from '../../../src/screens/lobby/panels';
import { mountMatchFoundBanner } from '../../../src/screens/MatchFoundBanner';
import { el } from '../../../src/ui/dom';

const HARNESS_MID = '-Nx_9harnessmatch001';
const HOSTILE = '<img src=x onerror=alert(1)>';
const ME = { uid: 'harnessMe1', name: 'Guest-1314' };
const OPPONENT = { uid: 'harnessOpp2', name: 'Guest-2042' };
const ERROR_MESSAGE = "Couldn't reach the matchmaking queue. Check your connection and try again.";

interface Harness {
  calls: string[];
  routes: Array<{ route: Route; replace: boolean }>;
  ready: boolean;
  state(): MatchmakingState;
}

const params = new URLSearchParams(location.search);
const view = params.get('state') ?? 'idle';
const online = Number(params.get('online') ?? 8);
const full = params.get('full') === '1';
const harness: Harness = { calls: [], routes: [], ready: false, state: () => mm.state() };
(window as unknown as { __lobbyHarness: Harness }).__lobbyHarness = harness;

class HarnessMatchmaker implements Matchmaker {
  private current: MatchmakingState;
  private readonly listeners = new Set<(state: MatchmakingState) => void>();

  constructor(initial: MatchmakingState) {
    this.current = initial;
  }

  state(): MatchmakingState {
    return this.current;
  }

  subscribe(cb: (state: MatchmakingState) => void): () => void {
    this.listeners.add(cb);
    cb(this.current);
    return () => { this.listeners.delete(cb); };
  }

  join(): Promise<void> {
    harness.calls.push('join');
    if (this.current.phase === 'idle' || this.current.phase === 'error') this.set({ phase: 'joining' });
    return new Promise<void>(() => {}); // the queue never answers here
  }

  cancel(): Promise<void> {
    harness.calls.push('cancel');
    if (this.current.phase === 'searching') this.set({ phase: 'idle' });
    return Promise.resolve();
  }

  setWillow(on: boolean): void {
    harness.calls.push(`setWillow:${on}`);
    if (this.current.phase === 'searching') this.set({ ...this.current, willow: on });
  }

  /** Taken at once, as the server would. */
  leaveWith(): Promise<boolean> {
    harness.calls.push('leaveWith');
    if (this.current.phase !== 'searching') return Promise.resolve(false);
    this.set({ phase: 'idle' });
    return Promise.resolve(true);
  }

  reset(): void {
    harness.calls.push('reset');
    if (this.current.phase === 'paired') this.set({ phase: 'idle' });
  }

  dispose(): void {
    harness.calls.push('dispose');
  }

  private set(next: MatchmakingState): void {
    this.current = next;
    for (const cb of [...this.listeners]) cb(next);
  }
}

function initialState(): MatchmakingState {
  switch (view) {
    case 'joining': return { phase: 'joining' };
    case 'searching': return { phase: 'searching', since: Date.now() - 42_000, willow: false, ...(params.get('ranked') === '1' && { mode: 'ranked' as const }) };
    case 'paired':
    case 'banner': return { phase: 'paired', mid: HARNESS_MID, opponent: OPPONENT };
    case 'error': return { phase: 'error', message: ERROR_MESSAGE };
    default: return { phase: 'idle' };
  }
}

const mm = new HarnessMatchmaker(initialState());
/** Game 5 of 10: what the player's rating would say (net/willowPlacement.ts). */
const placement: LobbyPlacement | undefined = params.get('placement') === '1' ? {
  watch(listener) {
    listener({ game: 5, of: 10 });
    return () => {};
  },
  settle: async () => (params.get('counted') === '1' ? { game: 5, of: 10 } : null),
  async start() {
    harness.calls.push('placement start');
    return (await mm.leaveWith()) ? 'started' : 'refused';
  },
} : undefined;
const myStatus: PresenceStatus = view === 'searching' || view === 'paired' ? 'queue' : 'lobby';
const players: OnlineUser[] = [
  { uid: 'harnessA1', name: 'Guest-0007', st: 'match', picture: 'a1' },
  { uid: OPPONENT.uid, name: OPPONENT.name, st: view === 'paired' ? 'queue' : 'lobby', picture: null },
  { uid: 'harnessB3', name: 'Guest-5150', st: 'willow', picture: 'd3' },
  { uid: ME.uid, name: ME.name, st: myStatus, picture: null },
  { uid: 'harnessC4', name: HOSTILE, st: 'lobby', picture: 'f6' },
  { uid: 'harnessD5', name: 'Guest-31337', st: 'queue', picture: null },
  { uid: 'harnessE6', name: 'Guest-8', st: 'match', picture: 'e4' },
  { uid: 'harnessF7', name: 'Guest-123456', st: null, picture: null },
];
/** The player first, so that a page can be alone, and as many more as it takes. */
const everybody = [...players].sort((x, y) => Number(y.uid === ME.uid) - Number(x.uid === ME.uid));
while (everybody.length < online) everybody.push({ uid: `harnessMore${everybody.length}`, name: `Guest-${2000 + everybody.length}`, st: 'lobby', picture: null });

const subscribeOnline: SubscribeOnline = (_client, listener, options) => {
  let active = true;
  const limit = options?.limit ?? 200;
  const users = everybody.slice(0, Math.min(limit, online));
  queueMicrotask(() => {
    if (active) listener({ count: users.length, users, capped: users.length >= limit, limit });
  });
  return () => { active = false; };
};

const presence: PresenceHandle = {
  uid: ME.uid,
  name: ME.name,
  picture: 'b2',
  isConnected: () => true,
  getStatus: () => myStatus,
  setStatus: async () => {},
  onConnectionChange(listener) {
    listener(true);
    return () => {};
  },
  stop: async () => {},
};

const longest = (words: string, max: number) => words.repeat(Math.ceil(max / words.length)).slice(0, max - 1).trimEnd() + '.';
const news: NewsItem[] = [
  { title: 'The cup begins at noon', text: 'Three hours, every ranked game counts.', go: 'cup' as const },
  { title: longest('A title of forty characters ', NEWS_TITLE_MAX), text: longest('A text as long as a hundred characters ', NEWS_TEXT_MAX), go: 'leaderboard' as const },
  { title: 'Short', text: '', go: null },
  { title: 'Your profile has moved', text: 'It is a tab of the lobby now.', go: 'profile' as const },
  { title: HOSTILE, text: HOSTILE, go: 'friends' as const },
].slice(0, Number(params.get('news') ?? 0)).map((item, i) => ({ ...item, slot: NEWS_SLOTS[i], from: 0, end: Number.MAX_SAFE_INTEGER }));

const HOUR = 3_600_000;
/** In about six days, from 10 PM to 1 AM: as long as a cup's hours can be in words. */
const from = new Date().setHours(22, 0, 0, 0) + 6 * 24 * HOUR;
const nextCup = { k: '2026-12-26', from, to: from + 3 * HOUR, end: from + 4 * HOUR };

/** Stand-ins for what the features put into the lobby: made of the same boxes. */
function standIns(): LobbyPanel[] {
  const put = (place: LobbyPlace, make: () => HTMLElement): LobbyPanel => ({ id: `stand-in-${place}`, place, order: 10, mount: () => ({ el: make(), dispose() {} }) });
  const side = (name: string) => el('section', { class: 'lobby-panel' }, el('h2', { class: 'lobby-panel-header' }, name), el('p', { class: 'lobby-panel-content' }, `${name} goes here.`));
  const page = (name: string) => el('section', null, Array.from({ length: 12 }, (_, i) => el('p', null, `${name}, line ${i + 1}`)));
  return [
    put('bar', () => el('span', { class: 'sp-pill' }, '340 SP')),
    put('card', () => playCard({ id: 'stand-in-ranked', heading: 'Ranked', color: 'gold', art: el('p', null, '1480 Expert'), text: el('p', null, 'You meet players within 300 points of your rating.'), button: el('button', { class: 'btn-gold lobby-card-button', attrs: { type: 'button' } }, 'Play Ranked') })),
    put('play', () => tile({ id: 'stand-in-tile', emblem: 'sun', heading: 'First win today: +30 SP', text: el('p', null, 'Your first ranked win of a day pays extra.') })),
    ...(['cup', 'profile', 'achievements', 'skins', 'premium'] as const).map((tab) => put(tab, () => page(tab))),
    put('chat', () => side('Lobby Chat')), put('past', () => side('Past games')), put('friends', () => side('Friends')),
  ];
}

const app = document.getElementById('app')!;
let current: { destroy(): void } | null = null;

const navigate: Navigate = (route, options) => {
  harness.routes.push({ route, replace: options?.replace === true });
  current?.destroy(); // as the router does when it leaves a screen
  current = null;
};

if (view === 'banner') {
  // "Willow while you wait": the real Willow game, with the banner over it.
  const me = 'guest_harness';
  const start = createInitialGameState('local_game', me, WILLOW_USER.uid);
  const game = new GameScreen(() => {}, { controller: new LocalController(start, me) });
  app.replaceChildren(game.getElement());
  const banner = mountMatchFoundBanner(mm, { navigate, currentRoute: () => ({ name: 'willow' }) });
  document.body.append(banner.element);
  current = { destroy: () => game.destroy() };
} else {
  const ctx: OnlineContext = {
    client: {} as FirebaseClient,
    uid: ME.uid,
    name: ME.name,
    presence,
    serverNow: () => Date.now(),
    navigate,
  };
  const screen = new LobbyScreen(ctx, mm, {
    subscribeOnline,
    panels: full ? standIns() : [],
    news: { value: { news }, subscribe: () => () => {} },
    cup: params.get('cup') === '1' ? { now: { begun: null, next: nextCup, over: null, until: null }, subscribe: () => () => {} } : null,
    ...(params.get('cup') === '1' ? { signUps: { cup: nextCup, count: 12_345, subscribe: () => () => {} } } : {}),
    ...(view === 'active' ? { watchActiveMatch: (listener: (mid: string | null) => void) => { listener(HARNESS_MID); return () => {}; } } : {}),
    placement,
  });
  app.replaceChildren(screen.getElement());
  current = screen;
}

queueMicrotask(() => {
  queueMicrotask(() => { harness.ready = true; });
});
