// A brute-force list of actions for the legal.ts tests (not a test file). It knows the
// shapes an action can have on the wire (src/game/actions/types.ts) and nothing about
// which of them could be legal: it fills every shape with every id in play. legal.ts must
// not miss anything the reducer accepts from it.
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { ANCIENTS, CARD_DEFS } from '../../src/game/constants';
import { getOpponentState, getPlayerState } from '../../src/game/engine';
import { opponentOf } from '../../src/game/pending';
import { encodeAction } from '../../src/game/actions/parse';
import { cardsOf, isBeing } from './positions';

/** Every set of 1 to `max` of `xs`. */
export function subsets<T>(xs: readonly T[], max: number): T[][] {
  let out: T[][] = [[]];
  for (const x of xs) out = [...out, ...out.filter(set => set.length < max).map(set => [...set, x])];
  return out.filter(set => set.length > 0);
}

/** What these cards count towards a study: a landscape 1, a being its power. */
export const worthOf = (cards: readonly CardInstance[]): number =>
  cards.reduce((n, c) => n + (isBeing(c) ? CARD_DEFS[c.defId].power ?? 0 : 1), 0);

/**
 * Every action `uid` could send. Three lists are cut short, each where the reducer looks
 * at the parts one by one: a cultivate gives up beings only, at most five; a study gives
 * up at most three cards, as no spell costs more, and goes through all its targets with one
 * set for each price; and attackers and blockers come one at a time (a longer list is the
 * same as its parts, see actions.test.ts).
 */
export function everyAction(s: GameState, uid: Uid): GameAction[] {
  const me = getPlayerState(s, uid);
  const mine = cardsOf(me).map(c => c.id);
  const theirs = cardsOf(getOpponentState(s, uid)).map(c => c.id);
  const ids = [...mine, ...theirs];
  const field = me.battlefield.map(c => c.id);
  const targets = ['opponent', s.player1, s.player2, ...ids, ...s.stack.map(e => e.id)];
  const aimed = <A extends GameAction>(a: A): GameAction[] => [a, ...targets.map(target => ({ ...a, target }))];
  const out: GameAction[] = [
    { t: 'passPriority' }, { t: 'finishBlocks' }, { t: 'advancePhase' }, { t: 'endTurn' },
    { t: 'ritualDraw' }, { t: 'ritualForm' }, { t: 'cancelRitualTarget' }, { t: 'lastBreath' }, { t: 'concede' }, { t: 'claimTimeout' }, { t: 'claimAbandon' },
    { t: 'chooseDamageMode', mode: 'additive' }, { t: 'chooseDamageMode', mode: 'multiplicative' },
    ...aimed({ t: 'useAncient' }),
    ...targets.map((target): GameAction => ({ t: 'resolveRitualTarget', target })),
    ...ANCIENTS.flatMap((defId): GameAction[] => [{ t: 'selectAncient', defId }, { t: 'reselectAncient', defId }]),
  ];
  for (const cardId of ids) {
    out.push(
      { t: 'playCard', cardId }, { t: 'discard', cardId }, { t: 'sacrificeLandscape', cardId }, { t: 'ritualAdd', cardId }, { t: 'ritualRemove', cardId },
      { t: 'recycle', cardId }, { t: 'exileCancel', cardId },
      { t: 'declareAttackers', cardIds: [cardId], on: true }, { t: 'declareAttackers', cardIds: [cardId], on: false },
    );
    for (let wp = 0; wp <= 13; wp++) out.push({ t: 'evolve', wp, landscapeId: cardId });
  }
  for (const card of me.hand) {
    out.push(
      ...aimed({ t: 'playCard', cardId: card.id }),
      { t: 'playCard', cardId: card.id, pay: { k: 'extraLandscape' } }, { t: 'playCard', cardId: card.id, pay: { k: 'sacrificeLandscape' } },
    );
    for (const cardId of mine) if (cardId !== card.id) out.push({ t: 'playCard', cardId: card.id, pay: { k: 'discard', cardId } });
  }
  for (const set of subsets(me.hand.map(c => c.id), 3)) if (set.length === 3) out.push({ t: 'discardThree', cardIds: [set[0], set[1], set[2]] });
  for (const a of mine) {
    for (const b of mine) if (a !== b) out.push({ t: 'nourish', beingId: a, yardLandscapeId: b });
    for (const b of theirs) out.push({ t: 'declareBlockers', pairs: [[a, b]] });
  }
  for (const set of subsets(field, 2)) if (set.length === 2) out.push({ t: 'sacAncientAndLandscapes', landscapeIds: [set[0], set[1]] });
  const beings = subsets(me.battlefield.filter(isBeing).map(c => c.id), 5);
  const prices = subsets(me.battlefield, 3).map(set => ({ sacrificeIds: set.map(c => c.id), worth: worthOf(set) }));
  for (const y of me.yard) {
    for (const sacrificeIds of beings) out.push({ t: 'cultivate', yardBeingId: y.id, sacrificeIds });
    for (const { sacrificeIds } of prices) out.push({ t: 'study', yardSpellId: y.id, sacrificeIds }, { t: 'study', yardSpellId: y.id, sacrificeIds, target: 'opponent' });
    for (const worth of [1, 2, 3]) {
      const price = prices.find(p => p.worth === worth);
      if (price) out.push(...aimed({ t: 'study', yardSpellId: y.id, sacrificeIds: price.sacrificeIds }));
    }
  }
  return out;
}

/**
 * What an accepted action comes to, as one or more texts. legalActions() covers the action
 * when its own actions give every one of them. The differences they leave out, and nothing
 * else, are the ones legal.ts documents: the opponent's uid is 'opponent'; copies of a card
 * in the same condition are interchangeable in what an action costs; and the two choices of
 * a study (its target, the cards it costs) and of a nourish (the being, the landscape), and the
 * three cards discarded for one, don't depend on each other.
 */
export function meanings(a: GameAction, s: GameState, uid: Uid): string[] {
  const me = getPlayerState(s, uid);
  const like = (id: string) => {
    const c = cardsOf(me).find(x => x.id === id)!;
    return [c.defId, c.exhausted, c.counters].join('/');
  };
  const likes = (ids: readonly string[]) => ids.map(like).sort().join(', ');
  /** A target in one spelling. */
  const aim = <T extends string | undefined>(target: T) => (target === opponentOf(s, uid) ? 'opponent' : target);
  switch (a.t) {
    case 'playCard':
      return [encodeAction({ ...a, target: aim(a.target) })];
    case 'useAncient':
      return [encodeAction({ ...a, target: aim(a.target) })];
    case 'resolveRitualTarget':
      return [encodeAction({ ...a, target: aim(a.target) })];
    case 'cultivate': // in the yard every copy of a card is alike
      return [`cultivate ${me.yard.find(c => c.id === a.yardBeingId)!.defId} for ${likes(a.sacrificeIds)}`];
    case 'study': {
      const defId = me.yard.find(c => c.id === a.yardSpellId)!.defId;
      return [`study ${defId} at ${aim(a.target)}`, `study ${defId} for ${likes(a.sacrificeIds)}`];
    }
    case 'nourish':
      return [`nourish with ${a.beingId}`, `nourish ${a.yardLandscapeId}`];
    case 'sacAncientAndLandscapes':
      return [`sacAncientAndLandscapes ${likes(a.landscapeIds)}`];
    case 'discardThree':
      return a.cardIds.map(id => `discardThree with ${id}`);
    default:
      return [encodeAction(a)];
  }
}
