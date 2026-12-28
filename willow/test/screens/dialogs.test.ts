// @vitest-environment happy-dom
// The dialogs over the board (src/screens/board/dialogs.ts), in a game against Willow and online. The
// Cavern of the See asks before it shows the other hand, and whoever has looked has to choose. What
// the rules don't allow isn't offered: an Ancient says why, a ritual's button stays dark, a card that
// can't be part of a price can't be ticked. A form whose choice doesn't work yet says what is
// missing, and stays as it was filled in. A move that the game refuses is never silent, and one that
// loses the game for want of a landscape is asked about first.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../src/types';
import type { Uid } from '../../src/game/actions/types';
import { getPlayerState } from '../../src/game/engine';
import { LocalController } from '../../src/match/LocalController';
import { GameScreen } from '../../src/screens/GameScreen';
import { mountAutoPass } from '../../src/ui/match/AutoPassChip';
import { LATE_PRESS_MS } from '../../src/ui/match/latePresses';
import { iconOf, seen } from '../ui/seen';
import { P1, P2 } from '../reducer/fixtures';
import { idOf, position, times, type Spec } from '../legal/positions';
import { WILLOW, FakeOnlineController, HUMAN, T, mount, withPlayer } from '../match/local/fakes';
import { FakeSession } from '../match/resilience/fixtures';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';

/** The position with these two in its seats. */
const seated = (spec: Spec, me: Uid, them: Uid): GameState =>
  JSON.parse(JSON.stringify(position({ turn: 'me', ...spec }, P1)).replaceAll(`"${P1}"`, `"${me}"`).replaceAll(`"${P2}"`, `"${them}"`)) as GameState;

let screen: GameScreen | null = null;

interface Table {
  readonly el: HTMLElement;
  readonly me: Uid;
  readonly them: Uid;
  state(): GameState;
  /** The id of my card of that name ('insect#2'). */
  mine(name: string): string;
  /** The other player has priority over an empty stack, and passes it back: a phase and a turn end only with that. Willow takes a moment. */
  theyPass(): Promise<void>;
}

function againstWillow(spec: Spec, placement = false): Table {
  const ctl = new LocalController(seated(spec, HUMAN, WILLOW), HUMAN, { now: () => Date.now() });
  screen = new GameScreen(() => {}, { controller: ctl, placement });
  return {
    el: mount(screen.getElement()), me: HUMAN, them: WILLOW, state: () => ctl.state, mine: name => idOf(ctl.state, HUMAN, name),
    async theyPass() {
      expect(ctl.state.priorityPlayer).toBe(WILLOW);
      await vi.advanceTimersByTimeAsync(600);
    },
  };
}

/** A placement game against Willow (N20.10): the same game, counted back in the lobby. */
const placementGame = (spec: Spec): Table => againstWillow(spec, true);

function online(spec: Spec): Table & { ctl: FakeOnlineController } {
  const ctl = new FakeOnlineController(seated(spec, ANN, BO), ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  return {
    ctl, el: mount(screen.getElement()), me: ANN, them: BO, state: () => ctl.state, mine: name => idOf(ctl.state, ANN, name),
    async theyPass() {
      expect(ctl.arrive(BO, { t: 'passPriority' }).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

const KINDS = [['against Willow', againstWillow, 'Willow'], ['online', online, 'Bo']] as const;

const q = <E extends HTMLElement = HTMLElement>(el: HTMLElement, sel: string): E | null => el.querySelector<E>(sel);
async function click(el: HTMLElement, sel: string): Promise<void> {
  expect(q(el, sel), sel).not.toBeNull();
  q(el, sel)!.click();
  await vi.advanceTimersByTimeAsync(0);
}
/** A click opens the Ancient's box; its Use Ancient uses it. */
async function useAncient(t: Pick<Table, 'el' | 'me' | 'state'>): Promise<void> {
  await click(t.el, `.card[data-id="${getPlayerState(t.state(), t.me).ancient!.id}"]`);
  await click(t.el, '#card-sheet .card-sheet-item[data-item="use-ancient"]');
}
const press = (on: HTMLElement, key: string): boolean => on.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
/** Draws the board again, as anything that changes it does. */
async function redraw(): Promise<void> {
  (screen as unknown as { render(): void }).render();
  await vi.advanceTimersByTimeAsync(0);
}
const note = (el: HTMLElement): string | undefined => q(el, '#notice-toast .ritual-toast-msg')?.textContent ?? undefined;
const buttons = (el: HTMLElement, dialog: string): string[] => [...el.querySelectorAll(`${dialog} button`)].map(b => seen(b));
const overlays = (el: HTMLElement): string[] => [...el.querySelectorAll('.overlay')].map(o => o.id);
const options = (el: HTMLElement, list: string): string[] => [...q<HTMLSelectElement>(el, list)!.options].map(o => o.textContent!);
const ticked = (el: HTMLElement): string[] => [...el.querySelectorAll<HTMLInputElement>('input:checked')].map(b => b.value);

/** Chooses from a list, as the browser does. */
async function choose(el: HTMLElement, list: string, value: string): Promise<void> {
  const select = q<HTMLSelectElement>(el, list)!;
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await vi.advanceTimersByTimeAsync(0);
}
/** The form's line under its fields. */
const line = (el: HTMLElement): { text: string | null; alert: boolean } => {
  const hint = q(el, '.dialog-hint')!;
  return { text: hint.textContent, alert: hint.getAttribute('role') === 'alert' };
};
async function ritual(t: Table, id: string): Promise<void> {
  await click(t.el, '#btn-rituals');
  await click(t.el, `#${id}`);
}

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  localStorage.clear();
  localStorage.setItem('scape.autopass.v1', '{"on":false,"explained":true}'); // the game waits for the player everywhere
});
afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.useRealTimers();
});

describe.each(KINDS)('the Cavern of the See %s', (_, open, them) => {
  const CAVERN: Spec = { me: { ancient: 'cavern_of_the_see' }, opp: { hand: ['pondus', 'spike'], deck: ['insect'] } };

  it('asks first, and shows nothing of the hand until the answer is yes', async () => {
    const t = open(CAVERN);
    const before = t.state();
    await useAncient(t);
    expect(overlays(t.el)).toEqual(['game-question']);
    expect(q(t.el, '#game-question')!.textContent).toContain(`You see ${them}'s hand`);
    expect(t.el.innerHTML).not.toMatch(/Pondus|Spike/);

    await click(t.el, '#btn-question-cancel');
    expect(overlays(t.el)).toEqual([]);
    expect(t.state()).toBe(before);
  });

  it('whoever has looked has to choose: nothing else closes it, and it is there again when the board is drawn', async () => {
    const t = open(CAVERN);
    await useAncient(t);
    await click(t.el, '#btn-question-confirm');
    // The look is a move of its own, and the Ancient pays for it.
    expect(getPlayerState(t.state(), t.me).ancient).toBeNull();
    const hand = () => [...t.el.querySelectorAll('#cavern-overlay .cavern-card-btn span:nth-child(2)')].map(s => s.textContent);
    expect(hand()).toEqual(['Pondus (3/3)', 'Spike (3WP)']);
    expect(buttons(t.el, '#cavern-overlay')).toHaveLength(2);

    press(q(t.el, '#cavern-overlay .dialog')!, 'Escape');
    await click(t.el, '#cavern-overlay');
    expect(hand()).toHaveLength(2);
    await redraw();
    expect(hand()).toHaveLength(2);
    expect(t.el.querySelectorAll('#cavern-overlay')).toHaveLength(1);

    // The card goes into their deck, and they draw one for it.
    await click(t.el, '#cavern-overlay .cavern-card-btn');
    const theirs = getPlayerState(t.state(), t.them);
    expect([theirs.hand.map(c => c.defId), theirs.deck.map(c => c.defId)]).toEqual([['spike', 'insect'], ['pondus']]);
    expect(q(t.el, '#cavern-overlay')).toBeNull();
    await redraw();
    expect(q(t.el, '#cavern-overlay')).toBeNull();
  });

  it('with no card to see it says that it would do nothing', async () => {
    const t = open({ ...CAVERN, opp: {} });
    await useAncient(t);
    expect(q(t.el, '#game-question-body')!.textContent).toBe(`${them} has no cards in hand, so it would do nothing.`);
    await click(t.el, '#btn-question-confirm');
    expect(overlays(t.el)).toEqual([]);
    expect(getPlayerState(t.state(), t.me).ancient).toBeNull();
  });

  it('without priority it says why not, and shows nothing', async () => {
    const t = open({ ...CAVERN, holder: 'opp' });
    await useAncient(t);
    expect(overlays(t.el)).toEqual([]);
    expect(note(t.el)).toBe(`Not yet: ${them} has priority.`);
  });
});

it('the Cavern of the See: when the clock has chosen, the hand is closed', async () => {
  const t = online({ me: { ancient: 'cavern_of_the_see' }, opp: { hand: ['pondus'], deck: ['insect'] } });
  await useAncient(t);
  await click(t.el, '#btn-question-confirm');
  expect(overlays(t.el)).toEqual(['cavern-overlay']);
  vi.setSystemTime(t.state().deadline!.at);
  expect(t.ctl.arrive(BO, { t: 'claimTimeout' }).ok).toBe(true);
  expect(overlays(t.el)).toEqual([]);
  expect(getPlayerState(t.state(), BO).hand).toHaveLength(1);
});

it('while the other player chooses a card of the hand, the board says so and nothing is offered', () => {
  const t = online({ turn: 'opp', holder: 'opp', recycle: 'opp', me: { hand: ['pondus', 'spike', 'ignite'], ancient: 'misty_isle' } });
  expect(q(t.el, '.center-phase-desc')!.textContent).toBe('Bo looks at your hand and chooses a card of it.');
  expect(q<HTMLButtonElement>(t.el, '#btn-discard-three')!.disabled).toBe(true);
  expect(q(t.el, '#btn-pass-priority')).toBeNull();
});

describe.each(KINDS)('Smoldering Volcano %s', (_, open, them) => {
  const VOLCANO: Spec = { me: { ancient: 'smoldering_volcano', field: ['landscape', 'wasp'] }, opp: { field: ['landscape', 'pondus', 'insect'] } };

  it('offers the other player, their beings and then one\'s own', async () => {
    const t = open(VOLCANO);
    await useAncient(t);
    expect(buttons(t.el, '#volcano-overlay')).toEqual([`[target] ${them}`, 'Pondus (3/3)', 'Insect (1/1)', 'Your Wasp (2/3)', 'Cancel']);
    await click(t.el, '#volcano-overlay [data-target="opponent"]');
    expect(getPlayerState(t.state(), t.them).willPower).toBe(10 - 3);
    expect(overlays(t.el)).toEqual([]);
  });

  it('deals its damage to a being of one\'s own too', async () => {
    const t = open(VOLCANO);
    await useAncient(t);
    await click(t.el, `#volcano-overlay [data-target="${t.mine('wasp')}"]`);
    expect(getPlayerState(t.state(), t.me).yard.map(c => c.defId)).toEqual(['wasp']);
  });

  it.each<[string, Spec]>([
    ['before the attackers are chosen', { at: 'pre' }],
    ['once they are', { at: 'attacked', attackers: ['wasp'] }],
    ['before the damage', { at: 'pre-damage', attackers: ['wasp'] }],
    ['over a card on the stack', { stack: [['opp', 'spike']] }],
    ['on the other player\'s turn', { turn: 'opp' }],
  ])('%s as well, and then it is gone', async (_when, spec) => {
    const t = open({ ...VOLCANO, ...spec });
    const volcano = t.mine('smoldering_volcano');
    await useAncient(t);
    await click(t.el, `#volcano-overlay [data-target="${idOf(t.state(), t.them, 'pondus')}"]`);
    expect(getPlayerState(t.state(), t.them).yard.map(c => c.defId)).toEqual(['pondus']);
    expect(getPlayerState(t.state(), t.me).ancient).toBeNull();
    expect(q(t.el, `.card[data-id="${volcano}"]`)).toBeNull();
  });

  it('without priority it says why not, instead of a list whose choice does nothing', async () => {
    const t = open({ ...VOLCANO, holder: 'opp' });
    await useAncient(t);
    expect(overlays(t.el)).toEqual([]);
    expect(note(t.el)).toBe(`Not yet: ${them} has priority.`);
  });

  it.each<[string, Spec, string]>([
    ['the attackers', { at: 'attackers' }, 'Not while the attackers are chosen: cast it before or after that.'],
    ['the blockers', { turn: 'opp', at: 'blocks', attackers: ['pondus'] }, 'Not while the blockers are chosen: cast it once they are.'],
  ])('nor while %s are chosen, and it says when', async (_what, spec, says) => {
    const t = open({ ...VOLCANO, ...spec });
    const before = t.state();
    await useAncient(t);
    expect(overlays(t.el)).toEqual([]);
    expect(note(t.el)).toBe(says);
    expect(t.state()).toBe(before);
  });
});

describe.each(KINDS)('"Discard 3, draw 1" %s', (_, open) => {
  const FIVE: Spec = { me: { hand: ['ignite', 'pondus', 'landscape', 'grow', 'spike'], deck: ['insect'] } };
  const form = (el: HTMLElement) => q(el, '#discard-three-overlay');
  const tick = async (t: Table, ...names: string[]): Promise<void> => {
    for (const name of names) await click(t.el, `.discard-cb[value="${t.mine(name)}"]`);
  };

  it.each<[string, boolean, Spec]>([
    ['three cards', true, { me: { hand: ['ignite', 'pondus', 'landscape'] } }],
    ['two cards', false, { me: { hand: ['ignite', 'pondus'] } }],
    ['three cards, and no card left to draw', true, { me: { hand: ['ignite', 'pondus', 'landscape'], deck: [] } }],
  ])('with %s in the hand it is offered: %s', (_hand, offered, spec) => {
    expect(q<HTMLButtonElement>(open(spec).el, '#btn-discard-three')!.disabled).toBe(!offered);
  });

  it('asks for three cards, no fewer, and the new one is there', async () => {
    const t = open(FIVE);
    const before = t.state();
    await click(t.el, '#btn-discard-three');
    expect([...t.el.querySelectorAll('.dialog-box')].map(b => b.textContent)).toEqual(['Ignite (1WP)', 'Pondus (3/3)', 'Landscape', 'Grow (3WP)', 'Spike (3WP)']);
    await tick(t, 'ignite', 'grow');
    await click(t.el, '#btn-discard-three-confirm');
    expect(line(t.el)).toEqual({ text: 'It costs 3 cards, and you have ticked 2.', alert: true });
    expect(t.state()).toBe(before);

    await tick(t, 'spike');
    expect(line(t.el)).toEqual({ text: 'Ticked: 3 of 3 cards.', alert: false });
    await click(t.el, '#btn-discard-three-confirm');
    expect(overlays(t.el)).toEqual([]);
    const me = getPlayerState(t.state(), t.me);
    expect([me.hand.map(c => c.defId), me.yard.map(c => c.defId)]).toEqual([['pondus', 'landscape', 'insect'], ['ignite', 'grow', 'spike']]);
  });

  it('stays open with its ticks when the board is drawn again, and once it is closed it stays closed', async () => {
    const t = open(FIVE);
    for (const close of [() => click(t.el, '#btn-discard-three-cancel'), async () => press(q(form(t.el)!, '.dialog')!, 'Escape')]) {
      await click(t.el, '#btn-discard-three');
      expect(ticked(t.el)).toEqual([]);
      await tick(t, 'pondus', 'landscape');
      await redraw();
      expect(t.el.querySelectorAll('#discard-three-overlay')).toHaveLength(1);
      expect(ticked(t.el)).toEqual([t.mine('pondus'), t.mine('landscape')]);
      expect(line(t.el).text).toBe('Ticked: 2 of 3 cards.');
      await close();
      expect(form(t.el)).toBeNull();
    }
  });
});

it('"Discard 3, draw 1" online: it closes when the game waits for the other player, and doesn\'t come back by itself', async () => {
  const t = online({ me: { hand: ['ignite', 'pondus', 'landscape', 'grow'] } });
  await click(t.el, '#btn-discard-three');
  const mine = t.state();
  t.ctl.snapshot({ ...mine, priorityPlayer: BO });
  expect(overlays(t.el)).toEqual([]);
  expect(q<HTMLButtonElement>(t.el, '#btn-discard-three')!.disabled).toBe(true);
  t.ctl.snapshot(mine);
  expect(overlays(t.el)).toEqual([]);
  expect(q<HTMLButtonElement>(t.el, '#btn-discard-three')!.disabled).toBe(false);
});

describe.each(KINDS)('an Ignite from the hand %s', (_, open, them) => {
  it('can be aimed at one\'s own being as well', async () => {
    const t = open({ me: { hand: ['ignite'], field: ['merfolk', 'landscape'] }, opp: { field: ['insect'] } });
    await click(t.el, `#hand-cards [data-id="${t.mine('ignite')}"]`);
    expect(buttons(t.el, '#target-overlay')).toEqual([`[target] ${them}`, 'Insect (1/1)', 'Your Merfolk (2/2)', 'Cancel']);
    await click(t.el, `#target-overlay [data-target="${t.mine('merfolk')}"]`);
    expect(t.state().stack).toMatchObject([{ cardDefId: 'ignite', target: t.mine('merfolk') }]);
  });
});

describe.each(KINDS)('the Rituals window %s', (_, open) => {
  it.each<[ritual: string, offered: boolean, when: string, Spec]>([
    ['cultivate', false, 'one Insect can\'t pay for a Merfolk', { me: { yard: ['merfolk'], field: ['insect'] } }],
    ['cultivate', false, 'a Merfolk is too much for an Insect', { me: { yard: ['insect'], field: ['merfolk'] } }],
    ['cultivate', true, 'two Insects pay for a Merfolk', { me: { yard: ['merfolk'], field: ['insect', 'insect'] } }],
    ['study', false, 'a landscape and an Insect can\'t pay for a Spike', { me: { yard: ['spike'], field: ['landscape', 'insect'] } }],
    ['study', true, 'a landscape and a Merfolk pay for a Spike', { me: { yard: ['spike'], field: ['landscape', 'merfolk'] } }],
    ['study', false, 'a Shroon is too much for a Spike', { me: { yard: ['spike'], field: ['shroon'] } }],
    ['study', false, 'there is nothing that a Cancel could take back', { me: { yard: ['cancel'], field: ['pondus'] } }],
    ['evolve', false, 'there is no landscape', { me: { field: ['insect'] } }],
    ['evolve', true, 'there is a landscape', { me: { field: ['landscape'] } }],
    ['nourish', false, 'no landscape lies in the yard', { me: { yard: ['spike'], field: ['insect'] } }],
    ['nourish', true, 'a landscape lies in the yard', { me: { yard: ['landscape'], field: ['insect'] } }],
    ['sac-ancient', false, 'there is one landscape', { me: { ancient: 'misty_isle', field: ['landscape'] } }],
    ['sac-ancient', true, 'there are an Ancient and two landscapes', { me: { ancient: 'misty_isle', field: ['landscape', 'landscape'] } }],
  ])('%s is offered: %s, when %s', async (name, offered, _when, spec) => {
    const t = open(spec);
    await click(t.el, '#btn-rituals');
    expect(q<HTMLButtonElement>(t.el, `#btn-ritual-${name}`)!.disabled).toBe(!offered);
  });
});

describe.each(KINDS)('the forms of the rituals %s', (_, open) => {
  const YARD: Spec = { me: { yard: ['merfolk', 'spike', 'insect', 'merfolk'], field: ['insect', 'landscape', 'merfolk', 'pondus'] } };

  it('Cultivate: each kind of being once, and only the cards that can pay for it can be ticked', async () => {
    const t = open(YARD);
    await ritual(t, 'btn-ritual-cultivate');
    expect(options(t.el, '#cultivate-yard-select')).toEqual(['Merfolk (2/2): 2 power', 'Insect (1/1): 1 power']);
    const fits = () => [...t.el.querySelectorAll<HTMLInputElement>('.sac-being-cb')].filter(b => !b.disabled).map(b => b.value);
    expect(t.el.querySelectorAll('.sac-being-cb')).toHaveLength(3);
    expect(fits()).toEqual([t.mine('merfolk')]);
    await click(t.el, `.sac-being-cb[value="${t.mine('merfolk')}"]`);
    expect(line(t.el)).toEqual({ text: 'Ticked: 2 of 2 power.', alert: false });

    // Another being to bring back: the tick that can't pay for it is gone.
    await choose(t.el, '#cultivate-yard-select', getPlayerState(t.state(), t.me).yard[2].id);
    expect(fits()).toEqual([t.mine('insect')]);
    expect(ticked(t.el)).toEqual([]);
    expect(line(t.el)).toEqual({ text: 'Ticked: 0 of 1 power.', alert: false });
  });

  it('Cultivate: a price that isn\'t met is said in the form, which stays; then the being comes back', async () => {
    const t = open(YARD);
    const before = t.state();
    const back = before.p1State.yard[0].id;
    const paid = t.mine('merfolk');
    await ritual(t, 'btn-ritual-cultivate');
    await click(t.el, '#btn-cultivate-confirm');
    expect(line(t.el)).toEqual({ text: 'It costs 2 power, and you have ticked 0.', alert: true });
    expect(t.state()).toBe(before);

    await click(t.el, `.sac-being-cb[value="${paid}"]`);
    expect(line(t.el).alert).toBe(false);
    await click(t.el, '#btn-cultivate-confirm');
    expect(overlays(t.el)).toEqual([]);
    const me = getPlayerState(t.state(), t.me);
    expect(me.battlefield.some(c => c.id === back)).toBe(true);
    expect(me.yard.some(c => c.id === paid)).toBe(true);
  });

  it('Study: cards worth what the spell costs, not less and not more, and it goes onto the stack', async () => {
    const t = open({ me: { yard: ['spike', 'ignite'], field: ['landscape*', 'merfolk', 'landscape', 'insect'], wp: 10 }, opp: { field: ['pondus'] } });
    const before = t.state();
    await ritual(t, 'btn-ritual-study');
    expect(options(t.el, '#study-spell-select')).toEqual(['Spike: costs 3', 'Ignite: costs 1']);
    expect([...t.el.querySelectorAll('.dialog-box')].map(b => b.textContent)).toEqual(
      ['Landscape, exhausted', 'Merfolk (2/2)', 'Landscape', 'Insect (1/1)']);
    expect(line(t.el)).toEqual({ text: 'Ticked: 0 of 3. You take 6 damage.', alert: false });
    const [tapped, merfolk, , insect] = t.el.querySelectorAll<HTMLInputElement>('.sac-card-cb');
    merfolk.click();
    await click(t.el, '#btn-study-confirm');
    expect(line(t.el)).toEqual({ text: 'It costs 3, and you have ticked 2.', alert: true });
    tapped.click();
    insect.click();
    await click(t.el, '#btn-study-confirm');
    expect(line(t.el)).toEqual({ text: 'It costs 3, and you have ticked 4.', alert: true });

    // Another spell: what is worth too much for it can't be ticked, and is no longer.
    await choose(t.el, '#study-spell-select', before.p1State.yard[1].id);
    expect([merfolk.disabled, ticked(t.el)]).toEqual([true, [t.mine('landscape'), t.mine('insect')]]);
    expect(line(t.el)).toEqual({ text: 'Ticked: 2 of 1. You take 2 damage.', alert: false });
    expect(t.state()).toBe(before);

    tapped.click();
    await choose(t.el, '#study-target-select', idOf(before, t.them, 'pondus'));
    await click(t.el, '#btn-study-confirm');
    expect(overlays(t.el)).toEqual([]);
    expect(t.state().stack).toMatchObject([{ cardDefId: 'ignite', playerId: t.me, target: idOf(before, t.them, 'pondus'), studied: true }]);
    expect(getPlayerState(t.state(), t.me)).toMatchObject({ willPower: 10 - 2, yard: [{ defId: 'spike' }, { defId: 'insect' }] });
  });

  it.each<[string, string, Spec]>([
    ['with more WP than that', 'You take 6 damage.', { me: { wp: 7 } }],
    ['with just as many WP', 'You take 6 damage, all the WP you have.', { me: { wp: 6 } }],
    ['while Misty Isle prevents all damage', 'You take no damage this turn.', { me: { wp: 6 }, over: { turnNumber: 5, mistTurn: 5 } }],
  ])('Study says what it does to the caster, %s', async (_when, says, spec) => {
    const t = open({ ...spec, me: { ...spec.me, yard: ['spike'], field: ['pondus'] } });
    await ritual(t, 'btn-ritual-study');
    expect(line(t.el).text).toBe(`Ticked: 0 of 3. ${says}`);
  });

  it('Evolve: only what can be paid, and an exhausted landscape can be told from the other', async () => {
    const t = open({ me: { field: ['landscape', 'landscape*', 'landscape', 'landscape*'], wp: 3 } });
    await ritual(t, 'btn-ritual-evolve');
    expect(options(t.el, '#evolve-wp-input')).toEqual(['1 WP: a 1/1 being', '2 WP: a 2/1 being', '3 WP: a 3/1 being']);
    expect(options(t.el, '#evolve-land-select')).toEqual(['Landscape', 'Landscape, exhausted']);
    await choose(t.el, '#evolve-wp-input', '2');
    await choose(t.el, '#evolve-land-select', t.mine('landscape#2'));
    await click(t.el, '#btn-evolve-confirm');
    const me = getPlayerState(t.state(), t.me);
    expect([me.willPower, me.battlefield.map(c => c.defId)]).toEqual([1, ['landscape', 'evolved_2', 'landscape', 'landscape']]);
  });

  it('Nourish: which being, and the landscape comes back into the hand', async () => {
    const t = open({ me: { yard: ['landscape', 'landscape'], field: ['insect', 'merfolk*', 'insect'] } });
    await ritual(t, 'btn-ritual-nourish');
    expect(options(t.el, '#nourish-being-select')).toEqual(['Insect (1/1)', 'Merfolk (2/2), exhausted']);
    expect(options(t.el, '#nourish-land-select')).toEqual(['Landscape']);
    await choose(t.el, '#nourish-being-select', t.mine('merfolk'));
    await click(t.el, '#btn-nourish-confirm');
    const me = getPlayerState(t.state(), t.me);
    expect([me.hand.map(c => c.defId), me.battlefield.map(c => c.defId)]).toEqual([['landscape'], ['insect', 'insect']]);
  });

  it('Cancel and Escape leave a form: the Rituals window is there again, and nothing has changed', async () => {
    const t = open(YARD);
    const before = t.state();
    for (const leave of [() => click(t.el, '#btn-study-cancel'), async () => press(q(t.el, '#study-overlay select')!, 'Escape')]) {
      await ritual(t, 'btn-ritual-study');
      expect(overlays(t.el)).toEqual(['ritual-modal-overlay', 'study-overlay']);
      expect(document.activeElement).toBe(q(t.el, '#study-overlay .dialog'));
      await leave();
      expect(overlays(t.el)).toEqual(['ritual-modal-overlay']);
      await redraw();
      expect(overlays(t.el)).toEqual(['ritual-modal-overlay']);
      await click(t.el, '#btn-close-ritual-modal');
    }
    expect(t.state()).toBe(before);
  });
});

it('two beings of one name are told apart: by the damage they have, and by what they do in the fight', async () => {
  const t = online({
    turn: 'opp', at: 'pre-damage', attackers: ['merfolk'], blocks: [['wasp#2', 'merfolk']],
    me: { hand: ['ignite'], field: ['landscape', 'wasp', 'wasp', 'insect*'] }, opp: { field: ['landscape', 'merfolk', 'merfolk', 'pondus', 'pondus'] },
  });
  const hurt = idOf(t.state(), t.them, 'pondus#2');
  t.ctl.snapshot(withPlayer(t.state(), t.them, p => ({ ...p, battlefield: p.battlefield.map(c => (c.id === hurt ? { ...c, counters: 2 } : c)) })));
  await click(t.el, '#hand-cards .card');
  expect(q(t.el, '#target-overlay .dialog-text')!.textContent).toBe('Choose one of 8 targets, or cancel.');
  expect(buttons(t.el, '#target-overlay')).toEqual([
    '[target] Bo', 'Merfolk (2/2), attacking', 'Merfolk (2/2)', 'Pondus (3/3)', 'Pondus (3/3), 2 damage',
    'Your Wasp (2/3)', 'Your Wasp (2/3), blocking', 'Your Insect (1/1), exhausted', 'Cancel',
  ]);
});

it('Study in an answer: each spell has the targets that it has from the hand, and a Grow none', async () => {
  const t = online({
    turn: 'opp', stack: [['opp', 'ignite', 'wasp']],
    me: { yard: ['cancel', 'spike', 'grow'], field: ['wasp', 'landscape', 'landscape', 'landscape'] }, opp: { field: ['pondus'] },
  });
  const [cancel, spike, grow] = getPlayerState(t.state(), t.me).yard;
  const aims = () => {
    const list = q<HTMLSelectElement>(t.el, '#study-target-select')!;
    return list.closest<HTMLElement>('.dialog-field')!.hidden ? null : options(t.el, '#study-target-select');
  };
  await ritual(t, 'btn-ritual-study');
  expect(aims()).toEqual(['1 · Bo\'s Ignite → your Wasp']);
  await choose(t.el, '#study-spell-select', spike.id);
  // A list's line holds no picture: the other player is there by name.
  expect(aims()).toEqual(['Bo', 'Pondus (3/3)', 'Your Wasp (2/3)']);
  await choose(t.el, '#study-spell-select', grow.id);
  expect(aims()).toBeNull();

  await choose(t.el, '#study-spell-select', cancel.id);
  for (const box of [...t.el.querySelectorAll<HTMLInputElement>('.sac-card-cb')].slice(1)) box.click();
  await click(t.el, '#btn-study-confirm');
  const [theirs, mine] = t.state().stack;
  expect(mine).toMatchObject({ cardDefId: 'cancel', playerId: t.me, target: theirs.id, studied: true });
});

describe('a Wasp', () => {
  it.each<[string, [boolean, boolean], Spec]>([
    ['two landscapes and another card', [true, false], { me: { hand: ['wasp', 'spike'], field: times(2, 'landscape') } }],
    ['two landscapes and no other card', [false, false], { me: { hand: ['wasp'], field: times(2, 'landscape') } }],
    ['three landscapes and no other card', [false, true], { me: { hand: ['wasp'], field: times(3, 'landscape') } }],
    ['three landscapes and another card', [true, true], { me: { hand: ['wasp', 'spike'], field: times(3, 'landscape') } }],
    ['two landscapes that can still be used, a third that can\'t', [true, false], { me: { hand: ['wasp', 'spike'], field: ['landscape', 'landscape', 'landscape*'] } }],
  ])('with %s: what can be paid', async (_, [discard, extra], spec) => {
    const t = againstWillow(spec);
    await click(t.el, `#hand-cards [data-id="${t.mine('wasp')}"]`);
    expect(q<HTMLButtonElement>(t.el, '#btn-wasp-discard')!.disabled).toBe(!discard);
    expect(q<HTMLButtonElement>(t.el, '#btn-wasp-extra')!.disabled).toBe(!extra);
    expect(q<HTMLButtonElement>(t.el, '#btn-wasp-sacrifice')!.disabled).toBe(false);
  });

  it('paid with a landscape given up: one of the two exhausted ones goes, and it brings no WP', async () => {
    const t = online({ me: { hand: ['wasp'], field: times(2, 'landscape') } });
    const wasp = t.mine('wasp');
    await click(t.el, `#hand-cards [data-id="${wasp}"]`);
    await click(t.el, '#btn-wasp-sacrifice');
    expect(t.ctl.acts).toEqual([{ t: 'playCard', cardId: wasp, pay: { k: 'sacrificeLandscape' } }]);
    expect(getPlayerState(t.state(), ANN)).toMatchObject({ willPower: 10, hand: [], battlefield: [{ defId: 'landscape', exhausted: true }], yard: [{ defId: 'landscape' }] });
  });

  it('paid with a card from the hand: which one is asked, the Wasp itself is not among them', async () => {
    const t = online({ me: { hand: ['wasp', 'spike', 'insect'], field: times(2, 'landscape') } });
    const wasp = t.mine('wasp');
    await click(t.el, `#hand-cards [data-id="${wasp}"]`);
    await click(t.el, '#btn-wasp-discard');
    expect([...t.el.querySelectorAll('.wasp-discard-btn span:nth-child(2)')].map(s => s.textContent)).toEqual(['Spike (3WP)', 'Insect (1/1)']);
    await click(t.el, `.wasp-discard-btn[data-id="${t.mine('insect')}"]`);
    expect(t.ctl.acts).toEqual([{ t: 'playCard', cardId: wasp, pay: { k: 'discard', cardId: expect.any(String) as string } }]);
    expect(getPlayerState(t.state(), ANN).hand.map(c => c.defId)).toEqual(['spike']);
  });
});

describe.each(KINDS)('a turn that would end without a landscape in play %s', (_, open) => {
  const NONE: Spec = { me: { had: true, field: ['insect'], hand: ['landscape'] }, opp: { field: ['landscape'] } };

  it.each<[button: string, at: 'play1' | 'play2' | 'end']>([
    ['#btn-end-turn', 'play1'],
    ['#btn-end-turn', 'play2'],
    ['#btn-next-phase', 'play2'],
    ['#btn-pass-priority', 'play2'],
    ['#btn-pass-priority', 'end'],
  ])('%s in %s asks first; no leaves the turn as it is, yes loses the game', async (end, at) => {
    const t = open({ ...NONE, at });
    const before = t.state();
    expect(q(t.el, '.center-phase-desc')!.textContent).toBe('You have no landscape in play: you lose the game when your turn ends.');
    await click(t.el, end);
    expect(overlays(t.el)).toEqual(['game-question']);
    expect(q(t.el, '#game-question')!.textContent).toContain('End your turn without a landscape?');
    await click(t.el, '#btn-question-cancel');
    expect([t.state(), overlays(t.el)]).toEqual([before, []]);

    await click(t.el, end);
    await click(t.el, '#btn-question-confirm');
    await t.theyPass();
    expect([t.state().winner, t.state().endReason]).toEqual([t.them, 'noLandscapes']);
  });

  it.each<[string, Spec]>([
    ['with a landscape in play', { me: { field: ['landscape'] } }],
    ['with one waiting in the ritual zone, which is in play as well', { me: { zone: ['landscape'] } }],
    ['before the first landscape of the game', { me: {}, over: {} }],
  ])('%s it just ends', async (_when, spec) => {
    const t = open({ ...spec, opp: { field: ['landscape'] } });
    if (!spec.me!.field && !spec.me!.zone) getPlayerState(t.state(), t.me).hadLandscape = false;
    await click(t.el, '#btn-end-turn');
    expect(overlays(t.el)).toEqual([]);
    // The other player may still answer in the end phase.
    expect([t.state().phase, t.state().currentTurn]).toEqual(['end', t.me]);
    await t.theyPass();
    expect(t.state().currentTurn).toBe(t.them);
  });

  it('nor is anything asked when the other player has none: the turn\'s end wins, with none of one\'s own too', async () => {
    for (const me of [{ field: ['landscape'] }, { had: true }]) {
      const t = open({ at: 'play2', me, opp: { had: true } });
      expect(q(t.el, '.center-phase-desc')!.textContent).not.toContain('you lose');
      await click(t.el, '#btn-end-turn');
      expect(q(t.el, '#game-question')).toBeNull();
      await t.theyPass();
      expect([t.state().winner, t.state().endReason]).toEqual([t.me, 'noLandscapes']);
    }
  });

  it('Last Breath says what it does, and what follows without a landscape', async () => {
    const yard = Array<string>(10).fill('insect');
    for (const [me, warns] of [[{ yard, field: ['landscape'] }, false], [{ yard, had: true }, true]] as Array<[Spec['me'], boolean]>) {
      const t = open({ at: 'play1', me, opp: { field: ['landscape'] } });
      await click(t.el, '#btn-last-breath');
      const said = q(t.el, '#game-question')!.textContent!;
      expect(said).toContain('nothing deals damage, to you or to the other player');
      expect(said.includes('no landscape in play')).toBe(warns);
    }
  });

  it('on the way to another phase nothing is asked', async () => {
    const t = open(NONE);
    await click(t.el, '#btn-next-phase');
    expect(overlays(t.el)).toEqual([]);
    await t.theyPass();
    expect([t.state().phase, overlays(t.el)]).toEqual(['combat', []]);
  });

  it('the last landscape is given up only after a question, any other at once', async () => {
    const t = open({ me: { field: ['landscape', 'landscape'] }, opp: { field: ['landscape'] } });
    // A right-click opens the landscape's box; its Sacrifice gives it up.
    const giveUp = async (name: string) => {
      q(t.el, `#my-landscapes .card[data-id="${t.mine(name)}"]`)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await click(t.el, '#card-sheet .card-sheet-item[data-item="sacrifice-landscape"]');
    };
    await giveUp('landscape');
    expect([overlays(t.el), getPlayerState(t.state(), t.me).willPower]).toEqual([[], 11]);
    await giveUp('landscape');
    expect(q(t.el, '#game-question')!.textContent).toContain('Give up your last landscape?');
    expect(getPlayerState(t.state(), t.me).willPower).toBe(11);
    await click(t.el, '#btn-question-confirm');
    expect(getPlayerState(t.state(), t.me)).toMatchObject({ willPower: 12, battlefield: [] });
  });
});

describe('the last landscapes, given up in the other player\'s turn', () => {
  it('for a card: only after a question', async () => {
    for (const [, open] of KINDS) {
      const t = open({ turn: 'opp', stack: [['opp', 'pondus']], me: { zone: ['landscape', 'landscape'] }, opp: { field: ['landscape'] } });
      await click(t.el, '#btn-zone-draw, #btn-ritual-draw');
      expect(q(t.el, '#game-question')!.textContent).toContain('Give up your last landscape?');
      expect(getPlayerState(t.state(), t.me).ritualZone).toHaveLength(2);
      await click(t.el, '#btn-question-confirm');
      expect(getPlayerState(t.state(), t.me).ritualZone).toHaveLength(0);
      screen!.destroy();
    }
    screen = null;
  });

  it('nothing is asked in a turn whose end would win', async () => {
    const t = againstWillow({ me: { zone: ['landscape', 'landscape'] }, opp: { had: true } });
    await click(t.el, '#btn-zone-draw, #btn-ritual-draw');
    expect([q(t.el, '#game-question'), getPlayerState(t.state(), t.me).ritualZone]).toEqual([null, []]);
  });

  it('for a spell of the yard: the Rituals\' own form says it too', async () => {
    const t = againstWillow({ turn: 'opp', stack: [['opp', 'pondus']], me: { wp: 20, yard: ['ignite'], field: ['landscape'] }, opp: { field: ['landscape'] } });
    await click(t.el, '#btn-rituals');
    await click(t.el, '#btn-ritual-study');
    q(t.el, '#study-overlay .sac-card-cb')!.click();
    expect(q(t.el, '#study-overlay .dialog-hint')!.textContent).toContain('leaves you without a landscape');
  });
});

it('against Willow the result says how the game was won; online the match\'s own item does', async () => {
  for (const [, open] of KINDS) {
    const t = open({ at: 'play2', me: { had: true, field: ['insect'] }, opp: { field: ['landscape'] } });
    await click(t.el, '#btn-end-turn');
    await click(t.el, '#btn-question-confirm');
    await t.theyPass();
    expect(overlays(t.el)).toContain('win-overlay');
    expect(q(t.el, '#win-how')?.textContent).toBe(open === againstWillow ? 'You had no landscape in play at the end of a turn.' : undefined);
    screen!.destroy();
  }
  screen = null;
});

describe('what happens by itself is said over the board, with the players\' names', () => {
  const popup = (el: HTMLElement) => [...el.querySelectorAll('#ritual-toast > div')].map(d => seen(d).trim());

  it('a landscape that comes from the deck after three turns without one: no ritual, and only once the turn\'s own popup is closed', async () => {
    const t = online({ me: { field: ['landscape'], deck: ['landscape', 'insect', 'insect'] } });
    t.ctl.snapshot({ ...t.state(), p1State: { ...t.state().p1State, turnsWithoutLandscape: 2 } });
    await click(t.el, '#btn-end-turn');
    await t.theyPass();
    expect([q(t.el, '#turn-popup-overlay') !== null, popup(t.el)]).toEqual([true, []]);
    await click(t.el, '#btn-turn-popup-okay');
    const said = ['[ritual]', '[sprout] You have played no landscape for three turns: one comes from the deck, exhausted.'];
    expect(popup(t.el)).toEqual(said);

    // It stays for its time while the board is drawn again, and is gone then.
    await vi.advanceTimersByTimeAsync(2000);
    await redraw();
    expect(popup(t.el)).toEqual(said);
    await vi.advanceTimersByTimeAsync(2200);
    expect(popup(t.el)).toEqual([]);
    await redraw();
    expect(popup(t.el)).toEqual([]);
  });

  it('a ritual: its name, what it did, and that it was one', async () => {
    const t = online({ me: { yard: ['landscape'], field: ['insect', 'landscape'] } });
    await ritual(t, 'btn-ritual-nourish');
    await click(t.el, '#btn-nourish-confirm');
    const [, said, sub] = popup(t.el);
    expect(said).toBe('[landscape] NOURISH: You give up Insect for a landscape from the yard.');
    expect(sub).toBe('RITUAL ACTIVATED');
  });
});

describe('a move that the game refuses says why', () => {
  it('in a list that is still open when the game has moved on', async () => {
    const t = againstWillow({ me: { hand: ['ignite'], field: ['landscape'] } });
    await click(t.el, `#hand-cards [data-id="${t.mine('ignite')}"]`);
    const target = q(t.el, '#target-overlay .btn-target')!;
    await click(t.el, '#btn-end-turn');
    target.click();
    expect(note(t.el)).toBe('Too late: the game had already moved on.');
  });

  // A right-click opens the card's box, which offers only what the rules allow now: out of turn neither of these.
  it.each<[string, string, string]>([
    ['a landscape given up', '#my-landscapes .card', 'sacrifice-landscape'],
    ['a card taken back from the ritual zone', '#ritual-zone .card', 'ritual-remove'],
  ])('online, out of turn: %s is not offered', async (_, sel, item) => {
    const t = online({ turn: 'opp', holder: 'opp', me: { field: ['landscape'], zone: ['landscape'] } });
    const before = t.state();
    q(t.el, sel)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(q(t.el, '#card-sheet .card-sheet-desc')).not.toBeNull();
    expect(q(t.el, `#card-sheet [data-item="${item}"]`)).toBeNull();
    expect(t.state()).toBe(before);
  });
});

it('a name that looks like markup is text in every dialog', async () => {
  const ctl = new FakeOnlineController(seated({ me: { ancient: 'smoldering_volcano' } }, ANN, BO), ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: '<img src=x>' });
  const el = mount(screen.getElement());
  await useAncient({ el, me: ANN, state: () => ctl.state });
  expect(buttons(el, '#volcano-overlay')).toEqual(['[target] <img src=x>', 'Cancel']);
  // The only pictures are the game's own icons: the title's and the other player's.
  expect([...el.querySelectorAll('#volcano-overlay img')].map(iconOf)).toEqual(['volcano', 'target']);
});

describe.each(KINDS)('"Report a Bug" %s', (_, open) => {
  const report = async (t: Table): Promise<void> => {
    await click(t.el, '#btn-settings');
    await click(t.el, '#btn-settings-bug');
  };

  it('has a link to the issues page and one to write a mail, which open beside the game', async () => {
    const t = open({});
    await report(t);
    expect(overlays(t.el)).toEqual(['bug-report-overlay']);
    expect([...t.el.querySelectorAll<HTMLAnchorElement>('#bug-report-overlay a')].map(a => [a.getAttribute('href'), a.target, a.rel])).toEqual([
      ['https://github.com/skyylersiejko/Scape/issues', '_blank', 'noopener noreferrer'],
      [expect.stringMatching(/^mailto:scapedcg@gmail\.com\?/), '_blank', 'noopener noreferrer'],
    ]);
    expect(q(t.el, '#bug-report-overlay')!.textContent).toContain('scapedcg@gmail.com');
  });

  it('stays while the game goes on, until it is closed, and is not laid over the result', async () => {
    const t = open({});
    for (const close of [() => click(t.el, '#btn-bug-close'), () => press(q(t.el, '#bug-report-overlay .dialog')!, 'Escape')]) {
      await report(t);
      await redraw();
      expect(overlays(t.el)).toEqual(['bug-report-overlay']);
      await close();
      expect(overlays(t.el)).toEqual([]);
    }
    await report(t);
    await click(t.el, '#btn-settings');
    await click(t.el, '#btn-settings-concede');
    await click(t.el, '#btn-question-confirm');
    expect([t.state().winner, overlays(t.el)]).toEqual([t.them, ['win-overlay']]);
  });
});

describe('against Willow the game passes for the player who has nothing to do', () => {
  /** Willow has cast an Insect, and the player has no answer. */
  const HER_INSECT: Spec = { turn: 'opp', stack: [['opp', 'insect']] };
  const stored = (): unknown => JSON.parse(localStorage.getItem('scape.autopass.v1') ?? 'null');

  /** The window with OK, as it reads. */
  const told = (el: HTMLElement): string[] => [...el.querySelectorAll('.dialog.is-told :is(.dialog-title, .dialog-text)')].map(e => seen(e).trim());

  it('the first time on this device a window says so, and where the switch is; the game passes once it has been read', async () => {
    localStorage.clear(); // auto-pass is on, and nobody has been told
    const left = againstWillow(HER_INSECT);
    await vi.advanceTimersByTimeAsync(799);
    expect([left.state().priorityPlayer, told(left.el)]).toEqual([HUMAN, []]);
    await vi.advanceTimersByTimeAsync(1);
    const WORDS = [
      '[bolt] AUTO-PASS', 'The game passes for you when you have no response, and in steps where players rarely act, such as the draw step.',
      'To stop at every step, turn Auto-pass off in the settings.',
    ];
    expect(told(left.el)).toEqual(WORDS);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([left.state().priorityPlayer, told(left.el), stored()], 'nothing moves, and nothing is read yet').toEqual([HUMAN, WORDS, null]);
    screen!.destroy(); // left without reading it: it comes again

    const t = againstWillow(HER_INSECT);
    await vi.advanceTimersByTimeAsync(800);
    expect(told(t.el)).toEqual(WORDS);
    await click(t.el, '#btn-told-ok');
    expect(told(t.el)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect([t.state().priorityPlayer, told(t.el)]).toEqual([WILLOW, []]);
    screen!.destroy();

    const next = againstWillow(HER_INSECT);
    await vi.advanceTimersByTimeAsync(800);
    expect([next.state().priorityPlayer, told(next.el)]).toEqual([WILLOW, []]);
  });

  it('whoever has read that window still finds the words beside the switch in their first match online: it is another switch', async () => {
    localStorage.clear();
    const hint = (): boolean => {
      const item = mountAutoPass(new FakeSession(ANN));
      item.dispose();
      return !item.el!.querySelector<HTMLElement>('#auto-pass-hint')!.hidden;
    };
    const t = againstWillow(HER_INSECT);
    await vi.advanceTimersByTimeAsync(800);
    await click(t.el, '#btn-told-ok');
    expect(hint()).toBe(true);
    // Whoever has used the switch in the settings knows enough.
    await click(t.el, '#btn-settings');
    await click(t.el, '#btn-settings-autopass');
    expect(hint()).toBe(false);
  });

  it('whoever has read those words online gets no window against Willow', async () => {
    localStorage.clear();
    const item = mountAutoPass(new FakeSession(ANN));
    item.el!.querySelector<HTMLElement>('#btn-auto-pass-ok')!.click();
    item.dispose();
    const t = againstWillow(HER_INSECT);
    await vi.advanceTimersByTimeAsync(800);
    expect([t.state().priorityPlayer, told(t.el)]).toEqual([WILLOW, []]);
  });

  it('a window with nothing new to see goes by sooner, and without a word', async () => {
    localStorage.clear();
    const t = againstWillow({ turn: 'opp', at: 'draw' });
    await vi.advanceTimersByTimeAsync(150);
    expect([t.state().priorityPlayer, note(t.el), stored()]).toEqual([WILLOW, undefined, null]);
  });

  /** The board shows the window that waits for the player as theirs: its button, its countdown. */
  const theirs = (el: HTMLElement): boolean[] => [q(el, '#btn-pass-priority') !== null, !q(el, '#priority-timer')!.hidden];

  it('while the game stands still, a window that goes by is not drawn as the player\'s: it goes by afterwards', async () => {
    localStorage.setItem('scape.autopass.v1', '{"on":true,"explained":true}');
    const t = againstWillow({ turn: 'opp', at: 'draw' });
    await click(t.el, '#btn-settings');
    await click(t.el, '#btn-settings-pause');
    const resume = q(t.el, '#btn-pause-resume')!;
    await vi.advanceTimersByTimeAsync(10_000);
    // Nothing was drawn anew: the keyboard stays on the button.
    expect(q(t.el, '#btn-pause-resume')).toBe(resume);
    expect(theirs(t.el)).toEqual([false, false]);
    await click(t.el, '#btn-pause-resume');
    await vi.advanceTimersByTimeAsync(999);
    expect([t.state().priorityPlayer, theirs(t.el)]).toEqual([HUMAN, [false, false]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.state().priorityPlayer).toBe(WILLOW);
  });

  it('switched on in another tab while the player\'s clock runs, the window is theirs again after a moment', async () => {
    const t = againstWillow({ turn: 'opp', at: 'draw' });
    expect(theirs(t.el)).toEqual([true, true]);
    localStorage.setItem('scape.autopass.v1', '{"on":true,"explained":true}');
    await redraw();
    expect(theirs(t.el)).toEqual([false, false]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(theirs(t.el)).toEqual([true, true]);
  });

  it('Space just after that was meant for the window that has gone: it does nothing, and works again half a second later', async () => {
    localStorage.setItem('scape.autopass.v1', '{"on":true,"explained":true}');
    // The player's own play phase. Willow has cast an Ignite and passed; the player has no answer.
    const t = againstWillow({ turn: 'me', stack: [['opp', 'ignite']], over: { passedBy: WILLOW } });
    const space = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true }));
    const where = () => [t.state().stack.length, t.state().phase, t.state().priorityPlayer];
    await vi.advanceTimersByTimeAsync(800);
    expect(where()).toEqual([0, 'play1', HUMAN]); // the Ignite has resolved: now Space would end the phase
    space();
    await vi.advanceTimersByTimeAsync(LATE_PRESS_MS - 1);
    space();
    expect(where()).toEqual([0, 'play1', HUMAN]);
    await vi.advanceTimersByTimeAsync(1);
    space();
    expect(where()).toEqual([0, 'play1', WILLOW]);
  });

  it.each([
    ['on, and the window that is open goes by', false, '[bolt] Auto-pass: On(stops where it matters)', WILLOW],
    ['off, and the window that is open stays', true, '[bolt] Auto-pass: Off(stops at every step)', HUMAN],
  ] as const)('the settings switch it %s', async (_what, before, says, holder) => {
    localStorage.setItem('scape.autopass.v1', JSON.stringify({ on: before, explained: false }));
    const t = againstWillow(HER_INSECT);
    await vi.advanceTimersByTimeAsync(700);
    await click(t.el, '#btn-settings');
    await click(t.el, '#btn-settings-autopass');
    const button = q(t.el, '#btn-settings-autopass')!;
    expect([seen(button), button.getAttribute('aria-pressed'), stored()]).toEqual([says, String(!before), { on: !before, explained: true }]);
    await vi.advanceTimersByTimeAsync(800);
    // Whoever has used the switch needs no explanation.
    expect([t.state().priorityPlayer, note(t.el)]).toEqual([holder, undefined]);
  });

  it('switched on with the keyboard, which stays there, also when the game passes behind the settings', async () => {
    localStorage.setItem('scape.autopass.v1', '{"on":false,"explained":true}');
    const t = againstWillow(HER_INSECT);
    await click(t.el, '#btn-settings');
    const button = () => q(t.el, '#btn-settings-autopass')!;
    button().focus();
    await click(t.el, '#btn-settings-autopass');
    expect([button().getAttribute('aria-pressed'), t.state().priorityPlayer]).toEqual(['true', HUMAN]);
    expect(document.activeElement).toBe(button());
    await vi.advanceTimersByTimeAsync(800);
    expect(t.state().priorityPlayer).toBe(WILLOW);
    expect(document.activeElement).toBe(button());
  });
});

describe('the switches of the settings', () => {
  it.each(KINDS)('%s: the keyboard stays on each one that it presses', async (kind, open) => {
    const t = open({});
    await click(t.el, '#btn-settings');
    const switches = [...t.el.querySelectorAll('#settings-overlay [aria-pressed]')].map(b => b.id.replace('btn-settings-', ''));
    expect(switches).toEqual(['ritual-tips', ...(kind === 'online' ? [] : ['autopass']), 'sound', 'motion']);
    for (const name of switches) {
      const button = () => q(t.el, `#btn-settings-${name}`)!;
      const before = button().getAttribute('aria-pressed');
      button().focus();
      await click(t.el, `#btn-settings-${name}`);
      expect(button().getAttribute('aria-pressed'), name).not.toBe(before);
      expect(document.activeElement, name).toBe(button());
    }
  });

  it('a question over them takes the keyboard, and what is drawn meanwhile does not take it back', async () => {
    const t = online({});
    await click(t.el, '#btn-settings');
    q(t.el, '#btn-settings-concede')!.focus();
    await click(t.el, '#btn-settings-concede');
    expect(document.activeElement).toBe(q(t.el, '#btn-question-cancel'));
    t.ctl.snapshot({ ...t.state(), log: [...t.state().log, 'more'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(q(t.el, '#btn-question-cancel'));
  });
});

describe('leaving', () => {
  const words = (el: HTMLElement, sel: string): string => seen(q(el, sel)).trim();

  it.each([
    ['against Willow', againstWillow, '[home] Leave this game(it ends)', 'This will count as a loss.', 'Back to the start page'],
    ['a placement game against Willow', placementGame, "[home] Leave this game(it won't count)", "This placement game won't count.", 'Return to Lobby'],
    ['online', online, '[home] Exit to Lobby(game stays active)', 'This will count as a loss.', 'Return to Lobby'],
  ] as const)('%s, the settings and the result say where it leads and what becomes of the game', async (_, open, leave, concede, back) => {
    const t = open({});
    await click(t.el, '#btn-settings');
    expect(words(t.el, '#btn-settings-lobby')).toBe(leave);
    await click(t.el, '#btn-settings-concede');
    expect(words(t.el, '#game-question-body')).toBe(concede);
    await click(t.el, '#btn-question-confirm');
    expect(words(t.el, '#win-overlay #btn-back-lobby')).toBe(back);
  });
});
