// The defender takes a block back before Done Blocking (withdrawBlockers): the being blocks no more and the attacker
// it blocked goes unblocked, as if it never was. Only the defender, in the blocks step, holding priority with an
// empty stack. Through the whole reducer, local and online.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import { MODES, P1, P2, card, game, isIllegal, lands, ok, player, viaReducer } from './fixtures';

describe.each(MODES)('a block taken back (%s)', (_mode, ctx) => {
  // P2 attacks with a Pondus and a Merfolk; P1 holds a Pondus and a Merfolk to block with.
  const start = (): GameState => game({
    turn: P2, priority: P1, phase: 'combat', combatStep: 'blocks',
    p1: { willPower: 20, battlefield: [...lands(P1, 2), card('c110', 'pondus'), card('c111', 'merfolk')] },
    p2: { willPower: 20, battlefield: [...lands(P2, 2), card('c210', 'pondus'), card('c211', 'merfolk')], attackers: ['c210', 'c211'] },
  });
  const block = (s: GameState, pairs: [string, string][]): GameState => ok(viaReducer(s, P1, { t: 'declareBlockers', pairs }, ctx));
  const takeBack = (s: GameState, cardIds: string[]) => viaReducer(s, P1, { t: 'withdrawBlockers', cardIds }, ctx);

  it('the being blocks no more; the other block stays, and the step goes on', () => {
    const s = ok(takeBack(block(start(), [['c110', 'c210'], ['c111', 'c211']]), ['c110']));
    expect(player(s, P1).blockers).toEqual({ c111: 'c211' });
    expect([s.combatStep, s.priorityPlayer]).toEqual(['blocks', P1]);
  });

  it('several at once; one that does not block is passed over, but one must change', () => {
    const s = ok(takeBack(block(start(), [['c110', 'c210']]), ['c110', 'c111']));
    expect(player(s, P1).blockers).toEqual({});
    const again = takeBack(s, ['c110']);
    expect(isIllegal(again) && again.illegal).toBe('no blocker changed');
  });

  it('it can block again, another attacker too; Done Blocking then goes on with what stands', () => {
    let s = ok(takeBack(block(start(), [['c110', 'c210']]), ['c110']));
    s = block(s, [['c110', 'c211']]);
    s = ok(viaReducer(s, P1, { t: 'finishBlocks' }, ctx));
    expect([s.combatStep, player(s, P1).blockers]).toEqual(['pre-damage', { c110: 'c211' }]);
  });

  it('a blocker given up to cast from the yard deals no damage, and its attacker stays blocked, for good (the owner, 26 Dec 2026)', () => {
    const base = start();
    const s0: GameState = { ...base, p1State: { ...base.p1State, yard: [card('c120', 'spike')] } };
    let s = block(s0, [['c110', 'c210']]);
    // The Pondus that blocks the other Pondus pays for a Spike from the yard, at the Merfolk.
    s = ok(viaReducer(s, P1, { t: 'study', yardSpellId: 'c120', sacrificeIds: ['c110'], target: 'c211' }, ctx));
    s = ok(viaReducer(ok(viaReducer(s, P2, { t: 'passPriority' }, ctx)), P1, { t: 'passPriority' }, ctx));
    expect(player(s, P2).battlefield.some(x => x.id === 'c211')).toBe(false);
    const again = takeBack(s, ['c110']);
    expect(isIllegal(again) && again.illegal).toBe('no blocker changed');
    if (s.combatStep === 'blocks') s = ok(viaReducer(s, P1, { t: 'finishBlocks' }, ctx));
    s = ok(viaReducer(ok(viaReducer(s, P2, { t: 'passPriority' }, ctx)), P1, { t: 'passPriority' }, ctx));
    expect(s.phase).toBe('play2');
    expect(player(s, P2).battlefield.find(x => x.id === 'c210')?.counters).toBe(0);
    expect(player(s, P1).willPower).toBe(20 - 6); // twice the Spike's cost, and nothing from the attack
  });

  it('only the defender, and only in the blocks step', () => {
    const s = block(start(), [['c110', 'c210']]);
    expect(isIllegal(viaReducer(s, P2, { t: 'withdrawBlockers', cardIds: ['c110'] }, ctx))).toBe(true);
    const done = ok(viaReducer(s, P1, { t: 'finishBlocks' }, ctx));
    expect(isIllegal(takeBack(done, ['c110']))).toBe(true);
    expect(player(done, P1).blockers).toEqual({ c110: 'c210' });
  });
});
