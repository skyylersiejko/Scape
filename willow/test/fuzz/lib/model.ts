// The fuzz harness's vocabulary (retention design §7.2; not a test file): what a game is
// made of, the spec tables the invariants are checked against, and small helpers.
//
// The tables here are written from CONTRACT.md (§6.8 and §8), not imported from the
// engine, so a change in the engine that the contract does not follow shows up as a
// finding instead of being copied into the expectation.
import type { CardInstance, GameState, PendingKind, PlayerGameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import type { Limits } from '../../../src/net/contract';
import { WILLOW_TIMERS } from '../../../src/game/pending';

export type Mode = 'online' | 'local';

/**
 * How a player picks its moves:
 * - `uniform`: any legal move, all equally likely (the §7.2 fuzz);
 * - `typed`: a kind of move first, then one of that kind, so the many targets of one
 *   card do not crowd out everything else;
 * - `rush`, `random`, `passive`: the online match driver's seeded policies
 *   (test/match/online/driver.ts), which a person would recognise as play.
 */
export type PolicyName = 'uniform' | 'typed' | 'rush' | 'random' | 'passive';

/**
 * A player who stops playing at some step:
 * - `silent`: does nothing at all, and its client claims nothing (a page that sleeps
 *   while its connection stays up, or a changed client);
 * - `own`: never acts, but its own client still claims its timeouts;
 * - `gone`: its connection is gone, so after `abandonMs` the opponent claims the match.
 */
export type IdleKind = 'silent' | 'own' | 'gone';

export interface AncientPick { readonly d: string; readonly at: number }

/** Everything a game is made from. The same spec and the same steps always give the same game. */
export interface GameSpec {
  readonly seed: number;
  readonly mode: Mode;
  /** Online: the limits the game and the rules use. */
  readonly limits: 'test' | 'prod';
  readonly a: Uid;
  readonly b: Uid;
  readonly mid: string;
  /** The joint seed: 32 lowercase hex characters. */
  readonly matchSeed: string;
  /** Both Ancient picks, with their server times (online) or clock times (local). */
  readonly picks: Readonly<Record<Uid, AncientPick>>;
  /** How much later than the later pick the start marker is written (online). */
  readonly markerLag: number;
  readonly policy: Readonly<Record<Uid, PolicyName>>;
  /** How far each client's clock is off the server's, in ms (online). */
  readonly skew: Readonly<Record<Uid, number>>;
  /** A player who thinks until just before every deadline, and does all else there is to do before passing: the turn window's case. */
  readonly staller: Uid | null;
  /**
   * A player who keeps its Ignites and Spikes for a final blow: it casts them only while
   * a final-blow window is open. Without one, such windows are rare.
   */
  readonly keeper: Uid | null;
  /**
   * Both players keep a landscape in play, as anyone would: a turn that ends without one
   * loses the game (CONTRACT §8). Players who give up whatever they can are soon there.
   */
  readonly careful: boolean;
  readonly idle: { readonly who: Uid; readonly fromStep: number; readonly kind: IdleKind } | null;
  readonly maxSteps: number;
}

/** Why a step was written, for the statistics. */
export type StepKind = 'move' | 'own-claim' | 'wait-claim' | 'concede' | 'abandon';

/** One accepted action. */
export interface Step {
  readonly by: Uid;
  readonly action: GameAction;
  /** Online: the server time the entry got (`at`). Local: the clock the action ran at. */
  readonly at: number;
  /** Online: the writer's clock when it signed the move (its serverNow() estimate). Local: `at`. */
  readonly signedAt: number;
  readonly kind: StepKind;
}

/** One broken invariant: which, at which step (0 is the start), and what was seen. */
export interface Violation {
  readonly id: string;
  readonly step: number;
  readonly detail: string;
  /** A write that should have landed and did not (`honest`): the step after `step`. */
  readonly refused?: Step;
}

export const T0 = 1_764_770_000_000;

/** The timer each pending kind runs on (CONTRACT.md §6.8, the table's "Timer" column). */
export function timerMs(kind: PendingKind, limits: Limits | null): number {
  if (!limits) {
    if (kind === 'pregame') return WILLOW_TIMERS.pregame;
    if (kind === 'blocks') return WILLOW_TIMERS.blocks;
    return WILLOW_TIMERS.priority;
  }
  if (kind === 'pregame') return limits.ancientMs;
  return limits.turnShownMs;
}

/** Whether a claimed timeout of this kind adds a strike (CONTRACT.md §6.8, "Counts toward AFK"). */
export const COUNTS_TOWARD_AFK: Readonly<Record<PendingKind, boolean>> = {
  discard: true,
  recycle: true,
  finalBlow: true,
  stack: true,
  damageChoice: true,
  blocks: true,
  predamage: true,
  respond: true,
  early: false,
  main: true,
  pregame: false,
};

/** The waits a pass answers: the windows auto-pass may skip (retention §4.2). */
export const WINDOW_KINDS: readonly PendingKind[] = ['stack', 'predamage', 'respond', 'blocks'];

/** Actions that are never an act in the turn window, and never reset a strike count (§6.8). */
export const NOT_AN_ACT: ReadonlySet<string> = new Set(['claimTimeout', 'claimAbandon']);

/** Every zone a card can be in, with the player it belongs to. */
export function cardsIn(s: GameState): Array<{ card: CardInstance; uid: Uid; zone: string }> {
  const out: Array<{ card: CardInstance; uid: Uid; zone: string }> = [];
  for (const [uid, ps] of [[s.player1, s.p1State], [s.player2, s.p2State]] as Array<[Uid, PlayerGameState]>) {
    for (const zone of ['hand', 'deck', 'battlefield', 'limbo', 'yard', 'exile', 'ritualZone'] as const) {
      for (const card of ps[zone]) out.push({ card, uid, zone });
    }
    if (ps.ancient) out.push({ card: ps.ancient, uid, zone: 'ancient' });
  }
  return out;
}

export const other = (s: Pick<GameState, 'player1' | 'player2'>, uid: Uid): Uid => (uid === s.player1 ? s.player2 : s.player1);

/** The number in a `c<n>` card id, or NaN. */
export const idNumber = (id: string): number => (/^c[0-9]+$/.test(id) ? Number(id.slice(1)) : Number.NaN);

/** A short text for an action, for messages. */
export const show = (a: unknown): string => {
  try {
    return JSON.stringify(a);
  } catch {
    return String(a);
  }
};
