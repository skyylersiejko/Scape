// The players that Willow is measured against (arena.mjs). None of them looks at a card it can't see.
//
//   willow   Willow as she is without looking ahead (game/ai.ts)
//   careful  blocks and trades well, plays what it can pay for, keeps its Will-Power up
//   rusher   attacks with everything, never blocks, aims its spells at the other player
//   keeper   attacks only where nothing can stop it, blocks all it can, and answers with every Cancel
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { answerFinalBlow, chooseFinalBlow, willowsMoves } from '../../src/game/ai';
import { CARD_DEFS } from '../../src/game/constants';
import { attackersInPlay, getOpponentState, getPlayerState, unblockedAttackers } from '../../src/game/engine';
import { finalBlowStriker, getPending } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { canAttack, canBlock, damagePrevented, isBeing, isLandscape, landscapesOf, powerOf, priceOf, standingLandscapes, toughnessLeft } from '../../src/game/rules';

export type Policy = (state: GameState, uid: string) => readonly GameAction[];

const PASS: readonly GameAction[] = [{ t: 'passPriority' }];
const ADVANCE: GameAction = { t: 'advancePhase' };
const CTX = { now: 0, online: false };
const costOf = (c: CardInstance): number => CARD_DEFS[c.defId].cost ?? 0;
const byPower = (a: CardInstance, b: CardInstance): number => powerOf(b) - powerOf(a);
const total = (powers: readonly number[]): number => Math.max(powers.reduce((a, b) => a + b, 0), powers.length ? powers.reduce((a, b) => a * b, 1) : 0);

type Style = 'careful' | 'rusher' | 'keeper';

/** One block after the other: one that lives, then a trade, then, where the blow would end the game (a keeper: always), any. */
function carefulBlocks(s: GameState, uid: string, style: Style): readonly GameAction[] {
  if (style === 'rusher') return [{ t: 'finishBlocks' }];
  const me = getPlayerState(s, uid);
  const open = [...attackersInPlay(s)].sort(byPower);
  const free = new Set(me.battlefield);
  const out: GameAction[] = [];
  for (const attacker of [...open]) {
    const lethal = total(open.map(powerOf).filter(p => p > 0)) >= me.willPower;
    const can = [...free].filter(c => canBlock(c, attacker));
    const kills = (c: CardInstance) => powerOf(c) >= toughnessLeft(attacker);
    const blocker = can.filter(c => toughnessLeft(c) > powerOf(attacker)).sort((a, b) => Number(kills(b)) - Number(kills(a)) || byPower(a, b))[0]
      ?? can.filter(c => kills(c) && powerOf(c) <= powerOf(attacker)).sort((a, b) => powerOf(a) - powerOf(b))[0]
      ?? (lethal || style === 'keeper' ? [...can].sort((a, b) => powerOf(a) - powerOf(b))[0] : undefined);
    if (!blocker) continue;
    free.delete(blocker);
    open.splice(open.indexOf(attacker), 1);
    out.push({ t: 'declareBlockers', pairs: [[blocker.id, attacker.id]] });
  }
  return [...out, { t: 'finishBlocks' }];
}

/** Its attack: everything; a keeper only what no standing being of the other side can block, or what lives through every block. */
function attack(s: GameState, uid: string, style: Style): readonly GameAction[] {
  if (s.combatStep !== 'attackers' || damagePrevented(s)) return [ADVANCE];
  const stand = getOpponentState(s, uid).battlefield.filter(c => isBeing(c) && !c.exhausted);
  const go = getPlayerState(s, uid).battlefield.filter(c => canAttack(c))
    .filter(c => style !== 'keeper' || stand.every(b => !canBlock(b, c) || powerOf(b) < toughnessLeft(c)));
  return go.length > 0 ? [{ t: 'declareAttackers', cardIds: go.map(c => c.id), on: true }, ADVANCE] : [ADVANCE];
}

/** A damage spell worth its price, and where it goes. */
function spell(s: GameState, uid: string, style: Style): GameAction | null {
  const me = getPlayerState(s, uid);
  const foe = getOpponentState(s, uid);
  for (const c of me.hand) {
    const damage = c.defId === 'spike' ? 4 : c.defId === 'ignite' ? 2 : 0;
    if (c.defId === 'grow' && me.willPower < (style === 'rusher' ? 8 : 14)) continue;
    if (damage === 0 && c.defId !== 'grow') continue;
    const move = (target?: string): GameAction => ({ t: 'playCard', cardId: c.id, ...(target && { target }) });
    let action = move();
    if (damage > 0) {
      const { cost } = priceOf(me, c);
      if (me.willPower <= cost + (style === 'rusher' ? 2 : 4)) continue;
      const victim = foe.battlefield.filter(b => isBeing(b) && toughnessLeft(b) <= damage && powerOf(b) >= 2).sort(byPower)[0];
      const target = style === 'rusher' || foe.willPower <= damage ? 'opponent' : victim?.id;
      if (!target) continue;
      action = move(target);
    }
    if (applyAction(s, uid, action, CTX).ok) return action;
  }
  return null;
}

function being(s: GameState, uid: string): GameAction | null {
  const me = getPlayerState(s, uid);
  const standing = standingLandscapes(me).length;
  for (const c of me.hand.filter(isBeing).sort((a, b) => costOf(b) - costOf(a))) {
    const others = me.hand.filter(o => o !== c);
    const given = others.find(isLandscape) ?? others.at(-1);
    const pay = c.defId !== 'wasp' ? undefined : standing >= 3 || !given ? ({ k: 'extraLandscape' } as const) : ({ k: 'discard', cardId: given.id } as const);
    const action: GameAction = { t: 'playCard', cardId: c.id, ...(pay && { pay }) };
    if (applyAction(s, uid, action, CTX).ok) return action;
  }
  return null;
}

const player = (style: Style): Policy => (s, uid) => {
  const me = getPlayerState(s, uid);
  const foe = getOpponentState(s, uid);
  if (me.needsNewAncient) return [{ t: 'reselectAncient', defId: 'nest_of_swarm' }];
  const striker = finalBlowStriker(s);
  if (striker !== null) return (striker === uid ? chooseFinalBlow(s, uid) : answerFinalBlow(s, uid))?.actions ?? PASS;
  switch (getPending(s)?.kind) {
    case 'early': return [ADVANCE];
    case 'damageChoice': {
      const powers = unblockedAttackers(s).map(powerOf).filter(p => p > 0);
      return [{ t: 'chooseDamageMode', mode: powers.reduce((a, b) => a * b, 1) > powers.reduce((a, b) => a + b, 0) ? 'multiplicative' : 'additive' }];
    }
    case 'blocks': return carefulBlocks(s, uid, style);
    case 'stack': {
      const top = s.stack.at(-1);
      const cancel = me.hand.find(c => c.defId === 'cancel');
      const worth = style === 'keeper' ? me.willPower >= 5 : style === 'careful' && me.willPower >= 8;
      return cancel && top && top.playerId !== uid && worth && CARD_DEFS[top.cardDefId].type === 'spell'
        ? [{ t: 'playCard', cardId: cancel.id, target: top.id }] : PASS;
    }
    case 'predamage': case 'respond': return PASS;
    case 'discard': return [{ t: 'discard', cardId: [...me.hand].sort((a, b) => costOf(b) - costOf(a))[0].id }];
    case 'recycle': return [{ t: 'recycle', cardId: foe.hand[0].id }];
    case 'main': break;
    default: return [];
  }
  if (s.phase === 'combat') return attack(s, uid, style);
  const land = me.hand.find(isLandscape);
  if (land && landscapesOf(s, uid).left > 0) return [{ t: 'playCard', cardId: land.id }];
  if (s.phase === 'play1' && me.ancient?.defId === 'nest_of_swarm') return [{ t: 'useAncient' }];
  // Beings after the fight, but for the rusher: spells first, so that they clear the way.
  const move = spell(s, uid, style) ?? (s.phase === 'play2' || style === 'rusher' ? being(s, uid) : null);
  return move ? [move] : [ADVANCE];
};

export const OPPONENTS: Readonly<Record<string, Policy>> = {
  willow: willowsMoves, careful: player('careful'), rusher: player('rusher'), keeper: player('keeper'),
};
