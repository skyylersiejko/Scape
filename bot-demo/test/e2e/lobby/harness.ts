// Visual harness for the online lobby, opened by lobby.e2e.test.ts.
//
// Mounts LobbyScreen with a fake Matchmaker and a fake online feed (no Firebase, no
// network), or, for state=banner, a real Willow game with the match-found banner over it.
// Served by the e2e dev server at <base>test/e2e/lobby/index.html?state=<state>[&capped=1]
// with state one of idle, joining, searching, paired, error, banner. Times come from the
// page clock, which the test pauses. window.__lobbyHarness records what the screen asked
// for: the matchmaker's calls and the routes it navigated to.

import '../../../src/style.css';
import type { Navigate, OnlineContext, Route } from '../../../src/main';
import type { FirebaseClient } from '../../../src/net/firebase';
import type { Matchmaker, MatchmakingState } from '../../../src/net/matchmaking';
import type { OnlineUser, PresenceHandle, PresenceStatus } from '../../../src/net/presence';
import { BotGameScreen } from '../../../src/screens/BotGameScreen';
import { LobbyScreen, type SubscribeOnline } from '../../../src/screens/LobbyScreen';
import { mountMatchFoundBanner } from '../../../src/screens/MatchFoundBanner';
import type { User } from '../../../src/types';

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
const capped = params.get('capped') === '1';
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
    case 'searching': return { phase: 'searching', since: Date.now() - 42_000, willow: false };
    case 'paired':
    case 'banner': return { phase: 'paired', mid: HARNESS_MID, opponent: OPPONENT };
    case 'error': return { phase: 'error', message: ERROR_MESSAGE };
    default: return { phase: 'idle' };
  }
}

const mm = new HarnessMatchmaker(initialState());
const myStatus: PresenceStatus = view === 'searching' || view === 'paired' ? 'queue' : 'lobby';
const players: OnlineUser[] = [
  { uid: 'harnessA1', name: 'Guest-0007', st: 'match', at: 1 },
  { uid: OPPONENT.uid, name: OPPONENT.name, st: view === 'paired' ? 'queue' : 'lobby', at: 1 },
  { uid: 'harnessB3', name: 'Guest-5150', st: 'willow', at: 1 },
  { uid: ME.uid, name: ME.name, st: myStatus, at: 1 },
  { uid: 'harnessC4', name: HOSTILE, st: 'lobby', at: 1 },
  { uid: 'harnessD5', name: 'Guest-31337', st: 'queue', at: 1 },
  { uid: 'harnessE6', name: 'Guest-8', st: 'match', at: 1 },
  { uid: 'harnessF7', name: 'Guest-123456', st: null, at: 1 },
];

const subscribeOnline: SubscribeOnline = (_client, listener, options) => {
  let active = true;
  const limit = options?.limit ?? 200;
  const users = capped ? players.slice(0, Math.min(limit, players.length)) : players;
  queueMicrotask(() => {
    if (active) listener({ count: users.length, users, capped, limit: capped ? users.length : limit });
  });
  return () => { active = false; };
};

const presence: PresenceHandle = {
  uid: ME.uid,
  name: ME.name,
  isConnected: () => true,
  getStatus: () => myStatus,
  setStatus: async () => {},
  onConnectionChange(listener) {
    listener(true);
    return () => {};
  },
  stop: async () => {},
};

const app = document.getElementById('app')!;
let current: { destroy(): void } | null = null;

const navigate: Navigate = (route, options) => {
  harness.routes.push({ route, replace: options?.replace === true });
  current?.destroy(); // as the router does when it leaves a screen
  current = null;
};

if (view === 'banner') {
  // "Willow while you wait": the real Willow game, with the banner over it.
  const guest: User = {
    uid: 'guest_harness', username: 'Player', rank: 100, wins: 0, losses: 0,
    online: true, lastSeen: Date.now(), friends: [], avatarColor: '#00ff88',
  };
  const game = new BotGameScreen(guest, () => {});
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
  const screen = new LobbyScreen(ctx, mm, { subscribeOnline });
  app.replaceChildren(screen.getElement());
  current = screen;
}

queueMicrotask(() => {
  queueMicrotask(() => { harness.ready = true; });
});
