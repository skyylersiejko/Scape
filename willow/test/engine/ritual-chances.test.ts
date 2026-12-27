// The cards that a player can put into the ritual zone next, towards a ritual they can finish now (engine
// ritualChances): what the board's ritual glow lights. The reducer fixtures' P1, in their own play 1 with
// priority, has three landscapes and a Merfolk in play and three Ignites, a Cancel, an Insect and a
// landscape in hand, with 25 WP; Ignite Surge is landscape, landscape, Ignite, Merfolk.
import { describe, expect, it } from 'vitest';
import { ritualChances } from '../../src/game/engine';
import type { CardInstance, GameState } from '../../src/types';
import { P1, P2, baseState, card, cid, patchPlayer, turnState, type CardName } from '../reducer/fixtures';

const ids = (...names: CardName[]) => names.map(name => cid(P1, name));
const chances = (s: GameState) => ritualChances(s, P1).map(c => c.id);

/** Test setup: P1's cards `names`, from play or the hand, in the ritual zone in this order. */
function inZone(s: GameState, ...names: CardName[]): GameState {
  const ps = s.p1State;
  const taken = ids(...names);
  const find = (id: string): CardInstance => [...ps.battlefield, ...ps.hand].find(c => c.id === id)!;
  return patchPlayer(s, P1, {
    battlefield: ps.battlefield.filter(c => !taken.includes(c.id)),
    hand: ps.hand.filter(c => !taken.includes(c.id)),
    ritualZone: [...ps.ritualZone, ...taken.map(find)],
  });
}

describe('the cards that can go into the ritual zone next', () => {
  it('in their own turn, the landscapes that begin Ignite Surge', () => {
    expect(chances(baseState())).toEqual(ids('l1', 'l2', 'l3'));
  });

  it('once it is begun, each next card of it in turn: the other landscapes, the Ignites, the Merfolk', () => {
    expect(chances(inZone(baseState(), 'l1'))).toEqual(ids('l2', 'l3'));
    expect(chances(inZone(baseState(), 'l1', 'l2'))).toEqual(ids('ign1', 'ign2', 'ign3'));
    expect(chances(inZone(baseState(), 'l1', 'l2', 'ign2'))).toEqual(ids('mer'));
  });

  it('none for a ritual that cannot be finished: a card of it missing, or its spells not paid for', () => {
    const noMerfolk = patchPlayer(baseState(), P1, { battlefield: baseState().p1State.battlefield.filter(c => c.defId !== 'merfolk') });
    expect(chances(noMerfolk)).toEqual([]);
    expect(chances(patchPlayer(baseState(), P1, { willPower: 0 }))).toEqual([]);
    expect(chances(patchPlayer(inZone(baseState(), 'l1', 'l2'), P1, { willPower: 0 }))).toEqual([]);
  });

  it("a ritual's condition must hold: Void Cancel only with five cards in the yard", () => {
    const yard = (n: number) => Array.from({ length: n }, (_, i) => card(`c${150 + i}`, 'landscape'));
    expect(chances(patchPlayer(baseState(), P1, { yard: yard(4) }))).not.toContain(cid(P1, 'can'));
    expect(chances(patchPlayer(baseState(), P1, { yard: yard(5) }))).toEqual(ids('l1', 'l2', 'l3', 'can'));
  });

  it('two of a name count only once they are begun, as any two of a name would always make them', () => {
    const insects = patchPlayer(baseState(), P1, { battlefield: [card('c160', 'insect'), card('c161', 'insect')] });
    expect(ritualChances(insects, P1)).toEqual([]);
    const begun = patchPlayer(insects, P1, { battlefield: [card('c161', 'insect')], ritualZone: [card('c160', 'insect')] });
    expect(ritualChances(begun, P1).map(c => c.id)).toEqual(['c161']);
  });

  it("in the other player's turn only two of a name, and only once begun", () => {
    const theirs = turnState(P2, P1);
    expect(chances(theirs)).toEqual([]);
    expect(chances(inZone(theirs, 'l1'))).toEqual(ids('l2', 'l3'));
  });
});
