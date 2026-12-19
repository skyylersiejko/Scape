// Auto-pass (Phase 1, online matches only): when the game waits on the viewer in a window
// that a pass answers, and passing gives nothing up (responseReasons() in game/legal.ts is
// the whole test), this client passes for them, a moment after the window came on screen.
//
// What it sends is the player's own passPriority through session.submit(), the same move as
// a press on Pass Priority. Nothing in the log, the rules or a replay tells the two apart.
// The pass is decided on one seq and sent with ifSeq: when the player's own move got there
// first, or the match moved on in any other way, nothing is written. There is one try per
// seq, so a pass that was refused is the player's to make.
//
// It never plays for someone who has left. Any move of a player's resets their count of
// missed deadlines (state.timeouts), and the match ends when that count reaches afkLimit:
// passing for an absent player would set it back, and the opponent would wait longer for the
// end. So it stops at the first missed deadline, until the player acts by hand. The switch
// says so meanwhile (onHold).
import type { GameState, PendingKind } from '../../types';
import type { GameAction, Uid } from '../../game/actions/types';
import { responseReasons, type ResponseReason } from '../../game/legal';
import { getPending } from '../../game/pending';
import type { Limits, MatchHead, MatchResult } from '../../net/contract';
import { serial } from './resilience/watch';
import { hasResult } from './result';
import type { SessionPhase, SubmitOptions, SubmitResult } from './types';

/** From the moment this client shows a window until it passes: time to see what the opponent did. */
export const AUTO_PASS_DELAY_MS = 800;

/** The waits a pass answers. Every other wait wants a decision, or ends by itself. */
const WINDOWS: ReadonlySet<PendingKind> = new Set<PendingKind>(['stack', 'predamage', 'respond', 'blocks']);

// ── The plan ──────────────────────────────────────────────────────────────────

export interface AutoPassInput {
  /** The player's setting. */
  readonly enabled: boolean;
  readonly viewer: Uid;
  readonly limits: Pick<Limits, 'maxSeq'>;
  readonly phase: SessionPhase;
  readonly connected: boolean;
  readonly state: GameState | null;
  /** The seq of `state` (the session's seq()). */
  readonly seq: number;
  readonly head: MatchHead | null;
  readonly result: MatchResult | null;
  /** When this client first showed the state at `seq`, on its own clock. */
  readonly seenAt: number;
  /** The seq the last pass was sent at, if any. */
  readonly triedSeq: number | null;
  /** serverNow(), for the reducer's trial moves. */
  readonly now: number;
}

/** Why nothing is passed: the first gate that is shut, in this order. */
export type AutoPassHold =
  /** The player switched it off. */
  | 'off'
  /** The match is being set up, has a result, or can take no further move. */
  | 'not playing'
  | 'offline'
  /** The head names another seq than the state shown: a move is on its way. */
  | 'behind'
  /** The game waits on the opponent, or on a decision of the viewer's: a main phase, a final blow, a discard, ... */
  | 'not my window'
  /** The viewer missed a deadline and has not acted since. */
  | 'away'
  /** A pass was already sent at this seq. */
  | 'tried';

export type AutoPassPlan =
  /** Pass at `at` (this client's clock), as a move decided on `seq`. */
  | { readonly kind: 'pass'; readonly at: number; readonly seq: number }
  | { readonly kind: 'none'; readonly why: AutoPassHold }
  /** The viewer can do something here, or passing could cost them something. */
  | { readonly kind: 'none'; readonly why: 'response'; readonly reasons: readonly ResponseReason[] };

const none = (why: AutoPassHold): AutoPassPlan => ({ kind: 'none', why });

/**
 * The viewer has missed a deadline and has not acted since (state.timeouts): auto-pass passes
 * none of their windows ('away') until they act by hand.
 */
export function missedDeadline(state: GameState | null, viewer: Uid): boolean {
  return (state?.timeouts?.[viewer] ?? 0) !== 0;
}

/** Whether this client should pass for the viewer, and when. Pure. */
export function planAutoPass(input: AutoPassInput): AutoPassPlan {
  const { state, head, seq, viewer } = input;
  if (!input.enabled) return none('off');
  if (input.phase !== 'playing' || !state || !head || hasResult(input.result)) return none('not playing');
  if (!input.connected) return none('offline');
  if (head.seq !== seq) return none('behind');
  if (!(seq < input.limits.maxSeq)) return none('not playing');

  const wait = getPending(state);
  if (!wait || !WINDOWS.has(wait.kind) || wait.actors[0] !== viewer || head.toAct !== viewer) return none('not my window');
  // While it is open, a pass decides who wins: never made for the player, whatever is on the stack.
  if (state.finalBlow) return none('not my window');

  if (missedDeadline(state, viewer)) return none('away');
  if (input.triedSeq === seq) return none('tried');

  const reasons = responseReasons(state, viewer, { now: input.now, online: true });
  if (reasons.length > 0) return { kind: 'none', why: 'response', reasons };
  return { kind: 'pass', at: input.seenAt + AUTO_PASS_DELAY_MS, seq };
}

// ── The watcher ───────────────────────────────────────────────────────────────

/** The OnlineMatchSession members auto-pass uses. */
export interface AutoPassSession {
  readonly viewerUid: Uid;
  readonly limits: Pick<Limits, 'maxSeq'>;
  readonly phase: SessionPhase;
  readonly isConnected: boolean;
  state(): GameState | null;
  seq(): number;
  head(): MatchHead | null;
  result(): MatchResult | null;
  serverNow(): number;
  onChange(listener: () => void): () => void;
  submit(action: GameAction, options?: SubmitOptions): Promise<SubmitResult>;
}

export interface AutoPassOptions {
  /** The player's setting, read whenever it plans. */
  readonly enabled: () => boolean;
  /** A pass goes out now, decided on `seq`. */
  readonly onSend?: (seq: number) => void;
  /** What became of it, after every onSend: `ok` once it was applied, `stale` when the match had moved on by itself. */
  readonly onResult?: (seq: number, result: SubmitResult) => void;
  /**
   * Auto-pass is held, or no longer is: the setting is on and the match is being played, but the
   * viewer has missed a deadline and not acted since, so every window of theirs gets 'away' until
   * they act by hand. Called on each change, the first time only when it is held.
   */
  readonly onHold?: (held: boolean) => void;
  readonly logger?: Pick<Console, 'warn'>;
}

export interface AutoPass {
  /** The plan made last. */
  plan(): AutoPassPlan;
  /** Plans again now, as it does on every change of the session: call it when the setting changes. */
  refresh(): void;
  /** Stops for good: nothing more is sent or reported (a pass on its way stays with the session). Idempotent. */
  dispose(): void;
}

/**
 * Passes for the viewer whenever planAutoPass() says so. Attach at any point of the
 * session's life: it acts only while the match is being played. Each state gets its full
 * AUTO_PASS_DELAY_MS on screen, counted from when this client showed it as the latest one,
 * so again after a break in the connection.
 */
export function attachAutoPass(session: AutoPassSession, options: AutoPassOptions): AutoPass {
  const log = options.logger ?? console;
  let plan = none('off');
  let seen: { readonly seq: number; readonly at: number } | null = null;
  let triedSeq: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let held = false;

  const look = serial(() => {
    clearTimeout(timer);
    if (disposed) return;
    const enabled = options.enabled();
    const holding = enabled && session.phase === 'playing' && !hasResult(session.result())
      && missedDeadline(session.state(), session.viewerUid);
    if (holding !== held) {
      held = holding;
      options.onHold?.(held);
    }
    const seq = session.seq();
    const head = session.head();
    if (!session.isConnected || head?.seq !== seq) seen = null;
    else if (seen?.seq !== seq) seen = { seq, at: Date.now() };
    plan = planAutoPass({
      enabled,
      viewer: session.viewerUid,
      limits: session.limits,
      phase: session.phase,
      connected: session.isConnected,
      state: session.state(),
      seq,
      head,
      result: session.result(),
      seenAt: seen?.at ?? Date.now(),
      triedSeq,
      now: session.serverNow(),
    });
    if (plan.kind === 'none') return;
    const wait = plan.at - Date.now();
    if (wait > 0) timer = setTimeout(look, wait);
    else send(plan.seq);
  }, log);

  const send = (seq: number): void => {
    triedSeq = seq;
    options.onSend?.(seq);
    session.submit({ t: 'passPriority' }, { ifSeq: seq })
      .catch((error: unknown): SubmitResult => {
        const reason = error instanceof Error ? error.message : String(error);
        log.warn('[scape] auto-pass:', reason);
        return { ok: false, code: 'error', reason };
      })
      .then((result) => {
        if (!disposed) options.onResult?.(seq, result);
      });
  };

  const off = session.onChange(look);
  look();
  return {
    plan: () => plan,
    refresh: look,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      off();
    },
  };
}
