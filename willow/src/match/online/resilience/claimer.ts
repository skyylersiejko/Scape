// One automatic claim at a time (CONTRACT.md §6.8, §6.9). The owner decides,
// from the session, which claim is due and from when; the claimer submits it
// once it is due on the server clock, with submit(action, {ifSeq}), and never
// twice for the same decision (`key`). After a refusal (the server's clock may
// say "not yet") it tries again, soon at first and slowly later (retryAfter),
// for as long as the owner still wants that key.
//
// The owner calls set() with its current decision (or null) after every
// change it hears of, and whenever the claimer wakes it (`wake`): when a
// timer is due, and after each submit has settled.
import type { GameAction } from '../../../game/actions/types';
import { DEADLINE_MARGIN_MS, DEADLINE_QUICK_TRIES, retryAfter } from '../times';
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

/**
 * Failures worth another attempt at the same move: a refusal (the server's
 * clock was behind ours, or a race we lost; the session catches up, and a key
 * whose head moved is dropped by the owner) and a write error.
 */
export const RETRY_CODES: ReadonlySet<SubmitFailure> = new Set<SubmitFailure>(['refused', 'error']);
/**
 * A claim is also tried again after an answer that holds only for now:
 * 'not-playing', given while a result of this page's own is on its way, which
 * the server may refuse, and 'illegal', given when this page's clock was put
 * back since the claim was decided. When the match is really over, or its time
 * is not, the owner wants no claim, or a later one. Every other failure ends
 * the key: 'stale' (the match moved on), 'not-your-turn', 'disposed'.
 */
const CLAIM_RETRY_CODES: ReadonlySet<SubmitFailure> = new Set<SubmitFailure>([...RETRY_CODES, 'not-playing', 'illegal']);

/** The longest a timer sleeps before the owner looks again (a safety net for clock jumps). */
export const MAX_SLEEP_MS = 10_000;

/** Keys remembered, so a decision that flickers away and back keeps its attempts. */
const KEYS_KEPT = 16;

interface KeyState {
  tries: number;
  inFlight: boolean;
  done: boolean;
  /** Not before this time of performance.now(): a clock that is set in between doesn't move it. */
  retryAt: number;
}

export class Claimer {
  private readonly keys = new Map<string, KeyState>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly session: ClaimSession,
    private readonly wake: () => void,
    private readonly log: Pick<Console, 'warn' | 'info'>,
  ) {}

  /** The claim wanted now, or null. Submits it when due; otherwise sleeps until it is. */
  set(plan: ClaimPlan | null): void {
    this.clearTimer();
    if (this.stopped || !plan) return;
    const k = this.stateOf(plan.key);
    if (k.done || k.inFlight) return;
    const wait = Math.max(plan.at - this.session.serverNow(), k.retryAt - performance.now());
    if (wait <= 0) this.fire(plan, k);
    else this.sleep(wait);
  }

  /** Stops for good: no more attempts, and results still in flight are ignored. */
  stop(): void {
    this.stopped = true;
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
    let pending: Promise<SubmitResult>;
    try {
      pending = this.session.submit(plan.action, { ifSeq: plan.ifSeq });
    } catch (e) {
      pending = Promise.reject(e);
    }
    pending
      .catch((e: unknown): SubmitResult => ({ ok: false, code: 'error', reason: e instanceof Error ? e.message : String(e) }))
      .then((result) => this.settle(plan, k, result));
  }

  private settle(plan: ClaimPlan, k: KeyState, result: SubmitResult): void {
    k.inFlight = false;
    if (this.stopped) return;
    if (result.ok) {
      k.done = true;
    } else if (CLAIM_RETRY_CODES.has(result.code)) {
      k.retryAt = performance.now() + retryAfter(k.tries) + DEADLINE_MARGIN_MS;
      if (k.tries === DEADLINE_QUICK_TRIES) this.log.warn(`[scape] ${plan.action.t}: refused ${k.tries} times, trying more slowly now:`, result.reason);
    } else {
      k.done = true;
      if (result.code !== 'stale' && result.code !== 'disposed') {
        this.log.info(`[scape] ${plan.action.t} not sent (${result.code}):`, result.reason);
      }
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
