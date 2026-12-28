// @vitest-environment happy-dom
// Online mode: the screen is a view of the controller's state. No Willow and no
// local timers; the countdown runs from state.deadline on the controller's
// clock, and nothing goes out when it has run down: timeouts are claimed on the
// controller's side; refusals are a toast; the opponent's name is always text.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import type { GameAction } from '../../../src/game/actions/types';
import { createInitialGameState, getPlayerState } from '../../../src/game/engine';
import { applyAction } from '../../../src/game/reducer';
import { LocalController } from '../../../src/match/LocalController';
import { writeAutoPass } from '../../../src/match/autoPassSetting';
import { GameScreen } from '../../../src/screens/GameScreen';
import { seen } from '../../ui/seen';
import { skinUrl } from '../../../src/ui/skin';
import { DESKTOP, FakeOnlineController, HOSTILE, HUMAN, PHONE, SEED, T, TABLET, genesis, mount, windowSize } from './fakes';

const A = 'alice';
const B = 'bob';
const other = (s: GameState, uid: string) => (s.player1 === uid ? s.player2 : s.player1);

function onlineGenesis(): GameState {
  return createInitialGameState('match1', A, B, { seed: SEED, now: Date.now() });
}

/** Both Ancients chosen through the reducer with online rules: the turn player's replenish step. */
function startedOnline(): GameState {
  let s = onlineGenesis();
  for (const [by, defId] of [[A, 'nest_of_swarm'], [B, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  return s;
}

let screen: GameScreen | null = null;

function open(ctl: FakeOnlineController, opponentName = 'Rival'): HTMLElement {
  screen = new GameScreen(() => {}, { controller: ctl, opponentName });
  return mount(screen.getElement());
}

const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);
/** Let act() promises and their notifications settle. */
const settle = () => vi.advanceTimersByTimeAsync(0);
/** With auto-pass on, a window with nothing to do in it is shown as one that is not the viewer's. */
const autoPassOff = () => writeAutoPass({ on: false, explained: true });

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  windowSize(DESKTOP);
  vi.stubGlobal('confirm', () => true);
  vi.stubGlobal('alert', () => {});
  localStorage.clear();
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('online mode', () => {
  it('the picker sends only the viewer\'s own pick and waits for the opponent\'s', async () => {
    const ctl = new FakeOnlineController(onlineGenesis(), A);
    const el = open(ctl, 'Bob');
    q(el, '.ancient-select-card[data-id="misty_isle"]')!.click();
    await settle();
    expect(ctl.acts).toEqual([{ t: 'selectAncient', defId: 'misty_isle' }]);
    expect(getPlayerState(ctl.state, B).ancient).toBeNull();
    expect(q(el, '.ancient-selection-subtitle')!.textContent).toBe('Waiting for Bob to choose…');
    // A second click sends nothing: the pick is made.
    q(el, '.ancient-select-card[data-id="nest_of_swarm"]')!.click();
    await settle();
    expect(ctl.acts).toHaveLength(1);

    ctl.arrive(B, { t: 'selectAncient', defId: 'nest_of_swarm' });
    expect(q(el, '.ancient-selection-screen')).toBeNull();
    expect(q(el, '.center-turn-label')).not.toBeNull();
  });

  it('makes no moves for the opponent and runs no local timers on their turn', async () => {
    const s = startedOnline();
    const ctl = new FakeOnlineController(s, other(s, s.currentTurn));
    open(ctl);
    await vi.advanceTimersByTimeAsync(120_000);
    // Their deadline ran out long ago: claiming it is not this screen's job.
    expect(ctl.acts).toEqual([]);
    expect(ctl.state).toBe(s);
  });

  it('sends nothing by itself when the viewer\'s own time is over: timeouts are claimed on the controller\'s side', async () => {
    const picking = applyAction(onlineGenesis(), B, { t: 'selectAncient', defId: 'misty_isle' }, { now: Date.now(), online: true });
    if (!picking.ok) throw new Error(picking.reason);
    for (const [kind, state] of Object.entries({ pregame: picking.state, main: startedOnline() })) {
      const wait = state.deadline!;
      expect(wait.kind).toBe(kind);
      const ctl = new FakeOnlineController(state, wait.actors[0]);
      open(ctl);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(ctl.now(), kind).toBeGreaterThan(wait.at);
      expect(ctl.acts, kind).toEqual([]);
      expect(ctl.state, kind).toBe(state);
      screen!.destroy();
    }
  });

  it('has no Willow: no driver is made (a local game has one)', () => {
    const driver = () => (screen as unknown as { driver: unknown }).driver;
    open(new FakeOnlineController(startedOnline(), A));
    expect(driver()).toBeNull();
    screen!.destroy();
    screen = new GameScreen(() => {}, { controller: new LocalController(genesis(), HUMAN) });
    expect(driver()).not.toBeNull();
  });

  it('has the player\'s card back on their deck and the opponent\'s on that hand, in a large window and on a phone', () => {
    const drawn = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect() {}, setTransform() {} } as never);
    let n = 0;
    const url = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => `data:image/png;base64,${n++}`);
    onTestFinished(() => { drawn.mockRestore(); url.mockRestore(); });
    const backs = (cardBacks?: { mine: string | null; theirs: string | null }) => {
      screen = new GameScreen(() => {}, { controller: new FakeOnlineController(startedOnline(), A), cardBacks });
      const el = mount(screen.getElement());
      const hand = [...el.querySelectorAll('.opp-hand-cards .card-back img')].map((img) => img.getAttribute('src'));
      const deck = q(el, '#my-deck .pile-back')!.getAttribute('src');
      screen.destroy();
      return [deck, hand.length, ...new Set(hand)];
    };
    for (const size of [DESKTOP, TABLET, PHONE]) {
      windowSize(size);
      expect(backs({ mine: '13469', theirs: '2cbe6' })).toEqual([skinUrl('13469'), 7, skinUrl('2cbe6')]);
      expect(backs({ mine: null, theirs: null })).toEqual([skinUrl(null), 7, skinUrl(null)]);
      expect(backs()).toEqual([skinUrl(null), 7, skinUrl(null)]);
    }
    expect(new Set([skinUrl('13469'), skinUrl('2cbe6'), skinUrl(null)]).size).toBe(3);
  });

  it('renders the moves that arrive: a step is over once both have passed', () => {
    autoPassOff();
    const s = startedOnline();
    const them = s.currentTurn;
    const me = other(s, them);
    const ctl = new FakeOnlineController(s, me);
    const el = open(ctl, 'Bob');
    const shown = () => ['.center-phase-text', '#priority-timer'].map((sel) => q(el, sel)!.textContent);
    expect(shown()).toEqual(['PLAY 1', '30s · Bob']);
    const goOn: GameAction = { t: 'advancePhase' };
    const pass: GameAction = { t: 'passPriority' };
    for (const [by, action, phase, clock] of [
      [them, goOn, 'PLAY 1', 'you'], [me, pass, 'PLAY 2', 'Bob'], // nobody who could attack
      [them, goOn, 'PLAY 2', 'you'], [me, pass, 'END', 'Bob'],
      [them, goOn, 'END', 'you'], [me, pass, 'DRAW', 'you'], // the turn ends, and the next one is at its draw step in one move
      [me, goOn, 'DRAW', 'Bob'], [them, pass, 'PLAY 1', 'you'],
    ] as const) {
      expect(ctl.arrive(by, action).ok).toBe(true);
      expect(shown()).toEqual([phase, `30s · ${clock}`]);
    }
    expect(ctl.state.currentTurn).toBe(me);
  });

  it('counts down from state.deadline on the controller\'s clock', async () => {
    const s = startedOnline();
    const ctl = new FakeOnlineController(s, s.currentTurn);
    // The server clock runs 4 s ahead of this machine's.
    ctl.offset = 4_000;
    const el = open(ctl);
    const timer = () => q(el, '#priority-timer')!.textContent;
    const main = s.deadline!;
    expect(main).toMatchObject({ kind: 'main', at: T + 30_000 });
    expect(timer()).toBe('26s · you');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(timer()).toBe('24s · you');
    await vi.advanceTimersByTimeAsync(main.at - ctl.now() - 12_300);
    expect(timer()).toBe('13s · you');
    await vi.advanceTimersByTimeAsync(12_000);
    expect(timer()).toBe('1s · you');
    await vi.advanceTimersByTimeAsync(600);
    expect(timer()).toBe('0s · you');
    // The timeout arrives: the step moves on, with its own time.
    expect(ctl.arrive(s.currentTurn, { t: 'claimTimeout' }).ok).toBe(true);
    expect(timer()).toMatch(/^[1-9]\d*s · /);
  });

  it('shows the opponent\'s countdown under their name', () => {
    const s = startedOnline();
    const ctl = new FakeOnlineController(s, other(s, s.currentTurn));
    const el = open(ctl, 'Bob');
    expect(q(el, '#priority-timer')!.textContent).toBe('30s · Bob');
  });

  it.each([
    ['the wide board', DESKTOP, { '.center-turn-label': "Ann's turn", '.center-phase-desc': 'Ann plays cards.' }],
    ['the small board', TABLET, {
      '.center-turn-label': "[player] Ann's turn", '.priority-field-theirs': '[bolt] Ann has priority',
    }],
    ["a phone's board", PHONE, {
      '.center-turn-label': "[player] Ann's turn", '.priority-theirs': "[bolt] Ann's priority", '.center-phase-desc': 'Ann plays cards.',
    }],
  ] as const)("keeps the opponent's name as written in the lines about the turn and the priority, and the rest in plain words: %s", (_, size, lines) => {
    windowSize(size);
    const s = startedOnline();
    const them = s.currentTurn;
    const me = other(s, them);
    const ctl = new FakeOnlineController({ ...s, currentTurn: me, priorityPlayer: me }, me);
    const el = open(ctl, 'Ann');
    // Their turn comes, with their priority: the popup, and what the board says about it.
    ctl.snapshot({ ...s, phase: 'play1', priorityPlayer: them });
    expect(seen(q(el, '.turn-popup-title'))).toBe("[player] Ann's turn");
    for (const [sel, text] of Object.entries(lines)) expect(seen(q(el, sel)), sel).toBe(text);
  });

  it('a refused move is a toast for this player and changes nothing', async () => {
    const s = startedOnline();
    const ctl = new FakeOnlineController(s, s.currentTurn);
    const el = open(ctl);
    const before = ctl.state;
    ctl.mode = { refuse: 'the server said no' };
    q(el, '#btn-next-phase')!.click();
    await settle();
    expect(seen(q(el, '#notice-toast'))).toBe('[warning]That did not work: the server said no.');
    expect(ctl.state).toBe(before);
    ctl.mode = 'throw';
    q(el, '#btn-next-phase')!.click();
    await settle();
    expect(seen(q(el, '#notice-toast'))).toBe('[warning]That did not work: network down.');
    expect(ctl.state).toBe(before);
  });

  it('Done Blocking sends finishBlocks and the spacebar passes priority', async () => {
    autoPassOff();
    const s0 = startedOnline();
    const turn = s0.currentTurn;
    const me = other(s0, turn);
    // Test setup: the opponent's blocks step, the viewer defending.
    const ctl = new FakeOnlineController({ ...s0, phase: 'combat', combatStep: 'blocks', priorityPlayer: me }, me);
    const el = open(ctl);
    q(el, '#btn-done-blocks')!.click();
    await settle();
    expect(ctl.acts).toEqual([{ t: 'finishBlocks' }]);
    expect(ctl.state.combatStep).toBe('pre-damage');

    // The viewer holds priority on the opponent's main phase.
    ctl.snapshot({ ...s0, phase: 'play1', combatStep: 'none', priorityPlayer: me });
    expect(q(el, '#btn-pass-priority')).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }));
    await settle();
    expect(ctl.acts[1]).toEqual({ t: 'passPriority' });
    expect(ctl.state.priorityPlayer).toBe(turn);
  });

  it('the opponent\'s name and a no-contest reason render as text', () => {
    const s = startedOnline();
    const ctl = new FakeOnlineController(s, other(s, s.currentTurn));
    const el = open(ctl, HOSTILE);
    expect(q(el, '.wp-label-opp')!.textContent).toBe(HOSTILE);
    expect(q(el, '.center-turn-label')!.textContent).toContain(HOSTILE);
    expect(q(el, '#priority-timer')!.textContent).toContain(HOSTILE);
    expect(document.querySelector('img[src="x"]')).toBeNull();

    ctl.snapshot(ctl.state, { why: HOSTILE });
    expect(q(el, '#no-contest-overlay')!.textContent).toContain(HOSTILE);
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });
});
