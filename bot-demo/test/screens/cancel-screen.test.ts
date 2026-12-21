// @vitest-environment happy-dom
// Cancel and the stack as a player meets them. One card of the other player's on the stack: a
// click on Cancel takes that one at once. Otherwise a list of the stack asks which. With nothing
// there the Cancel stays in the hand, and a note says why. The stack names what a Cancel is aimed
// at, and says what a pass does. While cards are on the stack nobody is done blocking. The second
// click of a double click reaches only the button that the first one pressed. The game itself is
// the reducer's: these are the clicks, and what the screen says.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { createInitialGameState, getPlayerState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { LocalBotController } from '../../src/match/LocalBotController';
import { GameScreen } from '../../src/screens/GameScreen';
import { drag } from '../ui/drag';
import { seen } from '../ui/seen';
import { BOT, DESKTOP, FakeOnlineController, HUMAN, PASS_BUTTON, PHONE, SEED, T, genesis, mount, windowSize, withPlayer } from '../match/local/fakes';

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
function open(state: GameState): { ctl: FakeOnlineController; el: HTMLElement; bo(action: GameAction): void } {
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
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
  seen(q(el, '.priority-banner-player') ?? q(el, '.priority-banner-bot') ?? q(el, '.center-phase-desc')).trim() || undefined;
/** The open list of targets: its title, then its buttons. */
const list = (el: HTMLElement): string[] | null => {
  const o = q(el, '#target-overlay');
  return o && [seen(o.querySelector('.dialog-title')),
    ...[...o.querySelectorAll('button')].map(b => seen(b.querySelector('.dialog-option') ?? b))];
};
/** What else a Cancel can do, over the way back. */
const EXILE = '[ancient] Exile it for a new Ancient';

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  windowSize(DESKTOP);
  localStorage.clear();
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
    const spike = entry(ctl.state, inHand(BO, 1));
    await click(el, card(inHand(ANN, 1)));
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: inHand(ANN, 1), target: spike }]);
    expect(list(el)).toBeNull();
    expect(stackLines(el)).toEqual(['2 Cancel (YOU) → Bo\'s Spike (1)', '1 Spike (Bo) → You']);
  });

  it('also when my own answer lies on top of it: theirs is the one it takes', async () => {
    const { ctl, el, bo } = open(online(BO, ['ignite', 'cancel'], ['spike']));
    bo(cast(BO, 1));
    const spike = entry(ctl.state, inHand(BO, 1));
    await click(el, card(inHand(ANN, 1)));
    await click(el, '#target-overlay .btn-target[data-target="opponent"]');
    bo(pass);
    await click(el, card(inHand(ANN, 2)));
    expect(list(el)).toBeNull();
    expect(ctl.acts.at(-1)).toEqual({ t: 'playCard', cardId: inHand(ANN, 2), target: spike });
    expect(stackLines(el)).toEqual(['3 Cancel (YOU) → Bo\'s Spike (1)', '2 Ignite (YOU) → Bo', '1 Spike (Bo) → You']);
    bo(pass);
    await click(el, PASS_BUTTON);
    expect(getPlayerState(ctl.state, ANN).willPower).toBe(25 - 1 - 3);
    expect(getPlayerState(ctl.state, BO).willPower).toBe(25 - 3 - 2);
  });

  it('two cards of theirs: a list of the stack, from the top down, and the pick is what it takes', async () => {
    const { ctl, el, bo } = open(online(BO, ['cancel'], ['spike', 'ignite']));
    bo(cast(BO, 1));
    await click(el, PASS_BUTTON);
    bo(cast(BO, 2));
    const sent = ctl.acts.length;
    await click(el, card(inHand(ANN, 1)));
    expect(list(el)).toEqual(['[cancel] Cancel which card?', '2 · Bo\'s Ignite → You', '1 · Bo\'s Spike → You', EXILE, 'Back']);
    expect(ctl.acts).toHaveLength(sent);

    // Back: nothing is cast, and the card is still there to be cast.
    await click(el, '#btn-cancel-target');
    expect(list(el)).toBeNull();
    expect(ctl.acts).toHaveLength(sent);

    await click(el, card(inHand(ANN, 1)));
    const spike = entry(ctl.state, inHand(BO, 1));
    await click(el, `#target-overlay .btn-target[data-target="${spike}"]`);
    expect(ctl.acts.slice(sent)).toEqual([{ t: 'playCard', cardId: inHand(ANN, 1), target: spike }]);
    expect(list(el)).toBeNull();
    expect(stackLines(el)[0]).toBe('3 Cancel (YOU) → Bo\'s Spike (1)');
  });

  it('only my own cards there: the list, not one of mine at once', async () => {
    const { ctl, el, bo } = open(online(ANN, ['ignite', 'cancel'], []));
    await click(el, card(inHand(ANN, 1)));
    await click(el, '#target-overlay .btn-target[data-target="c9400"]');
    bo(pass);
    const sent = ctl.acts.length;
    await click(el, card(inHand(ANN, 2)));
    expect(ctl.acts).toHaveLength(sent);
    expect(list(el)).toEqual(['[cancel] Cancel which card?', '1 · your Ignite → Bo\'s Merfolk', EXILE, 'Back']);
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
    drag(q(el, card(inHand(ANN, 1)))!, q(el, '#my-being-zone')!);
    await settle();
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: inHand(ANN, 1), target: entry(ctl.state, inHand(BO, 1)) }]);
  });

  it('a hostile name on the list and in the stack is text', async () => {
    const ctl = new FakeOnlineController(online(BO, ['cancel'], ['spike', 'ignite']), ANN);
    screen = new GameScreen(() => {}, { controller: ctl, opponentName: '<img src=x>' });
    const el = mount(screen.getElement());
    ctl.arrive(BO, cast(BO, 1));
    await click(el, PASS_BUTTON);
    ctl.arrive(BO, cast(BO, 2));
    await click(el, card(inHand(ANN, 1)));
    expect(list(el)![1]).toBe('2 · <img src=x>\'s Ignite → You');
    expect(el.querySelectorAll('img[src="x"]')).toHaveLength(0);
  });
});

describe.each([
  {
    board: 'the wide board', size: DESKTOP,
    mine: (theirs: string) => `Answer ${theirs}, or pass.`, theirs: (mine: string) => `Bo may answer ${mine}.`,
    passed: 'Bo passed. If you pass too, the stack resolves.',
  },
  {
    board: "a phone's board", size: PHONE,
    mine: () => '[bolt] Answer, or pass to Bo.', theirs: () => '[bolt] Bo has priority',
    passed: '[bolt] Bo passed. If you pass too, the stack resolves.',
  },
])('what $board says about the stack', ({ size, mine, theirs, passed }) => {
  beforeEach(() => windowSize(size));

  it('says what my pass does: it hands over, or it resolves the stack', async () => {
    const { el, bo } = open(online(BO, ['ignite'], ['spike', 'ignite']));
    bo(cast(BO, 1));
    expect(stackHint(el)).toBe(mine("Bo's Spike"));
    await click(el, card(inHand(ANN, 1)));
    await click(el, '#target-overlay .btn-target[data-target="opponent"]');
    expect(stackHint(el)).toBe(theirs('your Ignite'));
    bo(pass);
    expect(stackHint(el)).toBe(passed);
  });

  it('an answer of theirs opens a new round: their earlier pass is gone', async () => {
    const { el, bo } = open(online(ANN, ['ignite', 'ignite'], ['ignite']));
    await click(el, card(inHand(ANN, 1)));
    await click(el, '#target-overlay .btn-target[data-target="opponent"]');
    bo(pass);
    expect(stackHint(el)).toBe(passed);
    await click(el, card(inHand(ANN, 2)));
    await click(el, '#target-overlay .btn-target[data-target="opponent"]');
    bo(cast(BO, 1));
    expect(stackHint(el)).toBe(mine("Bo's Ignite"));
  });

  it('against Willow: her name, and "You" for what she aims at me', () => {
    const ctl = new LocalBotController(genesis(), HUMAN, { now: () => Date.now() });
    ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
    ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, BOT);
    const s = table(ctl.state, BOT, { [HUMAN]: [], [BOT]: ['spike'] });
    const cast1 = applyAction(s, BOT, { t: 'playCard', cardId: inHand(BOT, 1), target: 'opponent' }, { now: T, online: false });
    if (!cast1.ok) throw new Error(cast1.reason);
    screen = new GameScreen(() => {}, { controller: new LocalBotController(cast1.state, HUMAN, { now: () => Date.now() }) });
    const el = mount(screen.getElement());
    expect(stackLines(el)).toEqual(['1 Spike (Willow) → You']);
    expect(stackHint(el)).toBe(mine("Willow's Spike").replace('to Bo', 'to Willow'));
  });
});

describe('the second click of a double click', () => {
  /** Ann's main phase, her Ignite on the stack, and Bo has passed: her pass resolves it. */
  async function oneMorePass() {
    const t = open(online(ANN, ['ignite'], []));
    await click(t.el, card(inHand(ANN, 1)));
    await click(t.el, '#target-overlay .btn-target[data-target="opponent"]');
    t.bo(pass);
    return t;
  }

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
    // Nobody of Ann's can attack, and a landscape of hers is in play: Next Phase stays where it was, into her second
    // play phase and on to the end of her turn.
    const { ctl, el } = open(withPlayer(online(ANN, [], []), ANN, p => ({
      ...p, battlefield: [...cards(['landscape'], 9500), ...p.battlefield.map(c => ({ ...c, exhausted: true }))],
    })));
    await click(el, '#btn-next-phase', [900, 600]);
    await click(el, '#btn-next-phase', [900, 600], 2);
    expect(ctl.acts).toEqual([{ t: 'advancePhase' }, { t: 'advancePhase' }]);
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
  const attacking = (): GameState => ({ ...online(ANN, [], []), phase: 'combat' });

  it('Choose Attackers goes on to them in one press; the buttons in its place take a press 0.4 s later', async () => {
    const { ctl, el } = open(attacking());
    await click(el, '#btn-next-phase');
    expect(ctl.acts).toEqual([{ t: 'advancePhase' }, { t: 'advancePhase' }]);
    expect([ctl.state.phase, ctl.state.combatStep]).toEqual(['combat', 'attackers']);
    expect([...el.querySelectorAll('.foot-right > button')].map(b => `${b.id} ${b.getAttribute('aria-disabled')}`))
      .toEqual(['btn-attack-all true', 'btn-done-attackers true']);
    await click(el, '#btn-done-attackers');
    expect(ctl.acts).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(400);
    expect(q(el, '#btn-done-attackers')!.hasAttribute('aria-disabled')).toBe(false);
    await click(el, '#btn-attack-all');
    expect(ctl.acts.at(-1)).toEqual({ t: 'declareAttackers', cardIds: ['c9300'], on: true });
  });

  it('a button that stays there can be pressed at once: Done Attacking, when Attack with All goes', async () => {
    const { ctl, el } = open({ ...attacking(), combatStep: 'attackers' });
    await click(el, '#my-being-zone .card[data-id="c9300"]');
    expect(q(el, '#btn-attack-all')).toBeNull();
    await click(el, '#btn-done-attackers');
    expect(ctl.acts.map(a => a.t)).toEqual(['declareAttackers', 'advancePhase']);
  });

  it('Pass Priority that goes into combat now is another button: no press for 0.4 s after the stack has resolved', async () => {
    const t = open(online(ANN, ['ignite'], []));
    await click(t.el, card(inHand(ANN, 1)));
    await click(t.el, '#target-overlay .btn-target[data-target="opponent"]');
    t.bo(pass);
    await click(t.el, '#btn-pass-priority', [900, 600]);
    expect(t.ctl.state.stack).toEqual([]);
    expect(seen(q(t.el, '#btn-pass-priority')!)).toBe('[attack] Enter Combat');
    await click(t.el, '#btn-pass-priority', [960, 640]);
    expect(t.ctl.state.phase).toBe('play1');

    await vi.advanceTimersByTimeAsync(400);
    await click(t.el, '#btn-pass-priority', [960, 640]);
    expect(t.ctl.state.phase).toBe('combat');
  });

  it('a phone keeps them in its bar', () => {
    windowSize(PHONE);
    const { el } = open({ ...attacking(), combatStep: 'attackers' });
    expect([...el.querySelectorAll('.action-bar button')].map(b => b.id)).toEqual(['btn-attack-all', 'btn-done-attackers']);
    expect(q(el, '.foot-right')).toBeNull();
  });
});

describe('blocking with cards on the stack', () => {
  it('no Done Blocking and no pass while the other player is to answer, then Pass Priority, then Done Blocking again', async () => {
    const { ctl, el, bo } = open(blocking(['ignite'], ['ignite']));
    expect(q(el, '#btn-done-blocks')).not.toBeNull();
    await click(el, card(inHand(ANN, 1)));
    await click(el, '#target-overlay .btn-target[data-target="opponent"]');
    const sent = ctl.acts.length;
    expect(ctl.state.priorityPlayer).toBe(BO);
    expect(q(el, '.action-bar')).toBeNull();
    await space();
    expect(ctl.acts).toHaveLength(sent);
    expect(toast(el)).toBeUndefined();

    bo(cast(BO, 1));
    expect(q(el, '#btn-done-blocks')).toBeNull();
    expect(q(el, '#btn-pass-priority')).not.toBeNull();
    await space();
    expect(ctl.acts.slice(sent)).toEqual([pass]);
    bo(pass);

    // The stack has resolved: she blocks, and her Space ends the step.
    expect([ctl.state.combatStep, ctl.state.priorityPlayer, ctl.state.stack.length]).toEqual(['blocks', ANN, 0]);
    expect(q(el, '#btn-done-blocks')).not.toBeNull();
    expect(q(el, '#btn-pass-priority')).toBeNull();
    await click(el, '#my-being-zone .card[data-id="c9300"]');
    await click(el, '#opp-being-zone .card[data-id="c9400"]');
    expect(getPlayerState(ctl.state, ANN).blockers).toEqual({ c9300: 'c9400' });
    await space();
    expect(ctl.state.combatStep).toBe('pre-damage');
  });
});
