// @vitest-environment happy-dom
// The time on the board (board/clocks.ts) in an online game: the countdown of the player whom the game waits for, the
// rope at the edge of that player's side, and both players' game clocks with the extra times they have left. All three
// boards have a place for each; a game against Willow has the countdown alone. Which times these are: game/clock.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../src/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { BoardFx } from '../../src/fx/BoardFx';
import { LocalController } from '../../src/match/LocalController';
import { LIMITS } from '../../src/net/contract';
import { GameScreen } from '../../src/screens/GameScreen';
import { countdownPlace, gameClockPlace, ropePlace, showTime } from '../../src/screens/board/clocks';
import { timed, type Stand } from '../lib/timed';
import { DESKTOP, FakeOnlineController, HOSTILE, HUMAN, PHONE, SEED, T, TABLET, WILLOW, mount, windowSize } from '../match/local/fakes';
import { seen } from '../ui/seen';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';
const PLENTY: Stand = { turn: 40, game: 583 };

/** The game has begun; it is the turn of `turn`, who is asked. */
function begun(p1: string, p2: string, turn: string): GameState {
  let s = createInitialGameState('match1', p1, p2, { seed: SEED, now: T });
  for (const by of [p1, p2]) {
    const r = applyAction(s, by, { t: 'selectAncient', defId: 'misty_isle' }, { now: T, online: false });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  return { ...s, currentTurn: turn, priorityPlayer: turn };
}

/** Ann's or Bo's turn, with the clocks of whoever is asked from T on as told. */
const asks = (asked: string, clocks: Stand, others: Stand = PLENTY): GameState =>
  timed(begun(ANN, BO, asked), T, asked === ANN ? { [ANN]: clocks, [BO]: others } : { [BO]: clocks, [ANN]: others });

/** What a board shows of the time. */
const read = (el: ParentNode) => {
  const at = (sel: string) => el.querySelector<HTMLElement>(sel)!;
  const shown = (node: HTMLElement) => (node.hidden ? null : seen(node));
  const rope = at('#rope');
  return {
    countdown: shown(at('#priority-timer')), urgent: at('#priority-timer').classList.contains('is-urgent'),
    rope: rope.hidden ? null : `${rope.dataset.side} ${rope.querySelector('i')!.style.transform}`,
    mine: shown(at('.game-clock[data-clock="mine"]')), theirs: shown(at('.game-clock[data-clock="theirs"]')),
  };
};
const states = (el: ParentNode, side: string) => [...el.querySelector(`.game-clock[data-clock="${side}"]`)!.classList].filter((c) => c.startsWith('is-'));

describe('what the clocks of the board say', () => {
  const board = document.createElement('div');
  const show = (gs: GameState, after: number, opponent = 'Bo') => {
    const burns = showTime(board, { gs, seat: { uid: ANN, opponent, online: true } as never, now: T + after, deadline: gs.deadline ?? null });
    return { burns, ...read(board) };
  };
  beforeEach(() => {
    board.innerHTML = countdownPlace() + ropePlace() + gameClockPlace('mine') + gameClockPlace('theirs');
  });

  it('the turn clock stands still for the first two seconds, the game clock does not', () => {
    const gs = asks(ANN, { turn: 48, game: 702 });
    expect(show(gs, 0)).toMatchObject({ countdown: '[timer]48s · you', mine: '[clock]11:42', theirs: '[clock]9:43' });
    expect(show(gs, 2_000)).toMatchObject({ countdown: '[timer]48s · you', mine: '[clock]11:40', theirs: '[clock]9:43' });
    expect(show(gs, 12_000)).toMatchObject({ countdown: '[timer]38s · you', mine: '[clock]11:30', theirs: '[clock]9:43', rope: null, burns: false });
    expect([states(board, 'mine'), states(board, 'theirs')]).toEqual([['is-running'], []]);
  });

  it('the rope burns for the last 30 seconds, along the side of the player whose time it is', () => {
    const mine = asks(ANN, { turn: 31, game: 640 });
    expect(show(mine, 3_000)).toMatchObject({ rope: null, burns: false });
    expect(show(mine, 3_001)).toMatchObject({ rope: 'mine translateX(-0.00%)', burns: true });
    expect(show(mine, 18_000)).toMatchObject({ rope: 'mine translateX(-50.00%)', burns: true });
    // Nothing is left of it, and the game goes on without them: nothing burns.
    expect(show(mine, 40_000)).toMatchObject({ rope: 'mine translateX(-100.00%)', countdown: '[timer]0s · you', burns: false });
    const theirs = asks(BO, { turn: 20, game: 290 });
    expect(show(theirs, 7_000)).toMatchObject({ rope: 'theirs translateX(-50.00%)', countdown: '[timer]15s · Bo', burns: null });
    expect(states(board, 'theirs')).toEqual(['is-running', 'is-low']);
  });

  it('an extra time has a rope of its own, and is taken off what is left of them', () => {
    const gs = asks(ANN, { turn: 3, game: 640, extra: 2 });
    expect(show(gs, 4_000)).toMatchObject({ countdown: '[timer]1s · you', urgent: true, mine: '[clock]10:36[timer][timer]' });
    expect(show(gs, 5_500)).toMatchObject({ countdown: '[timer]30s · you', urgent: false, rope: 'mine translateX(-1.67%)', mine: '[clock]10:35[timer]' });
    expect(show(gs, 36_000)).toMatchObject({ countdown: '[timer]29s · you', mine: '[clock]10:04' });
    expect(board.querySelector<HTMLElement>('.game-clock[data-clock="mine"]')!.title).toBe('You have 10:04 left on the game clock');
  });

  it('a game clock with less than the turn clock is what the countdown and the rope show', () => {
    const gs = asks(ANN, { turn: 41, game: 12, extra: 1 });
    expect(show(gs, 0)).toMatchObject({ countdown: '[timer]12s · you', rope: 'mine translateX(-60.00%)', mine: '[clock]0:12[timer]', burns: true });
    expect(states(board, 'mine')).toEqual(['is-running', 'is-low']);
    expect(show(gs, 12_500)).toMatchObject({ countdown: '[timer]0s · you', mine: '[clock]0:00[timer]' });
  });

  it('says in the tip whose clock it is, and to a screen reader that asks for it; a name is text', () => {
    show(asks(BO, { turn: 20, game: 290, extra: 1 }, { turn: 40, game: 583, extra: 3 }), 0, HOSTILE);
    for (const [side, words] of [
      ['theirs', `${HOSTILE} has 4:50 left on the game clock and 1 extra time`],
      ['mine', 'You have 9:43 left on the game clock and 3 extra times'],
    ]) {
      const clock = board.querySelector<HTMLElement>(`.game-clock[data-clock="${side}"]`)!;
      // A timer is read out when it is asked for, not every second.
      expect([clock.title, clock.getAttribute('aria-label'), clock.getAttribute('role'), clock.hasAttribute('aria-live')]).toEqual([words, words, 'timer', false]);
    }
    expect(board.querySelector('img[onerror]')).toBeNull();
  });

  it('while nobody is timed only the game clocks stay', () => {
    const gs = asks(ANN, { turn: 20, game: 640 });
    show(gs, 5_000);
    const burns = showTime(board, { gs, seat: { uid: ANN, opponent: 'Bo', online: true } as never, now: T + 5_000, deadline: null });
    expect({ burns, ...read(board) }).toMatchObject({ burns: null, countdown: null, rope: null, mine: '[clock]10:35', theirs: '[clock]9:43' });
  });
});

describe('on the three boards', () => {
  let screen: GameScreen | null = null;
  const open = (ctl: FakeOnlineController | LocalController): HTMLElement => {
    screen = new GameScreen(() => {}, { controller: ctl, ...(ctl.kind === 'online' ? { opponentName: 'Bo' } : {}) });
    return mount(screen.getElement());
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: T });
    localStorage.clear();
  });
  afterEach(() => {
    screen?.destroy();
    screen = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
    windowSize(DESKTOP);
  });

  it.each([['wide', DESKTOP], ['small', TABLET], ['phone', PHONE]] as const)('the %s one shows them all, and they go on by themselves', async (_, size) => {
    windowSize(size);
    const el = open(new FakeOnlineController(asks(ANN, { turn: 33, game: 702, extra: 2 }), ANN));
    expect(read(el)).toMatchObject({ countdown: expect.stringContaining('33s · you'), rope: null, mine: '[clock]11:42[timer][timer]', theirs: '[clock]9:43' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read(el)).toMatchObject({ countdown: expect.stringContaining('15s · you'), rope: 'mine translateX(-50.00%)', mine: '[clock]11:22[timer][timer]', theirs: '[clock]9:43' });
    for (const sel of ['#rope', '#priority-timer', '.game-clock[data-clock="mine"]', '.game-clock[data-clock="theirs"]']) expect(el.querySelectorAll(sel), sel).toHaveLength(1);
  });

  it('the window for a new Ancient says it too, since it covers the countdown on a phone', async () => {
    windowSize(PHONE);
    const gs = begun(ANN, BO, ANN);
    const owes = { ...gs, p1State: { ...gs.p1State, needsNewAncient: true } };
    const el = open(new FakeOnlineController(timed(owes, T, { [ANN]: { turn: 15, game: 583 }, [BO]: PLENTY }), ANN));
    const line = () => el.querySelector<HTMLElement>('#ancient-choice-overlay .dialog-time')!;
    expect([line().hidden, seen(line()), line().classList.contains('is-urgent')]).toEqual([false, '[timer]15 s left', false]);
    await vi.advanceTimersByTimeAsync(12_000);
    expect([seen(line()), line().classList.contains('is-urgent')]).toEqual(['[timer]5 s left', true]);
  });

  it.each([['wide', DESKTOP], ['small', TABLET], ['phone', PHONE]] as const)('against Willow the %s one has the countdown alone', (_, size) => {
    windowSize(size);
    const el = open(new LocalController(begun(HUMAN, WILLOW, HUMAN), HUMAN, { now: () => Date.now() }));
    expect(el.querySelector('#priority-timer')).not.toBeNull();
    expect(el.querySelector('#rope, .game-clock')).toBeNull();
  });

  it('the rope is heard once as it begins to burn for the player, and again the next time', async () => {
    const heard = vi.spyOn(BoardFx.prototype, 'rope');
    const ctl = new FakeOnlineController(asks(ANN, { turn: 33, game: 702 }), ANN);
    open(ctl);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(heard).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(heard).toHaveBeenCalledTimes(1);
    ctl.snapshot(timed(begun(ANN, BO, ANN), Date.now(), { [ANN]: PLENTY, [BO]: PLENTY }));
    await vi.advanceTimersByTimeAsync(500);
    expect(heard).toHaveBeenCalledTimes(1);
    ctl.snapshot(timed(begun(ANN, BO, ANN), Date.now(), { [ANN]: { turn: 20, game: 600 }, [BO]: PLENTY }));
    await vi.advanceTimersByTimeAsync(500);
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('not again when the other player has only answered in between', async () => {
    const heard = vi.spyOn(BoardFx.prototype, 'rope');
    const ctl = new FakeOnlineController(asks(ANN, { turn: 20, game: 702 }), ANN);
    open(ctl);
    await vi.advanceTimersByTimeAsync(500);
    for (const turn of [18, 15, 9]) {
      ctl.snapshot({ ...timed(begun(ANN, BO, ANN), Date.now(), { [ANN]: { turn, game: 700 }, [BO]: PLENTY }), priorityPlayer: BO, deadline: null });
      await vi.advanceTimersByTimeAsync(500);
      ctl.snapshot(timed(begun(ANN, BO, ANN), Date.now(), { [ANN]: { turn, game: 700 }, [BO]: PLENTY }));
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('nor in the steps that go by without them once their time for the turn is up', async () => {
    const heard = vi.spyOn(BoardFx.prototype, 'rope');
    const ctl = new FakeOnlineController(asks(ANN, { turn: 0, game: 702 }), ANN);
    open(ctl);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(heard).not.toHaveBeenCalled();
  });

  it("the other player's rope makes no sound", async () => {
    const heard = vi.spyOn(BoardFx.prototype, 'rope');
    const el = open(new FakeOnlineController(asks(BO, { turn: 20, game: 702 }), ANN));
    await vi.advanceTimersByTimeAsync(LIMITS.clockDelayMs + 1_000);
    expect(read(el).rope).toMatch(/^theirs /);
    expect(heard).not.toHaveBeenCalled();
  });
});
