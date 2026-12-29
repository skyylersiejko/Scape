// Rounds of passes, as in Magic: a card resolves, or a step ends, once both players have passed in a row,
// with nothing done between. Whatever else a player does begins a new round, and they keep priority.
import { describe, expect, it } from 'vitest';
import type { GameAction } from '../../src/game/actions/types';
import type { GameState } from '../../src/types';
import { getPlayerState } from '../../src/game/engine';
import { getPending } from '../../src/game/pending';
import { chooseNew } from '../lib/stack';
import { MODES, P1, P2, card, game, lands, ok, viaReducer, type Setup, type Side } from '../families/fixtures';

const PASS: GameAction = { t: 'passPriority' };
const step = (s: GameState) => (s.phase === 'combat' ? s.combatStep : s.phase);

/** Everything a player may do in the other one's turn besides a card on the stack, and what they need for it. The new Ancient for a Cancel is chosen at once. */
const ACTS: ReadonlyArray<[what: string, side: Side, action: GameAction]> = [
  ['a landscape given up', { battlefield: [card('c1', 'landscape'), card('c2', 'landscape')] }, { t: 'sacrificeLandscape', cardId: 'c1' }],
  ['a card put into the ritual zone', { battlefield: [card('c1', 'insect'), card('c2', 'insect')] }, { t: 'ritualAdd', cardId: 'c1' }],
  ['a card taken back from there', { battlefield: [card('c2', 'insect')], ritualZone: [card('c1', 'insect')] }, { t: 'ritualRemove', cardId: 'c1' }],
  ['two of one name given up for a card', { ritualZone: [card('c1', 'insect'), card('c2', 'insect')], deck: [card('c3', 'grow')] }, { t: 'ritualDraw' }],
  ['three cards discarded for one', { hand: ['c1', 'c2', 'c3'].map(id => card(id, 'pondus')), deck: [card('c4', 'grow')] }, { t: 'discardThree', cardIds: ['c1', 'c2', 'c3'] }],
  ['an Ancient', {}, { t: 'useAncient' }],
  ['a Cancel exiled for a new Ancient', { hand: [card('c1', 'cancel')] }, { t: 'exileCancel', cardId: 'c1' }],
  ['Last Breath', { yard: Array.from({ length: 10 }, (_, i) => card(`c${i + 1}`, 'insect')) }, { t: 'lastBreath' }],
];

describe.each(MODES)('a round of passes, %s', (_mode, ctx) => {
  /** `who` passes in `s`. */
  const pass = (s: GameState, who: string): GameState => {
    expect(s.priorityPlayer).toBe(who);
    return ok(viaReducer(s, who, PASS, ctx));
  };
  const act = (s: GameState, action: GameAction): GameState => chooseNew(ok(viaReducer(s, P2, action, ctx)), ctx).state;
  const ONE_LANDSCAPE: Side = { battlefield: lands(P1, 1) };

  it.each(ACTS)('%s, after the other player has passed: they pass again before the step ends', (_what, side, action) => {
    const start = game({ p1: ONE_LANDSCAPE, p2: { hadLandscape: false, ...side } });
    const passed = pass(start, P1);
    const acted = act(passed, action);
    expect([acted.priorityPlayer, step(acted)]).toEqual([P2, 'play1']);
    const back = pass(acted, P2);
    expect([back.priorityPlayer, step(back)]).toEqual([P1, 'play1']);
    // The turn player has seen it and passes: now both have, one after the other.
    expect(step(pass(back, P1))).toBe('play2');
  });

  it.each(ACTS)('%s, over a card on the stack that the other player has passed: it does not resolve before they pass again', (_what, side, action) => {
    const setup: Setup = { p1: { ...ONE_LANDSCAPE, hand: [card('c90', 'ignite')] }, p2: { hadLandscape: false, ...side } };
    const cast = ok(viaReducer(game(setup), P1, { t: 'playCard', cardId: 'c90', target: 'opponent' }, ctx));
    const back = pass(act(pass(cast, P1), action), P2);
    expect([back.stack.length, back.priorityPlayer]).toEqual([1, P1]);
    expect(pass(back, P1).stack).toEqual([]);
  });

  it('what a player does before anybody has passed changes nothing: two passes, and the step ends', () => {
    const start = game({ p1: { battlefield: [card('c1', 'landscape'), card('c2', 'landscape')] } });
    const acted = ok(viaReducer(start, P1, { t: 'sacrificeLandscape', cardId: 'c1' }, ctx));
    expect(step(pass(pass(acted, P1), P2))).toBe('play2');
  });

  it('End Turn in the end step is a pass like any other: with the other player\'s before it, the turn is over', () => {
    const deck = [1, 2].map(n => card(`c8${n}`, 'grow'));
    const start = game({ p1: { ...ONE_LANDSCAPE, deck }, p2: { hadLandscape: false, deck: deck.map(c => ({ ...c, id: `${c.id}9` })) } });
    const ending = ok(viaReducer(start, P1, { t: 'endTurn' }, ctx));
    expect([step(ending), ending.priorityPlayer]).toEqual(['end', P2]);
    const used = ok(viaReducer(ending, P2, { t: 'useAncient' }, ctx));
    const back = pass(used, P2);
    expect([step(back), back.priorityPlayer, getPending(back)?.kind]).toEqual(['end', P1, 'respond']);
    const over = ok(viaReducer(back, P1, { t: 'endTurn' }, ctx));
    expect([over.currentTurn, over.turnNumber]).toEqual([P2, start.turnNumber + 1]);
  });
});

describe.each(MODES)('a new Ancient over cards that are left on the stack, %s', (_mode, ctx) => {
  it.each([[P1, P1], [P1, P2], [P2, P1], [P2, P2]])("in %s's turn, the Grow is %s's: its choice is no pass and no move of the round, and the turn player has priority first after it", (turn, grower) => {
    const s = game({
      turn,
      p1: { willPower: 40, hand: [card('c1', 'ignite'), card('c2', 'grow')], battlefield: lands(P1, 2), deck: [card('c3', 'landscape')] },
      p2: { willPower: 40, hand: [card('c4', 'ignite'), card('c5', 'grow')], battlefield: lands(P2, 2), deck: [card('c6', 'landscape')] },
    });
    const move = (at: GameState, who: string, action: GameAction) => ok(viaReducer(at, who, action, ctx));
    let at = move(s, turn, { t: 'playCard', cardId: turn === P1 ? 'c1' : 'c4', target: 'opponent' });
    if (grower !== turn) at = move(at, turn, PASS);
    at = move(at, grower, { t: 'playCard', cardId: grower === P1 ? 'c2' : 'c5' });
    at = move(move(at, grower, PASS), grower === P1 ? P2 : P1, PASS);
    expect([at.stack.length, at.priorityPlayer, at.passedBy, getPending(at)]).toEqual([1, turn, undefined, { kind: 'newAncient', actors: [grower] }]);
    at = move(at, grower, { t: 'reselectAncient', defId: 'nest_of_swarm' });
    expect([at.stack.length, at.priorityPlayer, at.passedBy, getPending(at)]).toEqual([1, turn, undefined, { kind: 'stack', actors: [turn] }]);
    // The next card resolves once both have passed after the choice.
    const other = turn === P1 ? P2 : P1;
    at = move(at, turn, PASS);
    expect([at.stack.length, at.priorityPlayer]).toEqual([1, other]);
    expect(move(at, other, PASS).stack).toEqual([]);
  });
});

describe('Stack War', () => {
  /** P1's turn with five Ignites; P2 has one too. Nobody can lose by them. */
  const start = game({
    p1: { hand: [1, 2, 3, 4, 5].map(n => card(`c${n}`, 'ignite')), battlefield: lands(P1, 1), willPower: 90, deck: [card('c80', 'grow')] },
    p2: { hand: [card('c9', 'ignite')], willPower: 90, deck: [card('c81', 'grow')], hadLandscape: false },
  });
  const cast = (s: GameState, who: string, cardId: string) => ok(viaReducer(s, who, { t: 'playCard', cardId, target: 'opponent' }));
  const bothPass = (s: GameState) => ok(viaReducer(ok(viaReducer(s, s.priorityPlayer, PASS)), s.priorityPlayer === P1 ? P2 : P1, PASS));
  const drew = (s: GameState) => [P1, P2].filter(uid => getPlayerState(s, uid).deck.length === 0);

  it('five cards on the stack at once: whoever played the last one draws, once the stack is empty', () => {
    let s = ['c1', 'c2', 'c3', 'c4', 'c5'].reduce((at, id) => cast(at, P1, id), start);
    while (s.stack.length > 0) {
      expect(drew(s)).toEqual([]);
      s = bothPass(s);
    }
    expect(drew(s)).toEqual([P1]);
  });

  it('a card played later, when some have resolved, is the last one then', () => {
    let s = ['c1', 'c2', 'c3', 'c4', 'c5'].reduce((at, id) => cast(at, P1, id), start);
    s = bothPass(bothPass(s));
    expect(s.stack).toHaveLength(3);
    s = cast(ok(viaReducer(s, P1, PASS)), P2, 'c9');
    while (s.stack.length > 0) s = bothPass(s);
    expect(drew(s)).toEqual([P2]);
  });

  it('four at once, and a fifth when one has resolved: none', () => {
    let s = ['c1', 'c2', 'c3', 'c4'].reduce((at, id) => cast(at, P1, id), start);
    s = cast(bothPass(s), P1, 'c5');
    while (s.stack.length > 0) s = bothPass(s);
    expect(drew(s)).toEqual([]);
  });
});
