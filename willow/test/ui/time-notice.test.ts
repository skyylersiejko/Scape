// @vitest-environment happy-dom
// What the player is told about their time in an online match (src/ui/match/TimeNotice.ts): only what they have to know
// now, and the most pressing thing alone. Which times these are: game/clock.ts and its tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { LIMITS, onlineGameConfig } from '../../src/net/contract';
import type { SessionPhase } from '../../src/match/online/types';
import * as chromeItems from '../../src/screens/match/chrome-items';
import type { GameState } from '../../src/types';
import { mountTimeNotice, ropeBurns, timeNotice, timeNoticeItem } from '../../src/ui/match/TimeNotice';
import { timed, type Stand } from '../lib/timed';
import { SEED, T } from '../match/local/fakes';

const ME = 'uid-ann-7f3';
const OPP = 'uid-bo-21c';
const PLENTY: Stand = { turn: 40, game: 583 };

const RUNS_OUT = 'Your game clock is running out: at 0:00 you lose.';
const ACT_NOW = "Play or pass now: you haven't for a while, and you lose when this time is up.";
const TURN_UP = 'Your time is up: the game passes for you until you get more time or the turn ends.';
const LOW = 'Less than a minute is left on your game clock: at 0:00 you lose.';

/** The game has begun, and it is the turn of `asked`. */
function begun(asked: string, online = true): GameState {
  let s = createInitialGameState('match1', ME, OPP, { seed: SEED, now: T, ...(online && { cfg: onlineGameConfig(LIMITS) }) });
  for (const by of [ME, OPP]) {
    const r = applyAction(s, by, { t: 'selectAncient', defId: 'misty_isle' }, { now: T, online });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  return { ...s, currentTurn: asked, priorityPlayer: asked };
}

/** `asked` is asked from T on, with the player's clocks as told. */
const state = (asked: string, mine: Stand, theirs: Stand = PLENTY): GameState => timed(begun(asked), T, { [ME]: mine, [OPP]: theirs });
/** What the player reads so many seconds later. */
const says = (s: GameState | null, after: number): string | null => timeNotice(s, ME, T + after * 1_000);

describe('what the player is told about their time', () => {
  it('nothing while there is enough of it, nor for the rope alone', () => {
    expect(says(null, 0)).toBeNull();
    const s = state(ME, { turn: 48, game: 702, extra: 2 });
    for (const after of [0, 2, 20, 49.9]) expect(says(s, after), `${after} s`).toBeNull();
  });

  it('nothing in a game against Willow, and nothing once it is over', () => {
    expect(says(begun(ME, false), 1_000)).toBeNull();
    expect(says({ ...state(ME, { turn: 5, game: 5 }), winner: OPP }, 4)).toBeNull();
  });

  it('that extra time runs, and how much there is after it', () => {
    const s = state(ME, { turn: 3, game: 640, extra: 2 });
    expect(says(s, 4.9)).toBeNull();
    expect(says(s, 5.1)).toBe('Extra time: 30 seconds more. You have 1 more after it.');
    expect(says(s, 35.1)).toBe('Extra time: 30 seconds more. This is your last one.');
    // Another wait of the same turn begins within it: it was told before.
    expect(says(state(ME, { turn: 14, game: 600, extra: 0 }), 5)).toBeNull();
  });

  it('that their turn clock is used up, also while the game asks the other player', () => {
    expect(says(state(ME, { turn: 0, game: 480 }), 0)).toBe(TURN_UP);
    expect(says(state(OPP, { turn: 0, game: 480 }), 3)).toBe(TURN_UP);
    // It is said when the timeout has come, not a moment before: until then they can still move.
    expect(says(state(ME, { turn: 4, game: 480 }), 7)).toBeNull();
  });

  it('that they lose by not answering, once the rope burns in the wait that decides it', () => {
    const s = state(ME, { turn: 45, game: 655, idle: 110 });
    expect(says(s, 16.9)).toBeNull();
    expect(says(s, 17.1)).toBe(ACT_NOW);
    // One more wait would have to go by first.
    expect(says(state(ME, { turn: 45, game: 655, idle: 100 }), 30)).toBeNull();
    // The other player's silence is not theirs.
    expect(says(state(OPP, PLENTY, { turn: 45, game: 655, idle: 110 }), 30)).toBeNull();
  });

  it('not while extra time would still save them from that', () => {
    // 45 s of the turn and 30 s of the extra time: only then have they been asked for 150 s and more without an answer.
    const s = state(ME, { turn: 45, game: 655, idle: 110, extra: 1 });
    expect(says(s, 30)).toBeNull();
    expect(says(s, 46.9)).toBeNull();
    expect(says(s, 47.1)).toBe(ACT_NOW); // the last one runs
  });

  it('the game clock is not mentioned while there is more than a minute, even if this wait could use it up', () => {
    // The game clock ends before the turn clock and its extra time.
    const s = state(ME, { turn: 61, game: 75, extra: 2 });
    expect([says(s, 14.9), says(s, 15.1)]).toEqual([null, RUNS_OUT]);
  });

  it('that less than a minute is left of their game clock, whoever is asked', () => {
    expect(says(state(OPP, { turn: 40, game: 60 }), 10)).toBeNull();
    expect(says(state(OPP, { turn: 40, game: 59 }), 0)).toBe(LOW);
    const s = state(ME, { turn: 20, game: 65 }); // the turn clock ends first
    expect([says(s, 4.9), says(s, 5.1)]).toEqual([null, LOW]);
  });

  it('that it runs out now, before anything else', () => {
    const s = state(ME, { turn: 40, game: 34, idle: 140 });
    expect(says(s, 0)).toBe(RUNS_OUT);
    const long = state(ME, { turn: 61, game: 62.5 }); // it ends half a second before the turn clock
    expect([says(long, 2.4), says(long, 2.6)]).toEqual([null, RUNS_OUT]);
  });
});

describe('the rope, for who can not see it', () => {
  const burns = (s: GameState | null, after: number) => ropeBurns(s, ME, T + after * 1_000);

  it('burns with thirty seconds left of whichever clock ends first, and not before the game asks this player', () => {
    const s = state(ME, { turn: 48, game: 702, extra: 1 });
    expect([burns(s, 0), burns(s, 19.9), burns(s, 20.1), burns(s, 49.9)]).toEqual([false, false, true, true]);
    expect([burns(state(ME, { turn: 48, game: 40 }), 9.9), burns(state(ME, { turn: 48, game: 40 }), 10.1)]).toEqual([false, true]);
  });

  it('while the other player is asked it is not known; there is none in a game against Willow, nor after the end', () => {
    expect(burns(state(OPP, PLENTY, { turn: 3, game: 500 }), 1)).toBeNull();
    expect(burns(null, 0)).toBe(false);
    expect(burns(begun(ME, false), 1_000)).toBe(false);
    expect(burns({ ...state(ME, { turn: 5, game: 5 }), winner: OPP }, 4)).toBe(false);
  });
});

describe('the notice', () => {
  beforeEach(() => void vi.useFakeTimers({ now: T }));
  afterEach(() => void vi.useRealTimers());

  it('follows the time as well as the moves, until the player leaves', async () => {
    let current: GameState | null = null;
    const session = { viewerUid: ME, phase: 'playing' as SessionPhase, state: () => current, serverNow: () => Date.now() };
    const item = mountTimeNotice({ session });
    const box = item.el!.querySelector<HTMLElement>('#time-notice')!;
    const shown = () => (box.hidden ? null : box.textContent);
    item.update!();
    expect(shown()).toBeNull();
    current = state(ME, { turn: 3, game: 640, extra: 1 });
    item.update!();
    expect(shown()).toBeNull();
    await vi.advanceTimersByTimeAsync(5_500);
    expect(shown()).toBe('Extra time: 30 seconds more. This is your last one.');
    current = timed(begun(OPP), Date.now(), { [ME]: PLENTY, [OPP]: PLENTY });
    item.update!();
    expect(shown()).toBeNull();
    // A match that ends without a winner: its state still names a player to act, and nobody's time matters.
    current = timed(begun(OPP), Date.now(), { [ME]: { turn: 40, game: 20 }, [OPP]: PLENTY });
    item.update!();
    expect(shown()).toBe(LOW);
    session.phase = 'ended';
    item.update!();
    expect(shown()).toBeNull();
    item.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says once that the rope burns, for a screen reader alone; the same rope after an answer of the other player is no news', async () => {
    let current: GameState | null = state(ME, { turn: 48, game: 702 });
    const session = { viewerUid: ME, phase: 'playing' as SessionPhase, state: () => current, serverNow: () => Date.now() };
    const item = mountTimeNotice({ session });
    const rope = item.el!.querySelector('#time-rope')!;
    const heard: string[] = [];
    new MutationObserver(() => heard.push(rope.textContent)).observe(rope, { childList: true, characterData: true, subtree: true });
    const later = async (s: number, next?: GameState): Promise<string> => {
      if (next) current = next;
      item.update!();
      await vi.advanceTimersByTimeAsync(s * 1_000);
      return rope.textContent;
    };
    expect([rope.className, await later(19)]).toEqual(['match-time-rope', '']); // seen by nobody (match-status.css)
    expect(await later(5)).toBe('30 seconds left.');
    expect(item.el!.querySelector<HTMLElement>('#time-notice')!.hidden).toBe(true);
    expect(await later(4, timed(begun(OPP), Date.now(), { [ME]: { turn: 26, game: 680 }, [OPP]: PLENTY }))).toBe('30 seconds left.');
    expect(await later(4, timed(begun(ME), Date.now(), { [ME]: { turn: 26, game: 680 }, [OPP]: PLENTY }))).toBe('30 seconds left.');
    expect(heard).toEqual(['30 seconds left.']);
    expect(await later(4, timed(begun(ME), Date.now(), { [ME]: { turn: 61, game: 670 }, [OPP]: PLENTY }))).toBe(''); // a turn of their own
    session.phase = 'ended';
    expect(await later(60)).toBe('');
    item.dispose();
  });

  it("is one of the match screen's items, under the opponent's status at the top, and is read aloud", () => {
    expect(Object.values(chromeItems)).toContain(timeNoticeItem);
    expect([timeNoticeItem.slot, timeNoticeItem.order]).toEqual(['top', 20]);
    expect(Object.values(chromeItems).filter((item) => item.slot === 'top').map((item) => item.order).sort((a, b) => a - b)).toEqual([10, 20, 90, 91, 92]);
    const item = mountTimeNotice({ session: { viewerUid: ME, phase: 'playing', state: () => null, serverNow: () => Date.now() } });
    // What is read aloud is a place that is there, and shown, before the words come into it.
    expect([item.el!.getAttribute('role'), item.el!.hidden]).toEqual(['status', false]);
    const box = item.el!.querySelector<HTMLElement>('#time-notice')!;
    expect([box.className, box.hidden, box.textContent]).toEqual(['match-time-notice', true, '']);
    item.dispose();
  });
});
