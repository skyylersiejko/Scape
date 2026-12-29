// Why a move does not happen (src/ui/refusals.ts): the game's reasons in plain words, and what stands
// in the way of a card in the hand. A card that could be played is never turned away.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { Uid } from '../../src/game/actions/types';
import { FIFTH_IMAGINATION_NEEDS_WP } from '../../src/game/actions/ancients';
import { CANCEL_NEEDS_A_CARD, castError } from '../../src/game/actions/plays';
import { CARD_DEFS } from '../../src/game/constants';
import { getPlayerState } from '../../src/game/engine';
import { legalActions } from '../../src/game/legal';
import { MATCH_MOVED_ON } from '../../src/match/online/OnlineMatchController';
import { SENTENCES, refusalText, whyNotPlay } from '../../src/ui/refusals';
import { NOW, playGame } from '../legal/games';
import { SEATS, position, times, type Spec } from '../legal/positions';
import { P1, other } from '../reducer/fixtures';

const root = fileURLToPath(new URL('../../src/', import.meta.url));
/** The code that gives reasons: the rules of the game and of its moves, the online match, and the screen's own. */
const SOURCE = ['game', 'game/actions', 'match', 'match/online', 'screens']
  .flatMap(dir => readdirSync(root + dir).filter(f => f.endsWith('.ts')).map(f => readFileSync(`${root}${dir}/${f}`, 'utf8'))).join('\n');
/** The two that no line of it has whole (castError puts them together), as the code gives them. */
const PUT_TOGETHER = [castError(position({ turn: 'me', at: 'attackers' }, P1), P1), castError(position({ at: 'blocks' }, P1), P1)];

describe('the reasons in plain words', () => {
  it('each one is a reason that the code still gives, and a whole sentence of its own', () => {
    const given = [SOURCE, ...PUT_TOGETHER].join('\n');
    for (const [reason, text] of Object.entries(SENTENCES)) {
      expect(given, reason).toContain(reason);
      expect(text, reason).toMatch(/^[A-Z].*\.$/);
    }
  });

  it('the reasons with a name in the code have their sentence', () => {
    expect(refusalText(MATCH_MOVED_ON, 'Bo')).toBe('Too late: the game had already moved on.');
    expect(refusalText(CANCEL_NEEDS_A_CARD, 'Bo')).toBe('There is no card on the stack to cancel.');
    expect(refusalText(FIFTH_IMAGINATION_NEEDS_WP, 'Bo')).toBe('You need at least 1 WP for the fifth Field of Imagination.');
  });

  it('a match that the two pages see differently: what they found is for the log, with its ids, and not for the player', () => {
    expect(SOURCE).toContain('reason: `no contest: ${f.detail}`');
    expect(refusalText('no contest: head toAct WkHv7JmdddTvXmstyC8pBqXhj8fd, expected xFGp7iVvYxPxQ2Ck7RmnXqwxdKFh', 'Bo'))
      .toBe('The two devices do not agree on what happened in the game.');
  });

  it('who has priority is told by name; a reason without a sentence is still told', () => {
    expect(refusalText('you do not hold priority', 'Bo')).toBe('Not yet: Bo has priority.');
    expect(refusalText('the other player chooses a new Ancient first', 'Bo')).toBe('Not yet: Bo chooses a new Ancient.');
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
    // Nor later in that turn: no word of the blockers, or of whose priority it is, as if they could be once that is over.
    ["On Bo's turn you can only cast spells.", { at: 'blocks', me: { hand: ['landscape'] } }],
    ["On Bo's turn you can only cast spells.", { at: 'blocks', me: { hand: ['insect'], field: ['landscape'] } }],
    ["On Bo's turn you can only cast spells.", { holder: 'opp', me: { hand: ['insect'], field: ['landscape'] } }],
    ['Not yet: Bo has priority.', { holder: 'opp', me: { hand: ['ignite'] } }],
    ['Landscapes and beings are played in a play phase.', { turn: 'me', at: 'pre', me: { hand: ['insect'], field: ['landscape'] } }],
    // Where one player chooses, or the cards stand up, nothing at all is cast.
    ['Not while the attackers are chosen: cast it before or after that.', { turn: 'me', at: 'attackers', me: { hand: ['insect'], field: ['landscape'] } }],
    ['Not while the attackers are chosen: cast it before or after that.', { turn: 'me', at: 'attackers', me: { hand: ['ignite'] } }],
    ['Not while the blockers are chosen: cast it once they are.', { at: 'blocks', me: { hand: ['ignite'] } }],
    ['Nobody casts anything while the cards stand up again.', { turn: 'me', at: 'replenish', me: { hand: ['ignite'] } }],
    ['First the attacker chooses how the damage counts.', { turn: 'me', at: 'pre-damage', me: { hand: ['ignite'] }, over: { pendingDamageChoice: true } }],
    [null, { turn: 'me', at: 'pre-damage', me: { hand: ['ignite'] } }],
    // A new Ancient comes before everything else, but a card for my own turn waits for that all the same.
    ['First choose your new Ancient.', { stack: [['opp', 'ignite']], me: { hand: ['ignite'], needsNewAncient: true } }],
    ['First choose your new Ancient.', { turn: 'me', me: { hand: ['landscape'], needsNewAncient: true } }],
    ['Not yet: Bo chooses a new Ancient.', { turn: 'me', me: { hand: ['landscape'] }, opp: { needsNewAncient: true } }],
    ["On Bo's turn you can only cast spells.", { me: { hand: ['landscape'], needsNewAncient: true } }],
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
    // In a final blow nothing else is cast, whatever it costs.
    ['During a final blow only an Ignite or a Spike from the hand can be cast.', { me: { hand: ['cancel'], wp: 2 }, stack: [['opp', 'ignite']], over: { finalBlow: { uid: other(me), both: false } } }],
    [null, { me: { hand: ['ignite'] }, stack: [['opp', 'ignite']], over: { finalBlow: { uid: other(me), both: false } } }],
  ])('%s', (text, spec) => {
    expect(why(spec, me)).toBe(text);
  });
});

describe('in whole random games', () => {
  it('a card that the rules let a player play is never turned away, and one they do not is told why', () => {
    let legal = 0;
    const said = new Set<string>();
    for (const style of ['natural', 'wild'] as const) {
      for (let seed = 1; seed <= 10; seed++) {
        for (const s of playGame(seed, style)) {
          for (const uid of [s.player1, s.player2]) {
            const playable = new Set(legalActions(s, uid, NOW).flatMap(({ action }) => (action.t === 'playCard' ? [action.cardId] : [])));
            for (const card of getPlayerState(s, uid).hand) {
              const reason = whyNotPlay(s, uid, card, 'Bo');
              if (CARD_DEFS[card.defId].type !== 'spell' && s.currentTurn !== uid) {
                expect(reason, `seed ${seed} ${style}: ${card.defId}`).toBe("On Bo's turn you can only cast spells.");
              }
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
