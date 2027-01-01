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
  /**
   * A Grow that has resolved, and whose player has been asked for the new Ancient (`needsNewAncient`): no Ancient
   * Stasis can stop that one any more.
   */
  asked?: true;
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
  // Online, once both Ancients are chosen: each player's clocks (game/clock.ts).
  clocks?: Record<string, PlayerClock>;
  // A forced discard waiting on one player.
  pendingDiscard?: { uid: string; n: number } | null;
  // Consecutive timeouts per uid (reset by any voluntary action): one of the signs that a player has gone (match/autoPassSetting.ts).
  timeouts?: Record<string, number>;
  // Why the game ended (e.g. 'life', 'concede', 'time', 'afk', 'abandon').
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
  | 'newAncient'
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
  /** With clocks (online): when the turn clock with its extra time runs out, or the game clock if that comes first. */
  at: number;
  /** With clocks only: when this wait began (the last move's time), and since when the turn clock runs. */
  since?: number;
  from?: number;
}

/** The clocks of an online game (game/clock.ts), in milliseconds where nothing else is said. */
export interface ClockConfig {
  /** From the moment the game asks a player until their turn clock runs. */
  delayMs: number;
  /** The turn clock in one's own turn, and in the other player's. */
  turnMs: number;
  answerMs: number;
  /** The end of a turn clock that shows as the rope. */
  ropeMs: number;
  /** One extra time, how many are kept at most, and how many turns without the rope earn one. */
  extraMs: number;
  extraMax: number;
  quickTurns: number;
  /** What one second of added time is (ADDED): a second, shorter in tests. */
  addedMs: number;
  /** Asked for this long without an answer of their own, a player has gone. */
  idleMs: number;
  /** The game clock. */
  gameMs: number;
}

/** One player's clocks as their last wait left them. */
export interface PlayerClock {
  /** The turn clock: what is used of it in this turn, and how long it is with the time added. */
  used: number;
  length: number;
  /** In this turn of theirs the rope has shown. */
  rope: boolean;
  /** Turns of theirs without the rope since the last extra time, and the extra times they have. */
  quick: number;
  extra: number;
  /** Used of the game clock. */
  game: number;
  /** How long they were asked since they last answered by themselves. */
  idle: number;
}

/** What both peers of an online game must share. */
export interface GameConfig {
  /** The time for the choice of the Ancients. */
  pregameMs: number;
  clock: ClockConfig;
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
  /** How many landscapes they have played from their hand in this game, those that have left play since included: until the third, no Flame Wave takes one of theirs. */
  landscapesPlayed: number;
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
