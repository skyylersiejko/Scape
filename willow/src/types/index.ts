export type CardType = 'being' | 'landscape' | 'ancient' | 'spell';
export type SpellType = 'ignite' | 'cancel' | 'spike' | 'grow';

export interface CardDef {
  id: string;
  name: string;
  type: CardType;
  power?: number;
  toughness?: number;
  cost?: number;
  spellType?: SpellType;
  isFlyer?: boolean;
  isAncient?: boolean;
  description: string;
  imageUrl?: string;
  dots?: number;
}

export interface CardInstance {
  id: string;
  defId: string;
  exhausted: boolean;
  /** The damage a being has taken this turn. */
  counters: number;
}

export type GamePhase = 'replenish' | 'draw' | 'play1' | 'combat' | 'play2' | 'end';
/**
 * The steps of a combat, in their order: before it both may act ('pre'), the attackers are chosen, both may act
 * ('attacked'), the blockers are chosen, the attacker says how the damage counts and both may act ('pre-damage'),
 * the damage is dealt and both may act ('after'). 'none' outside combat.
 */
export type CombatStep = 'none' | 'pre' | 'attackers' | 'attacked' | 'blocks' | 'pre-damage' | 'after';

/** How the damage counts that nobody blocks: added up, or multiplied. */
export type DamageMode = 'additive' | 'multiplicative';

/** A card that was put on the stack since it was last empty. */
export interface StackPlay {
  /** Its entry of the stack. */
  id: string;
  defId: string;
  playerId: string;
  /** The WP it cost. */
  paid: number;
  target?: string;
  /** The Cancel (its entry) that took it off the stack. */
  takenBy?: string;
  /**
   * An Ignite or a Spike that has resolved without hitting what it was aimed at: Three of a Name spared that being and
   * hit the others of its name, it was gone, or nothing dealt damage.
   */
  did?: 'spared' | 'gone' | 'prevented';
}

export interface GameState {
  id: string;
  player1: string;
  player2: string;
  currentTurn: string;
  phase: GamePhase;
  combatStep: CombatStep;
  p1State: PlayerGameState;
  p2State: PlayerGameState;
  stack: StackEntry[];
  log: string[];
  winner?: string;
  startedAt: number;
  turnNumber: number;
  p1LandscapesThisTurn: number;
  p2LandscapesThisTurn: number;
  p1FieldOfImaginationSacCount: number;
  p2FieldOfImaginationSacCount: number;
  priorityPlayer: string;
  p1TurnCount: number;
  p2TurnCount: number;
  // Ritual tracking
  /** What was put on the stack since it was last empty, in order: its rituals happen once it is empty again. */
  stackHistoryPlays: StackPlay[];
  stackWarPlayer?: string;
  /** The turn (turnNumber) in which Misty Isle or Last Breath was used: nothing deals damage until it ends. */
  mistTurn?: number;
  pendingRitualPopup?: string;
  pendingRitualTarget?: { ritualName: string; uid: string; igniteBoost?: number };
  /** `uid` has used Cavern of the See and still has to choose the card of the opponent's hand. */
  pendingRecycle?: { uid: string };
  /** Who has passed since a player last did anything else. When the other one passes too, the top card of the stack resolves, or the step ends. */
  passedBy?: string;
  /** The attacker still has to say how the damage counts that nobody blocks, before the last answers. */
  pendingDamageChoice?: boolean;
  /** What they said, until the damage is dealt. */
  damageMode?: DamageMode;
  // An open final-blow window: `uid` hit zero and may still strike its opponent
  // (game/finalBlow.ts). `both` is true when the opponent was below 1 WP too when the
  // window opened. Undefined means no window is open.
  finalBlow?: { uid: string; both: boolean };
  // Goes up by one with every accepted move.
  seq: number;
  // The generator of everything random in the game: sfc32, four unsigned 32-bit words.
  rng: [number, number, number, number];
  // The number of the next id for a card instance or a stack entry (`c${n}`).
  nextId: number;

  // ---- Absent until the game sets them; `cfg` is set at the start, and online only.
  // True once both Ancients are chosen.
  started?: boolean;
  // Who must act next, and by when (server-offset ms).
  deadline?: GameDeadline | null;
  // A forced discard waiting on one player.
  pendingDiscard?: { uid: string; n: number } | null;
  // Consecutive timeouts per uid (reset by any voluntary action).
  timeouts?: Record<string, number>;
  // Why the game ended (e.g. 'life', 'concede', 'afk', 'abandon').
  endReason?: string;
  // Set when a game ends with no result (e.g. pregame timeout, desync).
  aborted?: { why: string } | null;
  // Rules configuration that both peers must share.
  cfg?: GameConfig;
}

export type PendingKind =
  | 'pregame'
  | 'discard'
  | 'recycle'
  | 'finalBlow'
  | 'damageChoice'
  | 'blocks'
  | 'stack'
  | 'predamage'
  | 'early'
  | 'respond'
  | 'main';

export interface GameDeadline {
  actors: string[];
  kind: PendingKind;
  /** The earlier of "since + the kind's timer" and, with a turn window, its shown end. */
  at: number;
  /** With a turn window only: when this wait began (the last action's time). */
  since?: number;
  /** With a turn window only: when the game began to wait for this player. */
  windowAt?: number;
  /**
   * With a turn window only: true once this player has acted in it (a claimed timeout
   * is no act), absent before. False never leaves the reducer (pending.ts, timedOut).
   */
  acted?: boolean;
}

export interface GameConfig {
  afkLimit: number;
  timers: { priority: number; blocks: number; pregame: number };
  /** Online only, both or neither: how long a player may keep the turn (CONTRACT.md §6.8). Absent: no window. */
  windowMs?: number;
  /** The window as the players see it: windowMs less the rules' grace. */
  windowShownMs?: number;
}

export interface PlayerGameState {
  uid: string;
  willPower: number;
  hand: CardInstance[];
  deck: CardInstance[];
  battlefield: CardInstance[];
  limbo: CardInstance[];
  yard: CardInstance[];
  exile: CardInstance[];
  ancient: CardInstance | null;
  attackers: string[];
  blockers: Record<string, string>;
  needsNewAncient?: boolean;
  /** Put together for a ritual. Its landscapes and beings are still in play, its spells have left the hand. */
  ritualZone: CardInstance[];
  /** What the player has cast in this turn, whoever's it is: the cards' names (defId). */
  castThisTurn: string[];
  /** Their own turns in a row, up to the last one that is over, in which they played no landscape. */
  turnsWithoutLandscape: number;
  /** ... in which they cast nothing. A card cast in the other player's turn starts the count again. */
  turnsWithoutCast: number;
  /** Whether a landscape of theirs has ever come into play. From then on they lose when a turn, anybody's, ends with none of theirs in play. */
  hadLandscape: boolean;
}

export interface StackEntry {
  id: string;
  cardInstanceId: string;
  cardDefId: string;
  playerId: string;
  target?: string;
  /** The Will-Power it took from its player. None for a being, which landscapes pay for. */
  paid: number;
  /** Cast from the yard (STUDY): it leaves the game when it leaves the stack. */
  studied?: boolean;
}
