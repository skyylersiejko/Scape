// A countered card does nothing, its Ignite's 1 more included (engine.ts, addedDamage; CONTRACT.md §8, "Ignites add
// up"): whatever order the Cancel and the Ignites lie in on the stack, and with a Cancel on the Cancel. The cards resolve
// one at a time, so an Ignite that has resolved still counts for one that resolves, or is even cast, after it over the same
// stack. A stack ritual counts the card that its own Cancel has countered (Storm Flyer). Through the whole reducer, local
// and online.
import { describe, expect, it } from 'vitest';
import type { ActionOf } from '../../src/game/actions/types';
import type { GameState } from '../../src/types';
import { resolveAll, resolveTop } from '../lib/stack';
import { MODES, P1, P2, card, game, lands, ok, player, viaReducer } from './fixtures';

const top = (s: GameState): string => s.stack[s.stack.length - 1].id;
const damageOn = (s: GameState, id: string): number | undefined => player(s, P1).battlefield.find((c) => c.id === id)?.counters;
const yardOf = (s: GameState, uid: string): string[] => player(s, uid).yard.map((c) => c.id).sort();
const ONE_MORE = 'Ignite deals 3: 1 more for the other Ignite of this stack.';

describe.each(MODES)('a Cancel and the Ignites on the stack (%s)', (_mode, ctx) => {
  // P2's turn. P2: two Ignites, a Cancel and an Insect; P1: a Cancel and a Pondus, 3/3.
  const start = (): GameState => game({
    turn: P2,
    p1: { willPower: 20, hand: [card('c103', 'cancel')], battlefield: [...lands(P1, 6), card('c120', 'pondus')] },
    p2: {
      willPower: 20, battlefield: lands(P2, 6),
      hand: [card('c201', 'ignite'), card('c202', 'ignite'), card('c203', 'cancel'), card('c204', 'insect')],
    },
  });
  /** `uid` casts a card, and keeps priority. */
  const play = (s: GameState, uid: string, how: Omit<ActionOf<'playCard'>, 't'>): GameState => ok(viaReducer(s, uid, { t: 'playCard', ...how }, ctx));
  /** `uid`, who has priority, passes. */
  const pass = (s: GameState, uid: string): GameState => ok(viaReducer(s, uid, { t: 'passPriority' }, ctx));
  /** Both pass over every card. */
  const resolved = (s: GameState): GameState => resolveAll(s, ctx).state;

  it('the countered Ignite adds nothing to the one over it: Pondus takes 2 and lives', () => {
    let s = pass(play(start(), P2, { cardId: 'c201', target: 'c120' }), P2);
    s = pass(play(s, P1, { cardId: 'c103', target: top(s) }), P1);
    s = resolved(play(s, P2, { cardId: 'c202', target: 'c120' }));
    expect(s.stack).toEqual([]);
    expect(damageOn(s, 'c120')).toBe(2);
    expect(yardOf(s, P2)).toEqual(['c201', 'c202']);
    expect(s.log).toContain('Cancel countered Ignite.');
    expect(s.log.filter((line) => line.startsWith('Ignite deals'))).toEqual([]);
  });

  it('a Cancel over both: the Ignite it leaves deals 2', () => {
    let s = play(start(), P2, { cardId: 'c201', target: 'c120' });
    const first = top(s);
    s = pass(play(s, P2, { cardId: 'c202', target: 'c120' }), P2);
    s = resolved(play(s, P1, { cardId: 'c103', target: first }));
    expect(damageOn(s, 'c120')).toBe(2);
    expect(yardOf(s, P2)).toEqual(['c201', 'c202']);
  });

  it('a Cancel on the Cancel: the Ignite it was aimed at resolves and counts, so both deal 3', () => {
    let s = pass(play(start(), P2, { cardId: 'c201', target: 'opponent' }), P2);
    s = pass(play(s, P1, { cardId: 'c103', target: top(s) }), P1);
    s = play(s, P2, { cardId: 'c203', target: top(s) });
    s = play(s, P2, { cardId: 'c202', target: 'opponent' });
    const before = player(s, P1).willPower;
    s = resolved(s);
    expect(before - player(s, P1).willPower).toBe(6);
    expect(yardOf(s, P1)).toEqual(['c103']);
    expect(s.log.filter((line) => line === ONE_MORE)).toHaveLength(2);
  });

  it('the upper Ignite has resolved when the lower one does, and both deal 3; a Cancel that comes in between takes the lower one alone', () => {
    const both = play(play(start(), P2, { cardId: 'c201', target: 'opponent' }), P2, { cardId: 'c202', target: 'opponent' });
    const between = resolveTop(both, ctx).state;
    expect([player(between, P1).willPower, between.stack.map((e) => e.cardInstanceId)]).toEqual([20 - 3, ['c201']]);
    expect(player(resolved(between), P1).willPower).toBe(20 - 3 - 3);

    const answered = play(pass(between, P2), P1, { cardId: 'c103', target: top(between) });
    expect(player(resolved(answered), P1).willPower).toBe(20 - 3 - 3); // the 3 of the upper Ignite, and what the Cancel costs
    expect(yardOf(resolved(answered), P2)).toEqual(['c201', 'c202']);
  });

  it('an Ignite cast after another one has resolved over the same card deals 3, and 2 when that one was countered or lay on a stack of its own', () => {
    // P2's Insect, and over it P2's Ignite at P1.
    const first = play(play(start(), P2, { cardId: 'c204' }), P2, { cardId: 'c201', target: 'opponent' });
    const after = resolveTop(first, ctx).state;
    expect([player(after, P1).willPower, after.stack.map((e) => e.cardDefId)]).toEqual([20 - 2, ['insect']]);
    expect(player(resolved(play(after, P2, { cardId: 'c202', target: 'opponent' })), P1).willPower).toBe(20 - 2 - 3);

    // The same with P1's Cancel at the first Ignite.
    const countered = resolveTop(play(pass(first, P2), P1, { cardId: 'c103', target: top(first) }), ctx).state;
    expect(countered.stack.map((e) => e.cardDefId)).toEqual(['insect']);
    expect(player(resolved(play(countered, P2, { cardId: 'c202', target: 'opponent' })), P1).willPower).toBe(20 - 3 - 2);

    const again = play(resolved(after), P2, { cardId: 'c202', target: 'opponent' });
    expect(player(resolved(again), P1).willPower).toBe(20 - 2 - 2);
  });

  it('a stack ritual counts the card that its own Cancel has countered: a Wasp, a Cancel on it and an Ignite make Storm Flyer', () => {
    let s = pass(play(game({
      turn: P2,
      p1: { willPower: 20, hand: [card('c103', 'cancel')], battlefield: lands(P1, 6) },
      p2: { willPower: 20, hand: [card('c211', 'wasp'), card('c212', 'ignite'), card('c213', 'landscape')], battlefield: lands(P2, 6) },
    }), P2, { cardId: 'c211', pay: { k: 'discard', cardId: 'c213' } }), P2);
    s = pass(play(s, P1, { cardId: 'c103', target: top(s) }), P1);
    s = resolved(play(s, P2, { cardId: 'c212', target: 'opponent' }));
    expect(yardOf(s, P2)).toContain('c211');
    expect(player(s, P2).battlefield.map((c) => c.defId)).toContain('flyer_token');
  });
});
