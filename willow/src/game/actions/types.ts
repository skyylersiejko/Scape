// The moves of the game, and what the reducer gives a move's handler. Their names and shapes
// stand in docs/multiplayer/CONTRACT.md: an online match is a list of them.
import type { GameState } from '../../types';
import type { GameEvent } from '../events';

export type Uid = string;
export type CardId = string;
export type AncientId = string;
// 'opponent', a player uid or a card id; parseAction validates the pattern.
export type Target = 'opponent' | Uid | CardId;
// Wasp's alternate cost.
export type WaspPay = { k: 'discard'; cardId: CardId } | { k: 'extraLandscape' } | { k: 'sacrificeLandscape' };

export type GameAction =
  | { t: 'selectAncient'; defId: AncientId }
  | { t: 'reselectAncient'; defId: AncientId }
  | { t: 'advancePhase' }
  | { t: 'endTurn' }
  | { t: 'passPriority' }
  | { t: 'playCard'; cardId: CardId; target?: Target; pay?: WaspPay }
  | { t: 'declareAttackers'; cardIds: CardId[]; on: boolean }
  | { t: 'declareBlockers'; pairs: [CardId, CardId][] } // [blocker, attacker]
  | { t: 'withdrawBlockers'; cardIds: CardId[] } // the blocks of these beings taken back
  | { t: 'finishBlocks' }
  | { t: 'chooseDamageMode'; mode: 'additive' | 'multiplicative' }
  | { t: 'useAncient'; target?: Target }
  | { t: 'recycle'; cardId: CardId } // Cavern of the See: the card of the opponent's hand
  | { t: 'exileCancel'; cardId: CardId } // a Cancel of the hand for a new Ancient
  | { t: 'sacrificeLandscape'; cardId: CardId }
  | { t: 'discardThree'; cardIds: [CardId, CardId, CardId] } // for a new one
  | { t: 'ritualAdd'; cardId: CardId }
  | { t: 'ritualRemove'; cardId: CardId }
  | { t: 'ritualDraw' } // the two of one name in the ritual zone for a card
  | { t: 'ritualForm' } // the ritual that the ritual zone makes up happens
  | { t: 'resolveRitualTarget'; target: Target }
  | { t: 'cancelRitualTarget' }
  | { t: 'cultivate'; yardBeingId: CardId; sacrificeIds: CardId[] }
  | { t: 'study'; yardSpellId: CardId; sacrificeIds: CardId[]; target?: Target }
  | { t: 'evolve'; wp: number; landscapeId: CardId }
  | { t: 'nourish'; beingId: CardId; yardLandscapeId: CardId }
  | { t: 'lastBreath' }
  | { t: 'sacAncientAndLandscapes'; landscapeIds: [CardId, CardId] }
  | { t: 'discard'; cardId: CardId }
  | { t: 'concede' }
  | { t: 'claimTimeout' }
  | { t: 'claimAbandon' };

export type ActionType = GameAction['t'];
export type ActionOf<T extends ActionType> = Extract<GameAction, { t: T }>;

/** What a move may depend on besides the state and who makes it. A replay gives the same. */
export interface ApplyCtx {
  /** Milliseconds. Online the move's own time, by the server's clock; against Willow the screen's clock. */
  now: number;
  /**
   * An online match: only the player it waits for moves, an absent one can be claimed against, and
   * one who lets their time run out again and again has lost. What the moves do is the same.
   */
  online: boolean;
}

export type ApplyResult =
  | { ok: true; state: GameState; events: GameEvent[] }
  | { ok: false; reason: string };

export type HandlerResult = GameState | { illegal: string };
export const illegal = (reason: string): { illegal: string } => ({ illegal: reason });
export const isIllegal = (result: HandlerResult): result is { illegal: string } =>
  typeof (result as { illegal?: unknown } | null | undefined)?.illegal === 'string';

/** Makes another move, as its player's own: what happens for a player whose time ran out. */
export type Dispatch = (state: GameState, actor: Uid, action: GameAction) => HandlerResult;

/**
 * Decides whether a move is allowed, says why not, and makes it with the engine. The reducer has
 * asked before: the move has its shape (parse.ts), the actor is a player, and the game goes on.
 * Pure: never throws, never changes its input.
 */
export type ActionHandler<T extends ActionType> = (
  state: GameState,
  actor: Uid,
  action: ActionOf<T>,
  ctx: ApplyCtx,
  dispatch: Dispatch,
) => HandlerResult;
export type HandlerTable = { [K in ActionType]?: ActionHandler<K> };

/** Which file registers which moves. */
export const ACTION_FAMILIES = {
  turn: ['advancePhase', 'endTurn', 'claimTimeout', 'claimAbandon'],
  priority: ['passPriority'],
  combat: ['declareAttackers', 'declareBlockers', 'withdrawBlockers', 'finishBlocks', 'chooseDamageMode'],
  plays: ['playCard'],
  ancients: ['selectAncient', 'reselectAncient', 'useAncient', 'recycle', 'exileCancel'],
  rituals: ['ritualAdd', 'ritualRemove', 'ritualDraw', 'ritualForm', 'resolveRitualTarget', 'cancelRitualTarget'],
  abilities: ['cultivate', 'study', 'evolve', 'nourish', 'lastBreath'],
  sacrifice: ['sacrificeLandscape', 'sacAncientAndLandscapes'],
  discard: ['discard', 'discardThree'],
  concede: ['concede'],
} as const satisfies Record<string, readonly ActionType[]>;

/** The compiler checks with it that every move stands in ACTION_FAMILIES. */
type ListedAction = (typeof ACTION_FAMILIES)[keyof typeof ACTION_FAMILIES][number];
export const ALL_ACTIONS_LISTED: [Exclude<ActionType, ListedAction>] extends [never] ? true : never = true;
