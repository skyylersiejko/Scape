// A brute-force list of actions for the legal.ts tests (not a test file). It knows the
// shapes an action can have on the wire (src/game/actions/types.ts) and nothing about
// which of them could be legal: it fills every shape with every id in play. legal.ts must
// not miss anything the reducer accepts from it.
import type { GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { ANCIENTS, CARD_DEFS } from '../../src/game/constants';
import { getOpponentState, getPlayerState } from '../../src/game/engine';
import { opponentOf } from '../../src/game/pending';
import { encodeAction } from '../../src/game/actions/parse';
import { cardsOf, isBeing } from './positions';

/** Every set of 1 to `max` of `xs`. */
function subsets<T>(xs: readonly T[], max: number): T[][] {
  let out: T[][] = [[]];
  for (const x of xs) out = [...out, ...out.filter(set => set.length < max).map(set => [...set, x])];
  return out.filter(set => set.length > 0);
}

/**
 * Every action `uid` could send. Three lists are cut short, each where the reducer looks
 * at the parts one by one: a cultivate gives up beings only, at most five; a study gives
 * up at most three cards, and goes through all its targets with one of those sets; and
 * attackers and blockers come one at a time (a longer list is the same as its parts, see
 * actions.test.ts).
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
    { t: 'passPriority' }, { t: 'finishBlocks' }, { t: 'advancePhase' }, { t: 'endTurn' }, { t: 'sacrificeAncient' },
    { t: 'cancelRitualTarget' }, { t: 'lastBreath' }, { t: 'concede' }, { t: 'claimTimeout' }, { t: 'claimAbandon' },
    { t: 'chooseDamageMode', mode: 'additive' }, { t: 'chooseDamageMode', mode: 'multiplicative' },
    ...aimed({ t: 'useAncient' }),
    ...targets.map((target): GameAction => ({ t: 'resolveRitualTarget', target })),
    ...ANCIENTS.flatMap((defId): GameAction[] => [{ t: 'selectAncient', defId }, { t: 'reselectAncient', defId }]),
  ];
  for (const cardId of ids) {
    out.push(
      { t: 'playCard', cardId }, { t: 'discard', cardId }, { t: 'sacrificeLandscape', cardId }, { t: 'ritualAdd', cardId }, { t: 'ritualRemove', cardId },
      { t: 'declareAttackers', cardIds: [cardId], on: true }, { t: 'declareAttackers', cardIds: [cardId], on: false },
    );
    for (let wp = 0; wp <= 13; wp++) out.push({ t: 'evolve', wp, landscapeId: cardId });
  }
  for (const card of me.hand) {
    out.push(...aimed({ t: 'playCard', cardId: card.id }), { t: 'playCard', cardId: card.id, pay: { k: 'extraLandscape' } });
    for (const cardId of mine) if (cardId !== card.id) out.push({ t: 'playCard', cardId: card.id, pay: { k: 'discard', cardId } });
  }
  for (const a of mine) {
    for (const b of mine) if (a !== b) out.push({ t: 'nourish', beingId: a, yardLandscapeId: b });
    for (const b of theirs) out.push({ t: 'declareBlockers', pairs: [[a, b]] });
  }
  for (const set of subsets(field, 2)) if (set.length === 2) out.push({ t: 'sacAncientAndLandscapes', landscapeIds: [set[0], set[1]] });
  const beings = subsets(me.battlefield.filter(isBeing).map(c => c.id), 5);
  const studyCosts = subsets(field, 3);
  for (const y of me.yard) {
    for (const sacrificeIds of beings) out.push({ t: 'cultivate', yardBeingId: y.id, sacrificeIds });
    for (const sacrificeIds of studyCosts) out.push({ t: 'study', yardSpellId: y.id, sacrificeIds });
    for (let n = 1; n <= Math.min(3, field.length); n++) out.push(...aimed({ t: 'study', yardSpellId: y.id, sacrificeIds: field.slice(0, n) }));
  }
  return out;
}

/**
 * What an accepted action comes to, as one or more texts. legalActions() covers the action
 * when its own actions give every one of them. The differences they leave out, and nothing
 * else, are the ones legal.ts documents: the opponent's uid is 'opponent'; copies of a card
 * in the same condition are interchangeable in what an action costs; a study may give up
 * more cards than it costs, for nothing; and the two choices of a study (its target, the
 * cards it costs) and of a nourish (the being, the landscape) don't depend on each other.
 *
 * In local play the reducer also takes targets and Wasp payments that no screen offers:
 * those count as none. A Cancel that names no card takes the top one.
 */
export function meanings(a: GameAction, s: GameState, uid: Uid, online: boolean): string[] {
  const me = getPlayerState(s, uid);
  const opp = getOpponentState(s, uid);
  const inPlay = [...me.battlefield, ...opp.battlefield];
  const like = (id: string) => {
    const c = cardsOf(me).find(x => x.id === id)!;
    return [c.defId, c.exhausted, c.counters, c.summonedThisTurn === true].join('/');
  };
  const likes = (ids: readonly string[]) => ids.map(like).sort().join(', ');
  /** `target` of the card `defId`, in one spelling. */
  const aim = (defId: string | undefined, target: string | undefined): string | undefined => {
    if (target === undefined || target === 'opponent' || target === opponentOf(s, uid)) return target === undefined ? undefined : 'opponent';
    if (online) return target;
    return defId === 'cavern_of_the_see'
      ? (opp.hand.some(c => c.id === target) ? target : undefined)
      : (inPlay.some(c => c.id === target && isBeing(c)) ? target : undefined);
  };
  const noAim = (defId: string | undefined) => !online && !['ignite', 'spike', 'smoldering_volcano', 'cavern_of_the_see'].includes(defId ?? '');
  switch (a.t) {
    case 'playCard': {
      const defId = me.hand.find(c => c.id === a.cardId)?.defId;
      const target = defId === 'cancel' ? a.target ?? s.stack.at(-1)?.id : noAim(defId) ? undefined : aim(defId, a.target);
      const pay = a.pay?.k === 'discard' && !online && !me.hand.some(c => c.id === (a.pay as { cardId: string }).cardId) ? undefined : a.pay;
      return [encodeAction({ t: 'playCard', cardId: a.cardId, target, pay })];
    }
    case 'useAncient': {
      const defId = me.ancient?.defId;
      const target = noAim(defId) ? undefined : aim(defId, a.target);
      // Cavern of the See, locally, aimed at the opponent rather than at a card: no card, so nothing.
      return [encodeAction({ t: 'useAncient', target: !online && defId === 'cavern_of_the_see' && target === 'opponent' ? undefined : target })];
    }
    case 'resolveRitualTarget': {
      const target = aim(undefined, a.target);
      return target === undefined ? [] : [encodeAction({ t: 'resolveRitualTarget', target })];
    }
    case 'cultivate':
      return [`cultivate ${like(a.yardBeingId)} for ${likes(a.sacrificeIds)}`];
    case 'study': {
      const defId = me.yard.find(c => c.id === a.yardSpellId)!.defId;
      const target = noAim(defId) ? undefined : aim(defId, a.target);
      const costsMore = a.sacrificeIds.length > (CARD_DEFS[defId].cost ?? 0);
      return [`study ${defId} at ${target}`, ...(costsMore ? [] : [`study ${defId} for ${likes(a.sacrificeIds)}`])];
    }
    case 'nourish':
      return [`nourish with ${a.beingId}`, `nourish ${a.yardLandscapeId}`];
    case 'sacAncientAndLandscapes':
      return [`sacAncientAndLandscapes ${likes(a.landscapeIds)}`];
    default:
      return [encodeAction(a)];
  }
}
