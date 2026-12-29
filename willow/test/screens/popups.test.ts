// @vitest-environment happy-dom
// The windows over the board as markup made from a state (src/screens/board/popups.ts). That each comes
// and goes at the right moment, and what its buttons do, is in the screen's own tests.
import { describe, expect, it } from 'vitest';
import { getOpponentState, makeInstance } from '../../src/game/engine';
import {
  autoPassPopup, damageChoicePopup, finalBlowPopup, newAncientPopup, noContestPopup, passButton, pausePopup, resultPopup, ritualTargetPopup, ritualsPopup,
  settingsPopup, stackColumn, stackPopup, stackResultPopup, stopPopup, stoppedPopup, theirAncientPopup, theirFinalBlowPopup, turnPopup, yardPopup,
} from '../../src/screens/board/popups';
import type { Seat } from '../../src/screens/board/words';
import type { GameState } from '../../src/types';
import { WILLOW, HOSTILE, HUMAN, genesis, withPlayer } from '../match/local/fakes';
import { seen } from '../ui/seen';

const willow: Seat = { uid: HUMAN, opponent: 'Willow', online: false };
const hostile: Seat = { uid: HUMAN, opponent: HOSTILE, online: true };

function draw(html: string): HTMLElement {
  const page = document.createElement('div');
  page.innerHTML = html;
  return page;
}
const words = (page: ParentNode, selector: string): string[] =>
  [...page.querySelectorAll(selector)].map((el) => seen(el).replace(/\s+/g, ' ').trim());

/** The player's combat, with a Pondus (3) and two Merfolk (2) attacking, one of which Willow's Insect blocks. */
function combat(): GameState {
  const [pondus, merfolk, blocked] = [makeInstance('pondus', 'a1'), makeInstance('merfolk', 'a2'), makeInstance('merfolk', 'a3')];
  let s = withPlayer(genesis(), HUMAN, (p) => ({ ...p, battlefield: [pondus, merfolk, blocked], attackers: ['a1', 'a2', 'a3'] }));
  s = withPlayer(s, WILLOW, (p) => ({ ...p, battlefield: [makeInstance('insect', 'b1')], blockers: { b1: 'a3' } }));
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
      { id: 's1', cardDefId: 'ignite', playerId: WILLOW, target: 'opponent' },
      { id: 's2', cardDefId: 'cancel', playerId: HUMAN, target: 's1' },
    ] as GameState['stack'] };
    const page = draw(stackPopup(s, willow));
    expect(words(page, '.stack-entry-info')).toEqual(["2 Cancel (YOU) → Willow's Ignite (1)", '1 Ignite (Willow) → You']);
    // Whoever cast the top card goes on first, then the other one may answer it.
    const banner = (state: GameState, whose: 'player' | 'theirs') => words(draw(stackPopup(state, willow)), `.priority-banner-${whose}`);
    expect(banner(s, 'player')).toEqual(['[bolt] Add a card, or pass.']);
    expect(banner({ ...s, priorityPlayer: WILLOW }, 'theirs')).toEqual(['[bolt] They may answer.']);
    expect(banner({ ...s, stack: s.stack.slice(0, 1) }, 'player')).toEqual(['[bolt] Answer it, or pass.']);
    expect(stackPopup({ ...s, stack: [] }, willow)).toBe('');
  });

  it("the wide board's stack: a pile of its cards, the top one in front, and a line for it; Pass Priority stands apart", () => {
    const s: GameState = { ...genesis(), priorityPlayer: HUMAN, stack: [
      { id: 's1', cardDefId: 'ignite', playerId: WILLOW, target: 'opponent' },
      { id: 's2', cardDefId: 'cancel', playerId: HUMAN, target: 's1' },
    ] as GameState['stack'] };
    const column = draw(stackColumn(s, willow));
    // The top card first, each with its number, whose it is and what it is aimed at (shown on the pointer).
    expect(words(column, '.stack-entry-info')).toEqual(["2 Cancel (YOU) → Willow's Ignite (1)", '1 Ignite (Willow) → You']);
    expect([words(column, '.stack-top .stack-no'), words(column, '.stack-no')]).toEqual([['2'], ['2', '1']]);
    expect(words(column, '.stack-top-line')).toEqual(["Top: Cancel, by you → Willow's Ignite (1)"]);
    expect(column.querySelector('button')).toBeNull();
    // Nothing on the stack: no column.
    expect(stackColumn({ ...s, stack: [] }, willow)).toBe('');
    // Pass Priority, at the right of the hand: the action bar's, or the stack's own while the bar has none and the
    // player has priority over a card put onto it.
    const pass = '<button id="btn-pass-priority">Pass Priority</button>';
    expect(passButton(s, willow, pass)).toBe(pass);
    expect(passButton({ ...s, stack: [] }, willow, pass)).toBe(pass);
    expect(draw(passButton(s, willow, '')).querySelector('#btn-pass-in-stack')).not.toBeNull();
    expect([passButton({ ...s, priorityPlayer: WILLOW }, willow, ''), passButton({ ...s, stack: [] }, willow, '')]).toEqual(['', '']);
  });

  it("the wide board's stack: six cards each in a place of its own, a seventh under the sixth", () => {
    const stack = Array.from({ length: 7 }, (_, i) => ({ id: `s${i + 1}`, cardDefId: 'ignite', playerId: WILLOW, target: 'opponent' }));
    const column = draw(stackColumn({ ...genesis(), priorityPlayer: HUMAN, stack } as GameState, willow));
    const depth = (el: Element) => (el as HTMLElement).style.getPropertyValue('--d');
    expect([...column.querySelectorAll('.stack-entry')].map(depth)).toEqual(['0', '1', '2', '3', '4', '5', '5']);
    expect((column.querySelector('.stack-pile') as HTMLElement).style.getPropertyValue('--deep')).toBe('5');
  });

  it("the wide board's stack with a Cancel aimed at it: each card a little askew in a place of its own, a button that names it; under the pile what takes the newest of theirs, or else a new Ancient", () => {
    const stack = [
      { id: 's1', cardDefId: 'ignite', playerId: WILLOW, target: 'opponent' },
      { id: 's2', cardDefId: 'cancel', playerId: HUMAN, target: 's1' },
      { id: 's3', cardDefId: 'cancel', playerId: WILLOW, target: 's2' },
    ];
    const s = { ...genesis(), priorityPlayer: HUMAN, stack } as GameState;
    const price = 'It costs 3 WP and leaves the game. The new one takes the place of Misty Isle.';
    const column = draw(stackColumn(s, willow, { exile: { cost: 3, all: false, price } }));
    expect(words(column, '.stack-title')).toEqual(['[cancel] Cancel which one?']);
    // From the top down, mine too; every one in a place of its own (deeper than a pile shows otherwise), a little less
    // askew than in the pile: two Cancels, one on the other, never look like one card (the owner, 24 Dec 2026).
    expect([...column.querySelectorAll<HTMLElement>('.stack-pick')].map((b) => [b.dataset.cancelAt, b.getAttribute('aria-label')])).toEqual([
      ['s3', "Cancel 3 · Willow's Cancel → your Cancel (2)"],
      ['s2', "Cancel 2 · your Cancel → Willow's Ignite (1)"],
      ['s1', "Cancel 1 · Willow's Ignite → You"],
    ]);
    const place = (e: HTMLElement) => ['--d', '--r', '--x'].map((v) => e.style.getPropertyValue(v));
    expect([...column.querySelectorAll<HTMLElement>('.stack-entry')].map(place)).toEqual([['0', '0deg', '0'], ['1', '-4.2deg', '-0.6'], ['2', '3.6deg', '0.6']]);
    // Past the sixth card the slants come round again: no two cards next to each other lie alike.
    const seven = { ...s, stack: Array.from({ length: 7 }, (_, i) => ({ id: `t${i}`, cardDefId: 'ignite', playerId: WILLOW, target: 'opponent' })) } as GameState;
    expect([...draw(stackColumn(seven, willow, { exile: null })).querySelectorAll<HTMLElement>('.stack-entry')].map(e => e.style.getPropertyValue('--r')))
      .toEqual(['0deg', '-4.2deg', '3.6deg', '-3deg', '2.4deg', '-3.6deg', '-4.2deg']);
    expect((column.querySelector('.stack-col') as HTMLElement).style.getPropertyValue('--deep')).toBe('2');
    // Under the pile what it is mostly for: the newest of theirs that no Cancel takes yet.
    const takes = column.querySelector<HTMLElement>('#btn-cancel-newest')!;
    expect([seen(takes), takes.dataset.cancelAt]).toEqual(["Cancel Willow's Cancel", 's3']);
    expect(column.querySelector('#btn-exile-for-ancient')).toBeNull();
    expect(column.querySelector('.stack-top-line')).toBeNull();
    // Nothing of theirs is left to take: a new Ancient.
    const two = stack.slice(0, 2);
    const taken = { ...s, stack: two, stackHistoryPlays: two.map(({ id, cardDefId, playerId, target }) => ({ id, defId: cardDefId, playerId, target })) } as GameState;
    const spare = draw(stackColumn(taken, willow, { exile: { cost: 3, all: false, price } }));
    expect(spare.querySelector('#btn-cancel-newest')).toBeNull();
    const exile = spare.querySelector<HTMLElement>('#btn-exile-for-ancient')!;
    expect([seen(exile), exile.title]).toEqual(['[ancient] Exile it for a new Ancient: 3 WP', price]);
    // With the last WP it says so; when the rules do not allow it now, there is no button.
    expect(words(draw(stackColumn(taken, willow, { exile: { cost: 3, all: true, price } })), '#btn-exile-for-ancient')).toEqual(['[ancient] Exile it for a new Ancient: 3 WP, all you have']);
    expect(draw(stackColumn(taken, willow, { exile: null })).querySelector('#btn-exile-for-ancient')).toBeNull();
    // A name is text.
    const theirs = draw(stackColumn(s, hostile, { exile: null }));
    expect(theirs.querySelector('img[src="x"]')).toBeNull();
    expect(theirs.querySelector('.stack-pick')!.getAttribute('aria-label')).toBe(`Cancel 3 · ${HOSTILE}'s Cancel → your Cancel (2)`);
  });

  it("Flock Control offers the other player's beings, and nothing else of theirs", () => {
    const s: GameState = { ...combat(), pendingRitualTarget: { ritualName: 'Flock Control', uid: HUMAN } };
    const withLand = withPlayer(s, WILLOW, (p) => ({ ...p, battlefield: [...p.battlefield, makeInstance('landscape', 'b2')] }));
    const aims = [{ target: 'opponent', label: 'Willow' }];
    expect(words(draw(ritualTargetPopup(withLand, willow, aims)), '.btn-target')).toEqual(['Insect (1/1), blocking']);
    const ignite: GameState = { ...s, pendingRitualTarget: { ritualName: 'Ignite Surge', uid: HUMAN, igniteBoost: 1 } };
    const page = draw(ritualTargetPopup(ignite, willow, aims));
    expect(words(page, '.btn-target')).toEqual(['[target] Willow']);
    expect(words(page, '.dialog-text')).toEqual(['The Ignite deals 3 damage and costs 1 WP. Choose its target.', "The ritual's cards are already in your yard."]);
    // Closing it takes nothing back: the cards are given up already.
    expect(words(page, '#btn-cancel-ritual-target')).toEqual(['No target: the cards stay in your yard']);
  });

  it('the phase stop, the settings and the turn: what only a local game has', () => {
    expect(words(draw(stopPopup('combat')), '.bp-phase-btn.btn-danger')).toEqual(['Combat [check] ACTIVEAttack & block']);
    expect(draw(stopPopup(null)).querySelector('#btn-bp-clear')).toBeNull();
    const fx = ['[bell] Sound: On', '[bell] Volume: 2 of 4(press for the next step)', '[bolt] Animations: On'];
    const buttons = (online: boolean, tips = true) => words(draw(settingsPopup(online, false, tips)), '.dialog-choices button');
    const tipsOn = '[ritual] Ritual tooltips: On(hover a ritual to read its rule)';
    const passOn = '[bolt] Auto-pass: On(stops where it matters)';
    expect(buttons(false)).toEqual(['[pause] Pause Game', '[home] Leave this game(it ends)', '[flag] Concede', '[bug] Report a Bug', tipsOn, passOn, ...fx]);
    // Online auto-pass has its switch in the corner of the board (ui/match/AutoPassChip.ts).
    expect(buttons(true)).toEqual(['[home] Exit to Lobby(game stays active)', '[flag] Concede', '[bug] Report a Bug', tipsOn, ...fx]);
    const passes = (on: boolean) => draw(settingsPopup(false, false, true, false, on)).querySelector('#btn-settings-autopass')!;
    expect([passes(true), passes(false)].map((b) => [seen(b), b.getAttribute('aria-pressed')]))
      .toEqual([[passOn, 'true'], ['[bolt] Auto-pass: Off(stops at every step)', 'false']]);
    expect(buttons(true, false).at(-4)).toBe('[ritual] Ritual tooltips: Off(off on this device)');
    const off = draw(settingsPopup(true, false, true, false, true, { sound: false, volume: 4, motion: false }));
    expect(words(off, '.dialog-choices button').slice(-3)).toEqual(['[bell] Sound: Off', '[bell] Volume: 4 of 4(press for the next step)', '[bolt] Animations: Off']);
    expect(off.querySelector<HTMLButtonElement>('#btn-settings-volume')!.disabled).toBe(true);
    // A placement game against Willow (N20.10): leaving it costs the placement game.
    expect(words(draw(settingsPopup(false, false, true, true)), '#btn-settings-lobby')).toEqual(["[home] Leave this game(it won't count)"]);
    expect(draw(settingsPopup(true, false, false)).querySelector('#btn-settings-ritual-tips')?.getAttribute('aria-pressed')).toBe('false');
    expect(draw(turnPopup(true, willow)).querySelector('#btn-turn-popup-yield')).not.toBeNull();
    expect(draw(turnPopup(true, hostile)).querySelector('#btn-turn-popup-yield')).toBeNull();
  });

  it('a ritual is offered when the rules allow a choice in its dialog', () => {
    const page = draw(ritualsPopup((t) => t === 'study'));
    expect([...page.querySelectorAll('.rituals-menu button:not(:disabled)')].map((b) => b.id)).toEqual(['btn-ritual-study']);
  });

  it('a placement game against Willow goes back to the lobby, where it is counted', () => {
    const over: GameState = { ...combat(), winner: HUMAN, endReason: 'life' };
    const back = (placement?: boolean) => draw(resultPopup(over, willow, placement)).querySelector('#btn-back-lobby')?.textContent;
    expect(back()).toBe('Back to the start page');
    expect(back(true)).toBe('Return to Lobby');
  });

  it('for a screen reader each is a dialog, by the name of its title', () => {
    const s = combat();
    const windows = [
      yardPopup(s, willow, 'mine'), yardPopup(s, willow, 'opp'), stackResultPopup(s, s, willow, [], []), theirAncientPopup(s, willow, WILLOW, 'misty_isle'),
      resultPopup({ ...s, winner: HUMAN, endReason: 'life' }, willow), noContestPopup('No contest'), newAncientPopup(s.p1State), damageChoicePopup(s),
      ritualTargetPopup({ ...s, pendingRitualTarget: { ritualName: 'Flock Control', uid: HUMAN } }, willow, []), finalBlowPopup(s, willow),
      theirFinalBlowPopup(s, willow), ritualsPopup(() => true), settingsPopup(false, false), autoPassPopup(), pausePopup(), stopPopup(null), stoppedPopup('combat'),
    ].map((html) => draw(html));
    for (const page of windows) {
      const box = page.querySelector('.overlay > .dialog')!;
      const name = page.querySelector(`#${box.getAttribute('aria-labelledby')}`);
      expect([box.getAttribute('role'), box.getAttribute('aria-modal'), name?.classList.contains('dialog-title')], page.querySelector('.overlay')!.id).toEqual(['dialog', 'true', true]);
      expect(name!.textContent!.trim()).not.toBe('');
    }
  });

  it("the other player's name stays text", () => {
    const over: GameState = { ...combat(), winner: WILLOW, endReason: 'life' };
    const { ancient } = getOpponentState(over, HUMAN);
    const all = draw([
      turnPopup(false, hostile), resultPopup(over, hostile), yardPopup(over, hostile, 'opp'), noContestPopup(HOSTILE),
      stackPopup({ ...over, stack: [{ id: 's1', cardDefId: 'ignite', playerId: WILLOW, target: WILLOW }] as GameState['stack'] }, hostile),
      finalBlowPopup(over, hostile), theirFinalBlowPopup(over, hostile), newAncientPopup({ ...over.p1State, ancient }),
    ].join(''));
    expect(all.querySelectorAll('img[src="x"]')).toHaveLength(0);
    expect(all.textContent).toContain(HOSTILE);
  });
});
