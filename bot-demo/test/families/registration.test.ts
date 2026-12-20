import { describe, expect, it } from 'vitest';
import { ACTION_FAMILIES, type ActionType, type GameAction } from '../../src/game/actions/types';
import { HANDLERS } from '../../src/game/actions/registry';
import { playsHandlers } from '../../src/game/actions/plays';
import { ancientsHandlers } from '../../src/game/actions/ancients';
import { ritualsHandlers } from '../../src/game/actions/rituals';
import { abilitiesHandlers } from '../../src/game/actions/abilities';
import { sacrificeHandlers } from '../../src/game/actions/sacrifice';
import { discardHandlers } from '../../src/game/actions/discard';
import { concedeHandlers } from '../../src/game/actions/concede';
import {
  MODES, P1, P2, STRANGER,
  act, card, expectIllegal, game, isIllegal, lands, ok,
  type Setup,
} from './fixtures';

const MINE = {
  plays: playsHandlers,
  ancients: ancientsHandlers,
  rituals: ritualsHandlers,
  abilities: abilitiesHandlers,
  sacrifice: sacrificeHandlers,
  discard: discardHandlers,
  concede: concedeHandlers,
} as const;

const MY_ACTIONS = Object.keys(MINE).flatMap(f => ACTION_FAMILIES[f as keyof typeof MINE]) as ActionType[];

// One action per type that is legal in both modes, with the state it needs.
const SAMPLES: Record<string, { setup: Setup; action: GameAction }> = {
  playCard: { setup: { p1: { hand: [card('p1-h-land', 'landscape', P1)] } }, action: { t: 'playCard', cardId: 'p1-h-land' } },
  selectAncient: {
    setup: { started: false, phase: 'replenish', p1: { ancient: null }, p2: { ancient: null } },
    action: { t: 'selectAncient', defId: 'misty_isle' },
  },
  reselectAncient: { setup: { p1: { needsNewAncient: true } }, action: { t: 'reselectAncient', defId: 'misty_isle' } },
  useAncient: { setup: {}, action: { t: 'useAncient' } },
  ritualAdd: { setup: { p1: { battlefield: lands(P1, 1) } }, action: { t: 'ritualAdd', cardId: 'p1-land-1' } },
  ritualRemove: { setup: { p1: { ritualZone: [card('p1-rz', 'landscape', P1)] } }, action: { t: 'ritualRemove', cardId: 'p1-rz' } },
  resolveRitualTarget: {
    setup: { patch: { pendingRitualTarget: { ritualName: 'Ignite Surge', uid: P1, igniteBoost: 1 } } },
    action: { t: 'resolveRitualTarget', target: 'opponent' },
  },
  cancelRitualTarget: {
    setup: { patch: { pendingRitualTarget: { ritualName: 'Flock Control', uid: P1 } } },
    action: { t: 'cancelRitualTarget' },
  },
  cultivate: {
    setup: { p1: { yard: [card('p1-y-insect', 'insect', P1)], battlefield: [card('p1-insect', 'insect', P1)] } },
    action: { t: 'cultivate', yardBeingId: 'p1-y-insect', sacrificeIds: ['p1-insect'] },
  },
  study: {
    setup: { p1: { yard: [card('p1-y-ignite', 'ignite', P1)], battlefield: lands(P1, 1) } },
    action: { t: 'study', yardSpellId: 'p1-y-ignite', sacrificeIds: ['p1-land-1'], target: 'opponent' },
  },
  evolve: { setup: { p1: { battlefield: lands(P1, 1) } }, action: { t: 'evolve', wp: 1, landscapeId: 'p1-land-1' } },
  nourish: {
    setup: { p1: { battlefield: [card('p1-insect', 'insect', P1)], yard: [card('p1-y-land', 'landscape', P1)] } },
    action: { t: 'nourish', beingId: 'p1-insect', yardLandscapeId: 'p1-y-land' },
  },
  lastBreath: {
    setup: { p1: { yard: Array.from({ length: 10 }, (_, i) => card(`p1-y-${i}`, 'insect', P1)) } },
    action: { t: 'lastBreath' },
  },
  sacrificeAncient: { setup: {}, action: { t: 'sacrificeAncient' } },
  sacrificeLandscape: { setup: { p1: { battlefield: lands(P1, 1) } }, action: { t: 'sacrificeLandscape', cardId: 'p1-land-1' } },
  sacAncientAndLandscapes: {
    setup: { p1: { battlefield: lands(P1, 2), deck: [card('p1-d-1', 'grow', P1)] } },
    action: { t: 'sacAncientAndLandscapes', landscapeIds: ['p1-land-1', 'p1-land-2'] },
  },
  discard: {
    setup: { p1: { hand: [card('p1-h-1', 'insect', P1)] }, patch: { pendingDiscard: { uid: P1, n: 1 } } },
    action: { t: 'discard', cardId: 'p1-h-1' },
  },
  concede: { setup: {}, action: { t: 'concede' } },
};

const EACH = MODES.flatMap(([m, ctx]) => MY_ACTIONS.map(t => [m, t, ctx] as const));

describe('reduce-b registration', () => {
  it.each(Object.entries(MINE))('%s registers exactly its ACTION_FAMILIES list', (family, table) => {
    expect(Object.keys(table).sort()).toEqual([...ACTION_FAMILIES[family as keyof typeof MINE]].sort());
    for (const fn of Object.values(table)) expect(fn).toBeTypeOf('function');
  });

  it('the merged table holds all 18 reduce-b handlers, and the samples cover them', () => {
    expect(MY_ACTIONS).toHaveLength(18);
    for (const t of MY_ACTIONS) expect(HANDLERS[t], t).toBe(MINE[familyOf(t)][t]);
    expect(Object.keys(SAMPLES).sort()).toEqual([...MY_ACTIONS].sort());
  });
});

function familyOf(t: ActionType): keyof typeof MINE {
  return (Object.keys(MINE) as (keyof typeof MINE)[]).find(f => (ACTION_FAMILIES[f] as readonly string[]).includes(t))!;
}

describe('every reduce-b action', () => {
  it.each(EACH)('%s: %s is legal in its sample state and leaves the frozen input unchanged', (_m, t, ctx) => {
    const s = game(SAMPLES[t].setup);
    const before = structuredClone(s);
    const next = ok(act(s, P1, SAMPLES[t].action, ctx));
    expect(next).not.toBe(s);
    expect(s).toEqual(before);
    expect(Object.isFrozen(s) && Object.isFrozen(s.p1State.hand)).toBe(true);
  });

  it.each(EACH)('%s: %s is rejected for a stranger', (_m, t, ctx) => {
    expectIllegal(act(game(SAMPLES[t].setup), STRANGER, SAMPLES[t].action, ctx), /not a player/);
  });

  it.each(EACH)('%s: %s is rejected once the game is won or aborted', (_m, t, ctx) => {
    const { setup, action } = SAMPLES[t];
    expectIllegal(act(game({ ...setup, patch: { ...setup.patch, winner: P2 } }), P1, action, ctx), /over/);
    expectIllegal(act(game({ ...setup, patch: { ...setup.patch, aborted: { why: 'desync' } } }), P1, action, ctx), /over/);
  });

  // parseAction is the real filter; the handlers must still never throw.
  const MALFORMED: Record<string, unknown>[] = [
    { t: 'playCard' }, { t: 'playCard', cardId: 5 }, { t: 'playCard', cardId: 'p1-h-wasp', pay: null },
    { t: 'playCard', cardId: 'p1-h-wasp', pay: 'x' }, { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'discard' } },
    { t: 'playCard', cardId: 'p1-h-ignite', target: { id: 1 } },
    { t: 'selectAncient' }, { t: 'selectAncient', defId: null }, { t: 'reselectAncient', defId: {} },
    { t: 'useAncient', target: 5 }, { t: 'ritualAdd' }, { t: 'ritualRemove', cardId: [] },
    { t: 'resolveRitualTarget', target: null }, { t: 'cultivate', yardBeingId: 'p1-y-insect', sacrificeIds: null },
    { t: 'cultivate', sacrificeIds: [1, 2] }, { t: 'study', yardSpellId: 'p1-y-ignite', sacrificeIds: 'x', target: 5 },
    { t: 'study', yardSpellId: 'p1-y-ignite' }, { t: 'evolve', wp: '1', landscapeId: 'p1-land-1' }, { t: 'evolve' },
    { t: 'nourish', beingId: null }, { t: 'sacAncientAndLandscapes' }, { t: 'sacAncientAndLandscapes', landscapeIds: [1, 2] },
    { t: 'discard', cardId: null },
  ];
  const messy = () => game({
    p1: {
      hand: [card('p1-h-wasp', 'wasp', P1), card('p1-h-ignite', 'ignite', P1)],
      battlefield: lands(P1, 3), yard: [card('p1-y-insect', 'insect', P1), card('p1-y-ignite', 'ignite', P1)],
      needsNewAncient: true,
    },
    patch: { pendingRitualTarget: { ritualName: 'Flock Control', uid: P1 }, pendingDiscard: { uid: P1, n: 1 } },
  });

  it.each(MODES.flatMap(([m, ctx]) => MALFORMED.map(a => [m, JSON.stringify(a), a, ctx] as const)))(
    '%s: malformed %s does not throw',
    (_m, _label, action, ctx) => {
      const r = act(messy(), P1, action as unknown as GameAction, ctx);
      expect(isIllegal(r) || typeof (r as { p1State?: unknown }).p1State === 'object').toBe(true);
    },
  );
});
