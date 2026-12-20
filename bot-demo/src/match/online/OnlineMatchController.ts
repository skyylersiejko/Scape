// OnlineMatchController: seam's MatchController (design D3 §3.1) over an
// OnlineMatchSession, so the game screen (GameScreen) can play online. Owner during Phase 0:
// `match-core`.
//
// It implements seam's src/match/MatchController.ts; the Online* names below
// are aliases of seam's types, kept for this module's users.
//
// Construction: only once the session has a state to show. whenReady(session,
// options) resolves the controller then (after the opponent's guest name was
// read, waiting at most nameWaitMs, 2 s by default, so a reload shows the
// name), or null if the session ended before the match started; the
// constructor throws before that. A match that had started is shown even when
// it already has a result (a resume after the opponent's ending move or
// abandon claim): the board with the outcome. Usage:
//   const controller = await OnlineMatchController.whenReady(session, { attach });
//   if (controller) new GameScreen(user, onNav, { controller, opponentName });
//
// What the screen can rely on (seam's rules 1-4):
//  - `state` is the latest notified state: the genesis (plus the viewer's own
//    Ancient pick) while the picks are open, then the replay of the log;
//  - every change arrives through subscribe(), once per log seq, the viewer's
//    own moves included; snapshots (genesis, own pick, S0, a resumed log) have
//    `move: null`; a void or a dispute arrives once as `noContest`, also when
//    no new seq comes with it, and also when it was decided before the first
//    subscribe (then just after it);
//  - act() applies overlapping calls in order, one in flight. A move that
//    advances the step (STEP_ACTIONS: passPriority, advancePhase, endTurn,
//    finishBlocks, chooseDamageMode, claimTimeout) is guarded by the seq of
//    `state` (submit's ifSeq), so it acts only on the state the player saw: a
//    double press, or one queued behind the player's own move in flight,
//    resolves `{ok: false, reason: 'the match moved on'}` instead of acting on
//    the next step. The other moves (card-addressed or idempotent:
//    declareAttackers with its `on`, declareBlockers, ritualAdd, ritualRemove,
//    playCard, concede, ...) queue unguarded and are checked again when they
//    reach the front. A move is sent once, except concede: it is right in every
//    state, so when a move of the opponent's page took its place in the log, the
//    log is read again and the concede sent again (at most CONCEDE_TRIES times,
//    and not once the match is over). act() resolves after the move came back
//    from the log and was applied (subscribers first), or `{ok: false}` when
//    nothing changed, and never rejects. `selectAncient` while the picks are open
//    is the handshake pick (session.pick()), not a log move;
//  - now() is the server clock: countdowns are `state.deadline.at - now()`;
//  - claimsTimeouts is true when `attach` was given (match-resilience's
//    timeout and abandon claims): it runs once the session is playing and is
//    disposed with the controller. Without it the screen's own fallback claims
//    run, race-safe through the ifSeq guard.
import type { GameState } from '../../types';
import type { GameAction, Uid } from '../../game/actions/types';
import type { ActResult, MatchController, MatchListener, MatchUpdate } from '../MatchController';
import { RETRY_CODES } from './resilience/claimer';
import { OPPONENT_NAME_WAIT_MS, type OnlineMatchSession } from './session';
import type { SessionUpdate, SubmitResult } from './types';

/** seam's ActResult. */
export type OnlineActResult = ActResult;
/** seam's MatchUpdate. */
export type OnlineMatchUpdate = MatchUpdate;
/** seam's MatchListener. */
export type OnlineMatchListener = MatchListener;

/** What `attach` returns: stopped when the controller is disposed. */
export interface OnlineMatchAttachment {
  dispose(): void;
}

export interface OnlineMatchControllerOptions {
  /**
   * Online timeout and abandon claims, e.g. `(s) => attachResilience(s, opts)`
   * (match-resilience). Called once, when the session is playing (never if it
   * ends first); disposed with the controller. When given, `claimsTimeouts` is
   * true and the screen leaves timeout claims to it.
   */
  readonly attach?: (session: OnlineMatchSession) => OnlineMatchAttachment;
  /**
   * The longest whenReady() waits for the opponent's guest name (default
   * OPPONENT_NAME_WAIT_MS, 2 s). The name is cosmetic: past this, the screen
   * shows none.
   */
  readonly nameWaitMs?: number;
}

/** True once the session has a state to show; false if it ended before the match started. */
function untilState(session: OnlineMatchSession): Promise<boolean> {
  return new Promise((resolve) => {
    let off: () => void = () => {};
    const check = (): boolean => {
      if (session.state()) {
        off();
        resolve(true);
        return true;
      }
      // A match that started and has a result is still being rebuilt: wait.
      if (session.phase === 'ended' && !session.rebuilding) {
        off();
        resolve(false);
        return true;
      }
      return false;
    };
    if (!check()) off = session.onChange(() => void check());
  });
}

/** act()'s reason when the ifSeq guard drops an input made for an older state. */
export const MATCH_MOVED_ON = 'the match moved on';

/**
 * The moves act() guards with the seq of the state they were made for: they
 * advance the step, so a second press must not act on the next one. Every
 * other move names its cards (or is idempotent) and queues in order.
 */
export const STEP_ACTIONS: ReadonlySet<GameAction['t']> = new Set<GameAction['t']>([
  'passPriority', 'advancePhase', 'endTurn', 'finishBlocks', 'chooseDamageMode', 'claimTimeout',
]);

/**
 * How often act() sends one concede before it says that it didn't go through. The log is
 * read between two tries, so the next one fails only if the opponent's page has made yet
 * another move in that moment.
 */
export const CONCEDE_TRIES = 5;

export class OnlineMatchController implements MatchController {
  readonly kind = 'online' as const;
  readonly viewerUid: Uid;
  readonly session: OnlineMatchSession;
  /** True when options.attach claims the timeouts; the screen's own claims then stay off. */
  readonly claimsTimeouts: boolean;
  private last: GameState;
  private readonly listeners = new Set<OnlineMatchListener>();
  private readonly offs: Array<() => void> = [];
  private attach: OnlineMatchControllerOptions['attach'] | null;
  private attached: OnlineMatchAttachment | null = null;
  private noContestSent = false;
  private disposed = false;

  /**
   * Wraps a started session that already has a state to show (phase
   * `picking` or later; see whenReady()). Throws otherwise.
   */
  constructor(session: OnlineMatchSession, options: OnlineMatchControllerOptions = {}) {
    const state = session.state();
    if (!state) throw new Error('OnlineMatchController: the session has no state yet (wait for whenReady)');
    this.session = session;
    this.viewerUid = session.viewerUid;
    this.last = state;
    this.attach = options.attach ?? null;
    this.claimsTimeouts = this.attach !== null;
    this.offs.push(session.subscribe((u) => this.onUpdate(u)));
    this.offs.push(session.onChange(() => this.onChange()));
    this.onChange();
  }

  /**
   * Resolves with a controller once the session has a state to show (the seed
   * is known) and the opponent's guest name has been read (`session.opponent`;
   * waiting at most `nameWaitMs` for it, counted from this call), or with null
   * if the session ended before it had a state (setup void, noreveal, an
   * error, or session.dispose()); read `session.outcome` and `session.error`
   * then. After a dispose (the player left) `error` is null and the outcome
   * `open`: show no outcome for it. A match that had started resolves a
   * controller even when it already has a result (`session.rebuilding`): its
   * replayed state carries the winner, and a no contest arrives as noContest.
   */
  static async whenReady(session: OnlineMatchSession, options: OnlineMatchControllerOptions = {}): Promise<OnlineMatchController | null> {
    const named = session.opponentNameRead(options.nameWaitMs ?? OPPONENT_NAME_WAIT_MS);
    if (!(await untilState(session))) return null;
    await named;
    return new OnlineMatchController(session, options);
  }

  /** The latest notified state. */
  get state(): GameState {
    return this.last;
  }

  /** Server time (Date.now() + .info/serverTimeOffset): the clock of state.deadline.at. */
  now(): number {
    return this.session.serverNow();
  }

  async act(action: GameAction): Promise<OnlineActResult> {
    if (this.disposed) return { ok: false, reason: 'the match is closed' };
    try {
      if (action.t === 'selectAncient' && this.session.phase === 'picking') {
        const r = await this.session.pick(action.defId);
        return r.ok ? { ok: true, state: this.last, events: [] } : { ok: false, reason: r.reason };
      }
      // session.seq() is the seq of `state`: the session notifies each seq as it
      // applies it. Only a step-advancing move is tied to it; the rest queue.
      const r = action.t === 'concede'
        ? await this.concede(action)
        : await this.session.submit(action, STEP_ACTIONS.has(action.t) ? { ifSeq: this.session.seq() } : {});
      if (r.ok) return { ok: true, state: r.state, events: r.events };
      return { ok: false, reason: r.code === 'stale' ? MATCH_MOVED_ON : r.reason };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * A concede that met a move of the opponent's page goes again once the log was read. The
   * session answers 'not-playing' when the match is over, which ends it.
   */
  private async concede(action: GameAction): Promise<SubmitResult> {
    let r = await this.session.submit(action);
    for (let tries = 1; tries < CONCEDE_TRIES && !r.ok && RETRY_CODES.has(r.code); tries += 1) {
      await this.session.catchUp();
      if (this.disposed) break;
      r = await this.session.submit(action);
    }
    return r;
  }

  subscribe(listener: OnlineMatchListener): () => void {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    // A no contest decided before anyone listened (a resumed match, or one that
    // ended while the screen was being built) is delivered once, just after.
    if (!this.noContestSent && this.session.outcome.kind === 'nocontest') queueMicrotask(() => this.checkNoContest());
    return () => void this.listeners.delete(listener);
  }

  /**
   * Stops notifications, stops the attached timeout claims and leaves the match
   * (session.dispose(): match presence off, lobby status back).
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.attach = null;
    for (const off of this.offs.splice(0)) off();
    this.listeners.clear();
    const attached = this.attached;
    this.attached = null;
    try {
      attached?.dispose();
    } catch (e) {
      console.warn('[scape] online timeout claims did not stop cleanly:', e);
    }
    void this.session.dispose();
  }

  private onUpdate(u: SessionUpdate): void {
    this.last = u.state;
    this.notify({ state: u.state, events: u.events, move: u.move ? { by: u.move.by, action: u.move.action } : null });
  }

  private onChange(): void {
    this.checkNoContest();
    this.checkAttach();
  }

  private checkNoContest(): void {
    if (this.noContestSent || this.disposed || this.listeners.size === 0) return;
    const outcome = this.session.outcome;
    if (outcome.kind !== 'nocontest') return;
    this.noContestSent = true;
    this.notify({ state: this.last, events: [], move: null, noContest: { why: outcome.why } });
  }

  /** Starts the attached timeout claims once, when the session is playing. */
  private checkAttach(): void {
    const attach = this.attach;
    if (!attach || this.disposed || this.session.phase !== 'playing') return;
    this.attach = null;
    try {
      this.attached = attach(this.session);
    } catch (e) {
      console.warn('[scape] online timeout claims could not start:', e);
    }
  }

  private notify(update: OnlineMatchUpdate): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(update);
      } catch (e) {
        console.warn('[scape] match listener threw:', e);
      }
    }
  }
}
