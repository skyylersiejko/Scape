// What Willow learns from a game (game/lineage/study.ts) and how she plays it (ai.ts willowsChoice). The owner, 24 Dec
// 2026: "if the opponent did a better job at any decision it would add that state to its understanding and keep it
// for later games"; answer 3, "better" by a card on average and on 5 deals of 6; where that can't decide, "roll a dice
// if its more than 50% then choose the players. else dont." Without a lineage she plays exactly as she always has.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { positionValue, willowsChoice, willowsMoves } from '../../src/game/ai';
import { gistOf, movesOfGist } from '../../src/game/lineage/gist';
import { redeal } from '../../src/game/lineage/redeal';
import { decisionKind, situationOf } from '../../src/game/lineage/situation';
import {
  BUDGET, DICE_TAKES_ABOVE, betterOnMost, clearlyBetter, diceRoll, studyAll, takesThePlayers, type Decision,
} from '../../src/game/lineage/study';
import type { Lineage } from '../../src/game/lineage/store';
import { idOf, position, type Spec } from '../legal/positions';
import { P1, P2, other } from '../reducer/fixtures';
import { LESSON, PLAYER, WILLOW, game, keepsOneBack } from './lineage-games';

describe('"clearly better", and the dice where Willow can\'t decide', () => {
  it('by a card on average and on 5 deals of 6', () => {
    expect(clearlyBetter([4, 4, 4, 4, 4, -1])).toBe(true);
    expect(clearlyBetter([3, 3, 3, 3, -1, -1]), 'only 4 of 6').toBe(false);
    expect(clearlyBetter([2, 2, 2, 2, 2, 2]), 'less than a card on average').toBe(false);
  });

  it("can't be asked where fewer than all six deals were played out, none included", () => {
    expect(clearlyBetter([9, 9, 9, 9, 9])).toBeNull();
    expect(clearlyBetter([])).toBeNull();
  });

  it("the dice: 1 to 100, the same for the same seed; more than 50 takes the player's move (the owner, 24 Dec 2026)", () => {
    const rolls = Array.from({ length: 400 }, (_, i) => diceRoll(`g/${i}/dice`));
    expect(rolls.every(roll => Number.isInteger(roll) && roll >= 1 && roll <= 100)).toBe(true);
    expect(diceRoll('g/7/dice')).toBe(rolls[7]);
    const above = rolls.filter(takesThePlayers).length;
    expect(above, 'about half of the rolls').toBeGreaterThan(160);
    expect(above, 'about half of the rolls').toBeLessThan(240);
    expect([DICE_TAKES_ABOVE, takesThePlayers(50), takesThePlayers(51)]).toEqual([50, false, true]);
  });

  it('a lesson she played is judged on fewer deals without a dice: better on more than half, and on average', () => {
    expect(betterOnMost([1, 1, -0.5])).toBe(true);
    expect(betterOnMost([1, -1])).toBe(false);
    expect(betterOnMost([2, 2, 2, -1, -1, -1]), 'half is not more than half').toBe(false);
    expect(betterOnMost([0.5, 0.5, 0.5, 0.5, -0.5, -0.5])).toBe(true);
    expect(betterOnMost([0.5, 0.5, 0.5, 0.5, -1, -1]), 'better more often, but not on average').toBe(false);
    expect(betterOnMost([])).toBe(false);
  });
});

describe('the deals of a study', () => {
  it("what the decider couldn't know dealt again; every card keeps its place, every pile its size; the same seed the same", () => {
    const s = position({ turn: 'me', me: { hand: ['ignite', 'wasp'], deck: ['spike', 'grow', 'cancel'] }, opp: { hand: ['insect', 'merfolk'], deck: ['pondus', 'shroon', 'cephalodon'] } }, P1);
    const a = redeal(s, P1, 'x');
    expect(a.p1State.hand, 'my own hand stays').toEqual(s.p1State.hand);
    const ids = (cards: { id: string }[]) => cards.map(c => c.id);
    for (const zone of ['hand', 'deck'] as const) expect(ids(a.p2State[zone])).toEqual(ids(s.p2State[zone]));
    const faces = (st: typeof s) => [...st.p2State.hand, ...st.p2State.deck].map(c => c.defId).sort();
    expect(faces(a)).toEqual(faces(s));
    expect(redeal(s, P1, 'x')).toEqual(a);
    const dealt = Array.from({ length: 12 }, (_, i) => redeal(s, P1, `y${i}`).p2State.hand.map(c => c.defId).join());
    expect(new Set(dealt).size, 'deals differ').toBeGreaterThan(3);
    expect(redeal(s, P1, 'x').rng).not.toEqual(s.rng);
    // Cavern of the See: the hand that is seen stays.
    expect(redeal(s, P1, 'x', true).p2State.hand).toEqual(s.p2State.hand);
  });
});

describe('the study of a game', () => {
  it('finds the move of the player that beat hers, and keeps it as a lesson in its situation', () => {
    const { tape } = game(LESSON.seed, keepsOneBack);
    const result = studyAll({ decisions: tape.decisions, player: PLAYER, lineage: {}, seed: `g${LESSON.seed}`, at: 7 });
    expect(result.cut).toBe(false);
    expect(result.compared).toBeGreaterThan(0);
    expect(Object.values(result.lineage)).toEqual([
      { k: LESSON.k, m: LESSON.m, n: 1, g: expect.any(Number), u: 0, at: 7 },
    ]);
    expect(result.lineage.e000.g).toBeGreaterThanOrEqual(2.5);
    expect([result.learned, result.slots]).toEqual([1, ['e000']]);
  });

  it('the same game studied again gives the same lessons', () => {
    const { tape } = game(1, keepsOneBack);
    const input = { decisions: tape.decisions, player: PLAYER, lineage: {}, seed: 'g1', at: 1 };
    // A clock that stands still: on a busy machine the budget's time must not cut one of the two short.
    const still = () => 0;
    const first = studyAll(input, still);
    expect(first.cut).toBe(false);
    expect(studyAll(input, still)).toEqual(first);
  }, 20_000); // two whole studies: about 3 s on an idle machine

  it('where the player did as she would have, nothing is compared and nothing learned', () => {
    const { tape } = game(2, willowsMoves);
    expect(tape.decisions.length).toBeGreaterThan(20);
    const result = studyAll({ decisions: tape.decisions, player: PLAYER, lineage: {}, seed: 'g2', at: 1 });
    expect([result.compared, result.learned, result.slots]).toEqual([0, 0, []]);
  });

  it('the budget cuts it short: its time', () => {
    const { tape } = game(4, keepsOneBack);
    let now = 0;
    const clock = () => (now += BUDGET.ms / 2 + 1);
    const result = studyAll({ decisions: tape.decisions, player: PLAYER, lineage: {}, seed: 'g4', at: 1 }, clock);
    expect(result.cut).toBe(true);
  });

  it("a lesson she played is counted, and checked against what she'd have done", () => {
    const spec: Spec = { turn: 'me', at: 'attackers', me: { field: ['merfolk', 'insect', 'insect'] }, opp: { wp: 20, field: ['wasp'] } };
    const before = position(spec, P2);
    const k = situationOf(before, P2)!;
    const lineage: Lineage = { e000: { k, m: 'k:in.in', n: 2, g: 4, u: 0, at: 1 } };
    const own = willowsMoves(before, P2);
    const decision: Decision = { before, by: P2, kind: 'k', moves: movesOfGist(before, P2, 'k', 'k:in.in')!, lesson: { k, m: 'k:in.in', own } };
    const result = studyAll({ decisions: [decision], player: P1, lineage, seed: 's', at: 9 });
    expect(result.checked).toBe(1);
    expect(result.lineage.e000).toEqual({ k, m: 'k:in.in', n: expect.any(Number), g: 4, u: 1, at: 9 });
    expect([1, 2, 3]).toContain(result.lineage.e000.n);
  });

  it("where no deal can be played out she can't decide: the dice takes the player's move above 50, else not, with no gain", () => {
    // The player's two Insects are spent, so their attack with both is refused on every deal.
    const spec: Spec = { turn: 'me', at: 'attackers', me: { field: ['merfolk', 'insect', 'insect'] }, opp: { wp: 20, field: ['wasp'] } };
    const fresh = position(spec, P1);
    const battlefield = fresh.p1State.battlefield.map(card => (card.defId === 'insect' ? { ...card, exhausted: true } : card));
    const before: GameState = { ...fresh, p1State: { ...fresh.p1State, battlefield } };
    const insects = battlefield.filter(card => card.defId === 'insect').map(card => card.id);
    const decision: Decision = { before, by: P1, kind: 'k', moves: [{ t: 'declareAttackers', cardIds: insects, on: true }] };
    const outcomes = Array.from({ length: 12 }, (_, i) => {
      const seed = `dice${i}`;
      const result = studyAll({ decisions: [decision], player: P1, lineage: {}, seed, at: 1 });
      return { compared: result.compared, takes: takesThePlayers(diceRoll(`${seed}/0/dice`)), learned: result.learned, lesson: result.lineage.e000 };
    });
    for (const { compared, takes, learned, lesson } of outcomes) {
      expect(compared).toBe(1);
      expect(learned).toBe(takes ? 1 : 0);
      if (takes) expect(lesson).toEqual({ k: expect.any(String), m: 'k:in.in', n: 1, g: 0, u: 0, at: 1 });
    }
    expect(new Set(outcomes.map(({ takes }) => takes)), 'both faces came up').toEqual(new Set([true, false]));
  });
});

describe('Willow with a lineage', () => {
  const ATTACK: Spec = { turn: 'me', at: 'attackers', me: { field: ['merfolk', 'insect', 'insect'] }, opp: { wp: 20, field: ['wasp'] } };

  it.each([['player 1', P1], ['player 2', P2]] as const)('plays the lesson of the situation, in either seat (%s)', (_, me) => {
    const s = position(ATTACK, me);
    const k = situationOf(s, me)!;
    const choice = willowsChoice(s, me, { e003: { k, m: 'k:in.in', n: 1, g: 4, u: 0, at: 1 } });
    expect(gistOf(s, me, 'k', choice.moves)).toBe('k:in.in');
    expect(choice.lesson).toEqual({ k, m: 'k:in.in', own: willowsMoves(s, me) });
    expect(willowsMoves(s, me, { e003: { k, m: 'k:in.in', n: 1, g: 4, u: 0, at: 1 } })).toEqual(choice.moves);
  });

  it('without a lineage, or without a lesson for the situation, exactly as before', () => {
    const s = position(ATTACK, P1);
    const own = willowsMoves(s, P1);
    expect(willowsChoice(s, P1, {})).toEqual({ moves: own });
    expect(willowsMoves(s, P1, undefined)).toEqual(own);
    expect(willowsChoice(s, P1, { e000: { k: 'k|other', m: 'k:-', n: 1, g: 4, u: 0, at: 1 } })).toEqual({ moves: own });
  });

  it('leaves a lesson that is clearly worse than her own move here', () => {
    // Her Ignite wins the game; a lesson says move on.
    const s = position({ turn: 'me', me: { hand: ['ignite'], wp: 10 }, opp: { wp: 2 } }, P1);
    const k = situationOf(s, P1)!;
    const choice = willowsChoice(s, P1, { e000: { k, m: 'next', n: 5, g: 9, u: 0, at: 1 } });
    expect(choice).toEqual({ moves: [{ t: 'playCard', cardId: idOf(s, P1, 'ignite'), target: 'opponent' }] });
  });

  it('her landscape comes first, and a move she can\'t make is no lesson', () => {
    const land = position({ turn: 'me', me: { hand: ['landscape', 'insect'], field: ['landscape'] } }, P1);
    const k = situationOf(land, P1)!;
    expect(willowsChoice(land, P1, { e000: { k, m: 'p:in', n: 1, g: 4, u: 0, at: 1 } }).lesson).toBeUndefined();
    const s = position(ATTACK, P1);
    expect(willowsChoice(s, P1, { e000: { k: situationOf(s, P1)!, m: 'k:po', n: 1, g: 4, u: 0, at: 1 } }).lesson).toBeUndefined();
  });

  it('plays her lesson in a whole game where its situation comes, and it is on the tape for the next study', () => {
    // A game of hers as she plays it: her first attack with two beings or more.
    let first: { state: GameState; k: string; keep: string } | null = null;
    game(2, willowsMoves, undefined, (s, uid) => {
      if (first || uid !== WILLOW || decisionKind(s, uid) !== 'k') return;
      const all = willowsMoves(s, uid);
      const attackers = all.find(m => m.t === 'declareAttackers');
      if (attackers?.t !== 'declareAttackers' || attackers.cardIds.length < 2) return;
      // The lesson: the same attack with one being kept back.
      const keep = gistOf(s, uid, 'k', [{ ...attackers, cardIds: attackers.cardIds.slice(1) }])!;
      first = { state: s, k: situationOf(s, uid)!, keep };
    });
    expect(first, 'she attacks with two in that game').not.toBeNull();
    const { k, keep } = first!;
    const { tape } = game(2, willowsMoves, { e000: { k, m: keep, n: 3, g: 3, u: 0, at: 1 } });
    const played = tape.decisions.filter(d => d.by === WILLOW && d.lesson);
    expect(played.length).toBeGreaterThan(0);
    expect(played[0].lesson).toEqual({ k, m: keep, own: expect.any(Array) });
    expect(gistOf(played[0].before, WILLOW, 'k', played[0].moves)).toBe(keep);
  });

  it("the measure of a position is hers: what it is worth to that player, a won game 1000", () => {
    const s = position({ turn: 'me', me: { hand: ['ignite'] }, opp: { wp: 2 } }, P1);
    const won = { ...s, winner: P1 };
    expect(positionValue(won, P1)).toBe(1000);
    expect(positionValue(won, other(P1))).toBe(-1000);
    const moves: GameAction[] = [{ t: 'advancePhase' }];
    expect(typeof positionValue(s, P1)).toBe('number');
    expect(moves).toHaveLength(1);
  });
});
