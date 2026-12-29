// The fuzz harness's vocabulary (retention design §7.2; not a test file): what a game is
// made of, the spec tables the invariants are checked against, and small helpers.
//
// The tables here are written from CONTRACT.md (§6.8 and §8), not imported from the
// engine, so a change in the engine that the contract does not follow shows up as a
// finding instead of being copied into the expectation.
import type { CardInstance, GameState, PendingKind, PlayerGameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { LIMITS, TEST_LIMITS, type Limits } from '../../../src/net/contract';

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
 * How long a player thinks before a move (online):
 * - `quick`: hardly longer than the delay before the turn clock runs, so that extra time is earned;
 * - `steady`: up to a fifth of a turn clock;
 * - `slow`: up to half of one, so that a turn uses up the clock and its extra time;
 * - `turns`: quick in three rounds, slow in the fourth, so that extra time is earned and spent;
 * - `any`: anything from no time to two turn clocks.
 * Each of them now and then moves at once, forgets the time, or answers in the very millisecond
 * in which something happens to their clocks.
 */
export const PACES = ['quick', 'steady', 'slow', 'turns', 'any'] as const;
export type Pace = (typeof PACES)[number];

/**
 * A player who stops playing at some step:
 * - `silent`: does nothing at all, and its client claims nothing (a page that sleeps
 *   while its connection stays up, or a changed client);
 * - `own`: never acts, but its own client still claims its timeouts;
 * - `gone`: its connection is gone, so after `abandonMs` the opponent claims the match.
 */
export type IdleKind = 'silent' | 'own' | 'gone';

/**
 * The limits an online game can go by: the live ones, those of the tests, and a set in which
 * no two times of the clocks are the same, so that one taken for another shows.
 */
export const LIMIT_SETS = {
  prod: LIMITS,
  test: TEST_LIMITS,
  odd: {
    ...TEST_LIMITS, clockDelayMs: 170, turnClockMs: 2_300, answerClockMs: 1_900, ropeMs: 800, extraTimeMs: 1_300, addedSecondMs: 23,
    idleMs: 5_300, gameClockMs: 47_000, turnGraceMs: 1_100,
  },
} as const satisfies Record<string, Limits>;

export interface AncientPick { readonly d: string; readonly at: number }

/** Everything a game is made from. The same spec and the same steps always give the same game. */
export interface GameSpec {
  readonly seed: number;
  readonly mode: Mode;
  /** Online: the limits the game and the rules use. */
  readonly limits: keyof typeof LIMIT_SETS;
  /** Online: a game clock of this many ms instead of the limits' own, so short that it runs out in many of these games. */
  readonly gameMs: number | null;
  readonly a: Uid;
  readonly b: Uid;
  readonly mid: string;
  /** The joint seed: 32 lowercase hex characters. */
  readonly matchSeed: string;
  /** Both Ancient picks, with their server times (online) or clock times (local). */
  readonly picks: Readonly<Record<Uid, AncientPick>>;
  /** How much later than the later pick the start marker is written (online). Nobody can move before it is. */
  readonly markerLag: number;
  readonly policy: Readonly<Record<Uid, PolicyName>>;
  readonly pace: Readonly<Record<Uid, Pace>>;
  /** How far each client's clock is off the server's, in ms (online). */
  readonly skew: Readonly<Record<Uid, number>>;
  /** A player who thinks until just before every deadline, and does all else there is to do before passing: added time is all they get. */
  readonly staller: Uid | null;
  /**
   * Players who go on playing while their client claims nothing (a page that sleeps in the background, or a
   * changed client): they may still move after their time is up, and let the opponent's run out.
   */
  readonly asleep: readonly Uid[];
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
  /** Someone who stops playing at a step (`inWindow`: or once a final-blow window opens, if that is sooner). */
  readonly idle: { readonly who: Uid; readonly fromStep: number; readonly kind: IdleKind; readonly inWindow: boolean } | null;
  readonly maxSteps: number;
}

/** Why a step was written, for the statistics. `skip`: a claim of the player's own while they still have time. */
export type StepKind = 'move' | 'own-claim' | 'skip' | 'wait-claim' | 'concede' | 'abandon';

/** One accepted action. */
export interface Step {
  readonly by: Uid;
  readonly action: GameAction;
  /** Online: the server time the entry got (`at`). Local: the clock the action ran at. */
  readonly at: number;
  /** Online: the writer's clock when it signed the move (its serverNow() estimate). Local: `at`. */
  readonly signedAt: number;
  /** With a claim of the waiting player's: from when on it counts, as its writer says (ActionEntry.due). A modified client leaves it out. */
  readonly due?: number;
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

/** How long a game against Willow waits for an answer (CONTRACT.md §6.8). Online there are clocks (clocks.ts). */
export const WILLOW_MS = 30_000;

/** Whether a claimed timeout of this kind counts as a deadline that the player missed (CONTRACT.md §6.8): auto-pass waits while there are any. */
export const COUNTS_AS_MISSED: Readonly<Record<PendingKind, boolean>> = {
  discard: true,
  recycle: true,
  newAncient: true,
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

/** Actions that are never a player's own answer: they reset neither the missed deadlines nor the time without one (§6.8). */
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

/** The step of the turn: the phase, or the step of the combat. */
export const stepOf = (s: GameState): string => (s.phase === 'combat' ? s.combatStep : s.phase);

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
