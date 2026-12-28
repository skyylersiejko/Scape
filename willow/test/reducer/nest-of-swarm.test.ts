// Nest of Swarm: two Insects, whenever it is used. And the one way to have a single Insect left after it: an Ignite of
// the opponent's, in their turn, that is aimed at an Insect of the player's. With the two new ones there are three, and
// THREE OF A NAME spares the one it is aimed at and hits the others. (A player's report of 27 Dec 2026.)
import { describe, expect, it } from 'vitest';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { createInitialGameState, getPlayerState, makeInstance } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import type { GameState } from '../../src/types';

const A = 'alice1', B = 'bob2';
const T = 1_764_770_000_000;

const play = (s: GameState, by: Uid, action: GameAction): GameState => {
  const r = applyAction(s, by, action, { now: T, online: false });
  if (!r.ok) throw new Error(`${by} ${action.t}: ${r.reason}`);
  return r.state;
};

/** A's turn. B has a Nest of Swarm, a landscape and `beings` in play; A holds an Ignite. */
function table(beings: readonly string[]): GameState {
  let s = createInitialGameState('m', A, B, { seed: '00112233445566778899aabbccddeeff', now: T });
  for (const [by, defId] of [[A, 'misty_isle'], [B, 'nest_of_swarm']] as const) s = play(s, by, { t: 'selectAncient', defId });
  const land = (id: string) => makeInstance('landscape', id);
  return {
    ...s, currentTurn: A, priorityPlayer: A,
    p1State: { ...s.p1State, hand: [makeInstance('ignite', 'c9001')], battlefield: [land('c9002')] },
    p2State: { ...s.p2State, battlefield: [land('c9003'), ...beings.map((defId, i) => makeInstance(defId, `c91${i}`))] },
  };
}
/** Both pass in a row, the one who has just acted first: the card on the stack resolves. */
const resolved = (s: GameState): GameState => play(play(s, B, { t: 'passPriority' }), A, { t: 'passPriority' });
const insects = (s: GameState, uid: Uid = B): string[] => getPlayerState(s, uid).battlefield.filter((c) => c.defId === 'insect').map((c) => c.id);

describe('Nest of Swarm', () => {
  it.each([[[]], [['insect']], [['insect', 'insect', 'merfolk']]])("two Insects more, with %j in play: in one's own turn", (beings) => {
    const s = { ...table(beings), currentTurn: B, priorityPlayer: B };
    const after = play(s, B, { t: 'useAncient' });
    expect(insects(after)).toHaveLength(insects(s).length + 2);
    expect(new Set(insects(after)).size).toBe(insects(after).length);
    expect(getPlayerState(after, B).ancient).toBeNull();
  });

  it("the same as an answer in the other player's turn", () => {
    let s = play(play(table([]), A, { t: 'playCard', cardId: 'c9001', target: 'opponent' }), A, { t: 'passPriority' });
    s = play(s, B, { t: 'useAncient' });
    expect(insects(s)).toHaveLength(2);
    s = resolved(s);
    expect([s.stack.length, getPlayerState(s, B).willPower]).toEqual([0, 23]); // the Ignite was for the player
    expect(insects(s)).toHaveLength(2);
  });

  it('three of a name: an Ignite at the only Insect, answered with the Nest, spares that one and takes the two new ones', () => {
    let s = play(play(table(['insect']), A, { t: 'playCard', cardId: 'c9001', target: 'c910' }), A, { t: 'passPriority' });
    s = play(s, B, { t: 'useAncient' });
    expect(insects(s)).toHaveLength(3);
    s = resolved(s);
    expect(insects(s)).toEqual(['c910']);
    expect(s.log.join('\n')).toContain('THREE OF A NAME: the Insect aimed at takes no damage, and the 2 others beside it take 2 each.');
  });
});
