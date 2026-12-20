// @vitest-environment happy-dom
// Online mode: the screen is a view of the controller's state. No Willow and no
// local timers; the countdown runs from state.deadline on the controller's
// clock, and nothing goes out when it has run down: timeouts are claimed on the
// controller's side; refusals are a toast; the opponent's name is always text.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import { createInitialGameState, getPlayerState } from '../../../src/game/engine';
import { applyAction } from '../../../src/game/reducer';
import { LocalBotController } from '../../../src/match/LocalBotController';
import { BotGameScreen } from '../../../src/screens/BotGameScreen';
import { skinUrl } from '../../../src/ui/skin';
import { DESKTOP, FakeOnlineController, HOSTILE, HUMAN, PHONE, SEED, T, genesis, mount, windowSize } from './fakes';

const A = 'alice';
const B = 'bob';
const other = (s: GameState, uid: string) => (s.player1 === uid ? s.player2 : s.player1);

function onlineGenesis(): GameState {
  return createInitialGameState('match1', A, B, 100, 100, { seed: SEED, now: Date.now() });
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

let screen: BotGameScreen | null = null;

function open(ctl: FakeOnlineController, opponentName = 'Rival'): HTMLElement {
  screen = new BotGameScreen(() => {}, { controller: ctl, opponentName });
  return mount(screen.getElement());
}

const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);
/** The viewer's timeouts of the replenish and the draw step arrive: their play 1. */
function early(ctl: FakeOnlineController): void {
  for (const phase of ['draw', 'play1']) {
    ctl.arrive(ctl.viewerUid, { t: 'claimTimeout' });
    expect(ctl.state.phase).toBe(phase);
  }
}
/** Let act() promises and their notifications settle. */
const settle = () => vi.advanceTimersByTimeAsync(0);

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
    // Their early deadline ran out long ago: claiming it is not this screen's job.
    expect(ctl.acts).toEqual([]);
    expect(ctl.state).toBe(s);
  });

  it('sends nothing by itself when the viewer\'s own time is over: timeouts are claimed on the controller\'s side', async () => {
    const picking = applyAction(onlineGenesis(), B, { t: 'selectAncient', defId: 'misty_isle' }, { now: Date.now(), online: true });
    if (!picking.ok) throw new Error(picking.reason);
    const started = startedOnline();
    const main = new FakeOnlineController(started, started.currentTurn);
    early(main);
    for (const [kind, state] of Object.entries({ pregame: picking.state, early: started, main: main.state })) {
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

  it('has no Willow: no driver is made, and her saved model is never read (a local game does both)', () => {
    const read = vi.spyOn(Object.getPrototypeOf(localStorage) as Storage, 'getItem');
    const keys = () => read.mock.calls.map(([key]) => key);
    const driver = () => (screen as unknown as { driver: unknown }).driver;
    onTestFinished(() => read.mockRestore());

    open(new FakeOnlineController(startedOnline(), A));
    expect(driver()).toBeNull();
    expect(keys()).not.toContain('willow_ai_model_v1');
    screen!.destroy();

    screen = new BotGameScreen(() => {}, { controller: new LocalBotController(genesis(), HUMAN) });
    expect(driver()).not.toBeNull();
    expect(keys()).toContain('willow_ai_model_v1');
  });

  it('has the player\'s card back on their deck and the opponent\'s on that hand, in a large window and on a phone', () => {
    const drawn = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect() {}, setTransform() {} } as never);
    let n = 0;
    const url = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => `data:image/png;base64,${n++}`);
    onTestFinished(() => { drawn.mockRestore(); url.mockRestore(); });
    const backs = (cardBacks?: { mine: string | null; theirs: string | null }) => {
      screen = new BotGameScreen(() => {}, { controller: new FakeOnlineController(startedOnline(), A), cardBacks });
      const el = mount(screen.getElement());
      const hand = [...el.querySelectorAll('.opp-hand-cards .card-back img')].map((img) => img.getAttribute('src'));
      const deck = q(el, '.deck-widget-img')!.getAttribute('src');
      screen.destroy();
      return [deck, hand.length, ...new Set(hand)];
    };
    for (const size of [DESKTOP, PHONE]) {
      windowSize(size);
      expect(backs({ mine: '13469', theirs: '2cbe6' })).toEqual([skinUrl('13469'), 7, skinUrl('2cbe6')]);
      expect(backs({ mine: null, theirs: null })).toEqual([skinUrl(null), 7, skinUrl(null)]);
      expect(backs()).toEqual([skinUrl(null), 7, skinUrl(null)]);
    }
    expect(new Set([skinUrl('13469'), skinUrl('2cbe6'), skinUrl(null)]).size).toBe(3);
  });

  it('renders the opponent\'s moves as they arrive', () => {
    const s = startedOnline();
    const them = s.currentTurn;
    const ctl = new FakeOnlineController(s, other(s, them));
    const el = open(ctl);
    expect(q(el, '.center-phase-text')!.textContent).toBe('REPLENISH');
    expect(ctl.arrive(them, { t: 'advancePhase' }).ok).toBe(true);
    expect(q(el, '.center-phase-text')!.textContent).toBe('DRAW');
  });

  it('counts down from state.deadline on the controller\'s clock', async () => {
    const s = startedOnline();
    const ctl = new FakeOnlineController(s, s.currentTurn);
    // The server clock runs 4 s ahead of this machine's.
    ctl.offset = 4_000;
    const el = open(ctl);
    const timer = () => q(el, '#priority-timer')!.textContent;
    expect(s.deadline).toMatchObject({ kind: 'early', at: T + 10_000 });
    expect(timer()).toBe('⏱ 6s · you');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(timer()).toBe('⏱ 4s · you');

    // Through the early steps to the main window, and down to its end.
    early(ctl);
    const main = ctl.state.deadline!;
    expect(main.kind).toBe('main');
    await vi.advanceTimersByTimeAsync(main.at - ctl.now() - 12_300);
    expect(timer()).toBe('⏱ 13s · you');
    await vi.advanceTimersByTimeAsync(12_000);
    expect(timer()).toBe('⏱ 1s · you');
    await vi.advanceTimersByTimeAsync(600);
    expect(timer()).toBe('⏱ 0s · you');
    // The timeout arrives: the step moves on, with its own time.
    expect(ctl.arrive(s.currentTurn, { t: 'claimTimeout' }).ok).toBe(true);
    expect(timer()).toMatch(/^⏱ [1-9]\d*s · /);
  });

  it('shows the opponent\'s countdown under their name', () => {
    const s = startedOnline();
    const ctl = new FakeOnlineController(s, other(s, s.currentTurn));
    const el = open(ctl, 'Bob');
    expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 10s · Bob');
  });

  it.each([
    ['the wide board', DESKTOP, { '.center-turn-label': "Ann's turn", '.center-phase-desc': 'Ann plays cards.' }],
    ["a phone's board", PHONE, {
      '.center-turn-label': "👤 Ann's turn", '.turn-info > span': "👤 Ann's turn",
      '.priority-bot': "⚡ Ann's priority", '.priority-field-bot': '⚡ Ann has priority',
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
    expect(q(el, '.turn-popup-title')!.textContent).toBe("👤 Ann's turn");
    for (const [sel, text] of Object.entries(lines)) expect(q(el, sel)!.textContent, sel).toBe(text);
  });

  it('a refused move is a toast for this player and changes nothing', async () => {
    const s = startedOnline();
    const ctl = new FakeOnlineController(s, s.currentTurn);
    const el = open(ctl);
    early(ctl);
    const before = ctl.state;
    ctl.mode = { refuse: 'the server said no' };
    q(el, '#btn-next-phase')!.click();
    await settle();
    expect(q(el, '#notice-toast')!.textContent).toBe('⚠That did not work: the server said no.');
    expect(ctl.state).toBe(before);
    ctl.mode = 'throw';
    q(el, '#btn-next-phase')!.click();
    await settle();
    expect(q(el, '#notice-toast')!.textContent).toBe('⚠That did not work: network down.');
    expect(ctl.state).toBe(before);
  });

  it('Done Blocking sends finishBlocks and the spacebar passes priority', async () => {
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
