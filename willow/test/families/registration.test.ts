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
import { MODES, P1, P2, STRANGER, card, expectIllegal, game, ok, viaReducer, type Setup } from './fixtures';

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

// One legal action per type, with the state it needs.
const land = (id: string) => card(id, 'landscape');
const SAMPLES: Record<string, { setup: Setup; action: GameAction }> = {
  playCard: { setup: { p1: { hand: [land('c1')] } }, action: { t: 'playCard', cardId: 'c1' } },
  selectAncient: {
    setup: { started: false, p1: { ancient: null }, p2: { ancient: null } },
    action: { t: 'selectAncient', defId: 'misty_isle' },
  },
  reselectAncient: { setup: { p1: { needsNewAncient: true } }, action: { t: 'reselectAncient', defId: 'misty_isle' } },
  useAncient: { setup: {}, action: { t: 'useAncient' } },
  recycle: { setup: { p2: { hand: [card('c1', 'insect')] }, patch: { pendingRecycle: { uid: P1 } } }, action: { t: 'recycle', cardId: 'c1' } },
  exileCancel: { setup: { p1: { hand: [card('c1', 'cancel')] } }, action: { t: 'exileCancel', cardId: 'c1' } },
  ritualAdd: { setup: { p1: { battlefield: [land('c1')] } }, action: { t: 'ritualAdd', cardId: 'c1' } },
  ritualRemove: { setup: { p1: { ritualZone: [land('c1')] } }, action: { t: 'ritualRemove', cardId: 'c1' } },
  ritualDraw: { setup: { p1: { ritualZone: [land('c1'), land('c2')] } }, action: { t: 'ritualDraw' } },
  ritualForm: { setup: { p1: { ritualZone: [land('c1'), land('c2'), card('c3', 'ignite'), card('c4', 'merfolk')] } }, action: { t: 'ritualForm' } },
  resolveRitualTarget: {
    setup: { patch: { pendingRitualTarget: { ritualName: 'Ignite Surge', uid: P1, igniteBoost: 1 } } },
    action: { t: 'resolveRitualTarget', target: 'opponent' },
  },
  cancelRitualTarget: {
    setup: { patch: { pendingRitualTarget: { ritualName: 'Flock Control', uid: P1 } } },
    action: { t: 'cancelRitualTarget' },
  },
  cultivate: {
    setup: { p1: { yard: [card('c1', 'insect')], battlefield: [card('c2', 'insect')] } },
    action: { t: 'cultivate', yardBeingId: 'c1', sacrificeIds: ['c2'] },
  },
  study: {
    setup: { p1: { yard: [card('c1', 'ignite')], battlefield: [land('c2')] } },
    action: { t: 'study', yardSpellId: 'c1', sacrificeIds: ['c2'], target: 'opponent' },
  },
  evolve: { setup: { p1: { battlefield: [land('c1')] } }, action: { t: 'evolve', wp: 1, landscapeId: 'c1' } },
  nourish: {
    setup: { p1: { battlefield: [card('c1', 'insect')], yard: [land('c2')] } },
    action: { t: 'nourish', beingId: 'c1', yardLandscapeId: 'c2' },
  },
  lastBreath: {
    setup: { p1: { yard: Array.from({ length: 10 }, (_, i) => card(`c${i + 1}`, 'insect')) } },
    action: { t: 'lastBreath' },
  },
  sacrificeLandscape: { setup: { p1: { battlefield: [land('c1')] } }, action: { t: 'sacrificeLandscape', cardId: 'c1' } },
  sacAncientAndLandscapes: {
    setup: { p1: { battlefield: [land('c1'), land('c2')], deck: [card('c3', 'grow')] } },
    action: { t: 'sacAncientAndLandscapes', landscapeIds: ['c1', 'c2'] },
  },
  discard: {
    setup: { p1: { hand: [card('c1', 'insect')] }, patch: { pendingDiscard: { uid: P1, n: 1 } } },
    action: { t: 'discard', cardId: 'c1' },
  },
  discardThree: {
    setup: { p1: { hand: ['c1', 'c2', 'c3'].map((id) => card(id, 'insect')) } },
    action: { t: 'discardThree', cardIds: ['c1', 'c2', 'c3'] },
  },
  concede: { setup: {}, action: { t: 'concede' } },
};

const EACH = MODES.flatMap(([m, ctx]) => MY_ACTIONS.map(t => [m, t, ctx] as const));

describe('the table of moves', () => {
  it.each(Object.entries(MINE))('%s registers exactly its ACTION_FAMILIES list', (family, table) => {
    expect(Object.keys(table).sort()).toEqual([...ACTION_FAMILIES[family as keyof typeof MINE]].sort());
    for (const fn of Object.values(table)) expect(fn).toBeTypeOf('function');
  });

  it('holds these handlers, and the samples cover them', () => {
    for (const t of MY_ACTIONS) expect(HANDLERS[t], t).toBe(MINE[familyOf(t)][t]);
    expect(Object.keys(SAMPLES).sort()).toEqual([...MY_ACTIONS].sort());
  });
});

function familyOf(t: ActionType): keyof typeof MINE {
  return (Object.keys(MINE) as (keyof typeof MINE)[]).find(f => (ACTION_FAMILIES[f] as readonly string[]).includes(t))!;
}

// Through the reducer: a stranger and a finished game never come to a handler.
describe('every one of these moves', () => {
  it.each(EACH)('%s: %s is legal in its sample state and leaves the frozen input unchanged', (_m, t, ctx) => {
    const s = game(SAMPLES[t].setup);
    const before = structuredClone(s);
    const next = ok(viaReducer(s, P1, SAMPLES[t].action, ctx));
    expect(next).not.toBe(s);
    expect(s).toEqual(before);
    expect(Object.isFrozen(s) && Object.isFrozen(s.p1State.hand)).toBe(true);
  });

  it.each(EACH)('%s: %s is refused to a stranger', (_m, t, ctx) => {
    expectIllegal(viaReducer(game(SAMPLES[t].setup), STRANGER, SAMPLES[t].action, ctx), /not a player/);
  });

  it.each(EACH)('%s: %s is refused once the game is won or aborted', (_m, t, ctx) => {
    const { setup, action } = SAMPLES[t];
    expectIllegal(viaReducer(game({ ...setup, patch: { ...setup.patch, winner: P2 } }), P1, action, ctx), /the game is over/);
    expectIllegal(viaReducer(game({ ...setup, patch: { ...setup.patch, aborted: { why: 'desync' } } }), P1, action, ctx), /aborted/);
  });
});
