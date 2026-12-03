// Casual quick-match matchmaking: the queue at mm/q/{uid}, pairing in one atomic update, and
// "Play Willow while you wait" (docs/multiplayer/CONTRACT.md §4.2–4.4 and §6.2).
// Owner during Phase 0: `mm`, which replaces the stub body of createMatchmaker.
// The types below are shared: `lobby` (LobbyScreen, MatchFoundBanner) is written against them in
// parallel. Keep these names and shapes. You may add members; tell the main session if you do.
import type { OnlineContext } from '../main';
import type { Uid } from '../game/actions/types';
import type { Limits, MatchId } from './contract';

export type MatchmakingState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'joining' }
  | {
      readonly phase: 'searching';
      /** Server time (ms) at which the queue entry was written. */
      readonly since: number;
      /** True while the player plays Willow during the wait (presence `st: 'willow'`). */
      readonly willow: boolean;
    }
  | {
      readonly phase: 'paired';
      readonly mid: MatchId;
      /** `name` is null when the opponent's presence row cannot be read. */
      readonly opponent: { readonly uid: Uid; readonly name: string | null };
    }
  | { readonly phase: 'error'; readonly message: string };

export interface Matchmaker {
  /** The current state. */
  state(): MatchmakingState;
  /** Calls `cb` at once with the current state, then on every change. Returns an unsubscribe function. */
  subscribe(cb: (state: MatchmakingState) => void): () => void;
  /**
   * idle or error → joining → searching. Rejects with an Error whose message can be shown to the
   * player. No-op in the other phases.
   */
  join(): Promise<void>;
  /**
   * searching → idle: removes the queue entry and its onDisconnect, releases the connection hold
   * and sets presence back to 'lobby'. No-op when not queued.
   */
  cancel(): Promise<void>;
  /**
   * "Play Willow while you wait". true: presence 'willow'; the queue entry and the connection hold
   * stay. false: presence 'queue' again. No-op unless searching.
   */
  setWillow(on: boolean): void;
  /**
   * paired → idle, once the player has gone to the match (the match route holds its own
   * connection). Releases the matchmaker's connection hold.
   */
  reset(): void;
  /** Stops listeners and releases holds (tests, page teardown). Leaves any queue entry to its onDisconnect. */
  dispose(): void;
}

export type MatchmakerContext = Pick<OnlineContext, 'client' | 'uid' | 'presence' | 'serverNow'>;

export interface MatchmakerOptions {
  /** Defaults to LIMITS; tests pass TEST_LIMITS. */
  readonly limits?: Limits;
}

/** Stub until `mm` lands; the lobby's tests use a fake Matchmaker instead. */
export function createMatchmaker(_ctx: MatchmakerContext, _options: MatchmakerOptions = {}): Matchmaker {
  throw new Error('createMatchmaker is not implemented yet (Phase 0 agent mm)');
}
