import { describe, expect, it } from 'vitest';
import type { GameAction } from '../../src/game/actions/types';
import {
  LOCAL, MODES, ONLINE, P1, P2, STRANGER,
  act, card, expectIllegal, game, ids, lands, ok, player,
  type Setup, type Side,
} from './fixtures';

const yardOf = (n: number) => Array.from({ length: n }, (_, i) => card(`p1-y-${i}`, 'insect', P1));

// One legal setup per ability: P1's own turn, play1, P1 holds priority, empty stack.
const LEGAL: Record<string, { p1: Side; action: GameAction }> = {
  cultivate: {
    p1: { yard: [card('p1-y-merfolk', 'merfolk', P1)], battlefield: [card('p1-insect-1', 'insect', P1), card('p1-insect-2', 'insect', P1)] },
    action: { t: 'cultivate', yardBeingId: 'p1-y-merfolk', sacrificeIds: ['p1-insect-1', 'p1-insect-2'] },
  },
  study: {
    p1: { yard: [card('p1-y-ignite', 'ignite', P1)], battlefield: lands(P1, 1) },
    action: { t: 'study', yardSpellId: 'p1-y-ignite', sacrificeIds: ['p1-land-1'], target: 'opponent' },
  },
  evolve: {
    p1: { battlefield: lands(P1, 2) },
    action: { t: 'evolve', wp: 2, landscapeId: 'p1-land-1' },
  },
  nourish: {
    p1: { battlefield: [card('p1-merfolk', 'merfolk', P1)], yard: [card('p1-y-land', 'landscape', P1)] },
    action: { t: 'nourish', beingId: 'p1-merfolk', yardLandscapeId: 'p1-y-land' },
  },
  lastBreath: {
    p1: { yard: yardOf(10) },
    action: { t: 'lastBreath' },
  },
};

const STACKED: Setup = {
  p2: { limbo: [card('p2-merfolk', 'merfolk', P2)] },
  patch: { stack: [{ id: 'st1', cardInstanceId: 'p2-merfolk', cardDefId: 'merfolk', playerId: P2 }] },
};

const scenario = (name: string, setup: Setup = {}) => game({ ...setup, p1: LEGAL[name].p1, p2: setup.p2 });
const NAMES = Object.keys(LEGAL);
const EACH = MODES.flatMap(([m, ctx]) => NAMES.map(n => [m, n, ctx] as const));

describe('abilities: the Rituals-menu gate', () => {
  it.each(EACH)('%s: %s is legal on your own turn, with priority, in a main phase, stack empty', (_m, name, ctx) => {
    ok(act(scenario(name), P1, LEGAL[name].action, ctx));
    ok(act(scenario(name, { phase: 'play2' }), P1, LEGAL[name].action, ctx));
  });

  it.each(EACH)('%s: %s is rejected without priority', (_m, name, ctx) => {
    expectIllegal(act(scenario(name, { priority: P2 }), P1, LEGAL[name].action, ctx), /priority/);
  });

  it.each(EACH)("%s: %s is rejected on the opponent's turn, even holding priority", (_m, name, ctx) => {
    expectIllegal(act(scenario(name, { turn: P2, priority: P1 }), P1, LEGAL[name].action, ctx), /own turn/);
  });

  it.each(EACH)('%s: %s is rejected outside a main phase', (_m, name, ctx) => {
    expectIllegal(act(scenario(name, { phase: 'combat', combatStep: 'pre' }), P1, LEGAL[name].action, ctx), /main phase/);
    expectIllegal(act(scenario(name, { phase: 'draw' }), P1, LEGAL[name].action, ctx), /main phase/);
  });

  it.each(EACH)('%s: %s is rejected while cards are on the stack', (_m, name, ctx) => {
    expectIllegal(act(scenario(name, STACKED), P1, LEGAL[name].action, ctx), /stack/);
  });

  it.each(EACH)('%s: %s is rejected for a stranger and after the game ends', (_m, name, ctx) => {
    expectIllegal(act(scenario(name), STRANGER, LEGAL[name].action, ctx), /not a player/);
    expectIllegal(act(scenario(name, { patch: { winner: P2 } }), P1, LEGAL[name].action, ctx), /over/);
  });
});

describe('cultivate', () => {
  it.each(MODES)('%s: summons the yard being tapped and sends the sacrifices to the yard', (_m, ctx) => {
    const next = ok(act(scenario('cultivate'), P1, LEGAL.cultivate.action, ctx));
    expect(player(next, P1).battlefield).toEqual([
      card('p1-y-merfolk', 'merfolk', P1, { exhausted: true, summonedThisTurn: true }),
    ]);
    expect(ids(player(next, P1).yard)).toEqual(['p1-insect-1', 'p1-insect-2']);
  });

  it.each(MODES)('%s: rejects a power mismatch, a repeated sacrifice and malformed ids', (_m, ctx) => {
    const s = scenario('cultivate');
    expectIllegal(act(s, P1, { t: 'cultivate', yardBeingId: 'p1-y-merfolk', sacrificeIds: ['p1-insect-1'] }, ctx));
    // The engine alone would count one insect twice and copy it into the yard twice.
    expectIllegal(act(s, P1, { t: 'cultivate', yardBeingId: 'p1-y-merfolk', sacrificeIds: ['p1-insect-1', 'p1-insect-1'] }, ctx), /distinct/);
    const bad = { t: 'cultivate', yardBeingId: 'p1-y-merfolk', sacrificeIds: 'p1-insect-1' } as unknown as GameAction;
    expectIllegal(act(s, P1, bad, ctx), /distinct/);
  });

  it.each(MODES)("%s: rejects the opponent's yard being or beings", (_m, ctx) => {
    const s = game({
      p1: { battlefield: [card('p1-insect-1', 'insect', P1), card('p1-insect-2', 'insect', P1)] },
      p2: { yard: [card('p2-y-merfolk', 'merfolk', P2)], battlefield: [card('p2-merfolk', 'merfolk', P2)] },
    });
    expectIllegal(act(s, P1, { t: 'cultivate', yardBeingId: 'p2-y-merfolk', sacrificeIds: ['p1-insect-1', 'p1-insect-2'] }, ctx));
    const own = scenario('cultivate', { p2: { battlefield: [card('p2-merfolk', 'merfolk', P2)] } });
    expectIllegal(act(own, P1, { t: 'cultivate', yardBeingId: 'p1-y-merfolk', sacrificeIds: ['p2-merfolk'] }, ctx));
  });
});

describe('study', () => {
  it.each(MODES)('%s: casts the yard spell, exiles it and costs twice its WP', (_m, ctx) => {
    const next = ok(act(scenario('study'), P1, LEGAL.study.action, ctx));
    expect(player(next, P2).willPower).toBe(23);
    expect(player(next, P1).willPower).toBe(23);
    expect(ids(player(next, P1).exile)).toEqual(['p1-y-ignite']);
    expect(ids(player(next, P1).yard)).toEqual(['p1-land-1']);
  });

  it.each(MODES)('%s: rejects too few sacrifices and a repeated one', (_m, ctx) => {
    const s = game({ p1: { yard: [card('p1-y-spike', 'spike', P1)], battlefield: lands(P1, 3) } });
    expectIllegal(act(s, P1, { t: 'study', yardSpellId: 'p1-y-spike', sacrificeIds: ['p1-land-1'], target: 'opponent' }, ctx));
    expectIllegal(act(s, P1, { t: 'study', yardSpellId: 'p1-y-spike', sacrificeIds: ['p1-land-1', 'p1-land-1', 'p1-land-2'], target: 'opponent' }, ctx), /distinct/);
  });

  it('no target (what the modal sends today) is legal in both modes', () => {
    for (const ctx of [LOCAL, ONLINE]) {
      const next = ok(act(scenario('study'), P1, { t: 'study', yardSpellId: 'p1-y-ignite', sacrificeIds: ['p1-land-1'] }, ctx));
      expect(player(next, P2).willPower).toBe(25);
    }
  });

  it('a target that the spell does not take: legal locally, rejected online', () => {
    const s = () => scenario('study', { p2: { battlefield: [card('p2-land', 'landscape', P2)] } });
    const atLand: GameAction = { t: 'study', yardSpellId: 'p1-y-ignite', sacrificeIds: ['p1-land-1'], target: 'p2-land' };
    ok(act(s(), P1, atLand, LOCAL));
    expectIllegal(act(s(), P1, atLand, ONLINE), /target/);
    const grow = () => game({ p1: { yard: [card('p1-y-grow', 'grow', P1)], battlefield: lands(P1, 3), deck: lands(P1, 1) } });
    const growAt: GameAction = { t: 'study', yardSpellId: 'p1-y-grow', sacrificeIds: ['p1-land-1', 'p1-land-2', 'p1-land-3'], target: 'opponent' };
    ok(act(grow(), P1, growAt, LOCAL));
    expectIllegal(act(grow(), P1, growAt, ONLINE), /no target/);
  });
});

describe('evolve', () => {
  it.each(MODES)('%s: turns the landscape into a tapped WP/WP-2 being and spends the WP', (_m, ctx) => {
    const next = ok(act(scenario('evolve'), P1, LEGAL.evolve.action, ctx));
    const bf = player(next, P1).battlefield;
    expect(bf.map(c => c.defId)).toEqual(['evolved_2', 'landscape']);
    expect(bf[0]).toMatchObject({ owner: P1, exhausted: true, summonedThisTurn: true });
    expect(player(next, P1).willPower).toBe(23);
  });

  it.each(MODES)('%s: rejects WP that is not a whole number from 1, or more than you can spend', (_m, ctx) => {
    for (const wp of [Number.NaN, 1.5, 0, -1, Number.POSITIVE_INFINITY, 3]) {
      expectIllegal(act(scenario('evolve'), P1, { t: 'evolve', wp, landscapeId: 'p1-land-1' }, ctx));
    }
    const poor = game({ p1: { battlefield: lands(P1, 2), willPower: 1 } });
    expectIllegal(act(poor, P1, { t: 'evolve', wp: 2, landscapeId: 'p1-land-1' }, ctx));
  });

  it.each(MODES)("%s: rejects a being or the opponent's landscape", (_m, ctx) => {
    const s = scenario('evolve', { p2: { battlefield: lands(P2, 1) } });
    expectIllegal(act(s, P1, { t: 'evolve', wp: 1, landscapeId: 'p2-land-1' }, ctx));
    const withBeing = game({ p1: { battlefield: [...lands(P1, 2), card('p1-merfolk', 'merfolk', P1)] } });
    expectIllegal(act(withBeing, P1, { t: 'evolve', wp: 1, landscapeId: 'p1-merfolk' }, ctx));
  });
});

describe('nourish', () => {
  it.each(MODES)('%s: sacrifices the being and returns the landscape to hand', (_m, ctx) => {
    const next = ok(act(scenario('nourish'), P1, LEGAL.nourish.action, ctx));
    expect(ids(player(next, P1).hand)).toEqual(['p1-y-land']);
    expect(ids(player(next, P1).yard)).toEqual(['p1-merfolk']);
    expect(player(next, P1).battlefield).toEqual([]);
  });

  it.each(MODES)("%s: rejects the opponent's being and a yard card that is not a landscape", (_m, ctx) => {
    const s = scenario('nourish', { p2: { battlefield: [card('p2-merfolk', 'merfolk', P2)] } });
    expectIllegal(act(s, P1, { t: 'nourish', beingId: 'p2-merfolk', yardLandscapeId: 'p1-y-land' }, ctx));
    const notLand = game({ p1: { battlefield: [card('p1-merfolk', 'merfolk', P1)], yard: [card('p1-y-grow', 'grow', P1)] } });
    expectIllegal(act(notLand, P1, { t: 'nourish', beingId: 'p1-merfolk', yardLandscapeId: 'p1-y-grow' }, ctx));
  });
});

describe('lastBreath', () => {
  it.each(MODES)('%s: exiles the yard and sets WP to 1', (_m, ctx) => {
    const next = ok(act(scenario('lastBreath'), P1, LEGAL.lastBreath.action, ctx));
    expect(player(next, P1).yard).toEqual([]);
    expect(player(next, P1).exile).toHaveLength(10);
    expect(player(next, P1).willPower).toBe(1);
  });

  it.each(MODES)('%s: rejects a yard of nine', (_m, ctx) => {
    expectIllegal(act(game({ p1: { yard: yardOf(9) } }), P1, { t: 'lastBreath' }, ctx), /ten cards/);
  });
});
