// Merges the family handler tables into one table for the reducer.
// Throws at load time if two families register the same action.
import type { ActionType, HandlerTable } from './types';
import { turnHandlers } from './turn';
import { priorityHandlers } from './priority';
import { combatHandlers } from './combat';
import { playsHandlers } from './plays';
import { ancientsHandlers } from './ancients';
import { ritualsHandlers } from './rituals';
import { abilitiesHandlers } from './abilities';
import { sacrificeHandlers } from './sacrifice';
import { discardHandlers } from './discard';
import { concedeHandlers } from './concede';

export function buildRegistry(families: Record<string, HandlerTable>): HandlerTable {
  const out: Record<string, unknown> = {};
  const owner: Record<string, string> = {};
  for (const [family, table] of Object.entries(families)) {
    for (const t of Object.keys(table) as ActionType[]) {
      if (owner[t]) throw new Error(`action ${t} is registered by both ${owner[t]} and ${family}`);
      owner[t] = family;
      out[t] = table[t];
    }
  }
  return out as HandlerTable;
}

export const HANDLERS: HandlerTable = buildRegistry({
  turn: turnHandlers,
  priority: priorityHandlers,
  combat: combatHandlers,
  plays: playsHandlers,
  ancients: ancientsHandlers,
  rituals: ritualsHandlers,
  abilities: abilitiesHandlers,
  sacrifice: sacrificeHandlers,
  discard: discardHandlers,
  concede: concedeHandlers,
});
