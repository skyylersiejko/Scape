// responseReasons around FINAL BLOW (the owner's 0 WP rules, 3 Dec 2026), for the striker
// and for the player it strikes at. The rules are finalBlow.ts's and the reducer's:
// legal.ts only tries actions, so its answers are checked against the planner's here.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { Uid } from '../../src/game/actions/types';
import { canFinalBlow, cheapestBlows } from '../../src/game/finalBlow';
import { legalActions, projectWindow, responseReasons, type ResponseReason } from '../../src/game/legal';
import { getPending } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { accepted, other } from '../reducer/fixtures';
import { NOW, isWindow, playGame } from './games';
import { ONLINE, SEATS, changed, idOf, position, times, type Side, type Spec } from './positions';

describe.each(SEATS)('a final blow, for %s', (_, me) => {
  const reasons = (s: GameState, uid: Uid = me): ResponseReason[] => responseReasons(s, uid, ONLINE);
  const blow = (who: 'me' | 'opp', both: boolean): Partial<GameState> => ({ finalBlow: { uid: who === 'me' ? me : other(me), both } });

  /** I am the striker, with one Ignite on the stack already. */
  const striking = (mine: Side, opp: Side = { wp: 5 }) => position({ turn: 'me', me: { wp: 0, ...mine }, opp, stack: [['me', 'ignite']], over: blow('me', false) }, me);
  /** The opponent strikes at me, and has passed priority. */
  const struckAt = (mine: Side, opp: Side = { wp: 0 }) => position({ me: mine, opp, stack: [['opp', 'ignite']], over: blow('opp', (mine.wp ?? 10) < 1) }, me);

  describe('the striker', () => {
    it('decides on the empty stack: a pass there declines and loses, so it is never passed for them', () => {
      const s = position({ turn: 'me', me: { wp: 0, hand: ['ignite'], field: ['landscape'] }, opp: { wp: 2 }, over: blow('me', false) }, me);
      expect(getPending(s)).toEqual({ kind: 'finalBlow', actors: [me] });
      expect(accepted(applyAction(s, me, { t: 'passPriority' }, ONLINE))).toMatchObject({ winner: other(me) });
      expect(reasons(s)).toEqual(['decision']);
      expect(reasons(s, other(me))).toEqual(['decision']);
    });

    it('with a blow on the stack: another blow, one after a harvest, or none; the window decides the game either way', () => {
      expect(reasons(striking({ wp: 1, hand: ['ignite'] }))).toEqual(['spell', 'danger']);
      expect(reasons(striking({ hand: ['spike'], field: times(3, 'landscape') }))).toEqual(['spellAfterSacrifice', 'danger']);
      expect(reasons(striking({ hand: ['spike'], field: times(2, 'landscape') }))).toEqual(['danger']);
      expect(reasons(striking({}))).toEqual(['danger']);
    });

    it('has nothing else: no other spell, no Ancient, no ritual, no new Ancient', () => {
      const all: Side = {
        wp: 5, hand: ['cancel', 'grow'], yard: times(5, 'insect'), zone: ['wasp'], field: ['wasp', 'landscape'], ancient: 'smoldering_volcano', needsNewAncient: true,
      };
      expect(reasons(striking(all))).toEqual(['danger']);
      // The same cards in an ordinary window, against an opponent whom the Volcano would finish at once. A new Ancient comes before it all.
      const ordinary = (mine: Side) => position({ turn: 'me', me: mine, opp: { wp: 3, field: ['insect'] }, stack: [['me', 'ignite']] }, me);
      expect(reasons(ordinary({ ...all, needsNewAncient: false }))).toEqual(['spell', 'ability', 'ritualFires']);
      expect(getPending(ordinary(all))).toEqual({ kind: 'newAncient', actors: [me] });
      expect(reasons(ordinary(all))).toEqual(['decision']);
    });
  });

  describe('the player it strikes at', () => {
    it('races with an Ignite or a Spike at the striker', () => {
      expect(reasons(struckAt({ wp: 1, hand: ['ignite'] }))).toEqual(['spell', 'danger']);
      expect(reasons(struckAt({ wp: 3, hand: ['spike'] }))).toEqual(['spell', 'danger']);
      expect(reasons(struckAt({ wp: 3, hand: ['cancel', 'grow'] }))).toEqual(['danger']);
    });

    it('harvests only while below 1 WP: enough for an Ignite, never for a Spike', () => {
      expect(reasons(struckAt({ wp: 0, hand: ['ignite'], field: ['landscape'] }))).toEqual(['spellAfterSacrifice', 'danger']);
      expect(reasons(struckAt({ wp: 0, hand: ['ignite'] }))).toEqual(['danger']);
      expect(reasons(struckAt({ wp: 0, hand: ['spike'], field: times(3, 'landscape') }))).toEqual(['danger']);
      expect(reasons(struckAt({ wp: 2, hand: ['spike'], field: times(3, 'landscape') }))).toEqual(['danger']);
      // Outside a final blow it could harvest for the Spike.
      const outside = position({ me: { wp: 2, hand: ['spike'], field: times(3, 'landscape') }, stack: [['opp', 'pondus']] }, me);
      expect(reasons(outside)).toEqual(['spellAfterSacrifice']);
    });

    it('is never passed for, not even when the blow cannot hurt it', () => {
      const s = struckAt({ wp: 10 });
      expect(projectWindow(s, ONLINE)).toMatchObject({ winner: me });
      expect(reasons(s)).toEqual(['danger']);
    });
  });

  it('who can still blow is what finalBlow.ts plans, for every small hand, WP and number of landscapes', () => {
    const hands = [[], ['ignite'], ['spike'], ['cancel'], ['ignite', 'ignite'], ['cancel', 'spike'], ['grow', 'ignite', 'spike']];
    for (const hand of hands) {
      for (let wp = 0; wp <= 4; wp++) {
        for (let lands = 0; lands <= 4; lands++) {
          const mine: Side = { wp, hand, field: times(lands, 'landscape') };
          for (const [s, harvestOnlyBelow1] of [[striking(mine), false], [struckAt(mine), true]] as const) {
            const blows = reasons(s).filter(r => r === 'spell' || r === 'spellAfterSacrifice').length > 0;
            const planned = cheapestBlows(s, me, { needed: -Infinity, harvestOnlyBelow1, maxCasts: 1 }) !== null;
            expect(blows, `${hand}, ${wp} WP, ${lands} landscapes, ${harvestOnlyBelow1 ? 'struck at' : 'striker'}`).toBe(planned);
          }
        }
      }
    }
  });

  describe('before the window opens', () => {
    // A Spike for my last 4 WP; whether I could strike back depends on my hand.
    const lethal: Spec = { me: { wp: 4, field: ['landscape'] }, opp: { wp: 2 }, stack: [['opp', 'spike']] };

    it('a hit that opens mine is danger, as the same hit without one', () => {
      const armed = position(changed(lethal, { me: { hand: ['ignite'] } }), me);
      expect(canFinalBlow(position(changed(lethal, { me: { wp: 0, hand: ['ignite'] } }), me), me)).toBe(true);
      expect(getPending(projectWindow(armed, ONLINE))).toEqual({ kind: 'finalBlow', actors: [me] });
      expect(reasons(armed)).toEqual(['spell', 'danger']);
      const unarmed = position(lethal, me);
      expect(projectWindow(unarmed, ONLINE)).toMatchObject({ winner: other(me) });
      expect(reasons(unarmed)).toEqual(['danger']);
    });

    it("a hit of mine that opens the opponent's is danger too, and so is one that wins: their hand is not mine to know", () => {
      const spec: Spec = { turn: 'me', me: { wp: 2 }, opp: { wp: 2, field: ['landscape'] }, stack: [['me', 'ignite']] };
      const armed = position(changed(spec, { opp: { hand: ['ignite'] } }), me);
      expect(getPending(projectWindow(armed, ONLINE))).toEqual({ kind: 'finalBlow', actors: [other(me)] });
      expect(projectWindow(position(spec, me), ONLINE)).toMatchObject({ winner: me });
      expect(reasons(armed)).toEqual(['danger']);
      expect(reasons(position(spec, me))).toEqual(['danger']);
    });

    it('a harvest for exactly the WP that keeps me alive is listed, and works', () => {
      const s = position(lethal, me);
      const saved = legalActions(s, me, ONLINE).find(x => x.action.t === 'sacrificeLandscape')!;
      expect(saved.action).toEqual({ t: 'sacrificeLandscape', cardId: idOf(s, me, 'landscape') });
      expect(projectWindow(saved.next, ONLINE).winner).toBeUndefined();
    });
  });
});

it('in whole games no window inside a final blow, or one that ends the game, is ever passable', { timeout: 60_000 }, () => {
  let inside = 0;
  let ending = 0;
  // Few games come to such a window: as many games as it takes.
  for (let seed = 1; seed <= 400 && (inside <= 3 || ending <= 50); seed++) {
    for (const s of playGame(seed, 'natural')) {
      if (s.winner || !(s.finalBlow || (isWindow(s) && (projectWindow(s, NOW).winner || projectWindow(s, NOW).finalBlow)))) continue;
      if (s.finalBlow) inside++;
      else ending++;
      expect(responseReasons(s, getPending(s)!.actors[0], NOW)).not.toEqual([]);
    }
  }
  expect(inside).toBeGreaterThan(3);
  expect(ending).toBeGreaterThan(50);
});
