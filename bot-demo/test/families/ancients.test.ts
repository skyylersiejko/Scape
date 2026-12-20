import { describe, expect, it } from 'vitest';
import { FIFTH_IMAGINATION_NEEDS_WP } from '../../src/game/actions/ancients';
import { ANCIENTS } from '../../src/game/constants';
import type { CardInstance, GameState } from '../../src/types';
import type { ApplyCtx, GameAction } from '../../src/game/actions/types';
import {
  LOCAL_ONLY, MODES, P1, P2,
  act, card, expectIllegal, game, ids, lands, ok, player, viaReducer,
} from './fixtures';

const pregame = () => game({ started: false, phase: 'replenish', p1: { ancient: null }, p2: { ancient: null } });

describe('selectAncient', () => {
  it.each(MODES)('%s: each player picks their own Ancient, in either order', (_m, ctx) => {
    const s = pregame();
    const afterP2 = ok(act(s, P2, { t: 'selectAncient', defId: 'cavern_of_the_see' }, ctx));
    expect(player(afterP2, P2).ancient).toMatchObject({ defId: 'cavern_of_the_see', owner: P2, exhausted: false });
    expect(player(afterP2, P1).ancient).toBeNull();
    const both = ok(act(afterP2, P1, { t: 'selectAncient', defId: 'smoldering_volcano' }, ctx));
    expect(player(both, P1).ancient).toMatchObject({ defId: 'smoldering_volcano', owner: P1, exhausted: false });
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
  const growGame = (p1Ancient: CardInstance | null = card('p1-ancient', 'nest_of_swarm', P1, { exhausted: true })) =>
    game({ turn: P2, priority: P2, p1: { ancient: p1Ancient, needsNewAncient: true } });

  it.each(LOCAL_ONLY)("%s: any time after Grow, even on the opponent's turn without priority", (_m, ctx) => {
    const next = ok(act(growGame(), P1, { t: 'reselectAncient', defId: 'field_of_imagination' }, ctx));
    expect(player(next, P1).ancient).toMatchObject({ defId: 'field_of_imagination', owner: P1, exhausted: false });
    expect(player(next, P1).needsNewAncient).toBe(false);
  });

  it.each(LOCAL_ONLY)('%s: works with no Ancient (sacrificed) and with the same Ancient again', (_m, ctx) => {
    ok(act(growGame(null), P1, { t: 'reselectAncient', defId: 'misty_isle' }, ctx));
    const same = ok(act(growGame(), P1, { t: 'reselectAncient', defId: 'nest_of_swarm' }, ctx));
    expect(player(same, P1).ancient?.exhausted).toBe(false);
  });

  it("online: after Grow, on your own turn (also with no Ancient, or the same one again); the reducer refuses it on the opponent's", () => {
    const grown = (turn: string, p1Ancient: CardInstance | null = card('p1-ancient', 'nest_of_swarm', P1, { exhausted: true })) =>
      game({ turn, priority: turn, p1: { ancient: p1Ancient, needsNewAncient: true } });
    expectIllegal(viaReducer(grown(P2), P1, { t: 'reselectAncient', defId: 'field_of_imagination' }), /not your turn/);
    const next = ok(viaReducer(grown(P1), P1, { t: 'reselectAncient', defId: 'field_of_imagination' }));
    expect(player(next, P1).ancient).toMatchObject({ defId: 'field_of_imagination', owner: P1, exhausted: false });
    expect(player(next, P1).needsNewAncient).toBe(false);
    ok(viaReducer(grown(P1, null), P1, { t: 'reselectAncient', defId: 'misty_isle' }));
    const same = ok(viaReducer(grown(P1), P1, { t: 'reselectAncient', defId: 'nest_of_swarm' }));
    expect(player(same, P1).ancient?.exhausted).toBe(false);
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
    game({ ...setup, p1: { ...setup.p1, ancient: card('p1-ancient', defId, P1) } });

  it.each(MODES)('%s: Nest of Swarm makes two insects and taps the Ancient; its player goes on', (_m, ctx) => {
    const next = ok(act(withAncient('nest_of_swarm'), P1, { t: 'useAncient' }, ctx));
    expect(player(next, P1).battlefield.map(c => c.defId)).toEqual(['insect', 'insect']);
    expect(player(next, P1).ancient?.exhausted).toBe(true);
    expect(next.priorityPlayer).toBe(P1);
    ok(act(next, P1, { t: 'advancePhase' }, ctx));
  });

  it.each(MODES)("%s: usable on the opponent's turn and in response to the stack while holding priority", (_m, ctx) => {
    ok(act(withAncient('misty_isle', { turn: P2, priority: P1 }), P1, { t: 'useAncient' }, ctx));
    const stacked = withAncient('misty_isle', {
      turn: P2, priority: P1,
      p2: { limbo: [card('p2-merfolk', 'merfolk', P2)] },
      patch: { stack: [{ id: 'st1', cardInstanceId: 'p2-merfolk', cardDefId: 'merfolk', playerId: P2 }] },
    });
    expect(ok(act(stacked, P1, { t: 'useAncient' }, ctx)).priorityPlayer).toBe(P1);
  });

  it.each(MODES)('%s: over a stack its player goes on too, and a pass from before it no longer counts', (_m, ctx) => {
    const cast = ok(act(withAncient('nest_of_swarm', { p1: { hand: [card('p1-ignite', 'ignite', P1)] } }), P1,
      { t: 'playCard', cardId: 'p1-ignite', target: 'opponent' }, ctx));
    const passed = ok(act(cast, P2, { t: 'passPriority' }, ctx));
    const used = ok(act(passed, P1, { t: 'useAncient' }, ctx));
    expect([used.priorityPlayer, used.stack.length]).toEqual([P1, 1]);
    // My pass goes to the opponent, who may answer the Ignite again; theirs resolves it.
    const mine = ok(act(used, P1, { t: 'passPriority' }, ctx));
    expect([mine.priorityPlayer, mine.stack.length]).toEqual([P2, 1]);
    const both = ok(act(mine, P2, { t: 'passPriority' }, ctx));
    expect([both.stack.length, player(both, P2).willPower]).toEqual([0, player(passed, P2).willPower - 2]);
  });

  it.each(MODES)('%s: rejects no priority, the wrong phase, a used Ancient, no Ancient', (_m, ctx) => {
    expectIllegal(act(withAncient('misty_isle', { priority: P2 }), P1, { t: 'useAncient' }, ctx), /priority/);
    expectIllegal(act(withAncient('misty_isle', { phase: 'combat', combatStep: 'pre-damage' }), P1, { t: 'useAncient' }, ctx), /main phase/);
    expectIllegal(act(withAncient('misty_isle', { phase: 'draw' }), P1, { t: 'useAncient' }, ctx), /main phase/);
    const used = game({ p1: { ancient: card('p1-ancient', 'misty_isle', P1, { exhausted: true }) } });
    expectIllegal(act(used, P1, { t: 'useAncient' }, ctx), /already used/);
    expectIllegal(act(game({ p1: { ancient: null } }), P1, { t: 'useAncient' }, ctx), /no Ancient/);
  });

  describe('Smoldering Volcano', () => {
    const volcano = () => withAncient('smoldering_volcano', {
      p1: { battlefield: [card('p1-merfolk', 'merfolk', P1)] },
      p2: { battlefield: [card('p2-merfolk', 'merfolk', P2), card('p2-land', 'landscape', P2)] },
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
        p1: { hand: [card('p1-spike', 'spike', P1)] },
        p2: { hand: [card('p2-ignite', 'ignite', P2)], battlefield: [card('p2-insect', 'insect', P2)] },
      });
      const done = play(s, [
        [P1, { t: 'useAncient' }],
        [P1, { t: 'playCard', cardId: 'p1-spike', target: 'p2-insect' }],
        [P2, { t: 'playCard', cardId: 'p2-ignite', target: 'opponent' }],
        [P1, { t: 'passPriority' }],
        [P2, { t: 'passPriority' }],
      ], ctx);
      expect([wp(done), done.stack.length]).toEqual([[22, 24], 0]);
      expect(player(done, P2).battlefield).toEqual([card('p2-insect', 'insect', P2)]);
      expect([ids(player(done, P1).yard), ids(player(done, P2).yard)]).toEqual([['p1-spike'], ['p2-ignite']]);
    });

    it.each(MODES)('%s: a Volcano, a ritual Ignite and a studied spell', (_m, ctx) => {
      const used = play(misty({
        p1: { yard: [card('p1-y-ignite', 'ignite', P1)], battlefield: lands(P1, 1) },
        p2: { ancient: card('p2-ancient', 'smoldering_volcano', P2) },
      }), [[P1, { t: 'useAncient' }]], ctx);
      const held = { ...used, pendingRitualTarget: { ritualName: 'Ignite Surge', uid: P1, igniteBoost: 1 } };
      expect(wp(play(held, [[P1, { t: 'resolveRitualTarget', target: 'opponent' }]], ctx))).toEqual([24, 25]); // the Ignite's price
      const answer = { ...used, priorityPlayer: P2 };
      expect(wp(play(answer, [[P2, { t: 'useAncient', target: 'opponent' }]], ctx))).toEqual([25, 25]);
      const studied = play(used, [[P1, { t: 'study', yardSpellId: 'p1-y-ignite', sacrificeIds: ['p1-land-1'], target: 'opponent' }]], ctx);
      expect(wp(studied)).toEqual([25, 25]); // nor does its caster take any
      expect(wp(play(studied, [[P2, { t: 'passPriority' }], [P1, { t: 'passPriority' }]], ctx))).toEqual([25, 25]);
    });

    it.each(MODES)('%s: combat ends with everybody as they were, and asks no question about the damage', (_m, ctx) => {
      const s = misty({
        p1: { battlefield: [card('p1-pondus', 'pondus', P1), card('p1-merfolk', 'merfolk', P1)] },
        p2: { battlefield: [card('p2-insect', 'insect', P2)] },
      });
      const done = play(s, [
        [P1, { t: 'useAncient' }],
        [P1, { t: 'advancePhase' }], [P1, { t: 'advancePhase' }], [P1, { t: 'advancePhase' }],
        [P1, { t: 'declareAttackers', cardIds: ['p1-pondus', 'p1-merfolk'], on: true }],
        [P1, { t: 'advancePhase' }],
        [P2, { t: 'declareBlockers', pairs: [['p2-insect', 'p1-merfolk']] }],
        [P2, { t: 'finishBlocks' }],
        [P1, { t: 'passPriority' }], [P2, { t: 'passPriority' }],
      ], ctx);
      expect([done.phase, done.pendingDamageChoice, wp(done)]).toEqual(['play2', undefined, [25, 25]]);
      expect(player(done, P1).battlefield.map(c => [c.id, c.counters, c.exhausted])).toEqual([['p1-pondus', 0, true], ['p1-merfolk', 0, true]]);
      expect(player(done, P2).battlefield.map(c => [c.id, c.counters])).toEqual([['p2-insect', 0]]);
    });

    it.each(MODES)('%s: in the next turn damage counts again', (_m, ctx) => {
      const s = misty({ p2: { hand: [card('p2-ignite', 'ignite', P2)], deck: [card('p2-d-a', 'insect', P2)] } });
      const done = play(s, [
        [P1, { t: 'useAncient' }],
        [P1, { t: 'endTurn' }],
        [P2, { t: 'playCard', cardId: 'p2-ignite', target: 'opponent' }],
        [P1, { t: 'passPriority' }], [P2, { t: 'passPriority' }],
      ], ctx);
      expect(wp(done)).toEqual([23, 24]);
    });
  });

  describe('Cavern of the See', () => {
    const cavern = (oppHand = [card('p2-h-a', 'insect', P2), card('p2-h-b', 'grow', P2)]) => withAncient('cavern_of_the_see', {
      p1: { hand: [card('p1-h-a', 'insect', P1)] },
      p2: { hand: oppHand, deck: [card('p2-d-a', 'landscape', P2)] },
    });

    it.each(MODES)("%s: recycles a card of the opponent's hand: it goes into their deck, and they draw one", (_m, ctx) => {
      const next = ok(act(cavern(), P1, { t: 'useAncient', target: 'p2-h-a' }, ctx));
      const { hand, deck } = player(next, P2);
      expect([hand[0].id, hand.length, deck.length]).toEqual(['p2-h-b', 2, 1]);
      expect([hand[1].id, deck[0].id].sort()).toEqual(['p2-d-a', 'p2-h-a']);
    });

    it.each(MODES)("%s: with the opponent's hand empty it is used with no target", (_m, ctx) => {
      ok(act(cavern([]), P1, { t: 'useAncient' }, ctx));
    });

    it.each(MODES)('%s: rejects no target while they hold cards, a card from your own hand, and any card once theirs is empty', (_m, ctx) => {
      expectIllegal(act(cavern(), P1, { t: 'useAncient' }, ctx), /choose a card/);
      expectIllegal(act(cavern(), P1, { t: 'useAncient', target: 'p1-h-a' }, ctx), /not in the opponent's hand/);
      expectIllegal(act(cavern([]), P1, { t: 'useAncient', target: 'p2-h-a' }, ctx), /empty/);
    });
  });

  it.each(MODES)('%s: the other Ancients take no target', (_m, ctx) => {
    for (const defId of ['nest_of_swarm', 'misty_isle', 'field_of_imagination']) {
      expectIllegal(act(withAncient(defId), P1, { t: 'useAncient', target: 'opponent' }, ctx), /no target/);
    }
  });

  it.each(MODES)('%s: Field of Imagination redraws the hand and counts the use', (_m, ctx) => {
    const s = withAncient('field_of_imagination', {
      p1: { hand: [card('p1-h-a', 'insect', P1), card('p1-h-b', 'grow', P1)], deck: [card('p1-d-a', 'landscape', P1)] },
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
      p1: { willPower: wp, hand: [card('p1-h-a', 'insect', P1)], deck: [card('p1-d-a', 'landscape', P1)] },
      ...(stacked ? { p2: { limbo: [card('p2-merfolk', 'merfolk', P2)] } } : {}),
      patch: {
        p1FieldOfImaginationSacCount: uses,
        ...(stacked ? { stack: [{ id: 'st1', cardInstanceId: 'p2-merfolk', cardDefId: 'merfolk', playerId: P2 }] } : {}),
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
