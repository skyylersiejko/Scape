// A countered card does nothing, its Ignite's 1 more included (engine.ts, addedDamage; CONTRACT.md §8, "Ignites add
// up"): whatever order the Cancel and the Ignites lie in on the stack, and with a Cancel on the Cancel. A stack ritual
// still counts every card played, countered or not (Storm Flyer). Through the whole reducer, local and online.
import { describe, expect, it } from 'vitest';
import type { ApplyCtx } from '../../src/game/actions/types';
import type { GameState } from '../../src/types';
import { MODES, P1, P2, card, game, lands, ok, player, viaReducer } from './fixtures';

/** The player with priority passes, then the other: the stack resolves. */
function bothPass(s: GameState, ctx: ApplyCtx): GameState {
  const once = ok(viaReducer(s, s.priorityPlayer, { t: 'passPriority' }, ctx));
  return ok(viaReducer(once, once.priorityPlayer, { t: 'passPriority' }, ctx));
}
const top = (s: GameState): string => s.stack[s.stack.length - 1].id;
const damageOn = (s: GameState, id: string): number | undefined => player(s, P1).battlefield.find((c) => c.id === id)?.counters;

describe.each(MODES)('a Cancel and the Ignites on the stack (%s)', (_mode, ctx) => {
  // P2's turn. P2: two Ignites and a Cancel; P1: a Cancel and a Pondus, 3/3.
  const start = (): GameState => game({
    turn: P2,
    p1: { willPower: 20, hand: [card('c103', 'cancel')], battlefield: [...lands(P1, 6), card('c120', 'pondus')] },
    p2: { willPower: 20, hand: [card('c201', 'ignite'), card('c202', 'ignite'), card('c203', 'cancel')], battlefield: lands(P2, 6) },
  });

  it('the countered Ignite adds nothing to the one over it: Pondus takes 2 and lives', () => {
    let s = ok(viaReducer(start(), P2, { t: 'playCard', cardId: 'c201', target: 'c120' }, ctx));
    s = ok(viaReducer(s, P1, { t: 'playCard', cardId: 'c103', target: top(s) }, ctx));
    s = ok(viaReducer(s, P2, { t: 'playCard', cardId: 'c202', target: 'c120' }, ctx));
    s = bothPass(s, ctx);
    expect(s.stack).toEqual([]);
    expect(damageOn(s, 'c120')).toBe(2);
    expect(player(s, P2).yard.map((c) => c.id).sort()).toEqual(['c201', 'c202']);
    expect(s.log).toContain('Cancel countered Ignite.');
    expect(s.log.filter((line) => line.startsWith('Ignite deals'))).toEqual([]);
  });

  it('a Cancel over both: the Ignite it leaves deals 2', () => {
    let s = ok(viaReducer(start(), P2, { t: 'playCard', cardId: 'c201', target: 'c120' }, ctx));
    const first = top(s);
    s = ok(viaReducer(s, P1, { t: 'passPriority' }, ctx));
    s = ok(viaReducer(s, P2, { t: 'playCard', cardId: 'c202', target: 'c120' }, ctx));
    s = ok(viaReducer(s, P1, { t: 'playCard', cardId: 'c103', target: first }, ctx));
    s = bothPass(s, ctx);
    expect(damageOn(s, 'c120')).toBe(2);
    expect(player(s, P2).yard.map((c) => c.id).sort()).toEqual(['c201', 'c202']);
  });

  it('a Cancel on the Cancel: the Ignite it was aimed at resolves and counts, so both deal 3', () => {
    let s = ok(viaReducer(start(), P2, { t: 'playCard', cardId: 'c201', target: 'opponent' }, ctx));
    s = ok(viaReducer(s, P1, { t: 'playCard', cardId: 'c103', target: top(s) }, ctx));
    s = ok(viaReducer(s, P2, { t: 'playCard', cardId: 'c203', target: top(s) }, ctx));
    s = ok(viaReducer(s, P1, { t: 'passPriority' }, ctx));
    s = ok(viaReducer(s, P2, { t: 'playCard', cardId: 'c202', target: 'opponent' }, ctx));
    const before = player(s, P1).willPower;
    s = bothPass(s, ctx);
    expect(before - player(s, P1).willPower).toBe(6);
    expect(player(s, P1).yard.map((c) => c.id)).toEqual(['c103']);
    expect(s.log.filter((line) => line === 'Ignite deals 3: 1 more for the other on the stack.')).toHaveLength(2);
  });

  it('a stack ritual still counts a countered card: a Wasp, a Cancel on it and an Ignite make Storm Flyer', () => {
    let s = ok(viaReducer(game({
      turn: P2,
      p1: { willPower: 20, hand: [card('c103', 'cancel')], battlefield: lands(P1, 6) },
      p2: { willPower: 20, hand: [card('c211', 'wasp'), card('c212', 'ignite'), card('c213', 'landscape')], battlefield: lands(P2, 6) },
    }), P2, { t: 'playCard', cardId: 'c211', pay: { k: 'discard', cardId: 'c213' } }, ctx));
    s = ok(viaReducer(s, P1, { t: 'playCard', cardId: 'c103', target: top(s) }, ctx));
    s = ok(viaReducer(s, P2, { t: 'playCard', cardId: 'c212', target: 'opponent' }, ctx));
    s = bothPass(s, ctx);
    expect(player(s, P2).yard.map((c) => c.id)).toContain('c211');
    expect(player(s, P2).battlefield.map((c) => c.defId)).toContain('flyer_token');
  });
});
