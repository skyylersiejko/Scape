// @vitest-environment happy-dom
// Cancel and the stack as a player meets them. A click on Cancel casts it at once, however many cards are on the
// stack: at the newest one of the other player's that no Cancel takes yet. Another one is chosen by letting the
// Cancel go on it, or in its box. With none of theirs to take the player chooses, their own cards too: on the wide
// board the stack's pile opens out, each card a button; on a phone a list of the stack asks which. With
// nothing there the Cancel stays in the hand, and a note says why. The stack names what a Cancel is aimed
// at, and says what a pass does. While the blockers are chosen nobody casts. The second click of a
// double click reaches only the button that the first one pressed. The game itself is the reducer's:
// these are the clicks, and what the screen says.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { createInitialGameState, getPlayerState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { LocalController } from '../../src/match/LocalController';
import { GameScreen } from '../../src/screens/GameScreen';
import { drag, mouse, moveOver, press, release } from '../ui/drag';
import { seen } from '../ui/seen';
import { WILLOW, DESKTOP, FakeOnlineController, HUMAN, PASS_BUTTON, PHONE, SEED, T, TABLET, genesis, mount, windowSize, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';

/** The id of `owner`'s n-th card in the hand, from 1. */
const inHand = (owner: Uid, n: number): string => `c${(owner === ANN || owner === HUMAN ? 9100 : 9200) + n}`;
const cards = (defs: string[], from: number): CardInstance[] =>
  defs.map((defId, i) => ({ id: `c${from + i}`, defId, exhausted: false, counters: 0 }));

/** `turn`'s first main phase with priority, an empty stack, these hands and one Merfolk each (c9300 Ann's, c9400 Bo's). */
function table(s: GameState, turn: Uid, hands: Record<Uid, string[]>): GameState {
  for (const uid of [s.player1, s.player2]) {
    const first = uid === s.player1;
    s = withPlayer(s, uid, p => ({
      ...p, hand: cards(hands[uid] ?? [], first ? 9101 : 9201), battlefield: cards(['merfolk'], first ? 9300 : 9400),
    }));
  }
  // As after a first turn of each: a landscape may be played.
  return { ...s, currentTurn: turn, priorityPlayer: turn, phase: 'play1', combatStep: 'none', stack: [], p1TurnCount: 1, p2TurnCount: 1 };
}

function online(turn: Uid, ann: string[], bo: string[]): GameState {
  let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  return table(s, turn, { [ANN]: ann, [BO]: bo });
}

/** Bo's attack with the Merfolk; Ann is to block. */
const blocking = (ann: string[], bo: string[]): GameState => {
  const s = withPlayer(online(BO, ann, bo), BO, p => ({ ...p, attackers: ['c9400'] }));
  return { ...s, phase: 'combat', combatStep: 'blocks', priorityPlayer: ANN };
};

let screen: GameScreen | null = null;

/** Ann's screen of the match against Bo. */
function open(state: GameState, opponentName = 'Bo'): { ctl: FakeOnlineController; el: HTMLElement; bo(action: GameAction): void } {
  screen?.destroy(); // a test that opens a second screen closes the first
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName });
  return {
    ctl,
    el: mount(screen.getElement()),
    bo(action) {
      const r = ctl.arrive(BO, action);
      if (!r.ok) throw new Error(`Bo's ${action.t}: ${r.reason}`);
    },
  };
}

const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);
const settle = () => vi.advanceTimersByTimeAsync(0);

/** A click as the browser reports it: where, and the how-manieth of a quick run of clicks it is. */
async function click(el: HTMLElement, sel: string, at: [x: number, y: number] = [10, 10], detail = 1): Promise<void> {
  const target = q(el, sel);
  expect(target, sel).not.toBeNull();
  target!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail, clientX: at[0], clientY: at[1] }));
  await settle();
}
const card = (id: string) => `#hand-cards .hand-card[data-id="${id}"]`;
const space = async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true }));
  await settle();
};
const escape = async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
  await settle();
};
const cast = (owner: Uid, n: number): GameAction => ({ t: 'playCard', cardId: inHand(owner, n), target: 'opponent' });
const pass: GameAction = { t: 'passPriority' };
/** The stack entry of that card. */
const entry = (s: GameState, cardId: string): string => s.stack.find(e => e.cardInstanceId === cardId)!.id;
const toast = (el: HTMLElement): string | undefined => q(el, '#notice-toast')?.textContent?.trim();

/** The stack from the top down, as it reads: the card, whose it is, and what it is aimed at. */
const stackLines = (el: HTMLElement): string[] =>
  [...el.querySelectorAll('.stack-entry-info')].map(e => (e.textContent ?? '').replace(/\s+/g, ' ').trim());
/** What the board says about it: a phone in the stack's popup, the wide board in the line between the two sides. */
const stackHint = (el: HTMLElement): string | undefined =>
  seen(q(el, '.priority-banner-player') ?? q(el, '.priority-banner-theirs') ?? q(el, '.center-phase-desc')).trim() || undefined;
/** The open list of targets: its title, then its buttons. */
const list = (el: HTMLElement): string[] | null => {
  const o = q(el, '#target-overlay');
  return o && [seen(o.querySelector('.dialog-title')),
    ...[...o.querySelectorAll('button')].map(b => seen(b.querySelector('.dialog-option') ?? b))];
};
/** What else a Cancel can do, over the way back. */
const EXILE = '[ancient] Exile it for a new Ancient';
/** The wide board's pile, opened out for a Cancel: its cards from the top down, as their buttons name them. */
const picks = (el: HTMLElement): string[] => [...el.querySelectorAll('.stack-pick')].map(b => b.getAttribute('aria-label') ?? '');
const pick = (entryId: string) => `.stack-pick[data-cancel-at="${entryId}"]`;
/** The line in the middle of the wide board while its pile is open. */
const CHOOSE = 'Click the card on the stack that your Cancel takes. Escape: not now.';

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  windowSize(DESKTOP);
  localStorage.clear();
  localStorage.setItem('scape.autopass.v1', '{"on":false,"explained":true}'); // nothing here is about auto-pass
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.useRealTimers();
});

describe('casting Cancel', () => {
  it('one card of theirs on the stack: one click takes it, with no question', async () => {
    const { ctl, el, bo } = open(online(BO, ['cancel'], ['spike']));
    bo(cast(BO, 1));
    bo(pass);
    const spike = entry(ctl.state, inHand(BO, 1));
    await click(el, card(inHand(ANN, 1)));
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: inHand(ANN, 1), target: spike }]);
    expect(list(el)).toBeNull();
    expect(stackLines(el)).toEqual(['2 Cancel (YOU) → Bo\'s Spike (1)', '1 Spike (Bo) → You']);
  });

  it('two cards there, my own answer on theirs: one click takes theirs, with no question', async () => {
    const { ctl, el, bo } = open(online(BO, ['ignite', 'cancel'], ['spike']));
    bo(cast(BO, 1));
    bo(pass);
    const spike = entry(ctl.state, inHand(BO, 1));
    await click(el, card(inHand(ANN, 1)));
    await click(el, '#target-overlay .btn-target[data-target="opponent"]');
    // Whoever has cast a card goes on: my Cancel can follow at once.
    const sent = ctl.acts.length;
    await click(el, card(inHand(ANN, 2)));
    expect(ctl.acts.slice(sent)).toEqual([{ t: 'playCard', cardId: inHand(ANN, 2), target: spike }]);
    expect([picks(el), list(el)]).toEqual([[], null]);
    expect(stackLines(el)).toEqual(['3 Cancel (YOU) → Bo\'s Spike (1)', '2 Ignite (YOU) → Bo', '1 Spike (Bo) → You']);
    // The Cancel resolves and takes the Spike; then my Ignite, which Bo passes over first in his own turn.
    await click(el, PASS_BUTTON);
    bo(pass);
    expect(stackLines(el)).toEqual(['1 Ignite (YOU) → Bo']);
    bo(pass);
    await click(el, PASS_BUTTON);
    expect(ctl.state.stack).toEqual([]);
    expect(getPlayerState(ctl.state, ANN).willPower).toBe(25 - 1 - 3);
    expect(getPlayerState(ctl.state, BO).willPower).toBe(25 - 3 - 2);
  });

  it.each([['the wide board', DESKTOP], ['the small board', TABLET], ['a phone', PHONE]])('two cards of theirs, on %s: one click takes the newest, the next Cancel the one that is left', async (_board, size) => {
    windowSize(size);
    const { ctl, el, bo } = open(online(BO, ['cancel', 'cancel'], ['spike', 'ignite']));
    for (const action of [cast(BO, 1), cast(BO, 2), pass]) bo(action);
    const [spike, ignite] = ctl.state.stack.map(({ id }) => id);
    await click(el, card(inHand(ANN, 1)));
    expect([ctl.acts, picks(el), list(el)]).toEqual([[{ t: 'playCard', cardId: inHand(ANN, 1), target: ignite }], [], null]);
    await vi.advanceTimersByTimeAsync(1_000);
    await click(el, card(inHand(ANN, 2)), [200, 10]);
    expect(ctl.acts.slice(1)).toEqual([{ t: 'playCard', cardId: inHand(ANN, 2), target: spike }]);
  });

  it('two cards of theirs: dragged, the pile opens out, and the Cancel takes the card that it is let go on', async () => {
    const { ctl, el, bo } = open(online(BO, ['cancel'], ['spike', 'ignite']));
    for (const action of [cast(BO, 1), cast(BO, 2), pass]) bo(action);
    const spike = entry(ctl.state, inHand(BO, 1));
    press(q(el, card(inHand(ANN, 1)))!);
    moveOver(q(el, '.center-phase-desc')!);
    expect(picks(el)).toEqual(['Cancel 2 · Bo\'s Ignite → You', 'Cancel 1 · Bo\'s Spike → You']);
    expect(stackHint(el)).toBe('Let your Cancel go on the card that it takes.');
    expect(q(el, '#btn-exile-for-ancient'), 'nothing to press under it').toBeNull();
    // The card itself counts, not only the part of it that a click would find.
    const under = q(el, `.stack-col .stack-entry[data-cancel-at="${spike}"] .card`)!;
    moveOver(under);
    release(under);
    await settle();
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: inHand(ANN, 1), target: spike }]);
    expect(picks(el)).toEqual([]);
    expect(stackLines(el)[0]).toBe('3 Cancel (YOU) → Bo\'s Spike (1)');
  });

  it('dragged and let go beside the pile it takes the newest; Escape, or a place that takes nothing: it is back, and the pile is closed', async () => {
    const { ctl, el, bo } = open(online(BO, ['cancel'], ['spike', 'ignite']));
    for (const action of [cast(BO, 1), cast(BO, 2), pass]) bo(action);
    const mine = () => q(el, card(inHand(ANN, 1)))!;
    // The board is drawn anew when the card comes along, so each place is looked up when the pointer is there.
    const take = async (onto: string) => {
      press(mine());
      moveOver(q(el, onto)!);
      release(q(el, onto)!);
      await settle();
    };
    const back = [[], false, LINE.theyPassed('Bo', 'Ignite'), 0];
    const now = () => [picks(el), mine().matches('.selected'), stackHint(el), ctl.acts.length];

    press(mine());
    moveOver(q(el, '.opponent-area')!);
    expect(picks(el)).toHaveLength(2);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(now()).toEqual(back);
    release(q(el, '.opponent-area')!);
    await settle();
    expect(now(), 'the release after it is none').toEqual(back);

    await take('.my-piles');
    expect(now()).toEqual(back);

    await take('.opponent-area');
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: inHand(ANN, 1), target: entry(ctl.state, inHand(BO, 2)) }]);
  });

  it('dragged, the pile stays closed for one card, for another spell, and for a Cancel that she cannot pay', async () => {
    const lifted = (state: GameState, moves: GameAction[]) => {
      const { el, bo } = open(state);
      for (const action of [...moves, pass]) bo(action);
      press(q(el, card(inHand(ANN, 1)))!);
      moveOver(q(el, '.center-phase-desc')!);
      expect(q(el, '.held-card')).not.toBeNull();
      return picks(el);
    };
    const two = [cast(BO, 1), cast(BO, 2)];
    expect(lifted(online(BO, ['cancel'], ['spike']), [cast(BO, 1)])).toEqual([]);
    expect(lifted(online(BO, ['ignite'], ['spike', 'ignite']), two)).toEqual([]);
    expect(lifted(withPlayer(online(BO, ['cancel'], ['spike', 'ignite']), ANN, p => ({ ...p, willPower: 2 })), two)).toEqual([]);
  });

  it('on the small board a mouse lets it go on a card of the list', async () => {
    windowSize(TABLET);
    const { ctl, el, bo } = open(online(BO, ['cancel'], ['spike', 'ignite']));
    for (const action of [cast(BO, 1), cast(BO, 2), pass]) bo(action);
    const spike = entry(ctl.state, inHand(BO, 1));
    drag(q(el, card(inHand(ANN, 1)))!, q(el, `.stack-list .stack-entry[data-cancel-at="${spike}"] .stack-entry-info`)!);
    await settle();
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: inHand(ANN, 1), target: spike }]);
  });

  it("its box names every card on the stack, the one that a click takes first, and casts it there; a name is text", async () => {
    const { ctl, el } = open(online(ANN, ['ignite', 'cancel'], ['spike', 'ignite']), '<img src=x>');
    const boxOf = (id: string) => {
      q(el, card(id))!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      return [...el.querySelectorAll<HTMLElement>('#card-sheet .card-sheet-item[data-item="play"]')];
    };
    await click(el, card(inHand(ANN, 1)));
    await click(el, '#target-overlay .btn-target[data-target="opponent"]');
    const mine = entry(ctl.state, inHand(ANN, 1));
    // Only her own card is there: it is named, and taken at once.
    expect(boxOf(inHand(ANN, 2)).map((b) => [seen(b).trim(), b.dataset.at])).toEqual([['[play] Cast it on your Ignite', mine]]);
    await click(el, '#btn-sheet-close');

    await click(el, PASS_BUTTON);
    for (const action of [cast(BO, 1), cast(BO, 2), pass]) expect(ctl.arrive(BO, action).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    const [, spike, ignite] = ctl.state.stack.map(({ id }) => id);
    expect(boxOf(inHand(ANN, 2)).map((b) => [seen(b).trim(), b.dataset.at])).toEqual([
      ['[play] Cast it on <img src=x>\'s Ignite (3)', ignite], ['[play] Cast it on <img src=x>\'s Spike (2)', spike], ['[play] Cast it on your Ignite (1)', mine],
    ]);
    expect(el.querySelector('img[src="x"]')).toBeNull();
    const sent = ctl.acts.length;
    await vi.advanceTimersByTimeAsync(1_000);
    await click(el, `#card-sheet .card-sheet-item[data-at="${spike}"]`);
    expect(ctl.acts.slice(sent)).toEqual([{ t: 'playCard', cardId: inHand(ANN, 2), target: spike }]);
  });

  it("the tip of the Cancel says which card a click takes, once there are two, and that it can be dragged to another", async () => {
    const { el, bo } = open(online(BO, ['cancel', 'ignite'], ['spike', 'ignite']), 'B<b>');
    const how = (n: number) => q(el, `${card(inHand(ANN, n))} .tooltip-how`)!.textContent;
    const plain = 'Click it, or drag it onto the board, to play it.';
    bo(cast(BO, 1));
    expect([how(1), how(2)]).toEqual([plain, plain]);
    bo(cast(BO, 2));
    bo(pass);
    expect([how(1), how(2)]).toEqual(["Click it: it takes B<b>'s Ignite. For another card, drag it there.", plain]);
  });

  it('only my own card there: nothing at once; the pile, where it can be chosen; Escape, or a second click on the Cancel, takes it back', async () => {
    const { ctl, el } = open(online(ANN, ['ignite', 'cancel'], []));
    await click(el, card(inHand(ANN, 1)));
    await click(el, '#target-overlay .btn-target[data-target="c9400"]');
    const sent = ctl.acts.length;
    const chosen = () => q(el, card(inHand(ANN, 2)))!.matches('.selected');
    await click(el, card(inHand(ANN, 2)));
    expect([ctl.acts.length, list(el), chosen()]).toEqual([sent, null, true]);
    expect(picks(el)).toEqual(['Cancel 1 · your Ignite → Bo\'s Merfolk']);
    expect(stackHint(el)).toBe(CHOOSE);

    await escape();
    expect([picks(el), chosen(), stackHint(el), ctl.acts.length]).toEqual([[], false, LINE.mine('Bo', 'Ignite'), sent]);
    await click(el, card(inHand(ANN, 2)));
    expect(picks(el)).toHaveLength(1);
    await click(el, card(inHand(ANN, 2)));
    expect([picks(el), chosen(), ctl.acts.length]).toEqual([[], false, sent]);

    await click(el, card(inHand(ANN, 2)));
    const ignite = entry(ctl.state, inHand(ANN, 1));
    await click(el, pick(ignite));
    expect(ctl.acts.slice(sent)).toEqual([{ t: 'playCard', cardId: inHand(ANN, 2), target: ignite }]);
  });

  it('under the pile, with no card of theirs to take, its other use: a new Ancient, at its price', async () => {
    const { ctl, el } = open(online(ANN, ['cancel', 'ignite'], []));
    await click(el, card(inHand(ANN, 2)));
    await click(el, '#target-overlay .btn-target[data-target="opponent"]');
    const sent = ctl.acts.length;
    await click(el, card(inHand(ANN, 1)));
    const exile = q(el, '.stack-col #btn-exile-for-ancient')!;
    expect([seen(exile), exile.title]).toEqual([
      '[ancient] Exile it for a new Ancient: 3 WP', 'It costs 3 WP and leaves the game. The new one takes the place of Nest of Swarm.',
    ]);
    await click(el, '#btn-exile-for-ancient');
    expect(ctl.acts.slice(sent)).toEqual([{ t: 'exileCancel', cardId: inHand(ANN, 1) }]);
    expect(picks(el)).toEqual([]);
    expect(q(el, '.btn-ancient-choice')).not.toBeNull();
  });

  it('the stack changes while I drag it there: the pile is drawn again, and it can be let go on a card of the new one', async () => {
    const { ctl, el, bo } = open(online(BO, ['ignite', 'cancel'], ['spike', 'ignite', 'ignite', 'ignite']));
    bo(cast(BO, 1));
    bo(pass);
    await click(el, card(inHand(ANN, 1)));
    await click(el, '#target-overlay .btn-target[data-target="opponent"]');
    await click(el, PASS_BUTTON);
    bo(cast(BO, 2));
    bo(pass);
    press(q(el, card(inHand(ANN, 2)))!);
    moveOver(q(el, '.center-phase-desc')!);
    expect(picks(el)).toEqual(['Cancel 3 · Bo\'s Ignite → You', 'Cancel 2 · your Ignite → Bo', 'Cancel 1 · Bo\'s Spike → You']);
    // A catch-up: my pass (the time for it ran out), with which Bo's Ignite resolved, and two more of his.
    let s = ctl.state;
    for (const [by, action] of [[ANN, pass], [BO, cast(BO, 3)], [BO, cast(BO, 4)], [BO, pass]] as const) {
      const r = applyAction(s, by, action, { now: Date.now(), online: true });
      if (!r.ok) throw new Error(r.reason);
      s = r.state;
    }
    ctl.snapshot(s);
    await settle();
    expect(picks(el)).toEqual(['Cancel 4 · Bo\'s Ignite → You', 'Cancel 3 · Bo\'s Ignite → You', 'Cancel 2 · your Ignite → Bo', 'Cancel 1 · Bo\'s Spike → You']);
    const ignite = entry(s, inHand(BO, 3));
    const at = q(el, pick(ignite))!;
    at.dispatchEvent(mouse('pointermove', 60, 60));
    release(at);
    await settle();
    expect(ctl.acts.at(-1)).toEqual({ t: 'playCard', cardId: inHand(ANN, 2), target: ignite });
  });

  it.each([['on a phone', PHONE], ['on the small board', TABLET]])('%s, with none of theirs to take: the list; Back, or the pick is what it takes', async (_board, size) => {
    windowSize(size);
    const { ctl, el } = open(online(ANN, ['ignite', 'cancel'], []));
    await click(el, card(inHand(ANN, 1)));
    await click(el, '#target-overlay .btn-target[data-target="c9400"]');
    const sent = ctl.acts.length;
    await click(el, card(inHand(ANN, 2)));
    expect(list(el)).toEqual(['[cancel] Cancel which card?', '1 · your Ignite → Bo\'s Merfolk', EXILE, 'Back']);
    expect([picks(el), ctl.acts.length]).toEqual([[], sent]);

    // Back: nothing is cast, and the card is still there to be cast.
    await click(el, '#btn-cancel-target');
    expect([list(el), ctl.acts.length]).toEqual([null, sent]);

    await click(el, card(inHand(ANN, 2)));
    const ignite = entry(ctl.state, inHand(ANN, 1));
    await click(el, `#target-overlay .btn-target[data-target="${ignite}"]`);
    expect(ctl.acts.slice(sent)).toEqual([{ t: 'playCard', cardId: inHand(ANN, 2), target: ignite }]);
    expect(list(el)).toBeNull();
  });

  it('nothing on the stack: the window says so, and what the card can do instead', async () => {
    const { ctl, el } = open(online(ANN, ['cancel'], []));
    await click(el, card(inHand(ANN, 1)));
    expect(ctl.acts).toEqual([]);
    expect(list(el)).toEqual(['[cancel] Cancel', EXILE, 'Back']);
    expect(q(el, '#target-overlay .dialog-text')!.textContent).toBe('There is no card on the stack to cancel.');
    await click(el, '#btn-cancel-target');
    expect(list(el)).toBeNull();
    expect(q(el, card(inHand(ANN, 1)))).not.toBeNull();
  });

  it('exiled for a new Ancient: it is paid for and leaves the game, and the new one is chosen', async () => {
    const { ctl, el } = open(online(ANN, ['cancel'], []));
    const before = getPlayerState(ctl.state, ANN);
    await click(el, card(inHand(ANN, 1)));
    expect(q(el, '#btn-exile-cancel .dialog-small')!.textContent).toBe('It costs 3 WP and leaves the game. The new one takes the place of Nest of Swarm.');
    await click(el, '#btn-exile-cancel');
    expect(ctl.acts).toEqual([{ t: 'exileCancel', cardId: inHand(ANN, 1) }]);
    expect(getPlayerState(ctl.state, ANN)).toMatchObject({ willPower: before.willPower - 3, hand: [], exile: [{ id: inHand(ANN, 1) }], needsNewAncient: true });
    expect(q(el, '.btn-ancient-choice')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(500); // for so long the window takes no press
    await click(el, '.btn-ancient-choice[data-defid="cavern_of_the_see"]');
    expect(getPlayerState(ctl.state, ANN).ancient!.defId).toBe('cavern_of_the_see');
  });

  it('exiled with the last WP it loses the game, and says before that it takes all there is', async () => {
    const { ctl, el } = open(withPlayer(online(ANN, ['cancel'], []), ANN, p => ({ ...p, willPower: 3 })));
    await click(el, card(inHand(ANN, 1)));
    expect(q(el, '#btn-exile-cancel .dialog-small')!.textContent).toContain('It costs 3 WP, all you have, and leaves the game.');
    await click(el, '#btn-exile-cancel');
    expect([ctl.state.winner, ctl.state.endReason]).toEqual([BO, 'life']);
  });

  it('with too few WP it stays in the hand, and a note says why', async () => {
    const { ctl, el } = open(withPlayer(online(ANN, ['cancel'], []), ANN, p => ({ ...p, willPower: 2 })));
    await click(el, card(inHand(ANN, 1)));
    expect([ctl.acts, list(el)]).toEqual([[], null]);
    expect(toast(el)).toMatch(/3 WP/);
  });

  it('dropped on the table it does the same as a click', async () => {
    const { ctl, el, bo } = open(online(BO, ['cancel'], ['spike']));
    bo(cast(BO, 1));
    bo(pass);
    drag(q(el, card(inHand(ANN, 1)))!, q(el, '#my-being-zone')!);
    await settle();
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: inHand(ANN, 1), target: entry(ctl.state, inHand(BO, 1)) }]);
  });

  it.each([
    { where: 'the pile', size: DESKTOP, both: picks, says: ['Cancel 2 · your Cancel → <img src=x>\'s Ignite (1)', 'Cancel 1 · <img src=x>\'s Ignite → You'] },
    { where: 'the list', size: PHONE, both: (el: HTMLElement) => list(el)?.slice(1, 3), says: ['2 · your Cancel → <img src=x>\'s Ignite (1)', '1 · <img src=x>\'s Ignite → You'] },
  ])('a hostile name in $where and in the stack is text: a second Cancel, when the first one takes all there is of theirs', async ({ size, both, says }) => {
    windowSize(size);
    const { ctl, el } = open(online(BO, ['cancel', 'cancel'], ['ignite']), '<img src=x>');
    for (const action of [cast(BO, 1), pass]) expect(ctl.arrive(BO, action).ok).toBe(true);
    await click(el, card(inHand(ANN, 1)));
    await vi.advanceTimersByTimeAsync(1_000);
    await click(el, card(inHand(ANN, 2)), [200, 10]);
    expect([ctl.acts.length, both(el)]).toEqual([1, says]);
    expect(el.querySelectorAll('img[src="x"]')).toHaveLength(0);
  });
});

// The wide board says it in the line between the two sides. The others say it in few words, after a bolt, in the
// stack's narrow box, where the top card and whose it is stand beside them.
const LINE = {
  theirs: (them: string, card: string) => `${them}'s ${card} is on the stack. You can answer when ${them} passes.`,
  theyPassed: (them: string, card: string) => `Answer ${them}'s ${card} with a spell, or pass too and it resolves.`,
  mine: (them: string, card: string) => `Your ${card} is on the stack. Add a card, or pass, and ${them} may answer.`,
  iPassed: (them: string) => `You passed. If ${them} passes too, the top card resolves.`,
};
const BOX: typeof LINE = {
  theirs: () => '[bolt] You can answer when they pass.',
  theyPassed: () => '[bolt] Answer with a spell, or pass too.',
  mine: () => '[bolt] Add a card, or pass.',
  iPassed: () => '[bolt] You passed. They may still answer.',
};

describe.each([
  { board: 'the wide board', size: DESKTOP, says: LINE },
  { board: 'the small board', size: TABLET, says: BOX },
  { board: "a phone's board", size: PHONE, says: BOX },
])('what $board says about the stack', ({ size, says }) => {
  beforeEach(() => windowSize(size));

  it('says what my pass does: it hands over, or it resolves the top card', async () => {
    const { ctl, el, bo } = open(online(BO, ['ignite'], ['spike']));
    bo(cast(BO, 1));
    expect(stackHint(el)).toBe(says.theirs('Bo', 'Spike'));
    bo(pass);
    expect(stackHint(el)).toBe(says.theyPassed('Bo', 'Spike'));
    await click(el, card(inHand(ANN, 1)));
    await click(el, '#target-overlay .btn-target[data-target="opponent"]');
    expect(stackHint(el)).toBe(says.mine('Bo', 'Ignite'));
    await click(el, PASS_BUTTON);
    expect(stackHint(el)).toBe(says.iPassed('Bo'));

    // My Ignite resolves. The Spike under it has its own round, in Bo's turn with him first.
    bo(pass);
    expect(stackLines(el)).toEqual(['1 Spike (Bo) → You']);
    expect(stackHint(el)).toBe(says.theirs('Bo', 'Spike'));
    bo(pass);
    expect(stackHint(el)).toBe(says.theyPassed('Bo', 'Spike'));
    await click(el, PASS_BUTTON);
    expect(ctl.state.stack).toEqual([]);
  });

  it('a card on top opens a new round: the passes from before are gone, theirs and mine', async () => {
    const { ctl, el, bo } = open(online(BO, ['ignite'], ['ignite', 'ignite']));
    bo(cast(BO, 1));
    bo(pass);
    expect(stackHint(el)).toBe(says.theyPassed('Bo', 'Ignite'));
    await click(el, card(inHand(ANN, 1)));
    await click(el, '#target-overlay .btn-target[data-target="opponent"]');
    await click(el, PASS_BUTTON);
    // Bo's pass was over his own card: with mine nothing resolves yet, and he may answer.
    expect(stackHint(el)).toBe(says.iPassed('Bo'));
    bo(cast(BO, 2));
    bo(pass);
    // And my pass was over my card: his pass now resolves nothing, and I may answer.
    expect(ctl.state.stack).toHaveLength(3);
    expect(stackHint(el)).toBe(says.theyPassed('Bo', 'Ignite'));
  });

  it('against Willow: her name, and "You" for what she aims at me', async () => {
    const ctl = new LocalController(genesis(), HUMAN, { now: () => Date.now() });
    ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
    ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, WILLOW);
    const s = table(ctl.state, WILLOW, { [HUMAN]: [], [WILLOW]: ['spike'] });
    const cast1 = applyAction(s, WILLOW, { t: 'playCard', cardId: inHand(WILLOW, 1), target: 'opponent' }, { now: T, online: false });
    if (!cast1.ok) throw new Error(cast1.reason);
    screen = new GameScreen(() => {}, { controller: new LocalController(cast1.state, HUMAN, { now: () => Date.now() }) });
    const el = mount(screen.getElement());
    expect(stackLines(el)).toEqual(['1 Spike (Willow) → You']);
    expect(stackHint(el)).toBe(says.theirs('Willow', 'Spike'));
    await vi.advanceTimersByTimeAsync(1_200); // she passes
    expect(stackHint(el)).toBe(says.theyPassed('Willow', 'Spike'));
  });
});

/** Ann's first play phase, which she wanted to end: Bo has answered with an Ignite and passed. Her pass resolves it, and the phase is hers again. */
async function oneMorePass() {
  const t = open(online(ANN, [], ['ignite']));
  await click(t.el, '#btn-next-phase');
  t.bo(cast(BO, 1));
  t.bo(pass);
  return t;
}

describe('the second click of a double click', () => {
  it('on Pass Priority it does not also press Next Phase, which has moved under the pointer', async () => {
    const { ctl, el } = await oneMorePass();
    const sent = ctl.acts.length;
    await click(el, '#btn-pass-priority', [900, 600]);
    expect(ctl.state.stack).toEqual([]);
    await click(el, '#btn-next-phase', [903, 598], 2);
    expect(ctl.acts.slice(sent)).toEqual([pass]);
    expect([ctl.state.phase, ctl.state.currentTurn]).toEqual(['play1', ANN]);

    // A click of its own there counts.
    await click(el, '#btn-next-phase', [903, 598]);
    expect(ctl.acts.at(-1)).toEqual({ t: 'advancePhase' });
  });

  it('counts on the button that was pressed first, as ever', async () => {
    // Nobody of Ann's can attack, and a landscape of hers is in play: once Bo has passed, Next Phase is where it was,
    // in her second play phase, and leads on to the end of her turn.
    const { ctl, el, bo } = open(withPlayer(online(ANN, [], []), ANN, p => ({
      ...p, battlefield: [...cards(['landscape'], 9500), ...p.battlefield.map(c => ({ ...c, exhausted: true }))],
    })));
    await click(el, '#btn-next-phase', [900, 600]);
    bo(pass); // at once: he has nothing to answer with
    expect(ctl.state.phase).toBe('play2');
    await click(el, '#btn-next-phase', [900, 600], 2);
    expect(ctl.acts).toEqual([{ t: 'advancePhase' }, { t: 'advancePhase' }]);
    bo(pass);
    expect(ctl.state.phase).toBe('end');
  });

  it('in the hand it does not play the card that moved up', async () => {
    const { ctl, el } = open(online(ANN, ['landscape', 'ignite'], []));
    await click(el, card(inHand(ANN, 1)), [400, 700]);
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: inHand(ANN, 1) }]);
    await click(el, card(inHand(ANN, 2)), [400, 700], 2);
    expect(ctl.acts).toHaveLength(1);
    expect(list(el)).toBeNull();

    await click(el, card(inHand(ANN, 2)), [400, 700]);
    expect(list(el)![0]).toBe('[bolt] Choose a Target');
  });

  it('is judged by the spot: two quick taps on two cards are two taps', async () => {
    const { ctl, el } = open(online(ANN, ['landscape', 'ignite'], []));
    await click(el, card(inHand(ANN, 1)), [400, 700]);
    await click(el, card(inHand(ANN, 2)), [460, 700], 2);
    expect(ctl.acts).toHaveLength(1);
    expect(list(el)![0]).toBe('[bolt] Choose a Target');
  });
});

describe('the place of Pass Priority through a fight', () => {
  const attacking = (): GameState => ({ ...online(ANN, [], []), phase: 'combat', combatStep: 'pre' });

  it('Choose Attackers goes on to them in one press, once the other player has passed before them; a single click on a button in its place counts at once', async () => {
    const { ctl, el, bo } = open(attacking());
    await click(el, '#btn-next-phase', [900, 600]);
    expect(ctl.acts).toEqual([{ t: 'advancePhase' }]);
    // Bo may answer before the attackers.
    expect([ctl.state.phase, ctl.state.combatStep, ctl.state.priorityPlayer]).toEqual(['combat', 'pre', BO]);
    expect(q(el, '.center-phase-desc')!.textContent).toBe('Bo may answer before your attack.');
    bo(pass);
    await settle();
    expect([ctl.state.phase, ctl.state.combatStep]).toEqual(['combat', 'attackers']);
    expect([...el.querySelectorAll('.foot-right > button')].map(b => b.id)).toEqual(['btn-attack-all', 'btn-done-attackers']);
    expect(el.querySelector('.foot-right > button[aria-disabled]')).toBeNull();
    await click(el, '#btn-attack-all', [900, 600]);
    expect(ctl.acts.at(-1)).toEqual({ t: 'declareAttackers', cardIds: ['c9300'], on: true });
  });

  it('the second click of a double click on Choose Attackers does not also press what has come under the pointer', async () => {
    const { ctl, el, bo } = open(attacking());
    await click(el, '#btn-next-phase', [900, 600]);
    bo(pass); // at once: Bo has nothing to answer with
    await settle();
    await click(el, '#btn-done-attackers', [902, 601], 2);
    expect(ctl.acts).toEqual([{ t: 'advancePhase' }]);
    expect(ctl.state.combatStep).toBe('attackers');
  });

  // A Mac set to slow counts clicks on one spot up to 1.7 s apart as one run: the browser calls the second a double click.
  it('a click of its own a moment later is no double click, whatever the browser counts: it presses what has come there', async () => {
    const { ctl, el, bo } = open(attacking());
    await click(el, '#btn-next-phase', [900, 600]);
    bo(pass);
    await vi.advanceTimersByTimeAsync(300);
    await click(el, '#btn-done-attackers', [902, 601], 2);
    expect(ctl.acts).toEqual([{ t: 'advancePhase' }, { t: 'advancePhase' }]);
    expect(ctl.state.combatStep).not.toBe('attackers');
  });

  it('a quick run of clicks is one double click to its end: each within 0.2 s of the one before', async () => {
    const { ctl, el, bo } = open(attacking());
    await click(el, '#btn-next-phase', [900, 600]);
    bo(pass);
    await settle();
    for (const detail of [2, 3]) {
      await vi.advanceTimersByTimeAsync(150);
      await click(el, '#btn-done-attackers', [902, 601], detail);
    }
    expect(ctl.acts).toEqual([{ t: 'advancePhase' }]);
    expect(ctl.state.combatStep).toBe('attackers');
  });

  it('a button that stays there can be pressed at once: Done Attacking, when Attack with All goes', async () => {
    const { ctl, el } = open({ ...attacking(), combatStep: 'attackers' });
    await click(el, '#my-being-zone .card[data-id="c9300"]');
    expect(q(el, '#btn-attack-all')).toBeNull();
    await click(el, '#btn-done-attackers');
    expect(ctl.acts.map(a => a.t)).toEqual(['declareAttackers', 'advancePhase']);
  });

  it('Pass Priority that goes into combat now is another button, by its words: the second click of a double click passes it by, a click of its own counts at once', async () => {
    const t = await oneMorePass();
    await click(t.el, '#btn-pass-priority', [900, 600]);
    expect(t.ctl.state.stack).toEqual([]);
    expect(seen(q(t.el, '#btn-pass-priority')!)).toBe('[attack] Enter Combat');
    const sent = t.ctl.acts.length;
    await click(t.el, '#btn-pass-priority', [902, 601], 2);
    expect(t.ctl.acts).toHaveLength(sent);

    await click(t.el, '#btn-pass-priority', [902, 601]);
    expect(t.ctl.acts.slice(sent)).toEqual([pass]);
    t.bo(pass);
    expect(t.ctl.state.phase).toBe('combat');
  });

  it("Enter Combat a moment after Pass Priority counts, also as the browser's second click of a run", async () => {
    const t = await oneMorePass();
    await click(t.el, '#btn-pass-priority', [900, 600]);
    await vi.advanceTimersByTimeAsync(400);
    const sent = t.ctl.acts.length;
    await click(t.el, '#btn-pass-priority', [902, 601], 2);
    expect(t.ctl.acts.slice(sent)).toEqual([pass]);
    t.bo(pass);
    expect(t.ctl.state.phase).toBe('combat');
  });

  it.each([['a phone', PHONE], ['the small board', TABLET]])('%s keeps them in its bar', (_board, size) => {
    windowSize(size);
    const { el } = open({ ...attacking(), combatStep: 'attackers' });
    expect([...el.querySelectorAll('.action-bar button')].map(b => b.id)).toEqual(['btn-attack-all', 'btn-done-attackers']);
    expect(q(el, '.foot-right')).toBeNull();
  });
});

describe('taking a block back', () => {
  const rightClick = async (el: HTMLElement, sel: string): Promise<void> => {
    const target = q(el, sel);
    expect(target, sel).not.toBeNull();
    target!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await settle();
  };
  const mine = '#my-being-zone .card[data-id="c9300"]';
  const blocker = '.card[data-id="c9300"]';

  it('a right click on the being that blocks takes its block back', async () => {
    const { ctl, el } = open(blocking([], []));
    await click(el, mine);
    await click(el, '#opp-being-zone .card[data-id="c9400"]');
    expect(getPlayerState(ctl.state, ANN).blockers).toEqual({ c9300: 'c9400' });
    await rightClick(el, blocker);
    expect(ctl.acts.at(-1)).toEqual({ t: 'withdrawBlockers', cardIds: ['c9300'] });
    expect(getPlayerState(ctl.state, ANN).blockers).toEqual({});
    expect(q(el, '#card-sheet')).toBeNull();
  });

  it('a right click, or Escape, puts down the being picked to block; a right click on another opens its box', async () => {
    const { ctl, el } = open(blocking([], []));
    const sent = ctl.acts.length;
    await click(el, mine);
    expect(q(el, `${mine}.selected`)).not.toBeNull();
    await rightClick(el, mine);
    expect(q(el, `${mine}.selected`)).toBeNull();
    expect(q(el, '#card-sheet')).toBeNull();

    await click(el, mine);
    await escape();
    expect(q(el, `${mine}.selected`)).toBeNull();
    expect(ctl.acts).toHaveLength(sent);

    await rightClick(el, mine);
    expect(q(el, '#card-sheet')).not.toBeNull();
  });
});

describe('blocking, and casting', () => {
  it('no card is cast while the blockers are chosen, and a note says when; once they are, Pass Priority is there for whoever is to answer', async () => {
    const { ctl, el, bo } = open(blocking(['ignite'], ['ignite']));
    expect(q(el, '#btn-done-blocks')).not.toBeNull();
    await click(el, card(inHand(ANN, 1)));
    expect([ctl.acts, list(el)]).toEqual([[], null]);
    expect(toast(el)).toBe('Not while the blockers are chosen: cast it once they are.');

    // She blocks, and her Space ends the step.
    await click(el, '#my-being-zone .card[data-id="c9300"]');
    await click(el, '#opp-being-zone .card[data-id="c9400"]');
    expect(getPlayerState(ctl.state, ANN).blockers).toEqual({ c9300: 'c9400' });
    expect(q(el, '#btn-pass-priority')).toBeNull();
    await space();
    expect([ctl.state.combatStep, ctl.state.priorityPlayer]).toEqual(['pre-damage', BO]);

    // Bo may answer first: she has no button, and her Space does nothing and says nothing.
    const sent = ctl.acts.length;
    expect([q(el, '#btn-done-blocks'), q(el, '#btn-pass-priority'), q(el, '.action-bar')]).toEqual([null, null, null]);
    await space();
    expect(ctl.acts).toHaveLength(sent);
    expect(toast(el)).toBeUndefined();

    bo(cast(BO, 1));
    bo(pass);
    expect(q(el, '#btn-done-blocks')).toBeNull();
    expect(q(el, '#btn-pass-priority')).not.toBeNull();
    await click(el, card(inHand(ANN, 1)));
    await click(el, '#target-overlay .btn-target[data-target="opponent"]');
    expect(ctl.state.stack.map(e => e.cardInstanceId)).toEqual([inHand(BO, 1), inHand(ANN, 1)]);
    await space();
    expect(ctl.acts.slice(sent).map(a => a.t)).toEqual(['playCard', 'passPriority']);
  });
});
