// Willow's driver without a page: her turn and her answers, the player's clock, the pause, and
// the end of a game. It works on the controller alone, so this file runs in plain node on purpose.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../../src/types';
import type { GameAction } from '../../../src/game/actions/types';
import { ANCIENTS } from '../../../src/game/constants';
import { getPlayerState, makeInstance } from '../../../src/game/engine';
import { EARLY_AUTO_MS, getPending } from '../../../src/game/pending';
import { LocalController } from '../../../src/match/LocalController';
import { GameClock } from '../../../src/match/local/clock';
import { WILLOW_UID } from '../../../src/match/local/WillowDriver';
import { WILLOW, HUMAN, T, genesis, withPlayer } from './fakes';

const willow = vi.hoisted(() => ({ decide: null as null | (() => never), chosen: [] as unknown[][] }));
vi.mock('../../../src/game/ai', async (original) => {
  const real = await original<typeof import('../../../src/game/ai')>();
  return {
    ...real,
    willowsMoves: (...args: Parameters<typeof real.willowsMoves>) => (willow.decide ?? real.willowsMoves)(...args),
    // Her choice with a lineage: as she makes it, and noted; each one is said to be a lesson she played.
    willowsChoice: (...args: Parameters<typeof real.willowsChoice>) => {
      willow.chosen.push(args);
      const own = real.willowsMoves(args[0], args[1]);
      return { moves: own, lesson: { k: 'k|test', m: 'k:-', own } };
    },
  };
});

const cards = (defId: string, n: number, from: number): CardInstance[] =>
  Array.from({ length: n }, (_, i) => makeInstance(defId, `c${from + i}`));

/**
 * Both Ancients chosen through the reducer, then (test setup) `turn` at `phase` with priority, both hands
 * and boards empty, and no Ancient left: each test gives what it is about.
 */
function table(turn: string, phase: GameState['phase']): GameState {
  const ctl = new LocalController(genesis(), HUMAN, { now: () => T });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, WILLOW);
  let s: GameState = { ...ctl.state, currentTurn: turn, priorityPlayer: turn, phase, combatStep: 'none', turnNumber: 4, p1TurnCount: 2, p2TurnCount: 2 };
  for (const uid of [HUMAN, WILLOW]) s = withPlayer(s, uid, (ps) => ({ ...ps, hand: [], battlefield: [], ancient: null, deck: cards('cancel', 9, uid === WILLOW ? 9400 : 9420) }));
  return s;
}

/** A game on `state` with Willow at the table. `moves`: who made which move, and when. */
function open(state: GameState) {
  const ctl = new LocalController(state, HUMAN, { now: () => Date.now() });
  const moves: Array<{ by: string; t: GameAction['t']; at: number }> = [];
  ctl.subscribe(({ move }) => { moves.push({ by: move!.by, t: move!.action.t, at: Date.now() - T }); });
  const driver = ctl.startWillow(new GameClock());
  return {
    ctl, driver, moves,
    act: (action: GameAction) => ctl.actNow(action).ok,
    by: (uid: string) => moves.filter((m) => m.by === uid).map((m) => m.t),
    /** What the game waits for from the player. */
    mine: () => { const wait = getPending(ctl.state); return wait?.actors[0] === HUMAN ? wait.kind : null; },
    /** Milliseconds left on the countdown; null when there is none. */
    left: () => (driver.countdown ? driver.countdown.at - Date.now() : null),
  };
}
type Table = ReturnType<typeof open>;

/** Willow's turn with a Merfolk to attack with; the player has a Merfolk to block with, and an Ignite. */
function blockingTable(): GameState {
  const s = withPlayer(table(WILLOW, 'replenish'), WILLOW, (ps) => ({ ...ps, battlefield: cards('merfolk', 1, 9200) }));
  return withPlayer(s, HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000), battlefield: cards('merfolk', 1, 9010) }));
}

/** Runs the clock in steps of 50 ms until `there` is so, 20 s at most. */
async function until(there: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !there(); i++) await vi.advanceTimersByTimeAsync(50);
  expect(there()).toBe(true);
}

/** Willow goes into combat. The player holds an Ignite, so their window before her attackers waits for them: they pass it. */
async function passBeforeHerAttack(game: Table): Promise<void> {
  await until(() => game.mine() === 'respond');
  expect([game.ctl.state.phase, game.ctl.state.combatStep]).toEqual(['combat', 'pre']);
  expect(game.act({ t: 'passPriority' })).toBe(true);
}

/** The player's turn, an Ignite on Willow just cast, and her think time and pass behind it. */
async function playerWaitingOnStack(): Promise<Table> {
  const game = open(withPlayer(table(HUMAN, 'play1'), HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000) })));
  expect(game.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' })).toBe(true);
  await vi.advanceTimersByTimeAsync(1200);
  expect(game.by(WILLOW)).toEqual(['passPriority']);
  expect(game.mine()).toBe('stack');
  return game;
}

beforeEach(() => {
  willow.decide = null;
  willow.chosen = [];
  vi.useFakeTimers({ now: T });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Willow\'s driver: she plays', () => {
  it('runs in plain node', () => {
    expect(typeof document).toBe('undefined');
  });

  it('chooses her Ancient by chance as soon as the game is there, and leaves the player all the time they like for theirs', async () => {
    vi.mocked(Math.random).mockReturnValue(0.999);
    const { ctl, driver } = open(genesis());
    await vi.advanceTimersByTimeAsync(0);
    expect(getPlayerState(ctl.state, WILLOW).ancient?.defId).toBe(ANCIENTS[ANCIENTS.length - 1]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([getPlayerState(ctl.state, HUMAN).ancient, ctl.state.aborted, driver.countdown]).toEqual([null, undefined, null]);
  });

  it('plays her turn to the end, waits for the player before the damage, and hands the turn over', async () => {
    const s = withPlayer(table(WILLOW, 'replenish'), WILLOW, (ps) => ({ ...ps, hand: cards('landscape', 1, 9100), battlefield: cards('merfolk', 1, 9200) }));
    const game = open(s);
    const wp = getPlayerState(s, HUMAN).willPower;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(game.by(WILLOW)).toEqual(['advancePhase', 'advancePhase', 'playCard', 'advancePhase', 'advancePhase', 'advancePhase', 'declareAttackers', 'advancePhase', 'passPriority']);
    expect(game.mine()).toBe('predamage');
    expect(getPlayerState(game.ctl.state, HUMAN).willPower).toBe(wp);
    game.act({ t: 'passPriority' });
    await until(() => game.ctl.state.currentTurn === HUMAN);
    expect(getPlayerState(game.ctl.state, HUMAN).willPower).toBe(wp - 2);
  });

  it('stops where the player may answer, and is asked again: two cards are two decisions', async () => {
    const game = open(withPlayer(table(WILLOW, 'play1'), WILLOW, (ps) => ({ ...ps, hand: cards('merfolk', 2, 9100), battlefield: cards('landscape', 4, 9200) })));
    await vi.advanceTimersByTimeAsync(400);
    expect([game.by(WILLOW), game.mine()]).toEqual([['playCard'], 'stack']);
    game.act({ t: 'passPriority' });
    await vi.advanceTimersByTimeAsync(1_200);
    expect([game.by(WILLOW), game.mine()]).toEqual([['playCard', 'playCard'], 'stack']);
    game.act({ t: 'passPriority' });
    await vi.advanceTimersByTimeAsync(1_200);
    expect([game.by(WILLOW), game.ctl.state.stack, getPlayerState(game.ctl.state, WILLOW).battlefield.length]).toEqual([['playCard', 'playCard', 'passPriority'], [], 6]);
  });

  it('strikes her final blow after her think time, and the blow decides the game', async () => {
    let s = withPlayer(table(WILLOW, 'play1'), WILLOW, (ps) => ({ ...ps, willPower: 0, hand: cards('ignite', 1, 9300), battlefield: cards('landscape', 1, 9200) }));
    s = withPlayer(s, HUMAN, (ps) => ({ ...ps, willPower: 2 }));
    const game = open({ ...s, finalBlow: { uid: WILLOW_UID, both: false } });
    await vi.advanceTimersByTimeAsync(1199);
    expect(game.by(WILLOW)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(game.by(WILLOW)).toEqual(['sacrificeLandscape', 'playCard']);
    // She passes over her own blow; the player may answer, and passes.
    await vi.advanceTimersByTimeAsync(1200);
    expect(game.mine()).toBe('stack');
    game.act({ t: 'passPriority' });
    expect([game.ctl.state.winner, game.ctl.state.endReason]).toEqual([WILLOW, 'finalBlow']);
  });

  it('once her attack has won she does nothing more, and nothing is left running', async () => {
    const s = withPlayer(table(WILLOW, 'replenish'), WILLOW, (ps) => ({ ...ps, battlefield: cards('merfolk', 1, 9210) }));
    const game = open(withPlayer(s, HUMAN, (ps) => ({ ...ps, willPower: 2 })));
    await until(() => game.mine() === 'predamage');
    game.act({ t: 'passPriority' });
    await until(() => !!game.ctl.state.winner); // She has the damage to choose.
    expect([game.ctl.state.winner, game.by(WILLOW).at(-1), vi.getTimerCount()]).toEqual([WILLOW, 'chooseDamageMode', 0]);
  });

  it.each([
    ['breaks off in an error', () => { throw new Error('broken'); }],
    ['wants nothing at all', () => [] as never],
    ['wants what the game refuses', () => [{ t: 'playCard', cardId: 'nothing' }] as never],
  ] as const)('where her thinking %s, the rules\' own default is made in her name: the game goes on', async (_name, decide) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    willow.decide = decide;
    const game = open(withPlayer(table(WILLOW, 'replenish'), WILLOW, (ps) => ({ ...ps, battlefield: cards('merfolk', 1, 9210) })));
    await until(() => game.mine() === 'predamage');
    game.act({ t: 'passPriority' });
    await until(() => game.ctl.state.currentTurn === HUMAN);
    expect(new Set(game.by(WILLOW))).toEqual(new Set(['claimTimeout']));

    const answer = open(withPlayer(table(HUMAN, 'play1'), HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000) })));
    answer.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' });
    await until(() => answer.mine() === 'stack');
    answer.act({ t: 'passPriority' });
    expect([answer.ctl.state.stack.length, getPlayerState(answer.ctl.state, WILLOW).willPower]).toEqual([0, 23]);
  });

  it('hands priority back that she shouldn\'t have', async () => {
    const game = open({ ...table(HUMAN, 'play1'), priorityPlayer: WILLOW });
    await vi.advanceTimersByTimeAsync(1_200);
    expect([game.by(WILLOW), game.ctl.state.priorityPlayer]).toEqual([['passPriority'], HUMAN]);
  });
});

describe('Willow\'s driver: the player\'s time', () => {
  it('is 30 s over a stack, then it is claimed for them', async () => {
    const game = await playerWaitingOnStack();
    expect([game.left(), game.driver.countdown!.actors]).toEqual([30_000, [HUMAN]]);
    const wp = getPlayerState(game.ctl.state, WILLOW).willPower;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(game.ctl.state.stack).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(game.by(HUMAN)).toEqual(['playCard', 'claimTimeout']);
    expect([game.ctl.state.stack.length, getPlayerState(game.ctl.state, WILLOW).willPower]).toEqual([0, wp - 2]);
  });

  it('runs in their own turn: a second each through replenish and draw, where nothing is counted down, then 30 s', async () => {
    const game = open(withPlayer(table(HUMAN, 'replenish'), HUMAN, (ps) => ({ ...ps, deck: cards('landscape', 5, 9600), battlefield: cards('merfolk', 1, 9010) })));
    for (const phase of ['replenish', 'draw'] as const) {
      expect([game.ctl.state.phase, game.driver.countdown]).toEqual([phase, null]);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect([game.ctl.state.phase, game.left()]).toEqual(['play1', 30_000]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect([game.by(HUMAN), game.ctl.state.phase]).toEqual([['advancePhase', 'advancePhase', 'claimTimeout'], 'combat']);
  });

  it('counts down Willow\'s answers too, and not the moves of her own turn', async () => {
    const game = open(withPlayer(table(HUMAN, 'play1'), HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000) })));
    game.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' });
    expect([game.left(), game.driver.countdown!.actors]).toEqual([1_200, [WILLOW]]);
    expect(open(table(WILLOW, 'play1')).driver.countdown).toBeNull();
  });

  it('a pause keeps what was left of it, however long it lasts', async () => {
    const game = await playerWaitingOnStack();
    await vi.advanceTimersByTimeAsync(10_000);
    game.driver.pause();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([game.ctl.state.stack.length, game.by(HUMAN)]).toEqual([1, ['playCard']]);
    game.driver.resume();
    expect(game.left()).toBe(20_000);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(game.ctl.state.stack).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(game.by(HUMAN)).toEqual(['playCard', 'claimTimeout']);
  });

  it('after a pause in the last second there is a whole one left', async () => {
    const game = await playerWaitingOnStack();
    await vi.advanceTimersByTimeAsync(29_900);
    game.driver.pause();
    game.driver.resume();
    expect(game.left()).toBe(1_000);
  });

  it('an answer ends it, and both pass again before anything happens', async () => {
    const waiting = await playerWaitingOnStack();
    // Test setup: an Ignite in the yard, and a landscape to pay for it.
    const game = open(withPlayer(waiting.ctl.state, HUMAN, (ps) => ({ ...ps, yard: cards('ignite', 1, 9020), battlefield: cards('landscape', 1, 9030) })));
    const wp = getPlayerState(game.ctl.state, WILLOW).willPower;
    expect(game.act({ t: 'study', yardSpellId: 'c9020', sacrificeIds: ['c9030'], target: 'opponent' })).toBe(true);
    expect(game.mine()).toBeNull();
    await vi.advanceTimersByTimeAsync(1200);
    expect([game.by(WILLOW), game.mine(), game.ctl.state.stack.length, game.left()]).toEqual([['passPriority'], 'stack', 2, 30_000]);
    game.act({ t: 'passPriority' });
    expect([game.ctl.state.stack.length, getPlayerState(game.ctl.state, WILLOW).willPower]).toEqual([0, wp - 6]); // 1 more for the other, each
  });

  it.each([
    ['in the middle of it', 12_000],
    ['at once', 0],
  ] as const)('a spell cast while blocking, %s: it is played out, and the blocks go on with their whole time', async (_name, later) => {
    const game = open(blockingTable());
    await passBeforeHerAttack(game);
    await until(() => game.mine() === 'blocks');
    await vi.advanceTimersByTimeAsync(later);
    const wp = getPlayerState(game.ctl.state, WILLOW).willPower;
    expect(game.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' })).toBe(true);
    await until(() => game.mine() === 'stack');
    expect(game.by(WILLOW).at(-1)).toBe('passPriority');
    game.act({ t: 'passPriority' });
    expect([game.ctl.state.stack.length, getPlayerState(game.ctl.state, WILLOW).willPower]).toEqual([0, wp - 2]);
    expect([game.mine(), game.left()]).toEqual(['blocks', 30_000]);

    expect(game.act({ t: 'declareBlockers', pairs: [['c9010', 'c9200']] })).toBe(true);
    expect(game.mine()).toBe('blocks');
    game.act({ t: 'finishBlocks' });
    await until(() => game.mine() === 'predamage');
    expect(getPlayerState(game.ctl.state, HUMAN).blockers).toEqual({ c9010: 'c9200' });
  });

  it('every move that leaves the window open gives the whole time again: a blocker, an Ancient, a landscape given up', async () => {
    const game = open(withPlayer(blockingTable(), HUMAN, (ps) => ({
      ...ps, ancient: makeInstance('nest_of_swarm', 'c9500'), battlefield: [...ps.battlefield, ...cards('landscape', 2, 9020)],
    })));
    await passBeforeHerAttack(game);
    await until(() => game.mine() === 'blocks');
    for (const move of [{ t: 'declareBlockers', pairs: [['c9010', 'c9200']] }, { t: 'useAncient' }, { t: 'sacrificeLandscape', cardId: 'c9020' }] as GameAction[]) {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(game.act(move), move.t).toBe(true);
      expect([game.mine(), game.left()], move.t).toEqual(['blocks', 30_000]);
    }
    await vi.advanceTimersByTimeAsync(29_999);
    expect(game.ctl.state.combatStep).toBe('blocks');
    await vi.advanceTimersByTimeAsync(1);
    expect(game.ctl.state.combatStep).toBe('pre-damage');
  });

  it.each(['blocks', 'predamage', 'stack'] as const)('Cavern of the See at %s: who doesn\'t choose has the card chosen for them, and then their window again', async (kind) => {
    const cavern = (s: GameState) => withPlayer(withPlayer(s, WILLOW, (ps) => ({ ...ps, hand: cards('landscape', 2, 9110) })), HUMAN, (ps) => ({ ...ps, ancient: makeInstance('cavern_of_the_see', 'c9500') }));
    const s = kind === 'stack' ? withPlayer(table(HUMAN, 'play1'), HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000) }))
      : kind === 'blocks' ? blockingTable() : withPlayer(blockingTable(), HUMAN, (ps) => ({ ...ps, battlefield: [] }));
    const game = open(cavern(s));
    if (kind === 'stack') game.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' });
    else await passBeforeHerAttack(game);
    await until(() => game.mine() === kind);
    expect(game.act({ t: 'useAncient' })).toBe(true);
    expect(game.mine()).toBe('recycle');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(game.by(HUMAN).at(-1)).toBe('claimTimeout');
    expect([game.mine(), game.left()]).toEqual([kind, 30_000]);
  });

  it('before her attackers the player may answer: with a spell in hand the window waits for them, and what they cast resolves before she attacks', async () => {
    const game = open(blockingTable());
    await until(() => game.mine() === 'respond');
    expect(game.ctl.state.combatStep).toBe('pre');
    await vi.advanceTimersByTimeAsync(20_000);
    expect([game.mine(), game.by(HUMAN)]).toEqual(['respond', []]);
    const wp = getPlayerState(game.ctl.state, WILLOW).willPower;
    expect(game.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' })).toBe(true);
    await until(() => game.mine() === 'stack');
    expect(game.act({ t: 'passPriority' })).toBe(true);
    expect([game.ctl.state.stack.length, getPlayerState(game.ctl.state, WILLOW).willPower, game.ctl.state.combatStep]).toEqual([0, wp - 2, 'pre']);
    expect(getPlayerState(game.ctl.state, WILLOW).attackers).toEqual([]);
    // She steps on again, and with nothing left to play the player's window goes by itself.
    await until(() => game.mine() === 'blocks');
    expect(game.by(HUMAN)).toEqual(['playCard', 'passPriority', 'passPriority']);
    expect(getPlayerState(game.ctl.state, WILLOW).attackers).toEqual(['c9200']);
  });

  it('with nothing to answer, the player\'s window before her attackers goes by itself in a moment, with no countdown', async () => {
    const game = open(withPlayer(table(WILLOW, 'replenish'), WILLOW, (ps) => ({ ...ps, battlefield: cards('merfolk', 1, 9200) })));
    await until(() => game.mine() === 'respond');
    expect([game.ctl.state.combatStep, game.driver.countdown, game.by(HUMAN)]).toEqual(['pre', null, []]);
    await vi.advanceTimersByTimeAsync(EARLY_AUTO_MS);
    expect(game.by(HUMAN)).toEqual(['passPriority']);
    expect(game.ctl.state.combatStep).not.toBe('pre');
  });

  it('when the player goes into combat, Willow has her answer before the attackers: she thinks for a moment, counted down', async () => {
    const s = withPlayer(table(HUMAN, 'play1'), HUMAN, (ps) => ({ ...ps, battlefield: cards('merfolk', 1, 9010) }));
    const game = open(withPlayer(s, WILLOW, (ps) => ({ ...ps, hand: cards('ignite', 1, 9100) })));
    while (!(game.ctl.state.phase === 'combat' && game.ctl.state.combatStep === 'pre')) expect(game.act({ t: 'advancePhase' })).toBe(true);
    expect(game.mine()).toBe('main');
    expect(game.act({ t: 'advancePhase' })).toBe(true);
    expect([getPending(game.ctl.state), game.left()]).toEqual([{ kind: 'respond', actors: [WILLOW] }, 1_200]);
    await vi.advanceTimersByTimeAsync(1_199);
    expect(game.by(WILLOW)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(game.by(WILLOW)).toHaveLength(1);
    expect(['passPriority', 'playCard']).toContain(game.by(WILLOW)[0]);
  });
});

describe('Willow\'s driver: with the game', () => {
  it('the move that ends the game ends every wait', async () => {
    const game = await playerWaitingOnStack();
    expect(game.act({ t: 'concede' })).toBe(true);
    expect([game.driver.countdown, vi.getTimerCount()]).toEqual([null, 0]);
  });

  it('sits still through a pause, also when it comes in her turn or with a move, and goes on afterwards', async () => {
    const game = open(table(WILLOW, 'replenish'));
    game.driver.pause();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(game.moves).toEqual([]);
    game.driver.resume();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(game.by(WILLOW)).toEqual(['advancePhase', 'advancePhase']);

    // A phase stop comes with the move that reaches it.
    const stopped = open(table(HUMAN, 'replenish'));
    stopped.ctl.subscribe(() => { if (stopped.ctl.state.phase === 'draw') stopped.driver.pause(); });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped.ctl.state.phase).toBe('draw');
    stopped.driver.resume();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopped.ctl.state.phase).toBe('play1');
  });

  it('a game that is closed in the middle of her turn goes no further, and nothing is left running', async () => {
    const game = open(withPlayer(table(WILLOW, 'replenish'), WILLOW, (ps) => ({ ...ps, hand: cards('landscape', 3, 9100) })));
    await vi.advanceTimersByTimeAsync(1_100);
    const before = game.by(WILLOW);
    expect(before.length).toBeGreaterThan(2);
    game.ctl.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(game.by(WILLOW)).toEqual(before);
  });

  it('starts nothing for a game that is already over', () => {
    open({ ...table(HUMAN, 'play1'), winner: HUMAN, endReason: 'life' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a game has one driver: starting again ends the one before', () => {
    const { ctl } = open(table(HUMAN, 'play1'));
    ctl.startWillow(new GameClock());
    expect(vi.getTimerCount()).toBe(1);
  });
});

describe("Willow's driver: what she has learned from the player", () => {
  it('without a lineage she plays as always, and no lesson is looked for', async () => {
    const game = open(blockingTable());
    await passBeforeHerAttack(game);
    await until(() => game.by(WILLOW).includes('declareAttackers'));
    expect(willow.chosen).toEqual([]);
  });

  it("with one she makes her choice by it, plays the choice's moves, and tells the game's tape which lesson she played", async () => {
    const lineage = { e000: { k: 'k|test', m: 'k:-', n: 1, g: 3, u: 0, at: 1 } };
    const played = vi.fn();
    const ctl = new LocalController(blockingTable(), HUMAN, { now: () => Date.now(), willow: { lineage, played } });
    ctl.startWillow(new GameClock());
    const theirs: string[] = [];
    ctl.subscribe(({ move }) => { if (move?.by === WILLOW) theirs.push(move.action.t); });
    await until(() => getPending(ctl.state)?.kind === 'respond' && getPending(ctl.state)?.actors[0] === HUMAN);
    ctl.actNow({ t: 'passPriority' });
    await until(() => theirs.includes('declareAttackers'));
    expect(willow.chosen.length).toBeGreaterThan(0);
    expect(willow.chosen.every(([, uid, l]) => uid === WILLOW_UID && l === lineage)).toBe(true);
    expect(played).toHaveBeenCalledTimes(willow.chosen.length);
    const [before, by, moves, lesson] = played.mock.calls[0];
    expect([typeof before.turnNumber, by, Array.isArray(moves), lesson.k, lesson.m]).toEqual(['number', WILLOW_UID, true, 'k|test', 'k:-']);
  });
});
