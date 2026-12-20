import { describe, expect, it } from 'vitest';
import { FIFTH_IMAGINATION_NEEDS_WP } from '../../src/game/actions/ancients';
import { ANCIENTS } from '../../src/game/constants';
import type { CardInstance } from '../../src/types';
import {
  LOCAL, LOCAL_ONLY, MODES, ONLINE, P1, P2, STRANGER,
  act, card, expectIllegal, game, ids, ok, player, viaReducer,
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

  it.each(MODES)('%s: rejects an id that is not an Ancient', (_m, ctx) => {
    for (const defId of ['landscape', 'wasp', 'nope', '']) {
      expectIllegal(act(pregame(), P1, { t: 'selectAncient', defId }, ctx), /not an Ancient/);
    }
  });

  it.each(MODES)('%s: rejects a stranger', (_m, ctx) => {
    expectIllegal(act(pregame(), STRANGER, { t: 'selectAncient', defId: 'misty_isle' }, ctx), /not a player/);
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

  it.each(MODES)('%s: rejects an id that is not an Ancient, and a stranger', (_m, ctx) => {
    expectIllegal(act(growGame(), P1, { t: 'reselectAncient', defId: 'grow' }, ctx), /not an Ancient/);
    expectIllegal(act(growGame(), STRANGER, { t: 'reselectAncient', defId: 'misty_isle' }, ctx), /not a player/);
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
    const cast = ok(act(withAncient('misty_isle', { p1: { hand: [card('p1-ignite', 'ignite', P1)] } }), P1,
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

  it.each(MODES)('%s: rejects no priority, the wrong phase, a used Ancient, no Ancient, a stranger', (_m, ctx) => {
    expectIllegal(act(withAncient('misty_isle', { priority: P2 }), P1, { t: 'useAncient' }, ctx), /priority/);
    expectIllegal(act(withAncient('misty_isle', { phase: 'combat', combatStep: 'pre-damage' }), P1, { t: 'useAncient' }, ctx), /main phase/);
    expectIllegal(act(withAncient('misty_isle', { phase: 'draw' }), P1, { t: 'useAncient' }, ctx), /main phase/);
    const used = game({ p1: { ancient: card('p1-ancient', 'misty_isle', P1, { exhausted: true }) } });
    expectIllegal(act(used, P1, { t: 'useAncient' }, ctx), /already used/);
    expectIllegal(act(game({ p1: { ancient: null } }), P1, { t: 'useAncient' }, ctx), /no Ancient/);
    expectIllegal(act(withAncient('misty_isle'), STRANGER, { t: 'useAncient' }, ctx), /not a player/);
  });

  describe('Smoldering Volcano', () => {
    const volcano = () => withAncient('smoldering_volcano', {
      p1: { battlefield: [card('p1-merfolk', 'merfolk', P1)] },
      p2: { battlefield: [card('p2-merfolk', 'merfolk', P2), card('p2-land', 'landscape', P2)] },
    });

    it.each(MODES)('%s: hits the opponent or one of their beings', (_m, ctx) => {
      const face = ok(act(volcano(), P1, { t: 'useAncient', target: 'opponent' }, ctx));
      expect(player(face, P2).willPower).toBe(22);
      const being = ok(act(volcano(), P1, { t: 'useAncient', target: 'p2-merfolk' }, ctx));
      expect(ids(player(being, P2).yard)).toEqual(['p2-merfolk']);
    });

    it('your own being, a landscape or no target: legal locally, rejected online', () => {
      const own = ok(act(volcano(), P1, { t: 'useAncient', target: 'p1-merfolk' }, LOCAL));
      expect(ids(player(own, P1).yard)).toEqual(['p1-merfolk']);
      expectIllegal(act(volcano(), P1, { t: 'useAncient', target: 'p1-merfolk' }, ONLINE));
      ok(act(volcano(), P1, { t: 'useAncient', target: 'p2-land' }, LOCAL));
      expectIllegal(act(volcano(), P1, { t: 'useAncient', target: 'p2-land' }, ONLINE));
      const none = ok(act(volcano(), P1, { t: 'useAncient' }, LOCAL));
      expect(player(none, P2).willPower).toBe(25);
      expectIllegal(act(volcano(), P1, { t: 'useAncient' }, ONLINE), /needs a target/);
    });
  });

  describe('Cavern of the See', () => {
    const cavern = (oppHand = [card('p2-h-a', 'insect', P2), card('p2-h-b', 'grow', P2)]) => withAncient('cavern_of_the_see', {
      p1: { hand: [card('p1-h-a', 'insect', P1)] },
      p2: { hand: oppHand, deck: [card('p2-d-a', 'landscape', P2)] },
    });

    it.each(MODES)("%s: recycles a card from the opponent's hand into their deck", (_m, ctx) => {
      const next = ok(act(cavern(), P1, { t: 'useAncient', target: 'p2-h-a' }, ctx));
      expect(ids(player(next, P2).hand)).toEqual(['p2-h-b']);
      expect(ids(player(next, P2).deck).sort()).toEqual(['p2-d-a', 'p2-h-a']);
    });

    it.each(MODES)("%s: with the opponent's hand empty it is used with no target", (_m, ctx) => {
      ok(act(cavern([]), P1, { t: 'useAncient' }, ctx));
    });

    it('no target while they hold cards, or a card from your own hand: legal locally, rejected online', () => {
      ok(act(cavern(), P1, { t: 'useAncient' }, LOCAL));
      expectIllegal(act(cavern(), P1, { t: 'useAncient' }, ONLINE), /choose a card/);
      const own = ok(act(cavern(), P1, { t: 'useAncient', target: 'p1-h-a' }, LOCAL));
      expect(ids(player(own, P1).hand)).toEqual(['p1-h-a']);
      expectIllegal(act(cavern(), P1, { t: 'useAncient', target: 'p1-h-a' }, ONLINE), /not in the opponent's hand/);
      expectIllegal(act(cavern([]), P1, { t: 'useAncient', target: 'p2-h-a' }, ONLINE), /empty/);
    });
  });

  it('an Ancient without a target given one: legal locally, rejected online', () => {
    for (const defId of ['nest_of_swarm', 'misty_isle', 'field_of_imagination']) {
      ok(act(withAncient(defId), P1, { t: 'useAncient', target: 'opponent' }, LOCAL));
      expectIllegal(act(withAncient(defId), P1, { t: 'useAncient', target: 'opponent' }, ONLINE), /no target/);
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

  // The use that completes Imagination, the fifth, needs at least 1 WP (owner, Thu 3 Dec
  // 2026; zero-WP plan E8). The others need none.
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
