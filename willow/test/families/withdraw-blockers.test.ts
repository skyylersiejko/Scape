// The defender takes a block back before Done Blocking (withdrawBlockers): the being blocks no more and the attacker
// it blocked goes unblocked, as if it never was. Only the defender, in the blocks step, in which nobody casts anything.
// Through the whole reducer, local and online.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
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
  /** These moves one after the other, each by its player. */
  const play = (s: GameState, moves: ReadonlyArray<readonly [string, GameAction]>): GameState =>
    moves.reduce((x, [uid, action]) => ok(viaReducer(x, uid, action, ctx)), s);
  const bothPass: ReadonlyArray<readonly [string, GameAction]> = [[P2, { t: 'passPriority' }], [P1, { t: 'passPriority' }]];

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
    // The Pondus that blocks the other Pondus pays for a Spike from the yard, at the Merfolk that nobody blocks.
    const spike: GameAction = { t: 'study', yardSpellId: 'c120', sacrificeIds: ['c110'], target: 'c211' };
    let s = block(s0, [['c110', 'c210']]);
    const early = viaReducer(s, P1, spike, ctx);
    expect(isIllegal(early) && early.illegal).toBe('not while the blockers are chosen');
    s = play(s, [
      [P1, { t: 'finishBlocks' }], [P2, { t: 'chooseDamageMode', mode: 'additive' }], [P2, { t: 'passPriority' }],
      [P1, spike], [P1, { t: 'passPriority' }], [P2, { t: 'passPriority' }],
    ]);
    expect(player(s, P2).battlefield.some(x => x.id === 'c211')).toBe(false);
    expect([s.combatStep, player(s, P1).blockers]).toEqual(['pre-damage', { c110: 'c210' }]);
    s = play(s, bothPass);
    expect(s.combatStep).toBe('after');
    expect(player(s, P2).battlefield.find(x => x.id === 'c210')?.counters).toBe(0);
    expect(player(s, P1).willPower).toBe(20 - 6); // twice the Spike's cost, and nothing from the attack
    expect(play(s, bothPass).phase).toBe('play2');
  });

  it('one that has left play while the blockers are chosen can take nothing back: its attacker stays blocked too', () => {
    const base = start();
    const own = base.p1State;
    const s0: GameState = { ...base, p1State: { ...own, battlefield: [...own.battlefield, card('c112', 'pondus')], deck: [card('c130', 'insect')] } };
    // Two Pondus are given up for a card, and one of them blocks.
    let s = play(block(s0, [['c110', 'c210']]), [
      [P1, { t: 'ritualAdd', cardId: 'c110' }], [P1, { t: 'ritualAdd', cardId: 'c112' }], [P1, { t: 'ritualDraw' }],
    ]);
    const again = takeBack(s, ['c110']);
    expect(isIllegal(again) && again.illegal).toBe('no blocker changed');
    expect([s.combatStep, player(s, P1).blockers]).toEqual(['blocks', { c110: 'c210' }]);
    s = play(s, [[P1, { t: 'finishBlocks' }], [P2, { t: 'chooseDamageMode', mode: 'additive' }], ...bothPass]);
    expect([s.combatStep, player(s, P1).willPower]).toEqual(['after', 20 - 2]); // the Merfolk alone
    expect(player(s, P2).battlefield.find(x => x.id === 'c210')?.counters).toBe(0);
  });

  it('only the defender, and only in the blocks step', () => {
    const s = block(start(), [['c110', 'c210']]);
    expect(isIllegal(viaReducer(s, P2, { t: 'withdrawBlockers', cardIds: ['c110'] }, ctx))).toBe(true);
    const done = ok(viaReducer(s, P1, { t: 'finishBlocks' }, ctx));
    expect(isIllegal(takeBack(done, ['c110']))).toBe(true);
    expect(player(done, P1).blockers).toEqual({ c110: 'c210' });
  });
});
