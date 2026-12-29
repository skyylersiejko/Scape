// Willow's driver without a page: her turn and her answers, the player's clock, the pause, and
// the end of a game. It works on the controller alone, so this file runs in plain node on purpose.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../../src/types';
import type { GameAction } from '../../../src/game/actions/types';
import { ANCIENTS } from '../../../src/game/constants';
import { getPlayerState, makeInstance } from '../../../src/game/engine';
import { EARLY_AUTO_MS, getPending } from '../../../src/game/pending';
import { AUTO_PASS_DELAY_MS, QUIET_PASS_DELAY_MS, writeAutoPass } from '../../../src/match/autoPassSetting';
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
 * and boards empty, and no Ancient left: each test gives what it is about. What is drawn is of no use to anybody:
 * a Pondus costs five landscapes.
 */
function table(turn: string, phase: GameState['phase']): GameState {
  const ctl = new LocalController(genesis(), HUMAN, { now: () => T });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, WILLOW);
  let s: GameState = { ...ctl.state, currentTurn: turn, priorityPlayer: turn, phase, combatStep: 'none', turnNumber: 4, p1TurnCount: 2, p2TurnCount: 2 };
  for (const uid of [HUMAN, WILLOW]) s = withPlayer(s, uid, (ps) => ({ ...ps, hand: [], battlefield: [], ancient: null, deck: cards('pondus', 9, uid === WILLOW ? 9400 : 9420) }));
  return s;
}

/** A game on `state` with Willow at the table. `moves`: who made which move, and when. `told`: the passes that the game said it would make. */
function open(state: GameState) {
  const ctl = new LocalController(state, HUMAN, { now: () => Date.now() });
  const moves: Array<{ by: string; t: GameAction['t']; at: number }> = [];
  ctl.subscribe(({ move }) => { moves.push({ by: move!.by, t: move!.action.t, at: Date.now() - T }); });
  const told: number[] = [];
  const driver = ctl.startWillow(new GameClock(), (pass) => {
    told.push(Date.now() - T);
    pass();
  });
  return {
    ctl, driver, moves, told,
    act: (action: GameAction) => ctl.actNow(action).ok,
    by: (uid: string) => moves.filter((m) => m.by === uid).map((m) => m.t),
    step: () => (ctl.state.phase === 'combat' ? ctl.state.combatStep : ctl.state.phase),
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

/** The player passes in every window that waits for them, until the one of `step`. */
async function passUntil(game: Table, step: string): Promise<void> {
  for (;;) {
    await until(() => game.mine() !== null);
    if (game.step() === step) return;
    expect(game.act({ t: 'passPriority' })).toBe(true);
  }
}

/** Willow's turn, and her Merfolk on the stack. She has passed over it, and the player holds an Ignite, so it waits for them. */
async function herCardOnTheStack(edit: (ps: GameState['p1State']) => GameState['p1State'] = (ps) => ps): Promise<Table> {
  const s = withPlayer(table(WILLOW, 'play1'), WILLOW, (ps) => ({ ...ps, hand: cards('merfolk', 1, 9100), battlefield: cards('landscape', 2, 9200) }));
  const game = open(withPlayer(s, HUMAN, (ps) => edit({ ...ps, hand: cards('ignite', 1, 9000) })));
  await vi.advanceTimersByTimeAsync(400 + QUIET_PASS_DELAY_MS);
  expect([game.by(WILLOW), game.mine()]).toEqual([['playCard', 'passPriority'], 'stack']);
  return game;
}

beforeEach(() => {
  willow.decide = null;
  willow.chosen = [];
  writeAutoPass({ on: true, explained: true });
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

  it('plays her turn to the end, waits for the player where they have an answer, and hands the turn over', async () => {
    const s = withPlayer(table(WILLOW, 'replenish'), WILLOW, (ps) => ({ ...ps, hand: cards('landscape', 1, 9100), battlefield: cards('merfolk', 1, 9200) }));
    const game = open(withPlayer(s, HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000) })));
    const wp = getPlayerState(s, HUMAN).willPower;
    const stops: string[] = [];
    const theirTurn = () => game.ctl.state.currentTurn === HUMAN;
    for (;;) {
      await until(() => theirTurn() || (game.mine() !== null && game.left() !== null));
      if (theirTurn()) break;
      stops.push(`${game.step()} ${getPlayerState(game.ctl.state, HUMAN).willPower}`);
      game.act({ t: 'passPriority' });
    }
    // Every step passes both players. What stops there is where an Ignite counts: before the attackers, before the damage, and as her turn ends.
    expect(stops).toEqual([`pre ${wp}`, `pre-damage ${wp}`, `end ${wp - 2}`]);
    expect(game.by(WILLOW)).toEqual([
      'advancePhase', // replenish
      'passPriority', // draw
      'playCard', 'advancePhase',
      'passPriority', // before the attackers
      'declareAttackers', 'advancePhase',
      'passPriority', // the attack is declared; nobody can block it
      'chooseDamageMode', 'passPriority',
      'passPriority', // after the damage
      'advancePhase', // play 2
      'passPriority', // end
    ]);
  });

  it('stops where the player may answer, and is asked again: two cards are two decisions', async () => {
    const s = withPlayer(table(WILLOW, 'play1'), WILLOW, (ps) => ({ ...ps, hand: cards('merfolk', 2, 9100), battlefield: cards('landscape', 4, 9200) }));
    const game = open(withPlayer(s, HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000) })));
    for (const played of [1, 2]) {
      await vi.advanceTimersByTimeAsync(400 + QUIET_PASS_DELAY_MS); // the card, and her own pass over it
      expect([game.by(WILLOW), game.mine()]).toEqual([Array(played).fill(['playCard', 'passPriority']).flat(), 'stack']);
      game.act({ t: 'passPriority' });
      expect([game.ctl.state.stack, getPlayerState(game.ctl.state, WILLOW).battlefield.length]).toEqual([[], 4 + played]);
    }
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
    // Deadly damage is coming: no auto-pass, though the player has no answer.
    await until(() => game.mine() === 'predamage');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(game.mine()).toBe('predamage');
    game.act({ t: 'passPriority' });
    expect([game.ctl.state.winner, game.by(WILLOW).slice(-2), vi.getTimerCount()]).toEqual([WILLOW, ['chooseDamageMode', 'passPriority'], 0]);
  });

  it.each([
    ['breaks off in an error', () => { throw new Error('broken'); }],
    ['wants nothing at all', () => [] as never],
    ['wants what the game refuses', () => [{ t: 'playCard', cardId: 'nothing' }] as never],
  ] as const)('where her thinking %s, the rules\' own default is made in her name: the game goes on', async (_name, decide) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    willow.decide = decide;
    const game = open(withPlayer(table(WILLOW, 'replenish'), WILLOW, (ps) => ({ ...ps, battlefield: cards('merfolk', 1, 9210) })));
    await until(() => game.ctl.state.currentTurn === HUMAN);
    expect(new Set(game.by(WILLOW))).toEqual(new Set(['claimTimeout']));
    expect(new Set(game.by(HUMAN))).toEqual(new Set(['passPriority']));

    const answer = open(withPlayer(table(HUMAN, 'play1'), HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000) })));
    answer.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' });
    await until(() => answer.ctl.state.stack.length === 0);
    expect([answer.by(WILLOW), getPlayerState(answer.ctl.state, WILLOW).willPower]).toEqual([['claimTimeout'], 23]);
  });

  it('her Grow over a card that still waits: she chooses her new Ancient after a moment, and only then does the game go on', async () => {
    const s = withPlayer(table(HUMAN, 'play1'), WILLOW, (ps) => ({ ...ps, hand: cards('grow', 1, 9100), deck: cards('landscape', 3, 9400) }));
    const game = open(withPlayer(s, HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000) })));
    game.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' });
    game.act({ t: 'passPriority' });
    expect(game.ctl.actNow({ t: 'playCard', cardId: 'c9100' }, WILLOW).ok).toBe(true);
    game.ctl.actNow({ t: 'passPriority' }, WILLOW);
    game.act({ t: 'passPriority' });
    expect([getPending(game.ctl.state), game.ctl.state.stack.length, game.left()]).toEqual([{ kind: 'newAncient', actors: [WILLOW] }, 1, 1_200]);
    expect(game.act({ t: 'passPriority' })).toBe(false);
    await vi.advanceTimersByTimeAsync(1_200);
    expect([getPlayerState(game.ctl.state, WILLOW).ancient?.defId, game.mine(), game.ctl.state.stack.length]).toEqual(['nest_of_swarm', 'stack', 1]);
  });

  it('hands priority back that she shouldn\'t have', async () => {
    const game = open({ ...table(HUMAN, 'play1'), priorityPlayer: WILLOW });
    await vi.advanceTimersByTimeAsync(1_200);
    expect([game.by(WILLOW), game.ctl.state.priorityPlayer]).toEqual([['passPriority'], HUMAN]);
  });
});

describe('Willow\'s driver: the player\'s time', () => {
  it('is 30 s over a stack, then it is claimed for them', async () => {
    const game = await herCardOnTheStack();
    expect([game.left(), game.driver.countdown!.actors]).toEqual([30_000, [HUMAN]]);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(game.ctl.state.stack).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(game.by(HUMAN)).toEqual(['claimTimeout']);
    expect([game.ctl.state.stack.length, getPlayerState(game.ctl.state, WILLOW).battlefield.length]).toEqual([0, 3]);
  });

  it('runs in their own turn: a second each through replenish and draw, where nothing is counted down, then 30 s', async () => {
    const game = open(withPlayer(table(HUMAN, 'replenish'), HUMAN, (ps) => ({ ...ps, deck: cards('landscape', 5, 9600), battlefield: cards('merfolk', 1, 9010) })));
    for (const phase of ['replenish', 'draw'] as const) {
      expect([game.ctl.state.phase, game.driver.countdown]).toEqual([phase, null]);
      await vi.advanceTimersByTimeAsync(EARLY_AUTO_MS);
    }
    await vi.advanceTimersByTimeAsync(QUIET_PASS_DELAY_MS); // Willow passes in the draw step too
    expect([game.ctl.state.phase, game.left()]).toEqual(['play1', 30_000]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(game.by(HUMAN)).toEqual(['advancePhase', 'passPriority', 'claimTimeout']);
    await vi.advanceTimersByTimeAsync(QUIET_PASS_DELAY_MS);
    expect(game.step()).toBe('pre');
  });

  it('counts down Willow\'s answers too, and not the moves of her own turn', async () => {
    const game = open(withPlayer(table(HUMAN, 'play1'), HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000) })));
    game.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' });
    game.act({ t: 'passPriority' });
    expect([game.left(), game.driver.countdown!.actors]).toEqual([1_200, [WILLOW]]);
    expect(open(table(WILLOW, 'play1')).driver.countdown).toBeNull();
  });

  it('a pause keeps what was left of it, however long it lasts', async () => {
    const game = await herCardOnTheStack();
    await vi.advanceTimersByTimeAsync(10_000);
    game.driver.pause();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([game.ctl.state.stack.length, game.by(HUMAN)]).toEqual([1, []]);
    game.driver.resume();
    expect(game.left()).toBe(20_000);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(game.ctl.state.stack).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(game.by(HUMAN)).toEqual(['claimTimeout']);
  });

  it('after a pause in the last second there is a whole one left', async () => {
    const game = await herCardOnTheStack();
    await vi.advanceTimersByTimeAsync(29_900);
    game.driver.pause();
    game.driver.resume();
    expect(game.left()).toBe(1_000);
  });

  it('an answer ends it: both pass again, that card alone resolves, and hers has a whole window again', async () => {
    const game = await herCardOnTheStack((ps) => ({ ...ps, yard: cards('ignite', 1, 9020), battlefield: cards('landscape', 1, 9030) }));
    const wp = getPlayerState(game.ctl.state, WILLOW).willPower;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(game.act({ t: 'study', yardSpellId: 'c9020', sacrificeIds: ['c9030'], target: 'opponent' })).toBe(true);
    // Whoever casts keeps priority: another one may follow.
    expect([game.mine(), game.left()]).toEqual(['stack', 30_000]);
    expect(game.act({ t: 'passPriority' })).toBe(true);
    await vi.advanceTimersByTimeAsync(1_200);
    expect([game.ctl.state.stack.length, getPlayerState(game.ctl.state, WILLOW).willPower]).toEqual([1, wp - 2]);
    // The turn player is first over what is left: Willow passes over her Merfolk again.
    expect(game.mine()).toBeNull();
    await vi.advanceTimersByTimeAsync(1_200);
    expect([game.by(WILLOW), game.mine(), game.left()]).toEqual([['playCard', 'passPriority', 'passPriority', 'passPriority'], 'stack', 30_000]);
  });

  it.each([
    ['in the middle of it', 12_000],
    ['at once', 0],
  ] as const)('a spell at her attack, %s: it is played out, and then the blocks have their whole time', async (_name, later) => {
    const game = open(blockingTable());
    await passUntil(game, 'attacked');
    await vi.advanceTimersByTimeAsync(later);
    const wp = getPlayerState(game.ctl.state, WILLOW).willPower;
    expect(game.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' })).toBe(true);
    await until(() => game.mine() === 'blocks');
    expect([game.ctl.state.stack.length, getPlayerState(game.ctl.state, WILLOW).willPower]).toEqual([0, wp - 2]);
    expect(game.left()).toBe(30_000);

    expect(game.act({ t: 'declareBlockers', pairs: [['c9010', 'c9200']] })).toBe(true);
    expect(game.mine()).toBe('blocks');
    game.act({ t: 'finishBlocks' });
    await until(() => game.step() === 'pre-damage');
    expect(getPlayerState(game.ctl.state, HUMAN).blockers).toEqual({ c9010: 'c9200' });
  });

  it('every move that leaves the window open gives the whole time again: an Ancient once she attacks, then a blocker and a landscape given up', async () => {
    const game = open(withPlayer(blockingTable(), HUMAN, (ps) => ({
      ...ps, ancient: makeInstance('nest_of_swarm', 'c9500'), battlefield: [...ps.battlefield, ...cards('landscape', 2, 9020)],
    })));
    await passUntil(game, 'attacked');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(game.act({ t: 'useAncient' })).toBe(true);
    expect([game.mine(), game.left()]).toEqual(['respond', 30_000]);
    await passUntil(game, 'blocks');
    for (const move of [{ t: 'declareBlockers', pairs: [['c9010', 'c9200']] }, { t: 'sacrificeLandscape', cardId: 'c9020' }] as GameAction[]) {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(game.act(move), move.t).toBe(true);
      expect([game.mine(), game.left()], move.t).toEqual(['blocks', 30_000]);
    }
    await vi.advanceTimersByTimeAsync(29_999);
    expect(game.ctl.state.combatStep).toBe('blocks');
    await vi.advanceTimersByTimeAsync(1);
    expect(game.ctl.state.combatStep).toBe('pre-damage');
  });

  it("a Grow of the player's over her card: the game waits for their new Ancient, 30 s, before her card goes on", async () => {
    const game = await herCardOnTheStack((ps) => ({ ...ps, hand: cards('grow', 1, 9000), deck: cards('landscape', 3, 9600) }));
    game.act({ t: 'playCard', cardId: 'c9000' });
    game.act({ t: 'passPriority' });
    await vi.advanceTimersByTimeAsync(1_200);
    expect([game.mine(), game.ctl.state.stack.length, game.left()]).toEqual(['newAncient', 1, 30_000]);
    await vi.advanceTimersByTimeAsync(29_999);
    expect([game.mine(), game.by(WILLOW).at(-1)]).toEqual(['newAncient', 'passPriority']);
    // Whoever doesn't choose keeps what they have: here none.
    await vi.advanceTimersByTimeAsync(1);
    expect([game.by(HUMAN).at(-1), getPlayerState(game.ctl.state, HUMAN).ancient, game.ctl.state.stack.length]).toEqual(['claimTimeout', null, 1]);
    // Her Merfolk goes on: she passes over it again, and then the player has their window.
    await vi.advanceTimersByTimeAsync(1_200);
    expect(game.mine()).toBe('stack');
  });

  it.each(['attacked', 'pre-damage', 'stack'] as const)('Cavern of the See at %s: who doesn\'t choose has the card chosen for them, and then their window again', async (at) => {
    const cavern = (s: GameState) => withPlayer(withPlayer(s, WILLOW, (ps) => ({ ...ps, hand: cards('landscape', 2, 9110) })), HUMAN, (ps) => ({ ...ps, ancient: makeInstance('cavern_of_the_see', 'c9500') }));
    const game = at === 'stack' ? open(cavern((await herCardOnTheStack()).ctl.state)) : open(cavern(blockingTable()));
    if (at !== 'stack') await passUntil(game, at);
    const kind = game.mine();
    expect(game.act({ t: 'useAncient' })).toBe(true);
    expect(game.mine()).toBe('recycle');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(game.by(HUMAN).at(-1)).toBe('claimTimeout');
    expect([game.mine(), game.left()]).toEqual([kind, 30_000]);
  });

  it('before her attackers the player may answer: with a spell in hand the window waits for them, and what they cast resolves before she attacks', async () => {
    const game = open(blockingTable());
    await passUntil(game, 'pre');
    await vi.advanceTimersByTimeAsync(20_000);
    expect([game.mine(), game.step()]).toEqual(['respond', 'pre']);
    const [wp, before] = [getPlayerState(game.ctl.state, WILLOW).willPower, game.by(HUMAN).length];
    expect(game.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' })).toBe(true);
    await until(() => game.ctl.state.stack.length === 0);
    expect([getPlayerState(game.ctl.state, WILLOW).willPower, game.step()]).toEqual([wp - 2, 'pre']);
    expect(getPlayerState(game.ctl.state, WILLOW).attackers).toEqual([]);
    // She goes on, and with nothing left to play the player's windows go by themselves, up to the blocks.
    await until(() => game.mine() === 'blocks');
    expect(game.by(HUMAN).slice(before)).toEqual(['playCard', 'passPriority', 'passPriority', 'passPriority']);
    expect(getPlayerState(game.ctl.state, WILLOW).attackers).toEqual(['c9200']);
  });

  it('when the player goes into combat, Willow has her answer before the attackers: she thinks for a moment, too short to be counted down', async () => {
    const s = withPlayer(table(HUMAN, 'play1'), HUMAN, (ps) => ({ ...ps, battlefield: cards('merfolk', 1, 9010) }));
    const game = open(withPlayer(s, WILLOW, (ps) => ({ ...ps, hand: cards('ignite', 1, 9100) })));
    expect(game.act({ t: 'advancePhase' })).toBe(true);
    // Willow lets the play phase go by, and the player's own window before the attackers goes by too: one press goes into combat.
    await until(() => game.step() === 'pre' && game.mine() === null);
    expect(game.by(HUMAN)).toEqual(['advancePhase', 'passPriority']);
    expect([getPending(game.ctl.state), game.left()]).toEqual([{ kind: 'respond', actors: [WILLOW] }, null]);
    const before = game.by(WILLOW).length;
    await vi.advanceTimersByTimeAsync(550);
    expect(game.by(WILLOW)).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(50);
    expect(game.by(WILLOW)).toHaveLength(before + 1);
    expect(['passPriority', 'playCard']).toContain(game.by(WILLOW).at(-1));
  });
});

describe('Willow\'s driver: auto-pass', () => {
  /** Her attack, about to deal its damage; the player has nothing at all. */
  const herAttack = () => withPlayer(table(WILLOW, 'replenish'), WILLOW, (ps) => ({ ...ps, battlefield: cards('merfolk', 1, 9200) }));

  it('with nothing to answer, a window with something to see goes by after a moment, with no countdown, and the game says so', async () => {
    const game = open(herAttack());
    await until(() => game.mine() === 'respond' && game.step() === 'pre');
    expect([game.driver.countdown, game.told]).toEqual([null, []]);
    const since = Date.now();
    await until(() => game.step() !== 'pre');
    expect(Date.now() - since).toBeLessThanOrEqual(AUTO_PASS_DELAY_MS);
    expect(game.told).toHaveLength(1);
    await until(() => game.ctl.state.currentTurn === HUMAN);
    // Before the attackers, before the damage, and as her turn ends. The draw, her play phases, an attack that nobody can block and what follows the damage go by without a word.
    expect([game.told.length, new Set(game.by(HUMAN))]).toEqual([3, new Set(['passPriority'])]);
  });

  it('a window with nothing new to see goes by sooner, and nothing is said', async () => {
    const game = open(table(WILLOW, 'play1'));
    await until(() => game.mine() === 'respond');
    expect(game.step()).toBe('play1');
    await vi.advanceTimersByTimeAsync(QUIET_PASS_DELAY_MS);
    expect([game.by(HUMAN), game.told]).toEqual([['passPriority'], []]);

    // Nor when the player's own card is all there is: the next to act is Willow.
    const mine = open(withPlayer(table(HUMAN, 'play1'), HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000) })));
    mine.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' });
    await vi.advanceTimersByTimeAsync(QUIET_PASS_DELAY_MS);
    expect([mine.by(HUMAN), mine.told, mine.driver.countdown!.actors]).toEqual([['playCard', 'passPriority'], [], [WILLOW]]);
  });

  it('switched off, every step waits for the player, their own draw step too', async () => {
    writeAutoPass({ on: false, explained: true });
    const game = open(herAttack());
    const steps: string[] = [];
    while (game.ctl.state.currentTurn === WILLOW) {
      await until(() => game.mine() !== null);
      expect(game.left()).toBe(30_000);
      steps.push(game.step());
      game.act({ t: 'passPriority' });
    }
    expect(steps).toEqual(['draw', 'play1', 'pre', 'attacked', 'pre-damage', 'after', 'play2', 'end']);
    expect(game.told).toEqual([]);
    await until(() => game.step() === 'draw');
    expect([game.mine(), game.left()]).toEqual(['respond', 30_000]);
  });
});

describe('Willow\'s driver: with the game', () => {
  it('the move that ends the game ends every wait', async () => {
    const game = await herCardOnTheStack();
    expect(game.act({ t: 'concede' })).toBe(true);
    expect([game.driver.countdown, vi.getTimerCount()]).toEqual([null, 0]);
  });

  it('sits still through a pause, also when it comes in her turn or with a move, and goes on afterwards', async () => {
    const game = open(table(WILLOW, 'replenish'));
    game.driver.pause();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(game.moves).toEqual([]);
    game.driver.resume();
    await vi.advanceTimersByTimeAsync(EARLY_AUTO_MS + QUIET_PASS_DELAY_MS);
    expect(game.by(WILLOW)).toEqual(['advancePhase', 'passPriority']);

    // A phase stop comes with the move that reaches it.
    const stopped = open(table(HUMAN, 'replenish'));
    stopped.ctl.subscribe(() => { if (stopped.ctl.state.phase === 'draw') stopped.driver.pause(); });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped.ctl.state.phase).toBe('draw');
    stopped.driver.resume();
    await vi.advanceTimersByTimeAsync(EARLY_AUTO_MS);
    expect(stopped.by(HUMAN)).toEqual(['advancePhase', 'passPriority']);
  });

  it('a game that is closed in the middle of her turn goes no further, and nothing is left running', async () => {
    const game = open(withPlayer(table(WILLOW, 'replenish'), WILLOW, (ps) => ({ ...ps, hand: cards('landscape', 3, 9100) })));
    await until(() => game.by(WILLOW).length > 2);
    const before = game.by(WILLOW);
    expect(game.ctl.state.currentTurn).toBe(WILLOW);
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
    await passUntil(game, 'attacked');
    expect(game.by(WILLOW)).toContain('declareAttackers');
    expect(willow.chosen).toEqual([]);
  });

  it("with one she makes her choice by it, plays the choice's moves, and tells the game's tape which lesson she played", async () => {
    const lineage = { e000: { k: 'k|test', m: 'k:-', n: 1, g: 3, u: 0, at: 1 } };
    const played = vi.fn();
    const ctl = new LocalController(blockingTable(), HUMAN, { now: () => Date.now(), willow: { lineage, played } });
    ctl.startWillow(new GameClock());
    const theirs: string[] = [];
    ctl.subscribe(({ move }) => { if (move?.by === WILLOW) theirs.push(move.action.t); });
    // The player's Ignite stops the game before her attackers.
    await until(() => ctl.state.combatStep === 'pre' && getPending(ctl.state)?.actors[0] === HUMAN);
    ctl.actNow({ t: 'passPriority' });
    await until(() => theirs.includes('declareAttackers'));
    expect(willow.chosen.length).toBeGreaterThan(0);
    expect(willow.chosen.every(([, uid, l]) => uid === WILLOW_UID && l === lineage)).toBe(true);
    expect(played).toHaveBeenCalledTimes(willow.chosen.length);
    const [before, by, moves, lesson] = played.mock.calls[0];
    expect([typeof before.turnNumber, by, Array.isArray(moves), lesson.k, lesson.m]).toEqual(['number', WILLOW_UID, true, 'k|test', 'k:-']);
  });
});
