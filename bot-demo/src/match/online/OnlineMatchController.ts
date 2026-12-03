// OnlineMatchController: seam's MatchController (design D3 §3.1) over an
// OnlineMatchSession, so BotGameScreen can play online. Owner during Phase 0:
// `match-core`.
//
// The types below mirror seam's src/match/MatchController.ts (on p0/seam: kind,
// viewerUid, state, now(), act(), subscribe(), dispose(), ActResult,
// MatchUpdate with move and noContest). That file is not on this branch yet,
// so the class satisfies it structurally; once seam is merged, integrate adds
// `implements MatchController` and swaps these aliases for its imports.
//
// What the screen can rely on (seam's rules 1-4):
//  - `state` is the latest notified state: the genesis (plus the viewer's own
//    Ancient pick) while the picks are open, then the replay of the log;
//  - every change arrives through subscribe(), once per log seq, the viewer's
//    own moves included; snapshots (genesis, own pick, S0, a resumed log) have
//    `move: null`; a void or a dispute arrives once as `noContest`;
//  - act() writes the move and resolves only after it came back from the log and
//    was applied (subscribers first), or `{ok: false}` when nothing changed.
//    `selectAncient` during the picks is the handshake pick (session.pick());
//  - now() is the server clock: countdowns are `state.deadline.at - now()`.
import type { GameState } from '../../types';
import type { GameAction, Uid } from '../../game/actions/types';
import type { GameEvent } from '../../game/events';
import type { OnlineMatchSession } from './session';
import type { SessionUpdate } from './types';

/** seam's ActResult. */
export type OnlineActResult =
  | { ok: true; state: GameState; events: readonly GameEvent[] }
  | { ok: false; reason: string };

/** seam's MatchUpdate. */
export interface OnlineMatchUpdate {
  readonly state: GameState;
  readonly events: readonly GameEvent[];
  readonly move: { readonly by: Uid; readonly action: GameAction } | null;
  readonly noContest?: { readonly why: string };
}

export type OnlineMatchListener = (update: OnlineMatchUpdate) => void;

export class OnlineMatchController {
  readonly kind = 'online' as const;
  readonly viewerUid: Uid;
  readonly session: OnlineMatchSession;
  private last: GameState;
  private readonly listeners = new Set<OnlineMatchListener>();
  private readonly offs: Array<() => void> = [];
  private noContestSent = false;
  private disposed = false;

  /**
   * Wraps a started session that already has a state to show (phase
   * `picking` or later; see whenReady()). Throws otherwise.
   */
  constructor(session: OnlineMatchSession) {
    const state = session.state();
    if (!state) throw new Error('OnlineMatchController: the session has no state yet (wait for whenReady)');
    this.session = session;
    this.viewerUid = session.viewerUid;
    this.last = state;
    this.offs.push(session.subscribe((u) => this.onUpdate(u)));
    this.offs.push(session.onChange(() => this.checkNoContest()));
    this.checkNoContest();
  }

  /**
   * Resolves with a controller once the session has a state to show (the seed
   * is known), or null if the session ended before that (setup void, noreveal,
   * an error); read `session.outcome` and `session.error` then.
   */
  static whenReady(session: OnlineMatchSession): Promise<OnlineMatchController | null> {
    return new Promise((resolve) => {
      let off: () => void = () => {};
      const check = (): boolean => {
        if (session.state()) {
          off();
          resolve(new OnlineMatchController(session));
          return true;
        }
        if (session.phase === 'ended') {
          off();
          resolve(null);
          return true;
        }
        return false;
      };
      if (!check()) off = session.onChange(() => void check());
    });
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
      const r = await this.session.submit(action);
      return r.ok ? { ok: true, state: r.state, events: r.events } : { ok: false, reason: r.reason };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  subscribe(listener: OnlineMatchListener): () => void {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Stops notifications and leaves the match (session.dispose(): match presence off, lobby status back). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    this.listeners.clear();
    void this.session.dispose();
  }

  private onUpdate(u: SessionUpdate): void {
    this.last = u.state;
    this.notify({ state: u.state, events: u.events, move: u.move ? { by: u.move.by, action: u.move.action } : null });
  }

  private checkNoContest(): void {
    if (this.noContestSent || this.disposed) return;
    const outcome = this.session.outcome;
    if (outcome.kind !== 'nocontest') return;
    this.noContestSent = true;
    this.notify({ state: this.last, events: [], move: null, noContest: { why: outcome.why } });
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
