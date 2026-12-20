import { describe, expect, it } from 'vitest';
import { ACTION_FAMILIES } from '../../src/game/actions/types';
import { buildRegistry, HANDLERS } from '../../src/game/actions/registry';
import { turnHandlers } from '../../src/game/actions/turn';
import { priorityHandlers } from '../../src/game/actions/priority';
import { combatHandlers } from '../../src/game/actions/combat';
import { playsHandlers } from '../../src/game/actions/plays';
import { ancientsHandlers } from '../../src/game/actions/ancients';
import { ritualsHandlers } from '../../src/game/actions/rituals';
import { abilitiesHandlers } from '../../src/game/actions/abilities';
import { sacrificeHandlers } from '../../src/game/actions/sacrifice';
import { discardHandlers } from '../../src/game/actions/discard';
import { concedeHandlers } from '../../src/game/actions/concede';

const TABLES = {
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
} as const;

describe('action registry', () => {
  it('lists each of the 27 action types in exactly one family', () => {
    const all = Object.values(ACTION_FAMILIES).flat();
    expect(all).toHaveLength(27);
    expect(new Set(all).size).toBe(27);
  });

  it('each family registers only its own actions', () => {
    for (const [family, table] of Object.entries(TABLES)) {
      const allowed = new Set<string>(ACTION_FAMILIES[family as keyof typeof ACTION_FAMILIES]);
      for (const t of Object.keys(table)) expect(allowed.has(t), `${family} registers ${t}`).toBe(true);
    }
  });

  it('rejects a duplicate registration', () => {
    const h = () => ({ illegal: 'x' });
    expect(() => buildRegistry({ a: { endTurn: h }, b: { endTurn: h } })).toThrow(/registered by both/);
  });

  it('builds the merged table', () => {
    expect(HANDLERS).toBeTypeOf('object');
  });

  // Turned on by the integrate agent once reduce-a and reduce-b are merged.
  it.skipIf(process.env.PHASE0_ALL_HANDLERS !== '1')('has a handler for every action type', () => {
    for (const t of Object.values(ACTION_FAMILIES).flat()) expect(HANDLERS[t], t).toBeTypeOf('function');
  });
});
