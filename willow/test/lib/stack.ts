// The stack in tests: its plays as the engine writes them down, and both players passing until it is empty.
import { applyAction } from '../../src/game/reducer';
import type { ApplyCtx } from '../../src/game/actions/types';
import type { GameEvent } from '../../src/game/events';
import type { GameState, StackEntry, StackPlay } from '../../src/types';

/** The plays that put these cards on the stack (engine.ts putOnStack). */
export const playsOf = (stack: readonly StackEntry[]): StackPlay[] =>
  stack.map(({ id, cardDefId, playerId, paid, target }) => ({ id, defId: cardDefId, playerId, paid, ...(target !== undefined && { target }) }));

export interface Resolved {
  state: GameState;
  /** The events of every pass, in their order. */
  events: GameEvent[];
}

/** Whoever has priority passes. Throws when the rules refuse it. */
export function pass(state: GameState, ctx: ApplyCtx): Resolved {
  const r = applyAction(state, state.priorityPlayer, { t: 'passPriority' }, ctx);
  if (!r.ok) throw new Error(`a pass by ${state.priorityPlayer} was refused: ${r.reason}`);
  return { state: r.state, events: r.events };
}

/** Both players pass over the stack: its top card resolves. */
export function resolveTop(state: GameState, ctx: ApplyCtx): Resolved {
  const first = pass(state, ctx);
  if (first.state.stack.length !== state.stack.length) return first; // the other one had passed already
  const second = pass(first.state, ctx);
  return { state: second.state, events: [...first.events, ...second.events] };
}

/** Both players do nothing but pass until no card is left on the stack, or the game is over: each card resolves in turn. */
export function resolveAll(state: GameState, ctx: ApplyCtx): Resolved {
  let out: Resolved = { state, events: [] };
  while (out.state.stack.length > 0 && !out.state.winner) {
    const next = pass(out.state, ctx);
    out = { state: next.state, events: [...out.events, ...next.events] };
  }
  return out;
}
