// Fixtures for the tests of the single moves: a deterministic two-player state built
// on createInitialGameState, cards with readable ids, deepFreeze, and two ways to make
// a move on frozen inputs. act() asks the move's handler alone; viaReducer() goes
// through the whole reducer, which checks the move's shape, that its maker is a player,
// that the game goes on, and online whose turn it is. Handlers don't ask these again.
import { expect } from 'vitest';
import type { CardInstance, CombatStep, GamePhase, GameState, PlayerGameState } from '../../src/types';
import { createInitialGameState, getPlayerState } from '../../src/game/engine';
import { HANDLERS } from '../../src/game/actions/registry';
import { applyAction } from '../../src/game/reducer';
import type { ApplyCtx, GameAction, HandlerResult } from '../../src/game/actions/types';

export const P1 = 'p1';
export const P2 = 'p2';
export const STRANGER = 'p3';

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as object)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

export const LOCAL: ApplyCtx = deepFreeze({ now: 1_700_000_000_000, online: false });
export const ONLINE: ApplyCtx = deepFreeze({ now: 1_700_000_000_000, online: true });
// For it.each over both modes: [label, ctx]. The rules are the same in both.
export const MODES = [['local', LOCAL], ['online', ONLINE]] as const;
// For what a player may do against Willow while the game waits for her. Online the
// reducer refuses it: only the player the game waits for moves (CONTRACT.md §8.1).
export const LOCAL_ONLY = [['local', LOCAL]] as const;

export function card(id: string, defId: string, patch: Partial<CardInstance> = {}): CardInstance {
  return { id, defId, exhausted: false, counters: 0, ...patch };
}

// `n` landscapes for `owner`, ids `${owner}-land-1` … (exhausted if asked).
export function lands(owner: string, n: number, exhausted = false): CardInstance[] {
  return Array.from({ length: n }, (_, i) => card(`${owner}-land-${i + 1}`, 'landscape', { exhausted }));
}

export interface Side {
  hand?: CardInstance[];
  deck?: CardInstance[];
  battlefield?: CardInstance[];
  limbo?: CardInstance[];
  yard?: CardInstance[];
  exile?: CardInstance[];
  ritualZone?: CardInstance[];
  // Default: an unexhausted Nest of Swarm. Pass null for no Ancient.
  ancient?: CardInstance | null;
  willPower?: number;
  attackers?: string[];
  needsNewAncient?: boolean;
  castThisTurn?: string[];
  turnsWithoutLandscape?: number;
  turnsWithoutCast?: number;
  // Default: whether a landscape lies in play.
  hadLandscape?: boolean;
  // Default: 3, as in the middle of a game (a Flame Wave can take one).
  landscapesPlayed?: number;
}

export interface Setup {
  turn?: string; // default P1
  priority?: string; // default the turn player
  phase?: GamePhase; // default play1
  combatStep?: CombatStep; // default none
  started?: boolean; // default true
  p1?: Side;
  p2?: Side;
  patch?: Partial<GameState>;
}

function side(base: PlayerGameState, uid: string, s: Side = {}): PlayerGameState {
  return {
    ...base,
    hand: [],
    deck: [],
    ancient: card(`${uid}-ancient`, 'nest_of_swarm'),
    hadLandscape: [...(s.battlefield ?? []), ...(s.ritualZone ?? [])].some(c => c.defId === 'landscape'),
    landscapesPlayed: 3,
    ...s,
  };
}

// A mid-game state: both Ancients chosen, P1's turn, P1 holds priority, play1,
// empty stack, turn counts of 3 (so three landscapes may be played this turn).
// Every zone starts empty unless the setup fills it.
export function game(setup: Setup = {}): GameState {
  const s = createInitialGameState('fixture-room', P1, P2);
  const turn = setup.turn ?? P1;
  return {
    ...s,
    currentTurn: turn,
    priorityPlayer: setup.priority ?? turn,
    phase: setup.phase ?? 'play1',
    combatStep: setup.combatStep ?? 'none',
    turnNumber: 5,
    p1TurnCount: 3,
    p2TurnCount: 3,
    p1State: side(s.p1State, P1, setup.p1),
    p2State: side(s.p2State, P2, setup.p2),
    log: ['fixture'],
    started: setup.started ?? true,
    ...setup.patch,
  };
}

export function isIllegal(r: HandlerResult): r is { illegal: string } {
  return typeof (r as { illegal?: unknown }).illegal === 'string';
}

type AnyHandler = (state: GameState, actor: string, action: GameAction, ctx: ApplyCtx) => HandlerResult;

// Calls the registered handler with every input frozen, so any mutation throws.
export function act(state: GameState, actor: string, action: GameAction, ctx: ApplyCtx = LOCAL): HandlerResult {
  const handler = HANDLERS[action.t] as unknown as AnyHandler | undefined;
  if (!handler) throw new Error(`no handler registered for ${action.t}`);
  deepFreeze(state);
  deepFreeze(action);
  deepFreeze(ctx);
  return handler(state, actor, action, ctx);
}

/**
 * The whole reducer (applyAction) on frozen inputs, as a HandlerResult. Its parser
 * accepts contract card ids only (c<n>), so card ids in actions sent through it use
 * that form.
 */
export function viaReducer(state: GameState, actor: string, action: GameAction, ctx: ApplyCtx = ONLINE): HandlerResult {
  deepFreeze(state);
  deepFreeze(action);
  deepFreeze(ctx);
  const r = applyAction(state, actor, action, ctx);
  return r.ok ? r.state : { illegal: r.reason };
}

// Asserts a legal result and returns the new state.
export function ok(r: HandlerResult): GameState {
  if (isIllegal(r)) throw new Error(`expected a legal action, got illegal: ${r.illegal}`);
  return r;
}

export function expectIllegal(r: HandlerResult, reason?: RegExp): void {
  expect(isIllegal(r), 'expected the action to be rejected').toBe(true);
  if (reason && isIllegal(r)) expect(r.illegal).toMatch(reason);
}

export function player(state: GameState, uid: string): PlayerGameState {
  return getPlayerState(state, uid);
}

export const ids = (cards: CardInstance[]): string[] => cards.map(c => c.id);
