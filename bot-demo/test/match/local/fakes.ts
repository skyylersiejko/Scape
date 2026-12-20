// Shared helpers for the seam tests (not a test file itself): seeded games, a
// state without the reducer's bookkeeping, a fake online controller and a
// loopback pair of online controllers that share one action log.
import type { GameState, User } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import type { GameEvent } from '../../../src/game/events';
import { createInitialGameState } from '../../../src/game/engine';
import { applyAction } from '../../../src/game/reducer';
import type {
  ActResult, MatchController, MatchListener, MatchUpdate,
} from '../../../src/match/MatchController';

export const HUMAN = 'guest_1';
export const BOT = 'bot_opponent';
export const SEED = '00112233445566778899aabbccddeeff';
export const T = 1_700_000_000_000;
export const HOSTILE = '<img src=x onerror=alert(1)>';

export function user(uid: string = HUMAN): User {
  return { uid, username: uid, rank: 100, wins: 0, losses: 0, online: true, lastSeen: 0, friends: [], avatarColor: '#fff' };
}

/** A seeded local game, the human as player1 and Willow as player2. */
export function genesis(seed = SEED, now = T, p1 = HUMAN, p2 = BOT): GameState {
  return createInitialGameState('local_bot_game', p1, p2, 100, 100, { seed, now });
}

/**
 * The reducer's bookkeeping (seq, started, timeout counts, end reason, deadline,
 * the owed discard), which master's engine calls never wrote. Everything else is
 * game state and must match.
 */
export const BOOKKEEPING = ['seq', 'started', 'timeouts', 'endReason', 'deadline', 'pendingDiscard'] as const;

export function stripBookkeeping(state: GameState): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...state };
  for (const key of BOOKKEEPING) delete copy[key];
  // Absent and undefined are the same state (an engine spread may leave either).
  for (const key of Object.keys(copy)) if (copy[key] === undefined) delete copy[key];
  return JSON.parse(JSON.stringify(copy)) as Record<string, unknown>;
}

/** Mount a screen element so querySelector and events work as in the page. */
export function mount(el: HTMLElement): HTMLElement {
  document.body.innerHTML = '';
  document.body.appendChild(el);
  return el;
}

/**
 * The window's size, and with it the board: the wide one from 901 x 501 on (GameScreen's WIDE), as in
 * the 1024 x 768 a test file starts with, else a phone's. Set before the screen is made.
 */
export function windowSize([width, height]: readonly [number, number]): void {
  (window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height });
}
export const DESKTOP = [1024, 768] as const;
export const PHONE = [390, 844] as const;

/** Pass Priority while cards lie on the stack: the stack popup's own button, or on the wide board the one between the two sides. */
export const PASS_BUTTON = '#btn-pass-in-stack, #btn-pass-priority';

/** Test setup: edit one player's state directly. */
export function withPlayer(s: GameState, uid: string, edit: (ps: GameState['p1State']) => GameState['p1State']): GameState {
  return s.player1 === uid ? { ...s, p1State: edit(s.p1State) } : { ...s, p2State: edit(s.p2State) };
}

type Mode = 'apply' | { refuse: string } | 'throw';

/**
 * An online controller the test drives: the viewer's act() is recorded and (by
 * default) applied through the reducer with online rules, like a move that came
 * back from the database; `arrive` brings in the opponent's moves; `snapshot`
 * a rebuilt state. Its clock is the (fake) system clock plus `offset`, as the
 * server clock is Date.now() plus the server offset.
 */
export class FakeOnlineController implements MatchController {
  readonly kind = 'online' as const;
  readonly viewerUid: Uid;
  /** Set: this controller claims timeouts itself (as match-resilience's watcher does). */
  readonly claimsTimeouts?: boolean;
  readonly acts: GameAction[] = [];
  offset = 0;
  mode: Mode = 'apply';
  private current: GameState;
  private readonly listeners = new Set<MatchListener>();

  constructor(state: GameState, viewerUid: Uid, opts: { claimsTimeouts?: boolean } = {}) {
    this.current = state;
    this.viewerUid = viewerUid;
    if (opts.claimsTimeouts !== undefined) this.claimsTimeouts = opts.claimsTimeouts;
  }

  get state(): GameState { return this.current; }
  now(): number { return Date.now() + this.offset; }

  async act(action: GameAction): Promise<ActResult> {
    this.acts.push(action);
    await Promise.resolve();
    if (this.mode === 'throw') throw new Error('network down');
    if (this.mode !== 'apply') return { ok: false, reason: this.mode.refuse };
    return this.apply(this.viewerUid, action);
  }

  /** The opponent's move arrives. */
  arrive(by: Uid, action: GameAction): ActResult {
    return this.apply(by, action);
  }

  /** A rebuilt state arrives (a catch-up), or the match ends as no contest. */
  snapshot(state: GameState, noContest?: { why: string }): void {
    this.current = state;
    this.notify({ state, events: [], move: null, ...(noContest ? { noContest } : {}) });
  }

  subscribe(listener: MatchListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  dispose(): void { this.listeners.clear(); }

  private apply(by: Uid, action: GameAction): ActResult {
    const r = applyAction(this.current, by, action, { now: this.now(), online: true });
    if (!r.ok) return r;
    this.current = r.state;
    this.notify({ state: r.state, events: r.events, move: { by, action } });
    return r;
  }

  private notify(update: MatchUpdate): void {
    for (const l of [...this.listeners]) l(update);
  }
}

/** One accepted move in the shared log. */
export interface LoggedMove { by: Uid; action: GameAction; at: number }

/**
 * Two online controllers over one action log, as two devices would be: a move
 * is checked against the log's state, appended, and then each controller
 * applies the new log entry itself (lockstep) and notifies its screen, one
 * microtask later, as a move coming back from the database would.
 */
export class LoopbackPair {
  readonly log: LoggedMove[] = [];
  private head: GameState;
  readonly controllers: Record<Uid, LoopbackController>;

  constructor(state: GameState) {
    this.head = state;
    this.controllers = {
      [state.player1]: new LoopbackController(this, state, state.player1),
      [state.player2]: new LoopbackController(this, state, state.player2),
    };
  }

  get state(): GameState { return this.head; }

  /** The match clock: the (fake) system clock. */
  now(): number { return Date.now(); }

  async submit(by: Uid, action: GameAction): Promise<ActResult> {
    const at = this.now();
    const r = applyAction(this.head, by, action, { now: at, online: true });
    if (!r.ok) return r;
    this.head = r.state;
    const move: LoggedMove = { by, action, at };
    this.log.push(move);
    await Promise.resolve();
    for (const c of Object.values(this.controllers)) c.take(move);
    return r;
  }
}

export class LoopbackController implements MatchController {
  readonly kind = 'online' as const;
  private current: GameState;
  private readonly listeners = new Set<MatchListener>();
  /** Every update this controller notified, for the test to inspect. */
  readonly seen: Array<{ events: readonly GameEvent[] }> = [];

  constructor(private readonly pair: LoopbackPair, state: GameState, readonly viewerUid: Uid) {
    this.current = state;
  }

  get state(): GameState { return this.current; }
  now(): number { return this.pair.now(); }
  act(action: GameAction): Promise<ActResult> { return this.pair.submit(this.viewerUid, action); }

  /** Apply one logged move to this device's own copy of the game. */
  take(move: LoggedMove): void {
    const r = applyAction(this.current, move.by, move.action, { now: move.at, online: true });
    if (!r.ok) throw new Error(`loopback: a logged move did not apply on ${this.viewerUid}: ${r.reason}`);
    this.current = r.state;
    this.seen.push({ events: r.events });
    for (const l of [...this.listeners]) l({ state: r.state, events: r.events, move: { by: move.by, action: move.action } });
  }

  subscribe(listener: MatchListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  dispose(): void { this.listeners.clear(); }
}
