// Why a move does not happen (src/ui/refusals.ts): the game's reasons in plain words, and what stands
// in the way of a card in the hand. A card that could be played is never turned away.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { Uid } from '../../src/game/actions/types';
import { FIFTH_IMAGINATION_NEEDS_WP } from '../../src/game/actions/ancients';
import { CANCEL_NEEDS_A_CARD } from '../../src/game/actions/plays';
import { CARD_DEFS } from '../../src/game/constants';
import { getPlayerState } from '../../src/game/engine';
import { legalActions } from '../../src/game/legal';
import { MATCH_MOVED_ON } from '../../src/match/online/OnlineMatchController';
import { SENTENCES, refusalText, whyNotPlay } from '../../src/ui/refusals';
import { NOW, playGame } from '../legal/games';
import { SEATS, position, times, type Spec } from '../legal/positions';

const root = fileURLToPath(new URL('../../src/', import.meta.url));
/** The code that gives reasons: the rules of the game and of its moves, the online match, and the screen's own. */
const SOURCE = ['game', 'game/actions', 'match', 'match/online', 'screens']
  .flatMap(dir => readdirSync(root + dir).filter(f => f.endsWith('.ts')).map(f => readFileSync(`${root}${dir}/${f}`, 'utf8'))).join('\n');

describe('the reasons in plain words', () => {
  it('each one is a reason that the code still gives, and a whole sentence of its own', () => {
    for (const [reason, text] of Object.entries(SENTENCES)) {
      expect(SOURCE, reason).toContain(reason);
      expect(text, reason).toMatch(/^[A-Z].*\.$/);
    }
  });

  it('the reasons with a name in the code have their sentence', () => {
    expect(refusalText(MATCH_MOVED_ON, 'Bo')).toBe('Too late: the game had already moved on.');
    expect(refusalText(CANCEL_NEEDS_A_CARD, 'Bo')).toBe('There is no card on the stack to cancel.');
    expect(refusalText(FIFTH_IMAGINATION_NEEDS_WP, 'Bo')).toBe('You need at least 1 WP for the fifth Field of Imagination.');
  });

  it('who has priority is told by name; a reason without a sentence is still told', () => {
    expect(refusalText('you do not hold priority', 'Bo')).toBe('Not yet: Bo has priority.');
    expect(refusalText('network down', 'Bo')).toBe('That did not work: network down.');
    expect(refusalText('the server said no. ', 'Bo')).toBe('That did not work: the server said no.');
    expect(refusalText('constructor', 'Bo')).toBe('That did not work: constructor.');
  });
});

/** My first card in hand, in that position: what stands in its way. */
const why = (spec: Spec, me: Uid): string | null => {
  const s = position(spec, me);
  return whyNotPlay(s, me, getPlayerState(s, me).hand[0], 'Bo');
};
const turns = (n: number): Partial<GameState> => ({ p1TurnCount: n, p2TurnCount: n });
const played = (n: number): Partial<GameState> => ({ p1LandscapesThisTurn: n, p2LandscapesThisTurn: n });

describe.each(SEATS)('a card in the hand of %s', (_, me) => {
  it.each<[string | null, Spec]>([
    ['Not yet: Bo has priority.', { turn: 'me', holder: 'opp', me: { hand: ['landscape'] } }],
    ["On Bo's turn you can only cast spells.", { me: { hand: ['landscape'] } }],
    ["On Bo's turn you can only cast spells.", { me: { hand: ['insect'], field: ['landscape'] } }],
    ['Landscapes and beings are played in a play phase.', { turn: 'me', at: 'attackers', me: { hand: ['insect'], field: ['landscape'] } }],
    ['You can play 1 landscape this turn, and you have.', { turn: 'me', me: { hand: ['landscape'] }, over: { ...turns(1), ...played(1) } }],
    ['You can play 3 landscapes this turn, and you have.', { turn: 'me', me: { hand: ['landscape'] }, over: { ...turns(3), ...played(3) } }],
    [null, { turn: 'me', me: { hand: ['landscape'] }, over: { ...turns(3), ...played(2) } }],
    ['Insect needs 1 landscape that can still be used, and you have 0.', { turn: 'me', me: { hand: ['insect'], field: ['landscape*'] } }],
    ['Pondus needs 3 landscapes that can still be used, and you have 2.', { turn: 'me', me: { hand: ['pondus'], field: ['landscape', 'landscape', 'landscape*'] } }],
    [null, { turn: 'me', me: { hand: ['pondus'], field: times(3, 'landscape') } }],
    ['Spike costs 3 WP, and you have 2.', { me: { hand: ['spike'], wp: 2 } }],
    ['Ignite costs 1 WP, and you have 0.', { me: { hand: ['ignite'], wp: -4 } }],
    [null, { me: { hand: ['spike'], wp: 3 } }],
    ['Cancel costs 3 WP, and you have 2.', { me: { hand: ['cancel'], wp: 2 } }],
    // With nothing to cancel it can still leave the game for a new Ancient: its window says both.
    [null, { me: { hand: ['cancel'] } }],
    [null, { me: { hand: ['cancel'] }, stack: [['opp', 'spike']] }],
  ])('%s', (text, spec) => {
    expect(why(spec, me)).toBe(text);
  });
});

describe('in whole random games', () => {
  it('a card that the rules let a player play is never turned away, and one they do not is told why', () => {
    let legal = 0;
    const said = new Set<string>();
    for (const style of ['natural', 'wild'] as const) {
      for (let seed = 1; seed <= 4; seed++) {
        for (const s of playGame(seed, style)) {
          for (const uid of [s.player1, s.player2]) {
            const playable = new Set(legalActions(s, uid, NOW).flatMap(({ action }) => (action.t === 'playCard' ? [action.cardId] : [])));
            for (const card of getPlayerState(s, uid).hand) {
              const reason = whyNotPlay(s, uid, card, 'Bo');
              if (playable.has(card.id)) {
                expect(reason, `seed ${seed} ${style}: ${card.defId}`).toBeNull();
                legal += 1;
              } else if (reason === null) {
                // Nothing of the card's own stands in its way: the Wasp's other price or a Cancel with nothing to
                // cancel (their own windows say it), or a choice that is due first (the reducer's reason says it).
                expect(card.defId === 'wasp' || (card.defId === 'cancel' && s.stack.length === 0)
                  || s.winner !== null || s.finalBlow !== undefined || s.pendingDiscard !== undefined || s.pendingRecycle !== undefined
                  || s.pendingDamageChoice !== undefined || s.pendingRitualTarget !== undefined, `seed ${seed} ${style}: ${CARD_DEFS[card.defId].name}`).toBe(true);
              } else {
                said.add(reason.replace(/\d+/g, '#'));
              }
            }
          }
        }
      }
    }
    expect(legal).toBeGreaterThan(1_000);
    expect(said.size).toBeGreaterThan(10);
  }, 60_000);
});
