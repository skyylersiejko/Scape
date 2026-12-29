// What Willow does (src/game/ai.ts, willowsMoves): in single positions, in both seats, and in whole
// games against herself. Her final blow has a file of its own.
import { describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { willowsMoves } from '../../src/game/ai';
import { ANCIENTS } from '../../src/game/constants';
import { createInitialGameState, getPlayerState } from '../../src/game/engine';
import { getPending } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { SEATS, idOf, position, type Spec } from '../legal/positions';
import { P1, P2, T0, local, other, patchPlayer } from '../reducer/fixtures';

const lands = (n: number, tired = ''): string[] => Array<string>(n).fill(`landscape${tired}`);
const PASS: GameAction = { t: 'passPriority' };
const ADVANCE: GameAction = { t: 'advancePhase' };

/** Her moves there. `$me.wasp` and `$opp.wasp#2` in `expected` stand for that card's id, `$stack` for the card on top of the stack. */
type Row = readonly [title: string, spec: Spec, expected: GameAction[]];
function moves(me: Uid, spec: Spec, expected: GameAction[]): [readonly GameAction[], GameAction[]] {
  const s = position(spec, me);
  const named = JSON.stringify(expected)
    .replace(/\$(me|opp)\.([\w#]+)/g, (_, who: string, name: string) => idOf(s, who === 'me' ? me : other(me), name))
    .replace('$stack', s.stack.at(-1)?.id ?? '');
  return [willowsMoves(s, me), JSON.parse(named) as GameAction[]];
}

const TURN: Row[] = [
  ['her landscape comes first', { turn: 'me', me: { hand: ['merfolk', 'landscape'], field: lands(2) } }, [{ t: 'playCard', cardId: '$me.landscape#3' }]],
  ['the dearest being that she can pay for', { turn: 'me', me: { hand: ['insect', 'shroon', 'cephalodon'], field: lands(4) } }, [{ t: 'playCard', cardId: '$me.cephalodon' }]],
  ['a Wasp for a third landscape', { turn: 'me', me: { hand: ['wasp', 'insect'], field: lands(3) } }, [{ t: 'playCard', cardId: '$me.wasp', pay: { k: 'extraLandscape' } }]],
  ['... or for the card that she needs least', { turn: 'me', me: { hand: ['wasp', 'ignite', 'insect'], field: lands(2) } }, [{ t: 'playCard', cardId: '$me.wasp', pay: { k: 'discard', cardId: '$me.insect' } }]],
  ['an Ignite for a Merfolk', { turn: 'me', me: { hand: ['ignite'] }, opp: { field: ['merfolk'] } }, [{ t: 'playCard', cardId: '$me.ignite', target: '$opp.merfolk' }]],
  ['... but not for an Insect', { turn: 'me', me: { hand: ['ignite'] }, opp: { field: ['insect'] } }, [ADVANCE]],
  ['a Spike for the strongest that it kills', { turn: 'me', me: { wp: 20, hand: ['spike'] }, opp: { field: ['shroon', 'merfolk', 'cephalodon'] } }, [{ t: 'playCard', cardId: '$me.spike', target: '$opp.cephalodon' }]],
  ['the card that wins', { turn: 'me', me: { hand: ['shroon', 'ignite'], field: lands(5) }, opp: { wp: 2, field: ['merfolk'] } }, [{ t: 'playCard', cardId: '$me.ignite', target: 'opponent' }]],
  ['everything that stands attacks', { turn: 'me', at: 'attackers', me: { field: ['merfolk', 'shroon*', 'wasp'] }, opp: { field: ['shroon'] } },
    [{ t: 'declareAttackers', cardIds: ['$me.merfolk', '$me.wasp'], on: true }, ADVANCE]],
  ['... but not while all damage is prevented', { turn: 'me', at: 'attackers', me: { field: ['shroon'] }, over: { turnNumber: 5, mistTurn: 5 } }, [ADVANCE]],
  ['the damage of two multiplied, where that is more', { turn: 'me', at: 'pre-damage', me: { field: ['pondus*', 'cephalodon*'] }, opp: { wp: 20 }, attackers: ['pondus', 'cephalodon'], over: { pendingDamageChoice: true } },
    [{ t: 'chooseDamageMode', mode: 'multiplicative' }]],
  ['... and added, where that is more', { turn: 'me', at: 'pre-damage', me: { field: ['insect*', 'insect*'] }, opp: { wp: 20 }, attackers: ['insect', 'insect#2'], over: { pendingDamageChoice: true } },
    [{ t: 'chooseDamageMode', mode: 'additive' }]],
];

const ANSWERS: Row[] = [
  ['a Cancel for a Shroon', { me: { wp: 20, hand: ['cancel'] }, stack: [['opp', 'shroon']] }, [{ t: 'playCard', cardId: '$me.cancel', target: '$stack' }]],
  ['... but not for an Insect', { me: { wp: 20, hand: ['cancel'] }, stack: [['opp', 'insect']] }, [PASS]],
  ['... and for a Spike at her Cephalodon', { me: { wp: 20, hand: ['cancel'], field: ['cephalodon'] }, stack: [['opp', 'spike', 'cephalodon']] }, [{ t: 'playCard', cardId: '$me.cancel', target: '$stack' }]],
  ['a landscape given up to live, an exhausted one', { me: { wp: 2, field: ['landscape', 'landscape*'] }, stack: [['opp', 'ignite']] }, [{ t: 'sacrificeLandscape', cardId: '$me.landscape#2' }]],
  ['... but none where it is no use', { me: { wp: 1, field: lands(1) }, stack: [['opp', 'spike']] }, [PASS]],
  ['the strongest blocks the strongest, and each attacker that can be killed is', { at: 'blocks', me: { field: ['merfolk', 'shroon'] }, opp: { field: ['insect*', 'cephalodon*'] }, attackers: ['insect', 'cephalodon'] },
    [{ t: 'declareBlockers', pairs: [['$me.shroon', '$opp.cephalodon']] }, { t: 'declareBlockers', pairs: [['$me.merfolk', '$opp.insect']] }, { t: 'finishBlocks' }]],
  ['... also one that lies in its player\'s ritual zone', { at: 'blocks', me: { field: ['pondus'] }, opp: { zone: ['merfolk*'] }, attackers: ['merfolk'] },
    [{ t: 'declareBlockers', pairs: [['$me.pondus', '$opp.merfolk']] }, { t: 'finishBlocks' }]],
];

const ANCIENT: Row[] = [
  ['the Nest of Swarm, for its two Insects', { turn: 'me', me: { ancient: 'nest_of_swarm' } }, [{ t: 'useAncient' }]],
  ['the Volcano, for the strongest that it kills', { turn: 'me', me: { ancient: 'smoldering_volcano' }, opp: { field: ['insect', 'pondus', 'shroon'] } }, [{ t: 'useAncient', target: '$opp.pondus' }]],
  ['... which is kept while there is none', { turn: 'me', me: { ancient: 'smoldering_volcano' }, opp: { field: ['shroon'] } }, [ADVANCE]],
  ['Misty Isle, when an attack would kill her', { at: 'pre-damage', me: { wp: 5, ancient: 'misty_isle' }, opp: { field: ['shroon*'] }, attackers: ['shroon'] }, [{ t: 'useAncient' }]],
  ['... which is kept for a small one', { at: 'pre-damage', me: { wp: 20, ancient: 'misty_isle' }, opp: { field: ['merfolk*'] }, attackers: ['merfolk'] }, [PASS]],
  ['the best card of the hand that the Cavern shows', { turn: 'me', recycle: 'me', opp: { hand: ['insect', 'landscape', 'shroon'], field: lands(5) } }, [{ t: 'recycle', cardId: '$opp.shroon' }]],
  ['Grow, for a landscape and a new Ancient', { turn: 'me', me: { wp: 20, hand: ['grow'], field: lands(2), deck: lands(3) } }, [{ t: 'playCard', cardId: '$me.grow' }]],
  ['... but not while a good one is there', { turn: 'me', me: { wp: 20, hand: ['grow'], field: lands(2), deck: lands(3), ancient: 'misty_isle' } }, [ADVANCE]],
  ['a new Ancient: the Volcano, if it kills something at once', { turn: 'me', me: { needsNewAncient: true }, opp: { field: ['pondus'] } }, [{ t: 'reselectAncient', defId: 'smoldering_volcano' }]],
  ['... else the Nest of Swarm', { turn: 'me', me: { needsNewAncient: true }, opp: { field: ['cephalodon'] } }, [{ t: 'reselectAncient', defId: 'nest_of_swarm' }]],
  ['... over a card that still waits on the stack too: it kills the Pondus first', { me: { needsNewAncient: true }, opp: { field: ['pondus'] }, stack: [['opp', 'ignite']] }, [{ t: 'reselectAncient', defId: 'smoldering_volcano' }]],
  ['... and in the middle of an attack with an empty stack: a Misty Isle, against all of it', { at: 'attacked', me: { wp: 4, needsNewAncient: true, field: lands(2) }, opp: { field: ['shroon*', 'merfolk*'] }, attackers: ['shroon', 'merfolk'] }, [{ t: 'reselectAncient', defId: 'misty_isle' }]],
  ['her old Nest over her own Grow, which would take it', { turn: 'me', me: { ancient: 'nest_of_swarm' }, stack: [['me', 'grow']] }, [{ t: 'useAncient' }]],
  ['... but not over another card of her own: the Nest is there after it too', { turn: 'me', me: { ancient: 'nest_of_swarm' }, stack: [['me', 'merfolk']] }, [PASS]],
  ['... nor an old Misty Isle without any damage to prevent', { turn: 'me', me: { ancient: 'misty_isle' }, stack: [['me', 'grow']] }, [PASS]],
];

const RITUALS: Row[] = [
  ['two Wasps for the player\'s Shroon', { turn: 'me', me: { field: [...lands(5), 'wasp', 'wasp'] }, opp: { field: ['insect', 'shroon'] } },
    [{ t: 'ritualAdd', cardId: '$me.wasp' }, { t: 'ritualAdd', cardId: '$me.wasp#2' }, { t: 'ritualForm' }, { t: 'resolveRitualTarget', target: '$opp.shroon' }]],
  ['... but not for a Merfolk', { turn: 'me', me: { field: [...lands(5), 'wasp', 'wasp'] }, opp: { field: ['insect', 'merfolk'] } }, [ADVANCE]],
  ['Evolve, with many landscapes: one becomes a being', { turn: 'me', me: { wp: 20, field: lands(8) } }, [{ t: 'evolve', wp: 8, landscapeId: '$me.landscape' }]],
  ['... but not with two', { turn: 'me', me: { wp: 20, field: lands(2) } }, [ADVANCE]],
  ['Last Breath, at 0', { turn: 'me', me: { wp: 0, yard: Array<string>(10).fill('insect') } }, [{ t: 'lastBreath' }]],
  ['... against a deadly Spike', { me: { wp: 4, yard: Array<string>(10).fill('insect') }, stack: [['opp', 'spike']] }, [{ t: 'lastBreath' }]],
  ['... but not for a small attack', { at: 'pre-damage', me: { wp: 20, yard: Array<string>(10).fill('insect') }, opp: { field: ['merfolk*'] }, attackers: ['merfolk'] }, [PASS]],
  ['without a landscape in play, before her turn ends: a being given up for one of the yard', { turn: 'me', at: 'play2', me: { had: true, field: ['shroon', 'insect'], yard: ['landscape'] } }, [{ t: 'nourish', beingId: '$me.insect', yardLandscapeId: '$me.landscape' }]],
  ['... or three cards for a new one', { turn: 'me', at: 'play2', me: { had: true, hand: ['shroon', 'shroon', 'cephalodon'] } }, [{ t: 'discardThree', cardIds: ['$me.shroon', '$me.shroon#2', '$me.cephalodon'] }]],
  ['... or a Grow', { turn: 'me', me: { wp: 20, had: true, ancient: 'misty_isle', hand: ['grow'], deck: lands(3) } }, [{ t: 'playCard', cardId: '$me.grow' }]],
  ['... before her beings attack', { turn: 'me', me: { had: true, field: ['insect'], yard: ['landscape'] }, opp: { field: ['landscape', 'merfolk', 'merfolk'] } }, [{ t: 'nourish', beingId: '$me.insect', yardLandscapeId: '$me.landscape' }]],
  ['... and before a card is cast that the search needs', { turn: 'me', at: 'play2', me: { wp: 20, had: true, hand: ['ignite', 'shroon', 'cephalodon'] }, opp: { field: ['landscape', 'merfolk'] } }, [{ t: 'discardThree', cardIds: ['$me.ignite', '$me.shroon', '$me.cephalodon'] }]],
  ['... or two of a kind for a card', { turn: 'me', at: 'play2', me: { had: true, field: ['insect', 'insect'], deck: lands(3) } }, [{ t: 'ritualAdd', cardId: '$me.insect' }, { t: 'ritualAdd', cardId: '$me.insect#2' }, { t: 'ritualDraw' }]],
  ['... but nothing when the player has none either: then she wins', { turn: 'me', at: 'play2', me: { had: true, field: ['insect'], yard: ['landscape'] }, opp: { had: true } }, [ADVANCE]],
  ['the last landscape stays in the player\'s turn too', { at: 'play2', holder: 'me', me: { wp: 2, field: lands(1) } }, [PASS]],
  ['the player\'s only landscape goes with a Flame Wave, which wins when the turn ends', { turn: 'me', me: { wp: 20, ancient: 'misty_isle', hand: ['grow'], field: lands(3) }, opp: { field: ['landscape'] }, stack: [['me', 'ignite'], ['me', 'ignite']] }, [{ t: 'playCard', cardId: '$me.grow' }]],
  ['the last landscape stays: a turn that ends without one loses', { turn: 'me', at: 'play2', me: { wp: 1, field: lands(1) }, opp: { field: ['shroon'] } }, [ADVANCE]],
  ['a discard: the landscape too many', { turn: 'me', discard: 'me', me: { hand: ['shroon', 'landscape', 'ignite'], field: lands(5) } }, [{ t: 'discard', cardId: '$me.landscape#6' }]],
  ['... or, with few landscapes, what she can\'t pay for yet', { turn: 'me', discard: 'me', me: { hand: ['landscape', 'ignite', 'shroon'], field: lands(2) } }, [{ t: 'discard', cardId: '$me.shroon' }]],
];

describe.each(SEATS)('Willow as %s', (_, me) => {
  describe.each([['in her turn', TURN], ['in answer', ANSWERS], ['with her Ancient', ANCIENT], ['with rituals and abilities', RITUALS]] as const)('%s', (_group, rows) => {
    it.each(rows)('%s', (_title, spec, expected) => {
      const [made, wanted] = moves(me, spec, expected);
      expect(made).toEqual(wanted);
    });
  });
});

/** One game of hers against herself. `onTurn` sees each position that she decides in, and what she does there. */
function game(seed: number, onTurn: (s: GameState, uid: Uid, moves: readonly GameAction[]) => void): GameState {
  let s = createInitialGameState(`-g${seed}`, P1, P2, { seed: seed.toString(16).padStart(32, '7'), now: T0 });
  const act = (uid: Uid, action: GameAction): void => {
    const r = applyAction(s, uid, action, local());
    if (!r.ok) throw new Error(`${action.t}: ${r.reason}`);
    s = r.state;
  };
  [P1, P2].forEach((uid, i) => act(uid, { t: 'selectAncient', defId: ANCIENTS[(seed + i) % ANCIENTS.length] }));
  for (let n = 0; n < 2_000 && !s.winner; n++) {
    const [uid] = getPending(s)!.actors;
    const made = willowsMoves(s, uid);
    onTurn(s, uid, made);
    for (const move of made) if (getPending(s)?.actors.includes(uid)) act(uid, move);
  }
  return s;
}

// A dozen whole games take two seconds, and more on a busy machine.
describe('Willow in whole games', { timeout: 20_000 }, () => {
  const GAMES = Array.from({ length: 12 }, (_, i) => i);

  it('every move of hers is allowed, every game ends, and she makes use of what there is', () => {
    const used = new Set<string>();
    for (const seed of GAMES) expect(game(seed, (_s, _uid, made) => made.forEach(m => used.add(m.t))).winner, `game ${seed}`).toBeTruthy();
    expect([...used]).toEqual(expect.arrayContaining([
      'playCard', 'useAncient', 'reselectAncient', 'recycle', 'study', 'evolve', 'cultivate', 'ritualAdd', 'sacrificeLandscape',
      'declareAttackers', 'declareBlockers', 'chooseDamageMode', 'passPriority',
    ]));
  });

  it('she plays fair: other cards in the player\'s hand and in the decks, and she does the same; nor does chance decide', () => {
    /** The same cards in another order, each in its old place: the ids stay where they are. */
    const reversed = (cards: readonly CardInstance[]) => cards.map((c, i) => ({ ...c, defId: cards[cards.length - 1 - i].defId }));
    const chance = vi.spyOn(Math, 'random');
    let decisions = 0;
    for (const seed of GAMES) {
      game(seed, (s, uid, made) => {
        if (s.pendingRecycle) return; // The Cavern shows her the hand.
        const foe = getPlayerState(s, other(uid));
        const hidden = reversed([...foe.hand, ...foe.deck]);
        const changed = patchPlayer(patchPlayer(s, other(uid), { hand: hidden.slice(0, foe.hand.length), deck: hidden.slice(foe.hand.length) }),
          uid, { deck: reversed(getPlayerState(s, uid).deck) });
        expect(willowsMoves(changed, uid)).toEqual(made);
        decisions += 1;
      });
    }
    expect(decisions).toBeGreaterThan(500);
    expect(chance).not.toHaveBeenCalled();
    chance.mockRestore();
  });
});
