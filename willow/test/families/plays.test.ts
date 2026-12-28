import { describe, expect, it } from 'vitest';
import type { GameAction } from '../../src/game/actions/types';
import {
  MODES, P1, P2,
  act, card, expectIllegal, game, ids, lands, ok, player, viaReducer,
} from './fixtures';

const land = () => card('p1-h-land', 'landscape');
const merfolk = () => card('p1-h-merfolk', 'merfolk');
const ignite = () => card('p1-h-ignite', 'ignite');
const spike = () => card('p1-h-spike', 'spike');
const grow = () => card('p1-h-grow', 'grow');
const wasp = () => card('p1-h-wasp', 'wasp');
const insect = () => card('p1-h-insect', 'insect');
const oppMerfolk = () => card('p2-merfolk', 'merfolk');
const ownMerfolk = () => card('p1-merfolk', 'merfolk');

describe('playCard', () => {
  it.each(MODES)('%s: plays a landscape on your own turn in a main phase', (_m, ctx) => {
    const s = game({ p1: { hand: [land()] } });
    const next = ok(act(s, P1, { t: 'playCard', cardId: 'p1-h-land' }, ctx));
    expect(ids(player(next, P1).battlefield)).toEqual(['p1-h-land']);
    expect(player(next, P1).hand).toEqual([]);
    expect(next.p1LandscapesThisTurn).toBe(1);
    expect(next).not.toBe(s);
  });

  it.each(MODES)('%s: a being goes to limbo and the stack, and its player keeps priority', (_m, ctx) => {
    const s = game({ p1: { hand: [merfolk()], battlefield: lands(P1, 3) } });
    const next = ok(act(s, P1, { t: 'playCard', cardId: 'p1-h-merfolk' }, ctx));
    expect(ids(player(next, P1).limbo)).toEqual(['p1-h-merfolk']);
    expect(next.stack.map(e => e.cardInstanceId)).toEqual(['p1-h-merfolk']);
    expect(next.priorityPlayer).toBe(P1);
    expect(player(next, P1).battlefield.filter(c => c.exhausted)).toHaveLength(2);
  });

  it.each(MODES)('%s: the non-turn player holding priority may cast a spell, and keeps priority too', (_m, ctx) => {
    const s = game({ turn: P2, priority: P1, p1: { hand: [ignite()] } });
    const next = ok(act(s, P1, { t: 'playCard', cardId: 'p1-h-ignite', target: 'opponent' }, ctx));
    expect(next.stack).toHaveLength(1);
    expect(next.stack[0].target).toBe('opponent');
    expect(player(next, P1).willPower).toBe(24);
    expect(next.priorityPlayer).toBe(P1);
  });

  it.each(MODES)('%s: a spell can be cast with priority in every step where both players may act, in either turn', (_m, ctx) => {
    for (const step of [
      { phase: 'draw' }, { phase: 'play1' },
      { phase: 'combat', combatStep: 'pre' }, { phase: 'combat', combatStep: 'attacked' },
      { phase: 'combat', combatStep: 'pre-damage' }, { phase: 'combat', combatStep: 'after' },
      { phase: 'play2' }, { phase: 'end' },
    ] as const) {
      for (const turn of [P1, P2]) {
        const next = ok(act(game({ ...step, turn, priority: P1, p1: { hand: [ignite()] } }), P1,
          { t: 'playCard', cardId: 'p1-h-ignite', target: 'opponent' }, ctx));
        expect([next.stack.length, next.priorityPlayer]).toEqual([1, P1]);
      }
    }
  });

  it.each(MODES)('%s: rejects a spell, even with priority, where nobody casts anything: replenish, the attackers, the blockers, the damage choice', (_m, ctx) => {
    for (const [where, reason] of [
      [{ phase: 'replenish' }, /^not in the replenish phase$/],
      [{ phase: 'combat', combatStep: 'attackers' }, /^not while the attackers are chosen$/],
      [{ phase: 'combat', combatStep: 'blocks', turn: P2, priority: P1 }, /^not while the blockers are chosen$/],
      [{ phase: 'combat', combatStep: 'pre-damage', patch: { pendingDamageChoice: true } }, /^choose the combat damage mode first$/],
    ] as const) {
      expectIllegal(act(game({ ...where, p1: { hand: [ignite()] } }), P1, { t: 'playCard', cardId: 'p1-h-ignite', target: 'opponent' }, ctx), reason);
    }
  });

  it.each(MODES)('%s: rejects a player without priority', (_m, ctx) => {
    const s = game({ priority: P2, p1: { hand: [land()] } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p1-h-land' }, ctx), /priority/);
  });

  it.each(MODES)("%s: rejects a card from the opponent's hand", (_m, ctx) => {
    const s = game({ p2: { hand: [card('p2-h-land', 'landscape')] } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p2-h-land' }, ctx), /not in your hand/);
  });

  it.each(MODES)("%s: rejects a landscape on the opponent's turn", (_m, ctx) => {
    const s = game({ turn: P2, priority: P1, p1: { hand: [land()] } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p1-h-land' }, ctx));
  });

  it.each(MODES)('%s: rejects a being outside a main phase', (_m, ctx) => {
    const s = game({ phase: 'combat', combatStep: 'pre', p1: { hand: [merfolk()], battlefield: lands(P1, 3) } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p1-h-merfolk' }, ctx));
  });

  it.each(MODES)('%s: rejects a landscape past the per-turn limit', (_m, ctx) => {
    const s = game({ p1: { hand: [land()] }, patch: { p1LandscapesThisTurn: 3 } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p1-h-land' }, ctx));
  });

  it.each(MODES)('%s: rejects a being you cannot pay for', (_m, ctx) => {
    const s = game({ p1: { hand: [merfolk()], battlefield: lands(P1, 1) } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p1-h-merfolk' }, ctx), /cannot be played/);
  });
});

describe('playCard targets', () => {
  const targetGame = () => game({
    p1: { hand: [ignite(), spike(), grow(), land()], battlefield: [ownMerfolk()] },
    p2: { battlefield: [oppMerfolk(), card('p2-land', 'landscape')] },
  });

  it.each(MODES.flatMap(([m, ctx]) => ['opponent', P2, 'p2-merfolk', 'p1-merfolk'].map(t => [m, t, ctx] as const)))(
    '%s: Ignite at %s is legal',
    (_m, target, ctx) => {
      const next = ok(act(targetGame(), P1, { t: 'playCard', cardId: 'p1-h-ignite', target }, ctx));
      expect(next.stack[0].target).toBe(target);
    },
  );

  it.each(MODES)('%s: rejects an Ignite with no target', (_m, ctx) => {
    expectIllegal(act(targetGame(), P1, { t: 'playCard', cardId: 'p1-h-ignite' }, ctx), /choose a target/);
  });

  it.each(MODES)('%s: rejects an Ignite or a Spike at a landscape or yourself', (_m, ctx) => {
    for (const cardId of ['p1-h-ignite', 'p1-h-spike']) {
      for (const target of ['p2-land', P1]) {
        expectIllegal(act(targetGame(), P1, { t: 'playCard', cardId, target }, ctx), /target the opponent or a being/);
      }
    }
  });

  it.each(MODES)('%s: a spell at your own being hits that one', (_m, ctx) => {
    const cast = ok(act(targetGame(), P1, { t: 'playCard', cardId: 'p1-h-ignite', target: 'p1-merfolk' }, ctx));
    const done = [P1, P2].reduce((s, uid) => ok(act(s, uid, { t: 'passPriority' }, ctx)), cast);
    expect([ids(player(done, P1).yard), ids(player(done, P2).battlefield)]).toEqual([['p1-h-ignite', 'p1-merfolk'], ['p2-merfolk', 'p2-land']]);
  });

  it.each(MODES)('%s: Grow and a landscape take no target', (_m, ctx) => {
    for (const cardId of ['p1-h-grow', 'p1-h-land']) {
      expectIllegal(act(targetGame(), P1, { t: 'playCard', cardId, target: 'opponent' }, ctx), /no target/);
    }
    const next = ok(act(targetGame(), P1, { t: 'playCard', cardId: 'p1-h-grow' }, ctx));
    expect(next.stack[0].cardDefId).toBe('grow');
  });
});

describe('playCard: Wasp payment', () => {
  const waspGame = (landCount: number, patch = {}) => game({
    p1: { hand: [wasp(), insect()], battlefield: lands(P1, landCount) },
    p2: { hand: [card('p2-h-land', 'landscape')] },
    patch,
  });
  const exhausted = (s: ReturnType<typeof game>) => player(s, P1).battlefield.filter(c => c.exhausted).length;

  it.each(MODES)('%s: a Wasp with no payment is rejected', (_m, ctx) => {
    expectIllegal(act(waspGame(3), P1, { t: 'playCard', cardId: 'p1-h-wasp' }, ctx), /alternate cost/);
  });

  it.each(MODES)('%s: extraLandscape exhausts three landscapes', (_m, ctx) => {
    const next = ok(act(waspGame(3), P1, { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'extraLandscape' } }, ctx));
    expect(exhausted(next)).toBe(3);
    expect(ids(player(next, P1).hand)).toEqual(['p1-h-insect']);
  });

  it.each(MODES)('%s: extraLandscape with only two untapped landscapes is rejected', (_m, ctx) => {
    expectIllegal(act(waspGame(2), P1, { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'extraLandscape' } }, ctx));
  });

  it.each(MODES)('%s: discard puts the card in the yard and the Wasp on the stack in one step', (_m, ctx) => {
    const s = waspGame(2);
    const next = ok(act(s, P1, { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'discard', cardId: 'p1-h-insect' } }, ctx));
    expect(player(next, P1).hand).toEqual([]);
    expect(ids(player(next, P1).yard)).toEqual(['p1-h-insect']);
    expect(ids(player(next, P1).limbo)).toEqual(['p1-h-wasp']);
    expect(exhausted(next)).toBe(2);
    // Only the Wasp's own log line: the discard is silent.
    expect(next.log).toHaveLength(s.log.length + 1);
  });

  it.each(MODES)('%s: discard is atomic, so an unpayable Wasp discards nothing', (_m, ctx) => {
    // One landscape cannot pay the Wasp's 2; the handler returns no state at all.
    expectIllegal(act(waspGame(1), P1, { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'discard', cardId: 'p1-h-insect' } }, ctx));
  });

  it.each(MODES)("%s: rejects a card to discard that is not in your hand, or is in the opponent's", (_m, ctx) => {
    for (const cardId of ['gone', 'p2-h-land']) {
      expectIllegal(act(waspGame(2), P1, { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'discard', cardId } }, ctx), /not in your hand/);
    }
  });

  it.each(MODES)('%s: a payment on any other card is rejected', (_m, ctx) => {
    const s = game({ p1: { hand: [merfolk(), insect()], battlefield: lands(P1, 3) } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p1-h-merfolk', pay: { k: 'extraLandscape' } }, ctx), /only Wasp/);
  });
});

// The reducer's gate in a final-blow window, in both modes:
// the striker casts only an Ignite or a Spike at its opponent and keeps priority; the
// opponent casts nothing until it holds priority, and then only an Ignite or a Spike at
// the striker. Card ids are c<n>: the reducer's parser takes contract card ids only.
describe('playCard in a final-blow window', () => {
  /** P1's window on P2's turn, P1 at 3 WP (harvested). With `stacked`, P1's Ignite is on the stack and P2 holds priority. */
  const inWindow = (stacked: boolean) => game({
    turn: P2,
    priority: stacked ? P2 : P1,
    p1: {
      willPower: 3,
      hand: [
        card('c101', 'ignite'), card('c102', 'spike'), card('c103', 'cancel'),
        card('c104', 'insect'), card('c105', 'landscape'),
      ],
      battlefield: [...lands(P1, 2), card('c120', 'merfolk')],
      ...(stacked ? { limbo: [card('c110', 'ignite')] } : {}),
    },
    p2: {
      willPower: 2,
      hand: [card('c201', 'ignite'), card('c202', 'cancel'), card('c203', 'landscape')],
      battlefield: [...lands(P2, 2), card('c220', 'merfolk')],
    },
    patch: {
      finalBlow: { uid: P1, both: false },
      ...(stacked ? { stack: [{ id: 'c900', cardInstanceId: 'c110', cardDefId: 'ignite', playerId: P1, paid: 0, target: 'opponent' }] } : {}),
    },
  });
  const ONLY_A_BLOW = { illegal: 'you are below 1 WP: only a final blow' };
  const RACE_ONLY = { illegal: 'answer a final blow only with an Ignite or Spike at its striker, or pass' };

  it.each(MODES)('%s: the striker casts an Ignite or a Spike at the opponent, and keeps priority', (_m, ctx) => {
    for (const [cardId, target] of [['c101', 'opponent'], ['c102', P2]] as const) {
      const next = ok(viaReducer(inWindow(false), P1, { t: 'playCard', cardId, target }, ctx));
      expect([next.stack.length, next.priorityPlayer], cardId).toEqual([1, P1]);
    }
  });

  it.each(MODES)('%s: the striker casts nothing else', (_m, ctx) => {
    const others: GameAction[] = [
      { t: 'playCard', cardId: 'c103' }, { t: 'playCard', cardId: 'c104' }, { t: 'playCard', cardId: 'c105' },
      { t: 'playCard', cardId: 'c101', target: P1 }, { t: 'playCard', cardId: 'c101', target: 'c220' },
    ];
    for (const action of others) expect(viaReducer(inWindow(false), P1, action, ctx), JSON.stringify(action)).toEqual(ONLY_A_BLOW);
    // A card that is not in the hand is left to the family's own refusal.
    expectIllegal(viaReducer(inWindow(false), P1, { t: 'playCard', cardId: 'c199', target: 'opponent' }, ctx), /not in your hand/);
  });

  it.each(MODES)('%s: the opponent casts nothing until the striker passes it priority', (_m, ctx) => {
    expect(viaReducer(inWindow(false), P2, { t: 'playCard', cardId: 'c201', target: 'opponent' }, ctx))
      .toEqual({ illegal: 'nobody can respond to a final blow until its striker passes' });
  });

  it.each(MODES)('%s: guard: holding priority, the opponent races with an Ignite at the striker; priority goes back to the striker', (_m, ctx) => {
    for (const target of ['opponent', P1]) {
      const next = ok(viaReducer(inWindow(true), P2, { t: 'playCard', cardId: 'c201', target }, ctx));
      expect([next.stack.length, next.priorityPlayer], target).toEqual([2, P1]);
    }
  });

  it.each(MODES)('%s: holding priority, the opponent casts nothing else, not even a landscape on its own turn', (_m, ctx) => {
    const others: GameAction[] = [
      { t: 'playCard', cardId: 'c202' }, { t: 'playCard', cardId: 'c203' }, { t: 'playCard', cardId: 'c201', target: 'c120' },
    ];
    for (const action of others) expect(viaReducer(inWindow(true), P2, action, ctx), JSON.stringify(action)).toEqual(RACE_ONLY);
  });
});
