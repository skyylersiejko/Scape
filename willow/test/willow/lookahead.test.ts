// The strong Willow's look ahead (src/game/lookahead.ts): it plays fair, gives the same move for the same position, can
// be cut short at any point, and never holds a game up. How strong it is, the arena says (tools/willow).
import { describe, expect, it } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { willowsMoves } from '../../src/game/ai';
import { getPlayerState } from '../../src/game/engine';
import { redeal } from '../../src/game/lineage/redeal';
import { SETTINGS, clearly, lookAhead, lookAheadNow } from '../../src/game/lookahead';
import { applyAction } from '../../src/game/reducer';
import { game, PLAYER, WILLOW, type Policy } from './lineage-games';

/** Few deals and no doubts: she switches often, and the test is quick. */
const QUICK = { ...SETTINGS, deals: 4, options: 4, gain: 0.5, sure: 0 };
const CTX = { now: 0, online: false };

/** Positions of real games in which Willow is to move. */
const positions: GameState[] = [];
for (const seed of [3, 11, 29]) game(seed, willowsMoves, undefined, (s, uid) => { if (uid === WILLOW) positions.push(s); });
const some = positions.filter((_, i) => i % 5 === 0);
const thinks = (s: GameState) => lookAheadNow(s, WILLOW, willowsMoves(s, WILLOW), QUICK);
/** What she does in each of them. */
const found = some.map(s => ({ s, own: willowsMoves(s, WILLOW), move: thinks(s) }));
/** Positions in which she finds something else to do. */
const switched = found.filter(({ own, move }) => JSON.stringify(move) !== JSON.stringify(own)).map(({ s }) => s);

// Up to 3 s each on an idle machine.
describe('the strong Willow', { timeout: 20_000 }, () => {
  it('sometimes finds a better move than her own', () => {
    expect(switched.length).toBeGreaterThan(3);
  });

  it("plays fair: the player's hand, both decks and the chance to come don't change her move", () => {
    for (const { s, own, move } of found) expect(lookAheadNow(redeal(s, WILLOW, 'another table'), WILLOW, own, QUICK)).toEqual(move);
    // The other table really is another one.
    const hands = (s: GameState) => getPlayerState(s, PLAYER).hand.map((c: CardInstance) => c.defId).join();
    expect(some.some(s => hands(s) !== hands(redeal(s, WILLOW, 'another table')))).toBe(true);
  });

  it('thinks the same about the same position, and leaves it as it is', () => {
    const s = switched[0];
    const before = JSON.stringify(s);
    expect(thinks(s)).toEqual(thinks(s));
    expect(JSON.stringify(s)).toBe(before);
  });

  it('only finds moves that the rules allow', () => {
    for (const s of switched) expect(applyAction(s, WILLOW, thinks(s)[0], CTX).ok).toBe(true);
  });

  it('has a move at every moment: her own until another is proved', () => {
    for (const s of switched.slice(0, 5)) {
      const own = willowsMoves(s, WILLOW);
      const run = lookAhead(s, WILLOW, own, QUICK);
      const said: Array<readonly GameAction[]> = [];
      let step = run.next();
      for (; !step.done; step = run.next()) said.push(step.value);
      expect(said[0]).toBe(own);
      expect(step.value).toEqual(thinks(s));
    }
  });

  it('a whole game against her ends', () => {
    const strong: Policy = (s, uid) => lookAheadNow(s, uid, willowsMoves(s, uid), QUICK);
    expect(game(7, strong).end.winner).toBeTruthy();
  });
});

describe('a clearly better move', () => {
  const rule = { gain: 2, sure: 2.5 };
  it('is better on average, and by more than chance', () => {
    expect(clearly([3, 3, 4, 2], rule)).toBe(true);
    expect(clearly([1, 1, 1, 1], rule)).toBe(false); // sure, but too little
    expect(clearly([30, -20, 25, -15], rule)).toBe(false); // much, but chance
    expect(clearly([9], rule)).toBe(false);
  });
});
