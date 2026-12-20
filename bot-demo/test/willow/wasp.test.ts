// What Willow gives for a Wasp besides its two landscapes: a third one, or the card she can best do without.
import { expect, it } from 'vitest';
import { waspPay } from '../../src/game/ai';
import { getPlayerState } from '../../src/game/engine';
import { P1, card, patchPlayer, turnState } from '../reducer/fixtures';

/** Her side with a Wasp and `hand` in her hand, and landscapes in play: 'u' stands, 'x' is exhausted. */
function side(lands: string, ...hand: string[]) {
  const wasp = card('wasp', 'wasp', P1);
  const s = patchPlayer(turnState(P1), P1, {
    battlefield: [...lands].map((l, i) => card(`land${i}`, 'landscape', P1, { exhausted: l === 'x' })),
    hand: [wasp, ...hand.map((defId, i) => card(`${defId}${i}`, defId, P1))],
  });
  return { ps: getPlayerState(s, P1), wasp };
}

it.each<[lands: string, hand: string[], gives: string | null]>([
  // A landscape stands again in her next turn: she keeps her cards while a third one stands.
  ['uuu', ['insect', 'shroon'], 'a third landscape'],
  ['uuux', [], 'a third landscape'],
  // Else what all her landscapes don't pay for yet, the dearest first.
  ['uu', ['landscape', 'cephalodon', 'shroon', 'ignite'], 'shroon2'],
  ['uux', ['insect', 'pondus', 'cephalodon'], 'cephalodon2'],
  // She could pay for every one of them: the cheapest, but a landscape last.
  ['uuxxx', ['shroon', 'landscape', 'spike', 'ignite'], 'ignite3'],
  ['uu', ['landscape', 'merfolk'], 'merfolk1'],
  ['uu', ['landscape'], 'landscape0'],
  // Nothing to give: she keeps the Wasp.
  ['uu', [], null],
])('landscapes %s, hand %j: %s', (lands, hand, gives) => {
  const { ps, wasp } = side(lands, ...hand);
  expect(waspPay(ps, wasp)).toEqual(gives === null ? null
    : gives === 'a third landscape' ? { k: 'extraLandscape' } : { k: 'discard', cardId: gives });
});
