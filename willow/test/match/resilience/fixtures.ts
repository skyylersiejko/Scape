// Shared fixtures for the match-resilience unit tests (not a test file): real
// game states from the online start state, and a fake OnlineMatchSession with
// only the members the watchers use.
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import {
  TEST_LIMITS, headAfter, type Limits, type MatchHead, type MatchPresenceValue, type MatchResult,
} from '../../../src/net/contract';
import { buildStartState } from '../../../src/match/online/replay';
import { stateDigest, toActOf, whyOf } from '../../../src/match/online/moves';
import type { SessionPhase, SubmitOptions, SubmitResult } from '../../../src/match/online/types';
import { planAbandon } from '../../../src/match/online/abandon';
import { planTurnDeadline, type TurnDeadlinePlan } from '../../../src/match/online/deadlines';
import type { ResilienceSession } from '../../../src/match/online/resilience';
import type { VisibilitySource } from '../../../src/match/online/resilience/triggers';

export const MID = '-MmatchResFixture001';
export const A = 'alice1';
export const B = 'bob2';
/** The fake clock's start (server time): fake timers start here. */
export const T0 = 1_764_770_000_000;
const META = { a: A, b: B, at: T0 - 60_000 } as const;
const SEED = '00112233445566778899aabbccddeeff';

/** S0 of a fixed match (TEST_LIMITS timers): the first player's first play phase, which began with the later pick at `at`. */
export function startState(at = T0 - 1_000): { s0: GameState; first: Uid; second: Uid } {
  const s = buildStartState({
    mid: MID,
    meta: META,
    seed: SEED,
    picks: { [A]: { d: 'misty_isle', at: at - 1_000 }, [B]: { d: 'nest_of_swarm', at } },
    limits: TEST_LIMITS,
  });
  if (!s.ok) throw new Error(s.reason);
  return { s0: s.state, first: s.toAct, second: s.toAct === A ? B : A };
}

/** Applies `action` for `actor` online at `now`; throws when it is refused. */
export function play(state: GameState, actor: Uid, action: GameAction, now: number): GameState {
  const r = applyAction(state, actor, action, { now, online: true });
  if (!r.ok) throw new Error(`fixture: ${action.t} refused: ${r.reason}`);
  return r.state;
}

/** The head a writer would put on `state` at seq `seq`, server time `at`, as if nobody had been asked before it. */
export function headOf(state: GameState, seq: number, at: number, by: Uid = A): MatchHead {
  return { seq, by, at, toAct: toActOf(state), h: stateDigest(state), na: 0, nb: 0, ws: at, pw: at, ta: 0, tb: 0 };
}

/** What the turn deadline's watcher works out for `session`, with the abandon watcher beside it. */
export function turnPlan(session: Omit<ResilienceSession, 'submit' | 'onChange'>): TurnDeadlinePlan | null {
  const { limits, phase, isConnected: connected } = session;
  const now = { limits, phase, head: session.head(), result: session.result() };
  const abandon = planAbandon({ ...now, connected, presence: session.opponentPresence() });
  return planTurnDeadline({ ...now, viewer: session.viewerUid, state: session.state(), abandonPending: abandon.view.willClaim });
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export interface SubmitCall {
  readonly action: GameAction;
  readonly opts: SubmitOptions | undefined;
  /** serverNow() when submit() was called. */
  readonly at: number;
  readonly reply: Deferred<SubmitResult>;
}

export const OK = (seq: number, state: GameState): SubmitResult => ({ ok: true, seq, state, events: [] });
export const FAIL = (code: Exclude<SubmitResult, { ok: true }>['code'], reason: string = code): SubmitResult => ({ ok: false, code, reason });

/**
 * The OnlineMatchSession members the watchers read, settable by the test.
 * serverNow() is Date.now() (faked by vi.useFakeTimers) plus `offset`.
 * submit() records the call and stays pending until the test replies.
 */
export class FakeSession implements ResilienceSession {
  readonly viewerUid: Uid;
  limits: Limits = TEST_LIMITS;
  phase: SessionPhase = 'playing';
  isConnected = true;
  offset = 0;
  readonly calls: SubmitCall[] = [];
  private _state: GameState | null = null;
  private _seq = -1;
  private _head: MatchHead | null = null;
  private _result: MatchResult | null = null;
  private _presence: MatchPresenceValue | null = null;
  private readonly changes = new Set<() => void>();

  constructor(viewer: Uid) {
    this.viewerUid = viewer;
  }

  state(): GameState | null {
    return this._state;
  }
  seq(): number {
    return this._seq;
  }
  head(): MatchHead | null {
    return this._head;
  }
  result(): MatchResult | null {
    return this._result;
  }
  opponentPresence(): MatchPresenceValue | null {
    return this._presence;
  }
  serverNow(): number {
    return Date.now() + this.offset;
  }
  onChange(listener: () => void): () => void {
    this.changes.add(listener);
    return () => void this.changes.delete(listener);
  }
  submit(action: GameAction, opts?: SubmitOptions): Promise<SubmitResult> {
    const reply = deferred<SubmitResult>();
    this.calls.push({ action, opts, at: this.serverNow(), reply });
    return reply.promise;
  }

  /** Listener counts (dispose checks). */
  listeners(): number {
    return this.changes.size;
  }

  // ── Test controls ──

  /** The applied state at `seq` with its head. */
  tip(state: GameState, seq: number, head: MatchHead): void {
    this._state = state;
    this._seq = seq;
    this._head = head;
    this.emit();
  }
  setResult(result: MatchResult | null): void {
    this._result = result;
    this.emit();
  }
  setPhase(phase: SessionPhase): void {
    this.phase = phase;
    this.emit();
  }
  setConnected(on: boolean): void {
    this.isConnected = on;
    this.emit();
  }
  setPresence(p: MatchPresenceValue | null): void {
    this._presence = p;
    this.emit();
  }
  emit(): void {
    for (const l of [...this.changes]) l();
  }
  /** The calls for one action type. */
  callsOf(t: GameAction['t']): SubmitCall[] {
    return this.calls.filter((c) => c.action.t === t);
  }
}

/** One move an AutoSession applied. */
export interface Landed {
  readonly t: GameAction['t'];
  readonly seq: number;
  /** Server time the move was stamped with. */
  readonly at: number;
  /** The viewer's consecutive-timeout count after it. */
  readonly timeouts: number;
  readonly winner: Uid | null;
}

/**
 * A FakeSession that plays every submit through the real reducer `latency` ms
 * later, stamped with serverNow() then, as the database would: one move at a
 * time in submit order; a submit whose ifSeq is no longer the applied seq
 * writes nothing ('stale'), nor does any submit once a result exists
 * ('not-playing'). A move that ends the game sets the claim the session would
 * attach ({w, why, by: the viewer}).
 */
export class AutoSession extends FakeSession {
  readonly landed: Landed[] = [];

  constructor(viewer: Uid, private readonly latency = 120) {
    super(viewer);
  }

  submit(action: GameAction, opts?: SubmitOptions): Promise<SubmitResult> {
    const promise = super.submit(action, opts);
    const call = this.calls[this.calls.length - 1];
    setTimeout(() => call.reply.resolve(this.apply(action, opts)), this.latency);
    return promise;
  }

  private apply(action: GameAction, opts: SubmitOptions | undefined): SubmitResult {
    const now = this.serverNow();
    const state = this.state();
    if (this.result() || !state) return FAIL('not-playing');
    if (opts?.ifSeq !== undefined && opts.ifSeq !== this.seq()) return FAIL('stale');
    const r = applyAction(state, this.viewerUid, action, { now, online: true });
    if (!r.ok) return FAIL('illegal', r.reason);
    const seq = this.seq() + 1;
    const winner = r.state.winner ?? null;
    this.landed.push({ t: action.t, seq, at: now, timeouts: r.state.timeouts?.[this.viewerUid] ?? 0, winner });
    // The head as the rules want it: it counts on from the one before.
    const move = { seq, by: this.viewerUid, toAct: toActOf(r.state), h: stateDigest(r.state) };
    this.tip(r.state, seq, headAfter({ meta: { a: state.player1, b: state.player2 }, head: this.head()! }, move, now));
    const why = whyOf(r.state);
    if (winner && why) this.setResult({ claim: { w: winner, why, by: this.viewerUid, at: now, seq } });
    return OK(seq, r.state);
  }
}

/** A visibilitychange source the test fires by hand. */
export class FakeVisibility implements VisibilitySource {
  private readonly listeners = new Set<() => void>();
  addEventListener(_type: 'visibilitychange', listener: () => void): void {
    this.listeners.add(listener);
  }
  removeEventListener(_type: 'visibilitychange', listener: () => void): void {
    this.listeners.delete(listener);
  }
  fire(): void {
    for (const l of [...this.listeners]) l();
  }
  count(): number {
    return this.listeners.size;
  }
}

/** A clock-change source the test fires by hand. */
export function fakeClockChanges(): { readonly source: (l: () => void) => () => void; fire(): void; count(): number } {
  const listeners = new Set<() => void>();
  return {
    source: (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    fire: () => {
      for (const l of [...listeners]) l();
    },
    count: () => listeners.size,
  };
}

/** A logger that keeps what it is given. */
export function quietLog(): Pick<Console, 'warn' | 'info'> & { readonly lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    warn: (...args: unknown[]) => void lines.push(`warn ${args.map(String).join(' ')}`),
    info: (...args: unknown[]) => void lines.push(`info ${args.map(String).join(' ')}`),
  };
}
