// Like a player with auto-pass Willow lets the quiet windows go by (ai.ts, legal.ts isQuiet), but never a win: in the
// player's turn they could win before her next window that counts.
import { expect, it } from 'vitest';
import { willowsMoves } from '../../src/game/ai';
import { isQuiet } from '../../src/game/legal';
import { SEATS, position, times, type Spec } from '../legal/positions';

const LANDS = times(2, 'landscape');

it.each(SEATS.flatMap(([seat, me]) => [
  ...(['draw', 'play1', 'play2', 'after'] as const).map(at => [seat, me, "the player's", 'opp', at] as const),
  ...(['draw', 'pre', 'attacked', 'after', 'end'] as const).map(at => [seat, me, 'her own', 'me', at] as const),
]))('Willow as %s in %3$s %5$s: she takes a win and passes without one', (_seat, me, _whose, turn, at) => {
  const first = (wp: number, mine: Spec['me']): string => {
    const s = position({ turn, at, me: { field: LANDS, ...mine }, opp: { wp, field: LANDS } }, me);
    expect(isQuiet(s, me)).toBe(true);
    return willowsMoves(s, me)[0].t;
  };
  expect([first(2, { hand: ['ignite'] }), first(3, { hand: ['ignite'] })]).toEqual(['playCard', 'passPriority']);
  expect([first(3, { ancient: 'smoldering_volcano' }), first(4, { ancient: 'smoldering_volcano' })]).toEqual(['useAncient', 'passPriority']);
});
