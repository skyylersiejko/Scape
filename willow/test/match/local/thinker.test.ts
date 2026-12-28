// Where the strong Willow thinks (src/match/local/thinker.ts), how long her driver waits for her, and how strong she
// is on this device (willowLevel.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameAction } from '../../../src/game/actions/types';
import type { GameState } from '../../../src/types';
import { willowsMoves } from '../../../src/game/ai';
import { getPending } from '../../../src/game/pending';
import { applyAction } from '../../../src/game/reducer';
import { LocalController } from '../../../src/match/LocalController';
import { GameClock } from '../../../src/match/local/clock';
import { THINK_MS, Thinker, type Answer, type Question } from '../../../src/match/local/thinker';
import { WILLOW_LEVEL_KEY, readWillowLevel, writeWillowLevel } from '../../../src/match/local/willowLevel';
import { game } from '../../willow/lineage-games';
import { HUMAN, T, WILLOW } from './fakes';

/** A stand-in for her worker: it says what the test lets it say. */
class FakeWorker {
  static readonly all: FakeWorker[] = [];
  onmessage: ((event: MessageEvent<Answer>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  asked: Question[] = [];
  ended = false;
  constructor() { FakeWorker.all.push(this); }
  postMessage(question: Question): void { this.asked.push(question); }
  terminate(): void { this.ended = true; }
  say(moves: readonly GameAction[], done: boolean, id = this.asked.at(-1)!.id): void { this.onmessage?.({ data: { id, moves, done } } as MessageEvent<Answer>); }
  fail(): void { this.onerror?.({ preventDefault: () => {} } as Event); }
}
const make = () => new FakeWorker() as unknown as Worker;
const last = () => FakeWorker.all.at(-1)!;

/** Willow's first main phase in a game where she could do more than one thing. */
function hers(): GameState {
  let found: GameState | null = null;
  game(5, willowsMoves, undefined, (s, uid) => {
    if (!found && uid === WILLOW && getPending(s)?.kind === 'main' && s.phase === 'play1' && willowsMoves(s, uid)[0].t === 'playCard') found = s;
  });
  return found!;
}
const S = hers();
const OWN = willowsMoves(S, WILLOW);
const OTHER: readonly GameAction[] = [{ t: 'advancePhase' }];

beforeEach(() => {
  FakeWorker.all.length = 0;
  vi.useFakeTimers({ now: T });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('where she thinks', () => {
  it('in one worker for the whole game', () => {
    const thinker = new Thinker({ worker: make });
    const done = vi.fn();
    const first = thinker.begin(S, WILLOW, OWN, done);
    expect([first.best, first.done]).toEqual([OWN, false]);
    last().say(OTHER, false);
    expect([first.best, first.done, done.mock.calls.length]).toEqual([OTHER, false, 0]);
    last().say(OTHER, true);
    expect([first.done, done.mock.calls.length]).toEqual([true, 1]);
    thinker.begin(S, WILLOW, OWN, done);
    expect(FakeWorker.all.length).toBe(1);
    thinker.dispose();
    expect(last().ended).toBe(true);
  });

  it('a worker still busy with an old position is ended, and what it says no longer counts', () => {
    const thinker = new Thinker({ worker: make });
    thinker.begin(S, WILLOW, OWN, () => {});
    const old = last();
    const next = thinker.begin(S, WILLOW, OWN, () => {});
    expect([old.ended, FakeWorker.all.length]).toEqual([true, 2]);
    old.say(OTHER, true);
    expect([next.best, next.done]).toEqual([OWN, false]);
  });

  it.each(['no worker starts', 'the worker breaks off'])('on the page in slices where %s', async (where) => {
    const thinker = new Thinker({ worker: where === 'no worker starts' ? () => null : make });
    const done = vi.fn();
    const thought = thinker.begin(S, WILLOW, OWN, done);
    FakeWorker.all[0]?.fail();
    expect(thought.done).toBe(false);
    await vi.runAllTimersAsync();
    expect([thought.done, done.mock.calls.length]).toEqual([true, 1]);
    expect(applyAction(S, WILLOW, thought.best[0], { now: T, online: false }).ok).toBe(true);
  });

  it('stops on the page too', () => {
    const thinker = new Thinker({ worker: () => null });
    thinker.begin(S, WILLOW, OWN, () => {});
    thinker.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("her driver, while she thinks", () => {
  /** The game at S with a strong Willow. */
  function open(level: 'strong' | 'normal' | null = 'strong', state = S) {
    vi.stubGlobal('Worker', FakeWorker);
    const ctl = new LocalController(state, HUMAN, { now: () => Date.now(), ...(level && { level }) });
    const made: Array<{ action: GameAction; at: number }> = [];
    ctl.subscribe(({ move }) => { if (move?.by === WILLOW) made.push({ action: move.action, at: Date.now() - T }); });
    const driver = ctl.startWillow(new GameClock());
    return { ctl, driver, made };
  }
  /** When she moves by herself. */
  async function usual(): Promise<number> {
    const { ctl, made } = open('normal');
    await vi.advanceTimersByTimeAsync(3000);
    ctl.dispose();
    vi.setSystemTime(T);
    return made[0].at;
  }

  it('normal, and where nobody may choose: she plays as she always has, and thinks about nothing', async () => {
    for (const level of ['normal', null] as const) {
      const { ctl, made } = open(level);
      await vi.advanceTimersByTimeAsync(3000);
      expect(made[0].action).toEqual(OWN[0]);
      ctl.dispose();
    }
    expect(FakeWorker.all).toEqual([]);
  });

  it('a thought that is ready in time costs no time', async () => {
    const at = await usual();
    const { made } = open();
    last().say(OTHER, true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(made[0]).toEqual({ action: OTHER[0], at });
  });

  it('she plays as soon as a late thought is ready', async () => {
    const at = await usual();
    const { made } = open();
    await vi.advanceTimersByTimeAsync(at + 100);
    expect(made).toEqual([]);
    last().say(OTHER, true);
    expect(made[0]).toEqual({ action: OTHER[0], at: at + 100 });
  });

  it('after THINK_MS she plays the best she has proved', async () => {
    const { made } = open();
    last().say(OTHER, false);
    await vi.advanceTimersByTimeAsync(THINK_MS - 1);
    expect(made).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(made[0]).toEqual({ action: OTHER[0], at: THINK_MS });
  });

  it('a thought that is through waits with her while the game stands still', async () => {
    const { driver, made } = open();
    last().say(OTHER, true);
    driver.pause();
    await vi.advanceTimersByTimeAsync(5000);
    expect(made).toEqual([]);
    driver.resume();
    await vi.advanceTimersByTimeAsync(3000);
    expect([made[0].action, FakeWorker.all.length > 0 && FakeWorker.all[0].asked[0].own]).toEqual([OTHER[0], OWN]);
  });

  it('a pause stops an unfinished thought, and it begins anew when the game goes on, with all its time', async () => {
    const { ctl, driver, made } = open();
    const before = last();
    driver.pause();
    expect(before.ended).toBe(true);
    // Whatever moves meanwhile (a setting), she doesn't think while the game stands still.
    driver.next();
    await vi.advanceTimersByTimeAsync(5000);
    expect([made.length, FakeWorker.all.length]).toEqual([0, 1]);
    driver.resume();
    expect(FakeWorker.all.length).toBe(2);
    before.say(OTHER, true); // too late: nobody asks this one any more
    last().say(OTHER, false);
    await vi.advanceTimersByTimeAsync(THINK_MS - 1);
    expect(made).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(made[0]).toEqual({ action: OTHER[0], at: 5000 + THINK_MS });
    ctl.dispose();
  });

  it('a thought that the time limit cut short ends with the game, when her move ends it', async () => {
    const { ctl } = open();
    const asked = last();
    asked.say([{ t: 'concede' }], false);
    await vi.advanceTimersByTimeAsync(THINK_MS);
    expect([ctl.state.winner, asked.ended, FakeWorker.all.length, vi.getTimerCount()]).toEqual([HUMAN, true, 1, 0]);
  });

  it('keeps her worker through a move of several parts, and thinks once it is made', async () => {
    let attack: GameState | null = null;
    game(5, willowsMoves, undefined, (s, uid) => { if (!attack && uid === WILLOW && willowsMoves(s, uid).length > 1) attack = s; });
    const { made } = open('strong', attack!);
    last().say(willowsMoves(attack!, WILLOW), true);
    await vi.advanceTimersByTimeAsync(1200);
    expect(made.length).toBeGreaterThan(1);
    expect(FakeWorker.all.length).toBe(1);
  });

  it('leaving the game ends the worker and every timer', () => {
    const { ctl } = open();
    ctl.dispose();
    expect([last().ended, vi.getTimerCount()]).toEqual([true, 0]);
  });
});

describe('how strong she is on this device', () => {
  const store = (kept: Record<string, string> = {}) => ({ kept, getItem: (k: string) => kept[k] ?? null, setItem: (k: string, v: string) => { kept[k] = v; }, removeItem: (k: string) => { delete kept[k]; }, keys: () => Object.keys(kept) });
  it('strong at first, then as chosen last', () => {
    const s = store();
    expect(readWillowLevel(s)).toBe('strong');
    writeWillowLevel('normal', s);
    expect([readWillowLevel(s), s.kept[WILLOW_LEVEL_KEY]]).toEqual(['normal', 'normal']);
    expect(readWillowLevel(store({ [WILLOW_LEVEL_KEY]: 'nonsense' }))).toBe('strong');
  });
  it('a blocked store keeps it until the page is closed', () => {
    const blocked = { ...store(), setItem: () => { throw new Error('blocked'); } };
    writeWillowLevel('normal', blocked);
    expect(readWillowLevel(blocked)).toBe('normal');
    writeWillowLevel('strong', store());
  });
});
