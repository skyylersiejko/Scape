import { describe, expect, it } from 'vitest';
import { FIFTH_IMAGINATION_NEEDS_WP } from '../../src/game/actions/ancients';
import { ANCIENTS } from '../../src/game/constants';
import type { CardInstance, GameState } from '../../src/types';
import type { ApplyCtx, GameAction } from '../../src/game/actions/types';
import {
  LOCAL_ONLY, MODES, P1, P2,
  act, card, expectIllegal, game, ids, lands, ok, player, viaReducer,
} from './fixtures';

const pregame = () => game({ started: false, p1: { ancient: null }, p2: { ancient: null } });

describe('selectAncient', () => {
  it.each(MODES)('%s: each player picks their own Ancient, in either order', (_m, ctx) => {
    const s = pregame();
    const afterP2 = ok(act(s, P2, { t: 'selectAncient', defId: 'cavern_of_the_see' }, ctx));
    expect(player(afterP2, P2).ancient?.defId).toBe('cavern_of_the_see');
    expect(player(afterP2, P1).ancient).toBeNull();
    const both = ok(act(afterP2, P1, { t: 'selectAncient', defId: 'smoldering_volcano' }, ctx));
    expect(player(both, P1).ancient?.defId).toBe('smoldering_volcano');
    expect(player(both, P2).ancient?.defId).toBe('cavern_of_the_see');
    // A pick does not start the turn: that stays the controller's sequence.
    expect([both.phase, both.currentTurn, both.priorityPlayer]).toEqual([s.phase, s.currentTurn, s.priorityPlayer]);
  });

  it.each(MODES)('%s: every Ancient can be picked', (_m, ctx) => {
    for (const defId of ANCIENTS) ok(act(pregame(), P1, { t: 'selectAncient', defId }, ctx));
  });

  it.each(MODES)('%s: rejects a second pick', (_m, ctx) => {
    const once = ok(act(pregame(), P1, { t: 'selectAncient', defId: 'misty_isle' }, ctx));
    expectIllegal(act(once, P1, { t: 'selectAncient', defId: 'nest_of_swarm' }, ctx), /already chosen/);
  });

  it.each(MODES)('%s: rejects a pick after the game has started, even with no Ancient left', (_m, ctx) => {
    const s = game({ p1: { ancient: null } });
    expectIllegal(act(s, P1, { t: 'selectAncient', defId: 'misty_isle' }, ctx), /started/);
  });
});

describe('reselectAncient', () => {
  const growGame = (p1Ancient: CardInstance | null = card('p1-ancient', 'nest_of_swarm')) =>
    game({ turn: P2, priority: P2, p1: { ancient: p1Ancient, needsNewAncient: true } });

  it.each(LOCAL_ONLY)("%s: any time after Grow, even on the opponent's turn without priority", (_m, ctx) => {
    const next = ok(act(growGame(), P1, { t: 'reselectAncient', defId: 'field_of_imagination' }, ctx));
    expect([player(next, P1).ancient?.defId, player(next, P1).needsNewAncient]).toEqual(['field_of_imagination', false]);
  });

  it.each(LOCAL_ONLY)('%s: works with no Ancient (used) and with the same Ancient again', (_m, ctx) => {
    ok(act(growGame(null), P1, { t: 'reselectAncient', defId: 'misty_isle' }, ctx));
    ok(act(growGame(), P1, { t: 'reselectAncient', defId: 'nest_of_swarm' }, ctx));
  });

  it("online: after Grow, on your own turn (also with no Ancient, or the same one again); the reducer refuses it on the opponent's", () => {
    const grown = (turn: string, p1Ancient: CardInstance | null = card('p1-ancient', 'nest_of_swarm')) =>
      game({ turn, priority: turn, p1: { ancient: p1Ancient, needsNewAncient: true } });
    expectIllegal(viaReducer(grown(P2), P1, { t: 'reselectAncient', defId: 'field_of_imagination' }), /not your turn/);
    const next = ok(viaReducer(grown(P1), P1, { t: 'reselectAncient', defId: 'field_of_imagination' }));
    expect([player(next, P1).ancient?.defId, player(next, P1).needsNewAncient]).toEqual(['field_of_imagination', false]);
    ok(viaReducer(grown(P1, null), P1, { t: 'reselectAncient', defId: 'misty_isle' }));
    ok(viaReducer(grown(P1), P1, { t: 'reselectAncient', defId: 'nest_of_swarm' }));
  });

  it.each(MODES)('%s: rejects a player who has no new Ancient to choose', (_m, ctx) => {
    expectIllegal(act(game(), P1, { t: 'reselectAncient', defId: 'misty_isle' }, ctx), /no new Ancient/);
    // The opponent's flag does not let you pick.
    const s = game({ p2: { needsNewAncient: true } });
    expectIllegal(act(s, P1, { t: 'reselectAncient', defId: 'misty_isle' }, ctx), /no new Ancient/);
  });
});

describe('useAncient', () => {
  const withAncient = (defId: string, setup: Parameters<typeof game>[0] = {}) =>
    game({ ...setup, p1: { ...setup.p1, ancient: card('p1-ancient', defId) } });

  it.each(MODES)('%s: Nest of Swarm makes two insects and leaves the table; its player goes on', (_m, ctx) => {
    const next = ok(act(withAncient('nest_of_swarm'), P1, { t: 'useAncient' }, ctx));
    expect(player(next, P1).battlefield.map(c => c.defId)).toEqual(['insect', 'insect']);
    expect([player(next, P1).ancient, player(next, P1).yard, player(next, P1).exile]).toEqual([null, [], []]);
    expect(next.priorityPlayer).toBe(P1);
    ok(act(next, P1, { t: 'advancePhase' }, ctx));
  });

  it.each(MODES)("%s: usable with priority in every step where both players may act, on the opponent's turn too, and over the stack", (_m, ctx) => {
    const steps = [
      { phase: 'draw' }, { phase: 'play1' },
      { phase: 'combat', combatStep: 'pre' }, { phase: 'combat', combatStep: 'attacked' },
      { phase: 'combat', combatStep: 'pre-damage' }, { phase: 'combat', combatStep: 'after' },
      { phase: 'play2' }, { phase: 'end' },
    ] as const;
    for (const step of steps) {
      for (const turn of [P1, P2]) ok(act(withAncient('misty_isle', { ...step, turn, priority: P1 }), P1, { t: 'useAncient' }, ctx));
    }
    const stacked = withAncient('misty_isle', {
      turn: P2, priority: P1,
      p2: { limbo: [card('p2-merfolk', 'merfolk')] },
      patch: { stack: [{ id: 'st1', cardInstanceId: 'p2-merfolk', cardDefId: 'merfolk', playerId: P2, paid: 0 }] },
    });
    expect(ok(act(stacked, P1, { t: 'useAncient' }, ctx)).priorityPlayer).toBe(P1);
  });

  it.each(MODES)('%s: not usable, even with priority, where nobody casts anything: replenish, the attackers, the blockers, the damage choice', (_m, ctx) => {
    for (const [where, reason] of [
      [{ phase: 'replenish' }, /^not in the replenish phase$/],
      [{ phase: 'combat', combatStep: 'attackers' }, /^not while the attackers are chosen$/],
      [{ phase: 'combat', combatStep: 'blocks', turn: P2, priority: P1 }, /^not while the blockers are chosen$/],
      [{ phase: 'combat', combatStep: 'pre-damage', patch: { pendingDamageChoice: true } }, /^choose the combat damage mode first$/],
    ] as const) {
      expectIllegal(act(withAncient('misty_isle', where), P1, { t: 'useAncient' }, ctx), reason);
    }
  });

  it.each(MODES)('%s: over a stack its player goes on too, and a pass from before it no longer counts', (_m, ctx) => {
    // That whoever acts begins a new round of passes is the reducer's, so all of it goes through there.
    const go = (s: GameState, uid: string, action: GameAction) => ok(viaReducer(s, uid, action, ctx));
    const cast = go(withAncient('nest_of_swarm', { p1: { hand: [card('c1', 'ignite')] } }), P1, { t: 'playCard', cardId: 'c1', target: 'opponent' });
    // Over a card of their own.
    const own = go(cast, P1, { t: 'useAncient' });
    expect([own.priorityPlayer, own.stack.length]).toEqual([P1, 1]);
    // Over the opponent's, who has passed.
    const passed = go(cast, P1, { t: 'passPriority' });
    const used = go(passed, P2, { t: 'useAncient' });
    expect([used.priorityPlayer, used.stack.length]).toEqual([P2, 1]);
    // Their pass goes to the caster, who may act again; the caster's resolves the Ignite.
    const theirs = go(used, P2, { t: 'passPriority' });
    expect([theirs.priorityPlayer, theirs.stack.length]).toEqual([P1, 1]);
    const both = go(theirs, P1, { t: 'passPriority' });
    expect([both.stack.length, player(both, P2).willPower]).toEqual([0, player(passed, P2).willPower - 2]);
  });

  it.each(MODES)('%s: rejects no priority and no Ancient', (_m, ctx) => {
    expectIllegal(act(withAncient('misty_isle', { priority: P2 }), P1, { t: 'useAncient' }, ctx), /priority/);
    expectIllegal(act(game({ p1: { ancient: null } }), P1, { t: 'useAncient' }, ctx), /no Ancient/);
  });

  it.each(MODES)('%s: Insects of a Nest of Swarm can block when it is used before the blockers are chosen; one that is not used keeps no blocks step', (_m, ctx) => {
    /** P1 attacks, and P2, with nobody in play, uses their Nest or not. Both pass, and the next step begins. */
    const attack = (use: boolean, attacker: string): GameState => {
      const s = game({
        phase: 'combat', combatStep: 'attackers',
        p1: { battlefield: [card('c1', attacker)] },
        p2: { ancient: card('p2-ancient', 'nest_of_swarm') },
      });
      const moves: ReadonlyArray<readonly [string, GameAction]> = [
        [P1, { t: 'declareAttackers', cardIds: ['c1'], on: true }], [P1, { t: 'advancePhase' }],
        [P1, { t: 'passPriority' }],
        ...(use ? [[P2, { t: 'useAncient' }], [P2, { t: 'passPriority' }], [P1, { t: 'passPriority' }]] as const : [[P2, { t: 'passPriority' }]] as const),
      ];
      return moves.reduce((x, [uid, action]) => ok(viaReducer(x, uid, action, ctx)), s);
    };
    const used = attack(true, 'pondus');
    // A Wasp flies over them.
    expect([used, attack(false, 'pondus'), attack(true, 'wasp')].map(s => s.combatStep)).toEqual(['blocks', 'pre-damage', 'pre-damage']);
    const insect = player(used, P2).battlefield[0].id;
    expect(player(ok(viaReducer(used, P2, { t: 'declareBlockers', pairs: [[insect, 'c1']] }, ctx)), P2).blockers).toEqual({ [insect]: 'c1' });
  });

  describe('Smoldering Volcano', () => {
    const volcano = () => withAncient('smoldering_volcano', {
      p1: { battlefield: [card('p1-merfolk', 'merfolk')] },
      p2: { battlefield: [card('p2-merfolk', 'merfolk'), card('p2-land', 'landscape')] },
    });

    it.each(MODES)('%s: hits the opponent or a being of either player', (_m, ctx) => {
      const face = ok(act(volcano(), P1, { t: 'useAncient', target: 'opponent' }, ctx));
      expect(player(face, P2).willPower).toBe(22);
      const theirs = ok(act(volcano(), P1, { t: 'useAncient', target: 'p2-merfolk' }, ctx));
      expect(ids(player(theirs, P2).yard)).toEqual(['p2-merfolk']);
      const mine = ok(act(volcano(), P1, { t: 'useAncient', target: 'p1-merfolk' }, ctx));
      expect(ids(player(mine, P1).yard)).toEqual(['p1-merfolk']);
    });

    it.each(MODES)('%s: rejects yourself, a landscape and no target', (_m, ctx) => {
      for (const target of [P1, 'p2-land']) {
        expectIllegal(act(volcano(), P1, { t: 'useAncient', target }, ctx), /target the opponent or a being/);
      }
      expectIllegal(act(volcano(), P1, { t: 'useAncient' }, ctx), /needs a target/);
    });
  });

  describe('Misty Isle: nothing deals damage until the end of the turn', () => {
    const misty = (setup: Parameters<typeof game>[0] = {}) => withAncient('misty_isle', setup);
    /** Makes these moves one after the other, each by its player. */
    const play = (s: GameState, moves: ReadonlyArray<readonly [string, GameAction]>, ctx: ApplyCtx): GameState =>
      moves.reduce((x, [uid, action]) => ok(act(x, uid, action, ctx)), s);
    const wp = (s: GameState) => [player(s, P1).willPower, player(s, P2).willPower];

    it.each(MODES)("%s: spells resolve and hit nobody, whoever cast them, and cost what they cost", (_m, ctx) => {
      const s = misty({
        p1: { hand: [card('p1-spike', 'spike')] },
        p2: { hand: [card('p2-ignite', 'ignite')], battlefield: [card('p2-insect', 'insect')] },
      });
      const done = play(s, [
        [P1, { t: 'useAncient' }],
        [P1, { t: 'playCard', cardId: 'p1-spike', target: 'p2-insect' }],
        [P1, { t: 'passPriority' }],
        [P2, { t: 'playCard', cardId: 'p2-ignite', target: 'opponent' }],
        [P2, { t: 'passPriority' }], [P1, { t: 'passPriority' }],
        [P1, { t: 'passPriority' }], [P2, { t: 'passPriority' }],
      ], ctx);
      expect([wp(done), done.stack.length]).toEqual([[22, 24], 0]);
      expect(player(done, P2).battlefield).toEqual([card('p2-insect', 'insect')]);
      expect([ids(player(done, P1).yard), ids(player(done, P2).yard)]).toEqual([['p1-spike'], ['p2-ignite']]);
    });

    it.each(MODES)('%s: a Volcano, a ritual Ignite and a studied spell', (_m, ctx) => {
      const used = play(misty({
        p1: { yard: [card('p1-y-ignite', 'ignite')], battlefield: lands(P1, 1) },
        p2: { ancient: card('p2-ancient', 'smoldering_volcano') },
      }), [[P1, { t: 'useAncient' }]], ctx);
      const held = { ...used, pendingRitualTarget: { ritualName: 'Ignite Surge', uid: P1, igniteBoost: 1 } };
      expect(wp(play(held, [[P1, { t: 'resolveRitualTarget', target: 'opponent' }]], ctx))).toEqual([24, 25]); // the Ignite's price
      const answer = { ...used, priorityPlayer: P2 };
      expect(wp(play(answer, [[P2, { t: 'useAncient', target: 'opponent' }]], ctx))).toEqual([25, 25]);
      const studied = play(used, [[P1, { t: 'study', yardSpellId: 'p1-y-ignite', sacrificeIds: ['p1-land-1'], target: 'opponent' }]], ctx);
      expect(wp(studied)).toEqual([25, 25]); // nor does its caster take any
      expect(wp(play(studied, [[P1, { t: 'passPriority' }], [P2, { t: 'passPriority' }]], ctx))).toEqual([25, 25]);
    });

    it.each(MODES)('%s: combat ends with everybody as they were, and asks no question about the damage', (_m, ctx) => {
      const s = misty({
        p1: { battlefield: [card('p1-pondus', 'pondus'), card('p1-merfolk', 'merfolk')] },
        p2: { battlefield: [card('p2-insect', 'insect')] },
      });
      const blocked = play(s, [
        [P1, { t: 'useAncient' }],
        [P1, { t: 'advancePhase' }], [P2, { t: 'passPriority' }],
        [P1, { t: 'advancePhase' }], [P2, { t: 'passPriority' }],
        [P1, { t: 'declareAttackers', cardIds: ['p1-pondus', 'p1-merfolk'], on: true }],
        [P1, { t: 'advancePhase' }],
        [P1, { t: 'passPriority' }], [P2, { t: 'passPriority' }],
        [P2, { t: 'declareBlockers', pairs: [['p2-insect', 'p1-merfolk']] }],
        [P2, { t: 'finishBlocks' }],
      ], ctx);
      expect([blocked.combatStep, blocked.pendingDamageChoice]).toEqual(['pre-damage', undefined]);
      const done = play(blocked, [[P1, { t: 'passPriority' }], [P2, { t: 'passPriority' }]], ctx);
      expect([done.phase, done.combatStep, done.pendingDamageChoice, wp(done)]).toEqual(['combat', 'after', undefined, [25, 25]]);
      expect(player(done, P1).battlefield.map(c => [c.id, c.counters, c.exhausted])).toEqual([['p1-pondus', 0, true], ['p1-merfolk', 0, true]]);
      expect(player(done, P2).battlefield.map(c => [c.id, c.counters])).toEqual([['p2-insect', 0]]);
      expect(play(done, [[P1, { t: 'passPriority' }], [P2, { t: 'passPriority' }]], ctx).phase).toBe('play2');
    });

    it.each(MODES)('%s: not in the end step either; in the next turn damage counts again', (_m, ctx) => {
      const s = misty({ p1: { deck: [card('p1-d-a', 'insect')] }, p2: { hand: [card('p2-ignite', 'ignite')], deck: [card('p2-d-a', 'insect')] } });
      const ignite: ReadonlyArray<readonly [string, GameAction]> = [
        [P2, { t: 'playCard', cardId: 'p2-ignite', target: 'opponent' }], [P2, { t: 'passPriority' }], [P1, { t: 'passPriority' }],
      ];
      const end = play(s, [[P1, { t: 'useAncient' }], [P1, { t: 'endTurn' }]], ctx);
      expect(wp(play(end, ignite, ctx))).toEqual([25, 24]); // the end step is still this turn's
      const next = play(end, [
        [P2, { t: 'passPriority' }],
        ...(ctx.online ? [] : [[P2, { t: 'advancePhase' }]] as const), // replenish, which goes by itself online
      ], ctx);
      expect([next.currentTurn, next.phase]).toEqual([P2, 'draw']);
      expect(wp(play(next, ignite, ctx))).toEqual([23, 24]);
    });
  });

  describe('Cavern of the See', () => {
    const cavern = (oppHand = [card('p2-h-a', 'insect'), card('p2-h-b', 'grow')]) => withAncient('cavern_of_the_see', {
      p1: { hand: [card('p1-h-a', 'insect')] },
      p2: { hand: oppHand, deck: [card('p2-d-a', 'landscape')] },
    });

    it.each(MODES)("%s: once used, a card of the opponent's hand is owed: it goes into their deck, and they draw one", (_m, ctx) => {
      const used = ok(act(cavern(), P1, { t: 'useAncient' }, ctx));
      expect([used.pendingRecycle, player(used, P1).ancient, player(used, P2).hand.length]).toEqual([{ uid: P1 }, null, 2]);
      const next = ok(act(used, P1, { t: 'recycle', cardId: 'p2-h-a' }, ctx));
      const { hand, deck } = player(next, P2);
      expect([next.pendingRecycle, hand[0].id, hand.length, deck.length]).toEqual([undefined, 'p2-h-b', 2, 1]);
      expect([hand[1].id, deck[0].id].sort()).toEqual(['p2-d-a', 'p2-h-a']);
    });

    it.each(MODES)("%s: with the opponent's hand empty nothing is owed", (_m, ctx) => {
      expect(ok(act(cavern([]), P1, { t: 'useAncient' }, ctx)).pendingRecycle).toBeUndefined();
    });

    it.each(MODES)('%s: rejects any other card, and a card that nobody owes, or the other player', (_m, ctx) => {
      const used = ok(act(cavern(), P1, { t: 'useAncient' }, ctx));
      for (const cardId of ['p1-h-a', 'p2-d-a']) expectIllegal(act(used, P1, { t: 'recycle', cardId }, ctx), /not in the opponent's hand/);
      expectIllegal(act(used, P2, { t: 'recycle', cardId: 'p1-h-a' }, ctx), /no card to choose/);
      expectIllegal(act(cavern(), P1, { t: 'recycle', cardId: 'p2-h-a' }, ctx), /no card to choose/);
    });

    it.each(MODES)('%s: until the card is chosen its player does nothing else, and a timeout takes the last one', (_m, ctx) => {
      const used = ok(viaReducer(game({
        p1: { ancient: card('c1', 'cavern_of_the_see'), hand: [card('c2', 'landscape')] },
        p2: { hand: [card('c3', 'insect'), card('c4', 'grow')], deck: [card('c5', 'merfolk')] },
      }), P1, { t: 'useAncient' }, ctx));
      for (const action of [{ t: 'advancePhase' }, { t: 'playCard', cardId: 'c2' }, { t: 'reselectAncient', defId: 'misty_isle' }] as const) {
        expect(viaReducer(used, P1, action, ctx)).toEqual({ illegal: "choose a card of the opponent's hand first" });
      }
      const late = ok(viaReducer(used, P1, { t: 'claimTimeout' }, ctx));
      expect([late.pendingRecycle, ids(player(late, P2).hand).includes('c3'), player(late, P2).hand.length]).toEqual([undefined, true, 2]);
    });

    it.each(MODES)('%s: meanwhile the hand stays as it is: its player changes nothing, though they could at any other time, but may give the game up', (_m, ctx) => {
      // P2's turn. Their hand would be empty once its Cancel lies in the ritual zone, or its three cards are given up.
      const looked = (hand: CardInstance[]) => game({
        turn: P2, patch: { pendingRecycle: { uid: P1 } }, p2: { hand, deck: [], battlefield: [card('c9', 'landscape')], yard: Array.from({ length: 5 }, (_, i) => card(`c2${i}`, 'insect')) },
      });
      const cases: Array<[CardInstance[], GameAction]> = [
        [[card('c1', 'cancel')], { t: 'ritualAdd', cardId: 'c1' }],
        [['c1', 'c2', 'c3'].map((id) => card(id, 'insect')), { t: 'discardThree', cardIds: ['c1', 'c2', 'c3'] }],
        [[card('c1', 'cancel')], { t: 'sacrificeLandscape', cardId: 'c9' }],
      ];
      for (const [hand, action] of cases) {
        const s = looked(hand);
        ok(viaReducer({ ...s, pendingRecycle: undefined }, P2, action, ctx));
        expect(viaReducer(s, P2, action, ctx)).toEqual({ illegal: 'the other player chooses a card of your hand first' });
        expect(ok(viaReducer(s, P1, { t: 'claimTimeout' }, ctx)).pendingRecycle).toBeUndefined();
        expect(ok(viaReducer(s, P2, { t: 'concede' }, ctx)).winner).toBe(P1);
      }
    });
  });

  it.each(MODES)('%s: the other Ancients take no target', (_m, ctx) => {
    for (const defId of ['nest_of_swarm', 'misty_isle', 'field_of_imagination', 'cavern_of_the_see']) {
      expectIllegal(act(withAncient(defId), P1, { t: 'useAncient', target: 'opponent' }, ctx), /no target/);
    }
  });

  it.each(MODES)('%s: Field of Imagination redraws the hand and counts the use', (_m, ctx) => {
    const s = withAncient('field_of_imagination', {
      p1: { hand: [card('p1-h-a', 'insect'), card('p1-h-b', 'grow')], deck: [card('p1-d-a', 'landscape')] },
    });
    const next = ok(act(s, P1, { t: 'useAncient' }, ctx));
    expect(player(next, P1).hand).toHaveLength(2);
    expect(player(next, P1).deck).toHaveLength(1);
    expect(next.p1FieldOfImaginationSacCount).toBe(1);
  });

  // The use that completes Imagination, the fifth, needs at least 1 WP. The others need none.
  describe('the fifth Field of Imagination use', () => {
    const NEEDS_WP = 'you need at least 1 WP for the fifth Field of Imagination';
    /** P1 after `uses` uses at `wp` WP; with `stacked`, P2's Merfolk is on the stack (no zero is judged over it). */
    const imagination = (uses: number, wp: number, stacked = false) => withAncient('field_of_imagination', {
      p1: { willPower: wp, hand: [card('p1-h-a', 'insect')], deck: [card('p1-d-a', 'landscape')] },
      ...(stacked ? { p2: { limbo: [card('p2-merfolk', 'merfolk')] } } : {}),
      patch: {
        p1FieldOfImaginationSacCount: uses,
        ...(stacked ? { stack: [{ id: 'st1', cardInstanceId: 'p2-merfolk', cardDefId: 'merfolk', playerId: P2, paid: 0 }] } : {}),
      },
    });

    it.each(MODES)('%s: is refused below 1 WP, with its reason, by the handler and the reducer', (_m, ctx) => {
      expect(FIFTH_IMAGINATION_NEEDS_WP).toBe(NEEDS_WP);
      for (const wp of [0, -1]) {
        for (const stacked of [false, true]) {
          const r = act(imagination(4, wp, stacked), P1, { t: 'useAncient' }, ctx);
          expect(r, `${wp} WP, stacked ${stacked}`).toEqual({ illegal: NEEDS_WP });
        }
      }
      expect(viaReducer(imagination(4, 0), P1, { t: 'useAncient' }, ctx)).toEqual({ illegal: NEEDS_WP });
    });

    it.each(MODES)('%s: guard: at 1 WP or more it completes Imagination', (_m, ctx) => {
      for (const wp of [1, 5]) {
        const next = ok(act(imagination(4, wp), P1, { t: 'useAncient' }, ctx));
        expect([next.winner, next.p1FieldOfImaginationSacCount], `${wp} WP`).toEqual([P1, 5]);
      }
      const ended = ok(viaReducer(imagination(4, 1), P1, { t: 'useAncient' }, ctx));
      expect([ended.winner, ended.endReason]).toEqual([P1, 'imagination']);
    });

    it.each(MODES)('%s: guard: the first four uses need no WP', (_m, ctx) => {
      for (const uses of [0, 1, 2, 3]) {
        const next = ok(act(imagination(uses, 0, true), P1, { t: 'useAncient' }, ctx));
        expect(next.p1FieldOfImaginationSacCount, `use ${uses + 1}`).toBe(uses + 1);
      }
    });
  });
});
