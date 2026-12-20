// Phase 0 action vocabulary and reducer plumbing (design D3 §2.3 and §2.5).
// FROZEN during Wave 1: change only through the main session. The `contract`
// agent documents these names in docs/multiplayer/CONTRACT.md.
import type { GameState } from '../../types';
import type { GameEvent } from '../events';

export type Uid = string;
export type CardId = string;
export type AncientId = string;
// 'opponent', a player uid or a card id; parseAction validates the pattern.
export type Target = 'opponent' | Uid | CardId;
// Wasp's alternate cost.
export type WaspPay = { k: 'discard'; cardId: CardId } | { k: 'extraLandscape' };

export type GameAction =
  | { t: 'selectAncient'; defId: AncientId }
  | { t: 'reselectAncient'; defId: AncientId }
  | { t: 'advancePhase' }
  | { t: 'endTurn' }
  | { t: 'passPriority' }
  | { t: 'playCard'; cardId: CardId; target?: Target; pay?: WaspPay }
  | { t: 'declareAttackers'; cardIds: CardId[]; on: boolean }
  | { t: 'declareBlockers'; pairs: [CardId, CardId][] } // [blocker, attacker]
  | { t: 'finishBlocks' }
  | { t: 'chooseDamageMode'; mode: 'additive' | 'multiplicative' }
  | { t: 'useAncient'; target?: Target }
  | { t: 'sacrificeAncient' }
  | { t: 'sacrificeLandscape'; cardId: CardId }
  | { t: 'ritualAdd'; cardId: CardId }
  | { t: 'ritualRemove'; cardId: CardId }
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

// Everything an action may depend on besides state and actor. Must be
// reproducible from the match log so replays give the same result.
export interface ApplyCtx {
  // Milliseconds. Online: the server-offset clock (the action's `at`).
  // Local: the screen's clock. The engine never reads Date.now itself.
  now: number;
  // Online-only rules (ownership checks, blocks continue after the stack,
  // strict Wasp payment). Local Willow games pass false.
  online: boolean;
}

export type ApplyResult =
  | { ok: true; state: GameState; events: GameEvent[] }
  | { ok: false; reason: string };

// A family handler runs the per-action gate and the engine operation
// (D3 §2.5 steps 3 and 4). Pure: never throws, never mutates its input.
export type HandlerResult = GameState | { illegal: string };
export type ActionHandler<T extends ActionType> = (
  state: GameState,
  actor: Uid,
  action: ActionOf<T>,
  ctx: ApplyCtx,
) => HandlerResult;
export type HandlerTable = { [K in ActionType]?: ActionHandler<K> };

// Which family file registers which actions. One owner per family.
export const ACTION_FAMILIES = {
  turn: ['advancePhase', 'endTurn', 'claimTimeout', 'claimAbandon'],
  priority: ['passPriority'],
  combat: ['declareAttackers', 'declareBlockers', 'finishBlocks', 'chooseDamageMode'],
  plays: ['playCard'],
  ancients: ['selectAncient', 'reselectAncient', 'useAncient'],
  rituals: ['ritualAdd', 'ritualRemove', 'resolveRitualTarget', 'cancelRitualTarget'],
  abilities: ['cultivate', 'study', 'evolve', 'nourish', 'lastBreath'],
  sacrifice: ['sacrificeAncient', 'sacrificeLandscape', 'sacAncientAndLandscapes'],
  discard: ['discard'],
  concede: ['concede'],
} as const satisfies Record<string, readonly ActionType[]>;

// Compile-time check: every action type appears in ACTION_FAMILIES.
type ListedAction = (typeof ACTION_FAMILIES)[keyof typeof ACTION_FAMILIES][number];
export const ALL_ACTIONS_LISTED: [Exclude<ActionType, ListedAction>] extends [never] ? true : never = true;
