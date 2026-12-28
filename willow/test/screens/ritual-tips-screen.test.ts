// @vitest-environment happy-dom
// The ritual tooltips on the board (plan-n20-5 B5; the owner, 24 Dec 2026: "put tool tips on all ritual based buttons
// (can be turned off in settings. on by default)"). The Rituals button and window, the stack's window and Discard 3
// tell what their ritual is under the mouse; the settings switch them off on this device and on again; a move that
// draws the board anew leaves the tooltip on the button under a mouse that rests there.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { RITUAL_RECIPES, createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { GameScreen } from '../../src/screens/GameScreen';
import { RITUALS } from '../../src/screens/board/popups';
import { RITUAL_TIPS_KEY, ritualTip } from '../../src/ui/ritualTips';
import { DESKTOP, FakeOnlineController, SEED, T, mount, windowSize, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';

const cards = (defs: string[], from: number): CardInstance[] =>
  defs.map((defId, i) => ({ id: `c${from + i}`, defId, exhausted: false, counters: 0 }));

/** Ann's first main phase with priority (or Bo's), these hands, one Merfolk each; Ancients chosen through the reducer. */
function table(turn: Uid, hands: [string[], string[]]): GameState {
  let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: T });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: T, online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  for (const [uid, first] of [[ANN, true], [BO, false]] as const) {
    s = withPlayer(s, uid, p => ({ ...p, hand: cards(hands[first ? 0 : 1], first ? 9101 : 9201), battlefield: cards(['merfolk'], first ? 9300 : 9400) }));
  }
  return { ...s, currentTurn: turn, priorityPlayer: turn, phase: 'play1', combatStep: 'none', stack: [], p1TurnCount: 1, p2TurnCount: 1 };
}

let screen: GameScreen | null = null;
const settle = () => vi.advanceTimersByTimeAsync(0);

/** Ann's screen of the match; `arrive` brings in a move as the database would. */
function open(state: GameState) {
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  const el = mount(screen.getElement());
  const arrive = async (by: Uid, action: GameAction) => {
    const r = ctl.arrive(by, action);
    if (!r.ok) throw new Error(`${by}'s ${action.t}: ${r.reason}`);
    await settle();
  };
  return { ctl, el, arrive };
}

const q = (el: ParentNode, sel: string) => el.querySelector<HTMLElement>(sel);
const click = async (el: ParentNode, sel: string) => {
  const button = q(el, sel);
  expect(button, sel).not.toBeNull();
  button!.click();
  await settle();
};
/** The mouse moves onto it: at a new place each time. */
let x = 0;
const hover = (el: Element) => el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', clientX: ++x }));
const leave = (el: Element) => el.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: document.body }));
/** The tooltip's words, or null when none shows. */
const tip = (): string | null => q(document, '#ritual-tip')?.textContent?.replace(/\s+/g, ' ').trim() ?? null;

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  windowSize(DESKTOP);
  localStorage.clear();
  vi.stubGlobal('confirm', () => true);
  vi.stubGlobal('alert', () => {});
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the ritual tooltips on the board', () => {
  it('on by default: the Rituals button says what it is under the mouse; the tooltip goes when the mouse does', async () => {
    const { el } = open(table(ANN, [['grow', 'cancel'], []]));
    const rituals = q(el, '#btn-rituals')!;
    expect(rituals.dataset.ritual).toBe('Rituals');
    hover(rituals);
    expect(tip()).toMatch(/^Rituals /);
    expect(rituals.getAttribute('aria-describedby')).toBe('ritual-tip');
    leave(rituals);
    expect(tip()).toBeNull();
    expect(q(el, '#btn-discard-three')?.dataset.ritual, 'Discard 3 has its tooltip').toBe('Discard 3, draw 1');
    expect(q(el, '#btn-discard-three')?.hasAttribute('title'), 'and no title besides').toBe(false);
  });

  it('the Rituals window: its buttons tell what they are; its list names every ritual as the game does, with no tooltip over it', async () => {
    const { el } = open(table(ANN, [['grow', 'cancel'], []]));
    await click(el, '#btn-rituals');
    const named = [...el.querySelectorAll<HTMLElement>('#ritual-modal-overlay [data-ritual]')];
    expect(named.map(n => n.id), 'only the buttons').toEqual(RITUALS.map(r => r.id));
    const study = named.find(n => n.id === 'btn-ritual-study')!;
    hover(study);
    expect(tip()).toMatch(/^Study /);
    expect(tip()).not.toContain('after every card of the stack');
    leave(study);

    const rows = [...el.querySelectorAll('.rules-group .is-ritual dt')].map(dt => dt.textContent!);
    expect(rows.filter(name => ritualTip(name) === null), 'each is in the rule book by that name').toEqual([]);
    const ofStack = RITUAL_RECIPES.filter(r => r.where === 'stack').map(r => r.name);
    expect(rows.slice(0, ofStack.length), 'the stack rituals in the order in which the game looks for them').toEqual(ofStack);
    const shown = `${rows.join('\n')}\n${[...el.querySelectorAll('.rules-group h3')].map(h => h.textContent).join('\n')}`;
    expect(RITUAL_RECIPES.map(r => r.name).filter(name => !shown.includes(name)), 'none is missing').toEqual([]);
    hover(el.querySelector('.rules-group .is-ritual dd')!);
    expect(tip()).toBeNull();
  });

  it("the stack's window names the ritual that came after the stack", async () => {
    // Bo's Grow; Ann's Cancel at it: the Cancel counters the Grow, then the ritual that the two make.
    const t = open(table(BO, [['cancel'], ['grow']]));
    await t.arrive(BO, { t: 'playCard', cardId: 'c9201' });
    await t.arrive(BO, { t: 'passPriority' });
    await t.arrive(ANN, { t: 'playCard', cardId: 'c9101', target: t.ctl.state.stack[0].id });
    await t.arrive(ANN, { t: 'passPriority' });
    await t.arrive(BO, { t: 'passPriority' });
    const then = [...t.el.querySelectorAll<HTMLElement>('.told-then-list li[data-ritual]')];
    expect(then.map(li => li.dataset.ritual), 'the ritual under "Then:"').toEqual(['Knowledge Draw']);
    expect(ritualTip(then[0].dataset.ritual!)).not.toBeNull();
    hover(then[0]);
    expect(tip()).toContain(ritualTip(then[0].dataset.ritual!)!.title);
  });

  it('switched off in the settings: no tooltip and the plain title back, kept on this device; on again, back', async () => {
    const { el } = open(table(ANN, [['grow'], []]));
    await click(el, '#btn-settings');
    const setting = () => q(el, '#btn-settings-ritual-tips')!;
    expect([setting().getAttribute('aria-pressed'), setting().textContent?.trim()]).toEqual(['true', 'Ritual tooltips: On(hover a ritual to read its rule)']);
    await click(el, '#btn-settings-ritual-tips');
    expect([setting().getAttribute('aria-pressed'), setting().textContent?.trim()]).toEqual(['false', 'Ritual tooltips: Off(off on this device)']);
    expect(localStorage.getItem(RITUAL_TIPS_KEY)).toBe('off');
    await click(el, '#btn-settings-close');
    hover(q(el, '#btn-rituals')!);
    expect(tip()).toBeNull();
    expect(q(el, '#btn-discard-three')?.getAttribute('title')).toBe('Three cards of your hand for a new one');

    // A screen opened later finds the setting as it was left.
    screen!.destroy();
    const later = open(table(ANN, [['grow'], []]));
    hover(q(later.el, '#btn-rituals')!);
    expect(tip()).toBeNull();
    await click(later.el, '#btn-settings');
    await click(later.el, '#btn-settings-ritual-tips');
    expect(localStorage.getItem(RITUAL_TIPS_KEY)).toBeNull();
    await click(later.el, '#btn-settings-close');
    hover(q(later.el, '#btn-rituals')!);
    expect(tip()).toMatch(/^Rituals /);
  });

  it('switched off while one shows: it goes at once', async () => {
    const { el } = open(table(ANN, [['grow'], []]));
    hover(q(el, '#btn-rituals')!);
    expect(tip()).not.toBeNull();
    await click(el, '#btn-settings');
    await click(el, '#btn-settings-ritual-tips');
    expect(tip()).toBeNull();
  });

  it('a move that draws the board anew keeps the tooltip on the button under a mouse that rests there', async () => {
    const t = open(table(ANN, [['grow'], []]));
    hover(q(t.el, '#btn-rituals')!);
    expect(tip()).toMatch(/^Rituals /);
    // Bo's Will-Power changes (a catch-up): the board is drawn anew, a new Rituals button where the old one was.
    vi.spyOn(document, 'elementFromPoint').mockImplementation(() => q(t.el, '#btn-rituals'));
    t.ctl.snapshot(withPlayer(t.ctl.state, BO, p => ({ ...p, willPower: p.willPower - 1 })));
    await settle();
    const now = q(t.el, '#btn-rituals')!;
    expect(tip()).toMatch(/^Rituals /);
    expect(now.getAttribute('aria-describedby')).toBe('ritual-tip');
  });

  it('the screen taken away takes its tooltip with it', async () => {
    const { el } = open(table(ANN, [['grow'], []]));
    hover(q(el, '#btn-rituals')!);
    expect(tip()).not.toBeNull();
    screen!.destroy();
    screen = null;
    expect(tip()).toBeNull();
  });
});
