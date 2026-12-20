import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { ApplyCtx, GameAction } from '../../src/game/actions/types';
import {
  MODES, P1, P2,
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
const eachOf = (names: string[]) => MODES.flatMap(([m, ctx]) => names.map(n => [m, n, ctx] as const));
const EACH = eachOf(Object.keys(LEGAL));
const PLAY_PHASE = eachOf(['cultivate', 'evolve', 'nourish']);
const WITH_PRIORITY = eachOf(['study', 'lastBreath']);

describe('abilities: when they can be used', () => {
  it.each(EACH)('%s: %s is legal on your own turn, with priority, in a main phase, stack empty', (_m, name, ctx) => {
    ok(act(scenario(name), P1, LEGAL[name].action, ctx));
    ok(act(scenario(name, { phase: 'play2' }), P1, LEGAL[name].action, ctx));
  });

  it.each(EACH)('%s: %s is rejected without priority', (_m, name, ctx) => {
    expectIllegal(act(scenario(name, { priority: P2 }), P1, LEGAL[name].action, ctx), /priority/);
  });

  it.each(PLAY_PHASE)("%s: %s is rejected on the opponent's turn, even holding priority", (_m, name, ctx) => {
    expectIllegal(act(scenario(name, { turn: P2, priority: P1 }), P1, LEGAL[name].action, ctx), /own turn/);
  });

  it.each(PLAY_PHASE)('%s: %s is rejected outside a main phase', (_m, name, ctx) => {
    expectIllegal(act(scenario(name, { phase: 'combat', combatStep: 'pre' }), P1, LEGAL[name].action, ctx), /main phase/);
    expectIllegal(act(scenario(name, { phase: 'draw' }), P1, LEGAL[name].action, ctx), /main phase/);
  });

  it.each(PLAY_PHASE)('%s: %s is rejected while cards are on the stack', (_m, name, ctx) => {
    expectIllegal(act(scenario(name, STACKED), P1, LEGAL[name].action, ctx), /stack/);
  });

  it.each(WITH_PRIORITY)("%s: %s is legal whenever you hold priority: on the opponent's turn, in combat, over cards on the stack", (_m, name, ctx) => {
    const moments: Setup[] = [
      { turn: P2, priority: P1 },
      { phase: 'combat', combatStep: 'pre-damage' },
      { phase: 'end' },
      STACKED,
    ];
    for (const moment of moments) ok(act(scenario(name, moment), P1, LEGAL[name].action, ctx));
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

  it.each(MODES)('%s: rejects a power mismatch', (_m, ctx) => {
    const s = scenario('cultivate');
    expectIllegal(act(s, P1, { t: 'cultivate', yardBeingId: 'p1-y-merfolk', sacrificeIds: ['p1-insect-1'] }, ctx));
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

/** Each of these players passes, one after the other. */
const passes = (s: GameState, uids: string[], ctx: ApplyCtx): GameState =>
  uids.reduce((x, uid) => ok(act(x, uid, { t: 'passPriority' }, ctx)), s);

describe('study', () => {
  it.each(MODES)('%s: the yard spell goes on the stack, its price is paid at once, and it leaves the game once it has resolved', (_m, ctx) => {
    const cast = ok(act(scenario('study'), P1, LEGAL.study.action, ctx));
    expect(cast.stack).toMatchObject([{ cardInstanceId: 'p1-y-ignite', cardDefId: 'ignite', playerId: P1, target: 'opponent', studied: true }]);
    expect([player(cast, P1).willPower, player(cast, P2).willPower]).toEqual([23, 25]);
    expect([ids(player(cast, P1).limbo), ids(player(cast, P1).yard)]).toEqual([['p1-y-ignite'], ['p1-land-1']]);
    expect(cast.stackHistoryPlays).toEqual([{ defId: 'ignite', playerId: P1 }]);
    expect(cast.priorityPlayer).toBe(P2); // who may answer it

    const done = passes(cast, [P2, P1], ctx);
    expect([player(done, P1).willPower, player(done, P2).willPower]).toEqual([23, 23]);
    expect([ids(player(done, P1).exile), ids(player(done, P1).yard)]).toEqual([['p1-y-ignite'], ['p1-land-1']]);
  });

  it.each(MODES)('%s: a studied spell that a Cancel takes leaves the game too', (_m, ctx) => {
    const cast = ok(act(scenario('study', { p2: { hand: [card('p2-cancel', 'cancel', P2)] } }), P1, LEGAL.study.action, ctx));
    const answered = ok(act(cast, P2, { t: 'playCard', cardId: 'p2-cancel', target: cast.stack[0].id }, ctx));
    const done = passes(answered, [P1, P2], ctx);
    expect(player(done, P2).willPower).toBe(22); // the Cancel's price, and no Ignite
    expect([ids(player(done, P1).exile), ids(player(done, P1).yard)]).toEqual([['p1-y-ignite'], ['p1-land-1']]);
  });

  // A being is worth its power, a landscape 1. A Spike costs 3.
  it.each(MODES)('%s: takes cards that are worth exactly what the spell costs', (_m, ctx) => {
    const s = game({
      p1: {
        yard: [card('p1-y-spike', 'spike', P1)],
        battlefield: [...lands(P1, 4), card('p1-insect', 'insect', P1), card('p1-merfolk', 'merfolk', P1), card('p1-pondus', 'pondus', P1), card('p1-cephalodon', 'cephalodon', P1)],
      },
    });
    const study = (...sacrificeIds: string[]) => act(s, P1, { t: 'study', yardSpellId: 'p1-y-spike', sacrificeIds, target: 'opponent' }, ctx);
    for (const price of [['p1-pondus'], ['p1-merfolk', 'p1-insect'], ['p1-land-1', 'p1-merfolk'], ['p1-land-1', 'p1-land-2', 'p1-land-3']]) {
      expect(player(ok(study(...price)), P1).willPower, price.join()).toBe(19);
    }
    for (const wrong of [['p1-land-1'], ['p1-merfolk'], ['p1-cephalodon'], ['p1-pondus', 'p1-land-1'], ['p1-land-1', 'p1-land-2', 'p1-land-3', 'p1-land-4']]) {
      expectIllegal(study(...wrong), /those sacrifices/);
    }
  });

  it.each(MODES)('%s: an Ignite or a Spike needs its target, as from the hand', (_m, ctx) => {
    expectIllegal(act(scenario('study'), P1, { t: 'study', yardSpellId: 'p1-y-ignite', sacrificeIds: ['p1-land-1'] }, ctx), /choose a target/);
  });

  it.each(MODES)('%s: its damage counts at once: whoever it brings to 0 WP has lost before the spell resolves', (_m, ctx) => {
    const poor = game({ p1: { ...LEGAL.study.p1, willPower: 2 } });
    const next = ok(act(poor, P1, LEGAL.study.action, ctx));
    expect([next.winner, next.endReason, next.stack.length, player(next, P2).willPower]).toEqual([P2, 'life', 0, 25]);
    expect(ids(player(next, P1).exile)).toEqual(['p1-y-ignite']);
  });

  it.each(MODES)('%s: rejects a target that the spell does not take', (_m, ctx) => {
    const s = scenario('study', { p2: { battlefield: [card('p2-land', 'landscape', P2)] } });
    expectIllegal(act(s, P1, { t: 'study', yardSpellId: 'p1-y-ignite', sacrificeIds: ['p1-land-1'], target: 'p2-land' }, ctx), /target the opponent/);
    const grow = game({ p1: { yard: [card('p1-y-grow', 'grow', P1)], battlefield: lands(P1, 3), deck: lands(P1, 1) } });
    const growAt: GameAction = { t: 'study', yardSpellId: 'p1-y-grow', sacrificeIds: ['p1-land-1', 'p1-land-2', 'p1-land-3'], target: 'opponent' };
    expectIllegal(act(grow, P1, growAt, ctx), /no target/);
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

  it.each(MODES)('%s: rejects no WP, or more than you can spend', (_m, ctx) => {
    for (const wp of [0, 3]) {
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

  it.each(MODES)('%s: over the stack it helps whoever has paid their last WP, and a pass from before it no longer counts', (_m, ctx) => {
    const s = game({ p1: { hand: [card('p1-h-ignite', 'ignite', P1)], yard: yardOf(10), willPower: 1 } });
    const cast = ok(act(s, P1, { t: 'playCard', cardId: 'p1-h-ignite', target: 'opponent' }, ctx));
    expect(player(cast, P1).willPower).toBe(0);
    const saved = ok(act(passes(cast, [P2], ctx), P1, { t: 'lastBreath' }, ctx));
    expect([player(saved, P1).willPower, saved.priorityPlayer, saved.stack.length]).toEqual([1, P1, 1]);
    // My pass goes to the opponent again, and theirs resolves the Ignite: nobody is at 0 WP then.
    const mine = passes(saved, [P1], ctx);
    expect([mine.priorityPlayer, mine.stack.length]).toEqual([P2, 1]);
    const done = passes(mine, [P2], ctx);
    expect([done.winner, player(done, P1).willPower, player(done, P2).willPower]).toEqual([undefined, 1, 23]);
  });

  it.each(MODES)('%s: rejects a yard of nine', (_m, ctx) => {
    expectIllegal(act(game({ p1: { yard: yardOf(9) } }), P1, { t: 'lastBreath' }, ctx), /ten cards/);
  });
});
