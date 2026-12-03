// One automatic claim at a time (CONTRACT.md §6.8, §6.9). The owner decides,
// from the session, which claim is due and from when; the claimer submits it
// once it is due on the server clock, with submit(action, {ifSeq}), and never
// twice for the same decision (`key`). After a refusal (the server's clock may
// say "not yet") it retries after DEADLINE_RETRY_MS + DEADLINE_MARGIN_MS, at
// most DEADLINE_MAX_TRIES times, for as long as the owner still wants that key.
// Owner during Phase 0: `match-resilience`.
//
// The owner calls set() with its current decision (or null) after every
// change it hears of, and whenever the claimer wakes it (`wake`): when a
// timer is due, and after each submit has settled.
import type { GameAction } from '../../../game/actions/types';
import { DEADLINE_MARGIN_MS, DEADLINE_MAX_TRIES, DEADLINE_RETRY_MS } from '../session';
import type { SubmitFailure, SubmitOptions, SubmitResult } from '../types';

/** The session members a claimer uses. */
export interface ClaimSession {
  serverNow(): number;
  submit(action: GameAction, opts?: SubmitOptions): Promise<SubmitResult>;
}

/** A claim the owner wants sent. */
export interface ClaimPlan {
  /**
   * What the decision was made on (the head, and for abandon the presence
   * row). A key is submitted once; only a refusal, or a write error, sends it
   * again.
   */
  readonly key: string;
  /** Server time from which it may be sent. */
  readonly at: number;
  readonly action: GameAction;
  /** The head seq it was decided on: submit() writes nothing once the match has moved on. */
  readonly ifSeq: number;
}

/** What one attempt came to (for logs and tests). */
export interface ClaimAttempt {
  readonly key: string;
  readonly action: GameAction['t'];
  readonly ifSeq: number;
  /** 1 for the first attempt at this key. */
  readonly attempt: number;
  readonly result: SubmitResult;
}

/**
 * Failures worth another attempt at the same key: a refusal (the server's
 * clock was behind ours, or a race we lost; the session catches up, and a key
 * whose head moved is dropped by the owner), a write error, and a log that was
 * still arriving. Every other failure ends the key: 'stale' (the match moved
 * on), 'not-playing', 'illegal', 'not-your-turn', 'disposed'.
 */
export const RETRY_CODES: ReadonlySet<SubmitFailure> = new Set<SubmitFailure>(['refused', 'error', 'behind']);

/** The longest a timer sleeps before the owner looks again (a safety net for clock jumps). */
export const MAX_SLEEP_MS = 10_000;

/** Keys remembered, so a decision that flickers away and back keeps its attempts. */
const KEYS_KEPT = 16;

interface KeyState {
  tries: number;
  inFlight: boolean;
  done: boolean;
  retryAt: number;
}

export interface ClaimerOptions {
  readonly log: Pick<Console, 'warn' | 'info'>;
  /** Called after every attempt has settled. */
  readonly onAttempt?: (attempt: ClaimAttempt) => void;
}

export class Claimer {
  private plan: ClaimPlan | null = null;
  private readonly keys = new Map<string, KeyState>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly session: ClaimSession,
    private readonly wake: () => void,
    private readonly options: ClaimerOptions,
  ) {}

  /** The claim wanted now, or null. Submits it when due; otherwise sleeps until it is. */
  set(plan: ClaimPlan | null): void {
    this.clearTimer();
    this.plan = plan;
    if (this.stopped || !plan) return;
    const k = this.stateOf(plan.key);
    if (k.done || k.inFlight) return;
    const due = Math.max(plan.at, k.retryAt);
    const wait = due - this.session.serverNow();
    if (wait <= 0) this.fire(plan, k);
    else this.sleep(wait);
  }

  /**
   * Server time of the next attempt at the current claim: its due time (or the
   * retry time), the current time while one is in flight, null when there is
   * no claim or its key is finished.
   */
  nextAt(): number | null {
    const plan = this.plan;
    if (!plan || this.stopped) return null;
    const k = this.keys.get(plan.key);
    if (!k) return plan.at;
    if (k.done) return null;
    if (k.inFlight) return this.session.serverNow();
    return Math.max(plan.at, k.retryAt);
  }

  /** Stops for good: no more attempts, and results still in flight are ignored. */
  stop(): void {
    this.stopped = true;
    this.plan = null;
    this.clearTimer();
  }

  private stateOf(key: string): KeyState {
    let k = this.keys.get(key);
    if (!k) {
      k = { tries: 0, inFlight: false, done: false, retryAt: 0 };
      this.keys.set(key, k);
      while (this.keys.size > KEYS_KEPT) {
        const oldest = this.keys.keys().next().value;
        if (oldest === undefined) break;
        this.keys.delete(oldest);
      }
    }
    return k;
  }

  private fire(plan: ClaimPlan, k: KeyState): void {
    k.inFlight = true;
    k.tries += 1;
    const attempt = k.tries;
    let pending: Promise<SubmitResult>;
    try {
      pending = this.session.submit(plan.action, { ifSeq: plan.ifSeq });
    } catch (e) {
      pending = Promise.reject(e);
    }
    pending
      .catch((e: unknown): SubmitResult => ({ ok: false, code: 'error', reason: e instanceof Error ? e.message : String(e) }))
      .then((result) => this.settle(plan, k, attempt, result));
  }

  private settle(plan: ClaimPlan, k: KeyState, attempt: number, result: SubmitResult): void {
    k.inFlight = false;
    if (this.stopped) return;
    if (result.ok) {
      k.done = true;
    } else if (RETRY_CODES.has(result.code)) {
      if (k.tries >= DEADLINE_MAX_TRIES) {
        k.done = true;
        this.options.log.warn(`[scape] ${plan.action.t}: giving up after ${k.tries} attempts:`, result.reason);
      } else {
        k.retryAt = this.session.serverNow() + DEADLINE_RETRY_MS + DEADLINE_MARGIN_MS;
      }
    } else {
      k.done = true;
      if (result.code !== 'stale' && result.code !== 'disposed') {
        this.options.log.info(`[scape] ${plan.action.t} not sent (${result.code}):`, result.reason);
      }
    }
    try {
      this.options.onAttempt?.({ key: plan.key, action: plan.action.t, ifSeq: plan.ifSeq, attempt, result });
    } catch (e) {
      this.options.log.warn('[scape] claim listener threw:', e instanceof Error ? e.message : String(e));
    }
    this.wake();
  }

  private sleep(ms: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.stopped) this.wake();
    }, Math.min(ms, MAX_SLEEP_MS));
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
