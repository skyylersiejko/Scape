// What a player did in a game that only they can vouch for (src/match/observe.ts): every
// scene is played move by move through the reducer, with all states frozen.
import { describe, expect, it } from 'vitest';
import type { CardInstance, GameState, PlayerGameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import type { GameEvent } from '../../src/game/events';
import { CARD_DEFS } from '../../src/game/constants';
import { applyAction } from '../../src/game/reducer';
import { getPlayerState } from '../../src/game/engine';
import type { MatchUpdate } from '../../src/match/MatchController';
import { BIG_COMBAT, watchGame, type Feat } from '../../src/match/observe';
import { card, deepFreeze, game, LOCAL, ONLINE, P1, P2, type Setup, type Side } from '../families/fixtures';
import { playGame } from '../legal/games';

type Move = readonly [by: string, action: GameAction];

/** Plays `moves` from `start`; every update it made, and the state at the end. */
function played(start: GameState, moves: readonly Move[], ctx = LOCAL): { updates: MatchUpdate[]; end: GameState } {
  let state = deepFreeze(start);
  const updates = moves.map(([by, action], i) => {
    const r = applyAction(state, by, action, ctx);
    if (!r.ok) throw new Error(`move ${i} (${action.t}): ${r.reason}`);
    state = deepFreeze(r.state);
    return { state, events: r.events, move: { by, action } };
  });
  return { updates, end: state };
}

/** What `me` did in each of `moves`. */
function feats(me: string, start: GameState, moves: readonly Move[], ctx = LOCAL): Feat[][] {
  const watch = watchGame(me, start);
  return played(start, moves, ctx).updates.map(watch.hear);
}
/** The same for both players, over the whole scene. */
const both = (setup: Setup, moves: readonly Move[]) => ({
  p1: feats(P1, game(setup), moves).flat(),
  p2: feats(P2, game(setup), moves).flat(),
});

const PASS: GameAction = { t: 'passPriority' };
/** A Cancel at the first card on the stack: the new game has made 128 cards, c0 to c127, and its next id is that card's. */
const cancel = (cardId: string): GameAction => ({ t: 'playCard', cardId, target: 'c128' });
const NEXT: Move = [P1, { t: 'advancePhase' }];
/** From the first main phase to the choice of the attackers: P2 may answer before them, and passes. */
const TO_THE_ATTACK: readonly Move[] = [NEXT, NEXT, NEXT, [P2, PASS]];
const mine = (...defs: string[]): CardInstance[] => defs.map((d, i) => card(`c${i + 1}`, d));
const theirs = (...defs: string[]): CardInstance[] => defs.map((d, i) => card(`c${i + 51}`, d));
const draws = (from: number) => [0, 1, 2, 3, 4].map((i) => card(`c${from + i}`, 'insect'));
/** P2 has Misty Isle: a Nest of Swarm could still send Insects to block, and the step for that would come. */
const DECKS = { p1: { deck: draws(80) }, p2: { deck: draws(90), ancient: card('c99', 'misty_isle') } };

describe('a ritual', () => {
  const OWN: ReadonlyArray<[string, Side, GameAction[]]> = [
    ['two landscapes for a card', { battlefield: mine('landscape', 'landscape') }, [{ t: 'ritualAdd', cardId: 'c1' }, { t: 'ritualAdd', cardId: 'c2' }, { t: 'ritualDraw' }]],
    ['Cultivate', { battlefield: mine('merfolk'), yard: [card('c9', 'merfolk')] }, [{ t: 'cultivate', yardBeingId: 'c9', sacrificeIds: ['c1'] }]],
    ['Study', { battlefield: mine('landscape'), yard: [card('c9', 'ignite')] }, [{ t: 'study', yardSpellId: 'c9', sacrificeIds: ['c1'], target: 'opponent' }]],
    ['Evolve', { battlefield: mine('landscape') }, [{ t: 'evolve', wp: 1, landscapeId: 'c1' }]],
    ['Nourish', { battlefield: mine('insect'), yard: [card('c9', 'landscape')] }, [{ t: 'nourish', beingId: 'c1', yardLandscapeId: 'c9' }]],
    ['Last Breath', { yard: mine(...Array<string>(10).fill('insect')) }, [{ t: 'lastBreath' }]],
    ['an Ancient with two landscapes', { battlefield: mine('landscape', 'landscape') }, [{ t: 'sacAncientAndLandscapes', landscapeIds: ['c1', 'c2'] }]],
  ];
  it.each(OWN)('by a move of their own: %s', (_what, side, actions) => {
    const setup: Setup = { p1: { ...DECKS.p1, ...side }, p2: DECKS.p2 };
    const moves = actions.map((a): Move => [P1, a]);
    expect(feats(P1, game(setup), moves)).toEqual(actions.map((_, i) => (i === actions.length - 1 ? ['ritual'] : [])));
    expect(feats(P2, game(setup), moves).flat()).toEqual([]);
  });

  it('on the stack belongs to who played its last card', () => {
    const setup: Setup = {
      p1: { ...DECKS.p1, hand: mine('grow', 'cancel') },
      p2: { ...DECKS.p2, hand: theirs('cancel', 'grow') },
    };
    // Grow and Cancel: Knowledge Draw. First the other player's Cancel completes it, then their own.
    expect(both(setup, [[P1, { t: 'playCard', cardId: 'c1' }], [P2, cancel('c51')], [P1, PASS], [P2, PASS]])).toEqual({ p1: [], p2: ['ritual'] });
    const onTheirTurn: Setup = { ...setup, turn: P2 };
    expect(both(onTheirTurn, [[P2, { t: 'playCard', cardId: 'c52' }], [P1, cancel('c2')], [P2, PASS], [P1, PASS]])).toEqual({ p1: ['ritual'], p2: [] });
  });

  it('is not there before the stack has resolved', () => {
    const setup: Setup = { p1: { ...DECKS.p1, hand: mine('grow') }, p2: { ...DECKS.p2, hand: theirs('cancel') } };
    expect(feats(P2, game(setup), [[P1, { t: 'playCard', cardId: 'c1' }], [P2, cancel('c51')], [P1, PASS], [P2, PASS]])).toEqual([[], [], [], ['ritual']]);
  });

  it("is a Cancel that exiles the other player's yard, and belongs to the Cancel's player", () => {
    const yard = (from: number) => Array.from({ length: 5 }, (_, i) => card(`c${from + i}`, 'insect'));
    const setup: Setup = {
      turn: P2, priority: P1, // that ritual is for one's own turn
      p1: { ...DECKS.p1, hand: mine('ignite'), yard: yard(20) },
      p2: { ...DECKS.p2, hand: theirs('cancel'), yard: yard(30) },
    };
    const moves: Move[] = [[P1, { t: 'playCard', cardId: 'c1', target: 'opponent' }], [P2, cancel('c51')], [P1, PASS], [P2, PASS]];
    expect(both(setup, moves)).toEqual({ p1: [], p2: ['ritual'] });
    // Four cards in the yard are too few: a Cancel like any other.
    const four: Setup = { ...setup, p2: { ...setup.p2, yard: yard(30).slice(1) } };
    expect(both(four, moves)).toEqual({ p1: [], p2: [] });
  });

  it('is not STACK WAR', () => {
    const setup: Setup = {
      p1: { ...DECKS.p1, hand: mine('ignite', 'ignite', 'ignite') },
      p2: { ...DECKS.p2, hand: theirs('ignite', 'ignite') },
    };
    const cast = (by: string, cardId: string): Move => [by, { t: 'playCard', cardId, target: 'opponent' }];
    const moves: Move[] = [cast(P1, 'c1'), cast(P2, 'c51'), cast(P1, 'c2'), cast(P2, 'c52'), cast(P1, 'c3'), [P2, PASS], [P1, PASS]];
    expect(played(game(setup), moves).updates.at(-1)!.events.filter((e) => e.k === 'popup')).toMatchObject([{ message: expect.stringContaining('STACK WAR') }]);
    expect(both(setup, moves)).toEqual({ p1: [], p2: [] });
  });

  it('is not a spell that the other player studied, which goes into exile too', () => {
    const setup: Setup = {
      p1: { ...DECKS.p1, hand: mine('ignite', 'ignite', 'ignite') },
      p2: { ...DECKS.p2, hand: theirs('ignite'), battlefield: [card('c52', 'landscape')], yard: [card('c59', 'ignite')] },
    };
    const cast = (by: string, cardId: string): Move => [by, { t: 'playCard', cardId, target: 'opponent' }];
    const study: Move = [P2, { t: 'study', yardSpellId: 'c59', sacrificeIds: ['c52'], target: 'opponent' }];
    // Five cards: STACK WAR gives its notice while the studied Ignite leaves the game.
    const moves: Move[] = [cast(P1, 'c1'), study, cast(P1, 'c2'), cast(P2, 'c51'), cast(P1, 'c3'), [P2, PASS], [P1, PASS]];
    expect(getPlayerState(played(game(setup), moves).end, P2).exile.map((c) => c.id)).toEqual(['c59']);
    expect(both(setup, moves)).toEqual({ p1: [], p2: ['ritual'] }); // the Study itself
  });

  it('is told once a game', () => {
    const start = game({ p1: { ...DECKS.p1, battlefield: mine('landscape', 'landscape') }, p2: DECKS.p2 });
    expect(feats(P1, start, [[P1, { t: 'evolve', wp: 1, landscapeId: 'c1' }], [P1, { t: 'evolve', wp: 1, landscapeId: 'c2' }]])).toEqual([['ritual'], []]);
  });
});

/** P1 attacks with everything in `battlefield`; P2 blocks as `blocks` says; both pass; P1 chooses. */
function attack(battlefield: CardInstance[], choose: GameAction | null, over: { p1?: Side; p2?: Side; patch?: Partial<GameState>; blocks?: [string, string][] } = {}): { start: GameState; moves: Move[] } {
  const start = game({
    phase: 'combat', combatStep: 'attackers', patch: over.patch,
    p1: { ...DECKS.p1, battlefield, ...over.p1 },
    p2: { ...DECKS.p2, ...over.p2 },
  });
  const moves: Move[] = [[P1, { t: 'declareAttackers', cardIds: battlefield.map((c) => c.id), on: true }], NEXT];
  if (over.blocks) moves.push([P2, { t: 'declareBlockers', pairs: over.blocks }]);
  // Nobody to block with: the step is left out (engine.ts, the phases).
  if ((over.p2?.battlefield ?? []).some((c) => !c.exhausted)) moves.push([P2, { t: 'finishBlocks' }]);
  moves.push([P1, PASS], [P2, PASS]);
  if (choose) moves.push([P1, choose]);
  return { start, moves };
}
const SUM: GameAction = { t: 'chooseDamageMode', mode: 'additive' };
const PRODUCT: GameAction = { t: 'chooseDamageMode', mode: 'multiplicative' };

describe(`${BIG_COMBAT} damage in one combat`, () => {
  it.each([
    ['5 and 4 multiplied', ['shroon', 'cephalodon'], PRODUCT, ['times']],
    ['5 and 4 added', ['shroon', 'cephalodon'], SUM, []],
    ['5 and 3 multiplied', ['shroon', 'pondus'], PRODUCT, []],
    ['4 times 5 added', ['shroon', 'shroon', 'shroon', 'shroon'], SUM, ['times']],
    ['one being alone', ['shroon'], PRODUCT, []],
  ] as const)('%s', (_what, defs, choose, expected) => {
    const { start, moves } = attack(mine(...defs), choose);
    expect(feats(P1, start, moves).flat()).toEqual(expected);
    expect(feats(P2, start, moves).flat()).toEqual([]);
  });

  it('counts who was not blocked only', () => {
    const { start, moves } = attack(mine('shroon', 'cephalodon'), PRODUCT, { p2: { battlefield: theirs('insect') }, blocks: [['c51', 'c2']] });
    expect(feats(P1, start, moves).flat()).toEqual([]);
  });

  it('is remembered, the most of the game', () => {
    const most = (who: string, scene: ReturnType<typeof attack>) => {
      const watch = watchGame(who, scene.start);
      played(scene.start, scene.moves).updates.forEach(watch.hear);
      return watch.combat;
    };
    const scene = attack(mine('shroon', 'pondus'), PRODUCT);
    expect([most(P1, scene), most(P2, scene)]).toEqual([15, 0]);
    // A second, smaller one changes nothing.
    const again: Move[] = [[P1, { t: 'endTurn' }], [P2, { t: 'endTurn' }], NEXT, NEXT, ...TO_THE_ATTACK, [P1, { t: 'declareAttackers', cardIds: ['c2'], on: true }], NEXT, [P1, PASS], [P2, PASS], [P1, SUM]];
    expect(most(P1, { start: scene.start, moves: [...scene.moves, ...again] })).toBe(15);
  });

  it('counts the whole damage, also when less WP was left', () => {
    const { start, moves } = attack(mine('shroon', 'cephalodon'), PRODUCT, { p2: { willPower: 3 } });
    expect(feats(P1, start, moves).flat()).toContain('times');
  });

  it('is dealt with the choice, not before: the pass of a player who ran out of time is none', () => {
    const { start, moves } = attack(mine('shroon', 'shroon', 'shroon', 'shroon'), SUM, { p2: { willPower: 25 } });
    const late = moves.map(([by, action]): Move => (by === P2 && action.t === 'passPriority' ? [P2, { t: 'claimTimeout' }] : [by, action]));
    expect(feats(P1, start, late)).toEqual([...late.slice(1).map(() => []), ['times']]);
  });

  it('is the sum when the time to choose ran out', () => {
    const four = attack(mine('shroon', 'shroon', 'shroon', 'shroon'), { t: 'claimTimeout' }, { p2: { willPower: 25 } });
    expect(feats(P1, four.start, four.moves).flat()).toEqual(['times']);
    const two = attack(mine('shroon', 'cephalodon'), { t: 'claimTimeout' });
    expect(feats(P1, two.start, two.moves).flat()).toEqual([]);
  });
});

describe('won with damage from flyers only', () => {
  const wasp = mine('wasp');
  const won = (over: Parameters<typeof attack>[2], defs = wasp) => {
    const { start, moves } = attack(defs, SUM, { ...over, p2: { willPower: 2, ...over?.p2 } });
    return { feats: feats(P1, start, moves).flat(), end: played(start, moves).end };
  };

  it('the last damage, with none before it', () => {
    const r = won({});
    expect(r.end.winner).toBe(P1);
    expect(r.feats).toContain('above');
  });

  it('not with a being on the ground beside the flyer', () => {
    const r = won({ p2: { willPower: 4 } }, mine('wasp', 'merfolk'));
    expect(r.end.winner).toBe(P1);
    expect(r.feats).not.toContain('above');
  });

  it('nor when a being on the ground did the rest, a turn later', () => {
    const { start, moves } = attack(wasp, SUM, { p1: { battlefield: [...wasp, card('c7', 'merfolk')] }, p2: { willPower: 4 } });
    const nextTurn: Move[] = [
      [P1, { t: 'endTurn' }], [P2, { t: 'endTurn' }], NEXT, NEXT, ...TO_THE_ATTACK,
      [P1, { t: 'declareAttackers', cardIds: ['c7'], on: true }], NEXT, [P1, PASS], [P2, PASS], [P1, SUM],
    ];
    expect(played(start, [...moves, ...nextTurn]).end.winner).toBe(P1);
    expect(feats(P1, start, [...moves, ...nextTurn]).flat()).toEqual(['untouched']);
  });

  it('nor when a spell did some of it, whoever passed last, or a Study', () => {
    const ignites: ReadonlyArray<[string, Side, Side, Move[]]> = [
      ['my pass', { hand: [card('c8', 'ignite')] }, {}, [[P1, { t: 'playCard', cardId: 'c8', target: 'opponent' }], [P2, PASS], [P1, PASS]]],
      ['their pass', { hand: [card('c8', 'ignite')] }, { willPower: 5, hand: theirs('ignite') },
        [[P1, { t: 'playCard', cardId: 'c8', target: 'opponent' }], [P2, { t: 'playCard', cardId: 'c51', target: 'opponent' }], [P1, PASS], [P2, PASS]]],
      ['Study', { yard: [card('c8', 'ignite')], battlefield: [...wasp, card('c9', 'landscape')] }, {},
        [[P1, { t: 'study', yardSpellId: 'c8', sacrificeIds: ['c9'], target: 'opponent' }], [P2, PASS], [P1, PASS]]],
    ];
    for (const [what, p1, p2, spell] of ignites) {
      const start = game({ p1: { ...DECKS.p1, battlefield: wasp, ...p1 }, p2: { ...DECKS.p2, willPower: 4, ...p2 } });
      const all: Move[] = [...spell, ...TO_THE_ATTACK, [P1, { t: 'declareAttackers', cardIds: ['c1'], on: true }], NEXT, [P1, PASS], [P2, PASS], [P1, SUM]];
      expect([what, played(start, all).end.winner]).toEqual([what, P1]);
      expect([what, feats(P1, start, all).flat().includes('above')]).toEqual([what, false]);
    }
  });

  it('nor when the other player has WP left: ten landscapes won', () => {
    const lands = Array.from({ length: 9 }, (_, i) => card(`c${i + 11}`, 'landscape'));
    const { start, moves } = attack(wasp, SUM, { p1: { battlefield: [...wasp, ...lands], hand: [card('c8', 'landscape')] } });
    const all: Move[] = [...moves, [P1, { t: 'playCard', cardId: 'c8' }]];
    expect(played(start, all).end).toMatchObject({ winner: P1, endReason: 'landscapes' });
    expect(feats(P1, start, all).flat()).toEqual(['untouched']);
  });

  it('nor when the flyers hit nobody and the other player paid the last WP', () => {
    // Misty Isle prevents the damage, and both pass again after it.
    const { start, moves } = attack(wasp, null, { p2: { willPower: 1, hand: theirs('ignite') } });
    const missed: Move[] = [...moves.slice(0, -1), [P2, { t: 'useAncient' }], [P2, PASS], [P1, PASS]];
    expect(getPlayerState(played(start, missed).end, P2).willPower).toBe(1);
    const all: Move[] = [...missed, [P1, { t: 'endTurn' }], [P2, NEXT[1]], [P2, NEXT[1]], [P2, { t: 'playCard', cardId: 'c51', target: 'opponent' }], [P1, PASS], [P2, PASS]];
    expect(played(start, all).end).toMatchObject({ winner: P1, endReason: 'life' });
    expect(feats(P1, start, all).flat()).not.toContain('above');
  });

  it('what the other player paid is no damage', () => {
    // An Ignite costs its player 1 WP: two of them, from 4 WP, leave what the Wasp takes.
    const { start, moves } = attack(wasp, SUM, { p2: { willPower: 4, hand: theirs('ignite', 'ignite') }, patch: { priorityPlayer: P2 } });
    const ignite = (cardId: string): Move => [P2, { t: 'playCard', cardId, target: 'opponent' }];
    const all = [ignite('c51'), [P1, PASS], ignite('c52'), [P1, PASS], [P2, PASS], ...moves] as Move[];
    const r = played(start, all);
    expect(getPlayerState(r.updates[4].state, P2).willPower).toBe(2);
    expect(r.end.winner).toBe(P1);
    expect(feats(P1, start, all).flat()).toContain('above');
  });

  it('not for who loses', () => {
    const { start, moves } = attack(wasp, SUM, { p2: { willPower: 2 } });
    expect(feats(P2, start, moves).flat()).toEqual([]);
  });

  it('not when the page has not seen the whole game', () => {
    const { start, moves } = attack(wasp, SUM, { p2: { willPower: 2 }, patch: { seq: 40 } });
    expect(feats(P1, start, moves).flat()).not.toContain('above');
  });
});

describe('won with 1 WP left, and won without losing a being', () => {
  const end = (p1: Side, p2: Side = {}, over: Parameters<typeof attack>[2] = {}) => {
    const { start, moves } = attack(mine('shroon'), SUM, { ...over, p1, p2: { willPower: 5, ...p2 } });
    expect(played(start, moves).end.winner).toBe(P1);
    return feats(P1, start, moves).flat();
  };

  it('1 WP, not 2 and not 0', () => {
    expect(end({ willPower: 1 })).toContain('thread');
    expect(end({ willPower: 2 })).not.toContain('thread');
    // Both at 0 WP: the last card decides.
    const start = game({ p1: { willPower: 1, hand: mine('ignite') }, p2: { willPower: 2 } });
    const moves: Move[] = [[P1, { t: 'playCard', cardId: 'c1', target: 'opponent' }], [P2, PASS], [P1, PASS]];
    const last = played(start, moves).end;
    expect([last.winner, last.endReason, getPlayerState(last, P1).willPower]).toEqual([P1, 'finalBlow', 0]);
    expect(feats(P1, start, moves).flat()).toEqual(['untouched']);
  });

  it('every being still there; a landscape gone is no being', () => {
    expect(end({})).toContain('untouched');
    const start = game({ phase: 'combat', combatStep: 'attackers', p1: { battlefield: [...mine('shroon'), card('c9', 'landscape')] }, p2: { ...DECKS.p2, willPower: 5 } });
    const { moves } = attack(mine('shroon'), SUM);
    expect(feats(P1, start, [[P1, { t: 'sacrificeLandscape', cardId: 'c9' }], ...moves]).flat()).toContain('untouched');
  });

  it('not once a being has gone, whatever took it', () => {
    const lost: ReadonlyArray<[string, Side, Side, Move[]]> = [
      ['a spell of the other player', {}, { hand: theirs('ignite') }, [[P2, { t: 'playCard', cardId: 'c51', target: 'c7' }], [P1, PASS], [P2, PASS]]],
      ['a ritual of their own', { yard: [card('c9', 'landscape')] }, {}, [[P1, { t: 'nourish', beingId: 'c7', yardLandscapeId: 'c9' }]]],
    ];
    for (const [what, p1, p2, first] of lost) {
      const setup: Setup = {
        priority: first[0][0], p1: { ...DECKS.p1, battlefield: [...mine('shroon'), card('c7', 'insect')], ...p1 }, p2: { ...DECKS.p2, willPower: 6, ...p2 },
      };
      const start = game(setup);
      const rest: Move[] = [...TO_THE_ATTACK, [P1, { t: 'declareAttackers', cardIds: ['c1'], on: true }], NEXT, [P1, PASS], [P2, PASS], [P1, SUM]];
      const win: Side = { willPower: 5 };
      const all = [...first, ...rest];
      const begin = p2.hand ? start : game({ ...setup, p2: { ...setup.p2, ...win } });
      expect([what, played(begin, all).end.winner]).toEqual([what, P1]);
      expect([what, feats(P1, begin, all).flat().includes('untouched')]).toEqual([what, false]);
    }
  });

  it('a being that went to the ritual zone and came back has not gone', () => {
    const start = game({ p1: { ...DECKS.p1, battlefield: mine('wasp', 'shroon') }, p2: { ...DECKS.p2, willPower: 5 } });
    const moves: Move[] = [
      [P1, { t: 'ritualAdd', cardId: 'c1' }], [P1, { t: 'ritualRemove', cardId: 'c1' }], ...TO_THE_ATTACK,
      [P1, { t: 'declareAttackers', cardIds: ['c2'], on: true }], NEXT, [P1, PASS], [P2, PASS], [P1, SUM],
    ];
    expect(played(start, moves).end.winner).toBe(P1);
    expect(feats(P1, start, moves).flat()).toContain('untouched');
  });

  it('only what the page has seen counts', () => {
    expect(end({ willPower: 1 }, {}, { patch: { seq: 40 } })).toEqual(['thread']);
  });

  it.each(['concede', 'claimAbandon'] as const)('nothing for a win by %s', (t) => {
    const start = game({ p1: { willPower: 1 } });
    const by = t === 'concede' ? P2 : P1;
    const ctx = t === 'concede' ? LOCAL : ONLINE;
    const r = played(start, [[by, { t }]], ctx);
    expect(r.end.winner).toBe(P1);
    expect(feats(P1, start, [[by, { t }]], ctx)).toEqual([[]]);
  });
});

describe('what comes without a move', () => {
  const EVENTS: readonly GameEvent[] = [];
  const snapshot = (state: GameState): MatchUpdate => ({ state, events: EVENTS, move: null });

  it('the start of an online match is no gap, a catch-up is one', () => {
    const { start, moves } = attack(mine('shroon'), SUM, { p2: { willPower: 5 } });
    const end = (first: MatchUpdate) => {
      const watch = watchGame(P1, game());
      watch.hear(first);
      return played(first.state, moves).updates.flatMap(watch.hear);
    };
    expect(end(snapshot({ ...start, seq: 2 }))).toContain('untouched');
    expect(end(snapshot({ ...start, seq: 3 }))).not.toContain('untouched');
  });

  it('the same state once more is no gap either', () => {
    const { start, moves } = attack(mine('shroon'), SUM, { p2: { willPower: 5 } });
    const { updates } = played(start, moves);
    const watch = watchGame(P1, start);
    expect(updates.flatMap((u) => [...watch.hear(u), ...watch.hear(snapshot(u.state))])).toContain('untouched');
  });

  it('a match that ends as no contest gives nothing', () => {
    const watch = watchGame(P1, game());
    expect(watch.hear({ ...snapshot(game()), noContest: { why: 'void' } })).toEqual([]);
  });
});

describe('whole games at random', () => {
  /** Wasps for all beings and Ignites, so that nothing but flyers, Spikes and the Volcano does damage. */
  const flyers = (start: GameState): GameState => {
    const side = (ps: PlayerGameState) => {
      const swap = (cards: CardInstance[]) => cards.map((c) => (CARD_DEFS[c.defId].type === 'being' || c.defId === 'ignite' ? { ...c, defId: 'wasp' } : c));
      return { ...ps, hand: swap(ps.hand), deck: swap(ps.deck) };
    };
    return { ...start, p1State: side(start.p1State), p2State: side(start.p2State) };
  };
  const games = Array.from({ length: 120 }, (_, i) => {
    const updates: MatchUpdate[] = [];
    const [start] = playGame(i + 1, i % 2 === 0 ? 'natural' : 'wild', 250, { hear: (u) => updates.push(deepFreeze(u)), deal: i % 3 === 0 ? flyers : undefined });
    return { start, updates };
  });

  it('tell nothing twice, nothing about the end to who lost, and never both players the same end', () => {
    const seen: Partial<Record<Feat, number>> = {};
    for (const { start, updates } of games) {
      const end = updates[updates.length - 1].state;
      const all = [end.player1, end.player2].map((uid) => updates.flatMap(watchGame(uid, start).hear));
      for (const [i, uid] of [end.player1, end.player2].entries()) {
        expect(new Set(all[i]).size).toBe(all[i].length);
        if (end.winner !== uid) expect(all[i].filter((f) => f !== 'ritual' && f !== 'times')).toEqual([]);
      }
      for (const f of all.flat()) seen[f] = (seen[f] ?? 0) + 1;
    }
    // All five happen in these games, so this is about something.
    expect(Object.keys(seen).sort()).toEqual(['above', 'ritual', 'thread', 'times', 'untouched']);
  });

  it('say `above` exactly when nothing else explains what the loser lost', () => {
    let above = 0;
    for (const { start, updates } of games) {
      const end = updates[updates.length - 1].state;
      if (!end.winner) continue;
      const loser = end.winner === end.player1 ? end.player2 : end.player1;
      let before = start;
      let byFlyers = 0;
      let byAnything = 0;
      for (const { state, move, events } of updates) {
        const lost = getPlayerState(before, loser).willPower - getPlayerState(state, loser).willPower;
        // What the loser paid for themselves (observe.ts, PAID_MOVES): an exiled Cancel too, which the window before the attackers lets a defender use.
        const paid = move!.by === loser && ['playCard', 'ritualAdd', 'ritualForm', 'resolveRitualTarget', 'evolve', 'study', 'lastBreath', 'exileCancel'].includes(move!.action.t);
        if (lost > 0 && !paid) {
          byAnything += lost;
          const { attackers, battlefield } = getPlayerState(before, end.winner);
          const blocked = Object.values(getPlayerState(before, loser).blockers);
          const free = battlefield.filter((c) => attackers.includes(c.id) && !blocked.includes(c.id));
          const combat = events.some((e) => e.k === 'log' && e.lines.includes('Combat resolved.'));
          if (combat && free.every((c) => CARD_DEFS[c.defId].isFlyer)) byFlyers += lost;
        }
        before = state;
      }
      const told = updates.flatMap(watchGame(end.winner, start).hear).includes('above');
      expect(told).toBe(getPlayerState(end, loser).willPower < 1 && byFlyers > 0 && byFlyers === byAnything);
      if (told) above += 1;
    }
    expect(above).toBeGreaterThan(0);
  });
});
