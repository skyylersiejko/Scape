// Stand-ins for the lobby and banner tests: a Matchmaker and Challenges the test drives, an online feed,
// a presence handle, a page without a Saturday Cup and an OnlineContext. Calls are recorded in order, in one shared log
// when the test passes one, so a test can check e.g. that cancel() came before navigate().

import { vi, type Mock } from 'vitest';
import type { Navigate, OnlineContext } from '../../src/main';
import type { PageCup } from '../../src/net/cup';
import type { CupSignUp } from '../../src/net/cupSignUp';
import type { FirebaseClient } from '../../src/net/firebase';
import type { Matchmaker, MatchmakingState } from '../../src/net/matchmaking';
import type {
  OnlineSnapshot,
  OnlineUser,
  PresenceHandle,
  PresenceStatus,
  SubscribeOnlineOptions,
} from '../../src/net/presence';
import type { SubscribeOnline } from '../../src/screens/LobbyScreen';

/** RTDB push ids, the format the router accepts for #/match/<mid>. */
export const MID = '-Nx_9abcdefghijklmno';
export const OTHER_MID = '-Nx_9abcdefghijklmnp';
export const HOSTILE = '<img src=x onerror=alert(1)>';
/** The fake server clock runs this far ahead of Date.now(). */
export const SERVER_OFFSET_MS = 5000;

export function paired(name: string | null = 'Guest-2042', mid = MID): MatchmakingState {
  return { phase: 'paired', mid, opponent: { uid: 'opp1', name } };
}

export function searching(since: number, willow = false): MatchmakingState {
  return { phase: 'searching', since, willow };
}

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * A Matchmaker whose transitions the test makes. join() goes to 'joining' and waits for
 * finishJoin() or failJoin(); cancel() goes idle at once unless holdCancel is set.
 */
export class FakeMatchmaker implements Matchmaker {
  /** This matchmaker's calls: 'join', 'cancel', 'setWillow:true', 'leaveWith', 'reset', 'dispose'. */
  readonly calls: string[] = [];
  /** What the last leaveWith() was given. */
  leftWith: Readonly<Record<string, unknown>> | null = null;
  private pendingLeave: ((taken: boolean) => void) | null = null;
  /** When true, cancel() waits for finishCancel() or failCancel(). */
  holdCancel = false;
  private current: MatchmakingState;
  private readonly listeners = new Set<(state: MatchmakingState) => void>();
  private pendingJoin: Deferred | null = null;
  private pendingCancel: Deferred | null = null;

  constructor(initial: MatchmakingState = { phase: 'idle' }, private readonly log: string[] = []) {
    this.current = initial;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  /** Moves to `state` and tells every subscriber, as mm does. */
  set(state: MatchmakingState): void {
    this.current = state;
    for (const listener of [...this.listeners]) listener(state);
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
    this.record('join');
    if (this.current.phase !== 'idle' && this.current.phase !== 'error') return Promise.resolve();
    this.set({ phase: 'joining' });
    this.pendingJoin = deferred();
    return this.pendingJoin.promise;
  }

  /** The pending join lands: searching since `since` (server time). */
  finishJoin(since: number): void {
    this.set(searching(since));
    this.pendingJoin?.resolve();
    this.pendingJoin = null;
  }

  /** The pending join fails. With report false, mm goes back to idle instead of 'error'. */
  failJoin(message: string, report = true): void {
    this.set(report ? { phase: 'error', message } : { phase: 'idle' });
    this.pendingJoin?.reject(new Error(message));
    this.pendingJoin = null;
  }

  cancel(): Promise<void> {
    this.record('cancel');
    if (this.current.phase !== 'searching') return Promise.resolve();
    if (!this.holdCancel) {
      this.set({ phase: 'idle' });
      return Promise.resolve();
    }
    this.pendingCancel = deferred();
    return this.pendingCancel.promise;
  }

  finishCancel(): void {
    this.set({ phase: 'idle' });
    this.pendingCancel?.resolve();
    this.pendingCancel = null;
  }

  failCancel(message: string): void {
    this.pendingCancel?.reject(new Error(message));
    this.pendingCancel = null;
  }

  setWillow(on: boolean): void {
    this.record(`setWillow:${on}`);
    if (this.current.phase === 'searching') this.set({ ...this.current, willow: on });
  }

  /** Waits for finishLeaveWith(). */
  leaveWith(extra: Readonly<Record<string, unknown>>): Promise<boolean> {
    this.record('leaveWith');
    if (this.current.phase !== 'searching') return Promise.resolve(false);
    this.leftWith = extra;
    return new Promise((resolve) => { this.pendingLeave = resolve; });
  }

  /** The pending leaveWith() is answered: taken (idle, as mm says) or refused (the search goes on). */
  finishLeaveWith(taken: boolean): void {
    if (taken) this.set({ phase: 'idle' });
    this.pendingLeave?.(taken);
    this.pendingLeave = null;
  }

  reset(): void {
    this.record('reset');
    if (this.current.phase === 'paired') this.set({ phase: 'idle' });
  }

  dispose(): void {
    this.record('dispose');
    this.listeners.clear();
  }

  private record(call: string): void {
    this.calls.push(call);
    this.log.push(call);
  }
}

// ── Who is online ─────────────────────────────────────────────────────────────

export function user(uid: string, name: string, st: PresenceStatus | null = 'lobby', picture: string | null = null): OnlineUser {
  return { uid, name, st, picture };
}

export function snapshotOf(users: OnlineUser[], { capped = false, limit = 200 } = {}): OnlineSnapshot {
  return { count: users.length, users, capped, limit };
}

interface Subscription {
  readonly client: FirebaseClient;
  readonly listener: (snapshot: OnlineSnapshot) => void;
  readonly options: SubscribeOnlineOptions | undefined;
  active: boolean;
}

export interface FakeOnline {
  readonly subscribe: SubscribeOnline;
  readonly subscriptions: readonly Subscription[];
  emit(snapshot: OnlineSnapshot): void;
  fail(error: Error): void;
  activeCount(): number;
}

export function fakeOnline(): FakeOnline {
  const subscriptions: Subscription[] = [];
  return {
    subscriptions,
    subscribe(client, listener, options) {
      const sub: Subscription = { client, listener, options, active: true };
      subscriptions.push(sub);
      return () => { sub.active = false; };
    },
    emit(snapshot) {
      for (const sub of subscriptions) if (sub.active) sub.listener(snapshot);
    },
    fail(error) {
      for (const sub of subscriptions) if (sub.active) sub.options?.onError?.(error);
    },
    activeCount: () => subscriptions.filter((sub) => sub.active).length,
  };
}

// ── Presence and context ──────────────────────────────────────────────────────

export interface FakePresence extends PresenceHandle {
  setConnected(connected: boolean): void;
  listenerCount(): number;
}

export function fakePresence(uid = 'me1', name = 'Guest-1314'): FakePresence {
  let connected = false;
  let status: PresenceStatus = 'lobby';
  const listeners = new Set<(connected: boolean) => void>();
  return {
    uid,
    name,
    picture: null,
    isConnected: () => connected,
    getStatus: () => status,
    setStatus: async (next) => { status = next; },
    onConnectionChange(listener) {
      listeners.add(listener);
      listener(connected);
      return () => { listeners.delete(listener); };
    },
    stop: async () => {},
    setConnected(next) {
      connected = next;
      for (const listener of [...listeners]) listener(next);
    },
    listenerCount: () => listeners.size,
  };
}

/** A page that knows of no Saturday Cup. */
export const noCup = (): PageCup => ({
  now: { begun: null, next: null, over: null, until: null },
  mine: undefined,
  winner: null,
  subscribe: () => () => {},
  stop: () => {},
});

/** The same page: nothing to sign up for. */
export const noSignUps = (): CupSignUp => ({
  cup: null,
  count: null,
  isIn: null,
  busy: false,
  unanswered: false,
  subscribe: () => () => {},
  change: async () => null,
  stop: () => {},
});

export interface FakeContext {
  readonly ctx: OnlineContext;
  readonly navigate: Mock<Navigate>;
  readonly presence: FakePresence;
}

/** navigate() is recorded in `log` as 'navigate:<route>' (plus ':replace'). */
export function fakeContext(log: string[] = []): FakeContext {
  const presence = fakePresence();
  const navigate = vi.fn<Navigate>((route, options) => {
    log.push(`navigate:${route.name}${options?.replace ? ':replace' : ''}`);
  });
  const ctx: OnlineContext = {
    client: {} as FirebaseClient,
    uid: presence.uid,
    name: presence.name,
    presence,
    serverNow: () => Date.now() + SERVER_OFFSET_MS,
    navigate,
  };
  return { ctx, navigate, presence };
}
