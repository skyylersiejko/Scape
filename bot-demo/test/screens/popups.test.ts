// @vitest-environment happy-dom
// The windows over the board as markup made from a state (src/screens/board/popups.ts). That each comes
// and goes at the right moment, and what its buttons do, is in the screen's own tests.
import { describe, expect, it } from 'vitest';
import { getOpponentState, makeInstance } from '../../src/game/engine';
import {
  damageChoicePopup, newAncientPopup, noContestPopup, resultPopup, ritualTargetPopup, ritualsPopup, settingsPopup, stackPopup,
  stopPopup, turnPopup, yardPopup,
} from '../../src/screens/board/popups';
import type { Seat } from '../../src/screens/board/words';
import type { GameState } from '../../src/types';
import { BOT, HOSTILE, HUMAN, genesis, withPlayer } from '../match/local/fakes';

const willow: Seat = { uid: HUMAN, opponent: 'Willow', online: false };
const hostile: Seat = { uid: HUMAN, opponent: HOSTILE, online: true };

function draw(html: string): HTMLElement {
  const page = document.createElement('div');
  page.innerHTML = html;
  return page;
}
const words = (page: ParentNode, selector: string): string[] =>
  [...page.querySelectorAll(selector)].map((el) => el.textContent!.replace(/\s+/g, ' ').trim());

/** The player's combat, with a Pondus (3) and two Merfolk (2) attacking, one of which Willow's Insect blocks. */
function combat(): GameState {
  const [pondus, merfolk, blocked] = [makeInstance('pondus', 'a1'), makeInstance('merfolk', 'a2'), makeInstance('merfolk', 'a3')];
  let s = withPlayer(genesis(), HUMAN, (p) => ({ ...p, battlefield: [pondus, merfolk, blocked], attackers: ['a1', 'a2', 'a3'] }));
  s = withPlayer(s, BOT, (p) => ({ ...p, battlefield: [makeInstance('insect', 'b1')], blockers: { b1: 'a3' } }));
  return { ...s, currentTurn: HUMAN, phase: 'combat', combatStep: 'pre-damage', pendingDamageChoice: true };
}

describe('the windows over the board', () => {
  it('the damage choice counts what the rules count: the attackers that nobody blocks', () => {
    const page = draw(damageChoicePopup(combat()));
    expect(words(page, '.dialog-text')[1]).toBe('Powers: [3, 2]');
    expect(words(page, '#btn-damage-additive b, #btn-damage-multiplicative b')).toEqual(['5 dmg', '6 dmg']);
  });

  it('the stack: the top card first, whose each is, what it is aimed at, and who may answer', () => {
    const s: GameState = { ...genesis(), priorityPlayer: HUMAN, stack: [
      { id: 's1', cardDefId: 'ignite', playerId: BOT, target: 'opponent' },
      { id: 's2', cardDefId: 'cancel', playerId: HUMAN, target: 's1' },
    ] as GameState['stack'] };
    const page = draw(stackPopup(s, willow, false, false));
    expect(words(page, '.stack-entry-info')).toEqual(["2 Cancel (YOU) → Willow's Ignite (1)", '1 Ignite (Willow) → You']);
    expect(words(page, '.priority-banner-player')).toEqual(['⚡ Answer, or pass to Willow.']);
    // On the wide board the line in the middle says it, with the button.
    const wide = draw(stackPopup(s, willow, true, true));
    expect(words(wide, '.priority-banner-player, #btn-pass-in-stack')).toEqual([]);
    expect(stackPopup({ ...s, stack: [] }, willow, false, false)).toBe('');
  });

  it("Flock Control offers the other player's beings, and nothing else of theirs", () => {
    const s: GameState = { ...combat(), pendingRitualTarget: { ritualName: 'Flock Control', uid: HUMAN } };
    const withLand = withPlayer(s, BOT, (p) => ({ ...p, battlefield: [...p.battlefield, makeInstance('landscape', 'b2')] }));
    const aims = [{ target: 'opponent', label: 'Willow' }];
    expect(words(draw(ritualTargetPopup(withLand, willow, aims)), '.btn-target')).toEqual(['Insect (1/1)']);
    const ignite: GameState = { ...s, pendingRitualTarget: { ritualName: 'Ignite Surge', uid: HUMAN, igniteBoost: 1 } };
    const page = draw(ritualTargetPopup(ignite, willow, aims));
    expect(words(page, '.btn-target')).toEqual(['Willow']);
    expect(words(page, '.dialog-text')).toEqual(['Ritual Ignite deals 3 damage and costs 1 WP. Choose a target.']);
  });

  it('the phase stop, the settings and the turn: what only a local game has', () => {
    expect(words(draw(stopPopup('combat')), '.bp-phase-btn.btn-danger')).toEqual(['Combat ✓ ACTIVEAttack & block']);
    expect(draw(stopPopup(null)).querySelector('#btn-bp-clear')).toBeNull();
    const buttons = (online: boolean) => words(draw(settingsPopup(online, false)), '.dialog-choices button');
    expect(buttons(false)).toEqual(['⏸ Pause Game', '🏠 Leave this game(it ends)', '🏳 Concede', '🐛 Report a Bug']);
    expect(buttons(true)).toEqual(['🏠 Exit to Lobby(game stays active)', '🏳 Concede', '🐛 Report a Bug']);
    expect(draw(turnPopup(true, willow)).querySelector('#btn-turn-popup-yield')).not.toBeNull();
    expect(draw(turnPopup(true, hostile)).querySelector('#btn-turn-popup-yield')).toBeNull();
  });

  it('a ritual is offered when the rules allow a choice in its dialog', () => {
    const page = draw(ritualsPopup((t) => t === 'study'));
    expect([...page.querySelectorAll('.rituals-menu button:not(:disabled)')].map((b) => b.id)).toEqual(['btn-ritual-study']);
  });

  it("the other player's name stays text", () => {
    const over: GameState = { ...combat(), winner: BOT, endReason: 'life' };
    const { ancient } = getOpponentState(over, HUMAN);
    const all = draw([
      turnPopup(false, hostile), resultPopup(over, hostile), yardPopup(over, hostile, 'opp'), noContestPopup(HOSTILE),
      stackPopup({ ...over, stack: [{ id: 's1', cardDefId: 'ignite', playerId: BOT, target: BOT }] as GameState['stack'] }, hostile, false, false),
      newAncientPopup({ ...over.p1State, ancient }),
    ].join(''));
    expect(all.querySelectorAll('img[src="x"]')).toHaveLength(0);
    expect(all.textContent).toContain(HOSTILE);
  });
});
