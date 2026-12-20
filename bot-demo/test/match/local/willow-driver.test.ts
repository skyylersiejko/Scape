// WillowDriver without a page (Phase 1, willow-driver): Willow's turn, the waits for the
// player, pause, the watchdog, her final blow, and the end of a game, on a fake screen.
// This file runs in plain node on purpose: the driver must never need the DOM.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../../src/types';
import type { GameAction } from '../../../src/game/actions/types';
import { ANCIENTS } from '../../../src/game/constants';
import { getPlayerState, makeInstance } from '../../../src/game/engine';
import { LocalBotController } from '../../../src/match/LocalBotController';
import { GameClock } from '../../../src/match/local/clock';
import { BOT_UID } from '../../../src/match/local/WillowDriver';
import type { ApplyMode, WillowDriver, WillowUi } from '../../../src/match/local/WillowDriver';
import { BOT, HUMAN, T, genesis, withPlayer } from './fakes';

/**
 * The least a screen has to be: it holds the state it last took in, takes the
 * notification of each move as it was asked to (set, commit or quiet), and writes down
 * what it is told to show.
 */
class FakeScreen implements WillowUi {
  gameState: GameState;
  gamePhase: WillowUi['gamePhase'] = 'playing';
  gamePaused = false;
  breakpointHitPhase: string | null = null;
  readonly clock = new GameClock();
  readonly driver: WillowDriver;
  /** Every move made through this screen, with the time it was made. */
  readonly moves: Array<{ by: string; t: GameAction['t']; ok: boolean; at: number }> = [];
  /** Whose turn each turn popup announced. */
  readonly turnPopups: string[] = [];
  private mode: ApplyMode = 'set';

  constructor(readonly ctl: LocalBotController) {
    this.gameState = ctl.state;
    ctl.subscribe(() => {
      if (this.mode === 'quiet') return;
      const held = this.gameState.priorityPlayer === HUMAN;
      this.gameState = ctl.state;
      if (this.mode !== 'set') return;
      // A player who answers gives up the wait that was open for them (GameScreen.setState).
      if (held && this.gameState.priorityPlayer !== HUMAN) this.driver.settlePlayerWait('acted');
      this.driver.schedule(this.gameState);
    });
    this.driver = ctl.startWillow(this, this.clock);
  }

  matchOver(gs: GameState): boolean { return !!gs.winner || !!gs.aborted; }
  isOwnWindowOnEmptyStack(gs: GameState): boolean {
    return gs.finalBlow?.uid === HUMAN && gs.stack.length === 0 && !this.matchOver(gs);
  }
  actAs(uid: string, action: GameAction, mode: ApplyMode): boolean {
    const outer = this.mode;
    this.mode = mode;
    const { ok } = this.ctl.actNow(action, uid);
    this.mode = outer;
    this.moves.push({ by: uid, t: action.t, ok, at: Date.now() - T });
    return ok;
  }
  act(action: GameAction, mode: ApplyMode = 'set'): boolean { return this.actAs(HUMAN, action, mode); }
  commit(): void { this.gameState = this.ctl.state; }
  render(): void {}
  updateTimerDisplay(): void {}
  showTurnPopupFor(gs: GameState): void { this.turnPopups.push(gs.currentTurn); }
  showUnshownPopup(): void {}
  /** The player passes, where a wait is open for them (all these tests need of a pass). */
  handlePassPriority(): void { this.driver.settlePlayerWait('passed'); }

  /** The pause button, as the game screen does it. */
  pause(): void {
    this.gamePaused = true;
    this.driver.clearPlayerInactivityTimer();
    this.driver.haltPlayerWaitClock();
    this.driver.clearPriorityCountdown();
  }
  resume(): void {
    this.gamePaused = false;
    this.driver.resumeAfterHalt();
  }
  by(uid: string): string[] { return this.moves.filter((m) => m.by === uid && m.ok).map((m) => m.t); }
}

const cards = (defId: string, n: number, from: number): CardInstance[] =>
  Array.from({ length: n }, (_, i) => makeInstance(defId, `c${from + i}`));

/**
 * Both Ancients chosen through the reducer, then (test setup) `turn` at `phase` with priority, both hands
 * and boards empty. The player has no Nest of Swarm unless they ask for one: its Insects could block.
 */
function table(turn: string, phase: GameState['phase'], ancient = 'misty_isle'): GameState {
  const ctl = new LocalBotController(genesis(), HUMAN, { now: () => T });
  ctl.actNow({ t: 'selectAncient', defId: ancient });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, BOT);
  let s: GameState = { ...ctl.state, currentTurn: turn, priorityPlayer: turn, phase, combatStep: 'none' };
  for (const uid of [HUMAN, BOT]) s = withPlayer(s, uid, (ps) => ({ ...ps, hand: [], battlefield: [] }));
  return s;
}

function open(state: GameState): FakeScreen {
  return new FakeScreen(new LocalBotController(state, HUMAN, { now: () => Date.now() }));
}

/** Willow's turn with a Merfolk to attack with; the player has a Merfolk to block with, and an Ignite. */
function blockingTable(ancient?: string): GameState {
  let s = withPlayer(table(BOT, 'replenish', ancient), BOT, (ps) => ({
    ...ps, battlefield: cards('merfolk', 1, 9200), deck: cards('landscape', 5, 9400),
  }));
  s = withPlayer(s, HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000), battlefield: cards('merfolk', 1, 9010) }));
  return { ...s, p2TurnCount: 2, turnNumber: 4 };
}

/** Runs the clock in steps of 50 ms until `there` is so, 20 s at most. */
async function until(there: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !there(); i++) await vi.advanceTimersByTimeAsync(50);
  expect(there()).toBe(true);
}

/** The player's turn, an Ignite on Willow just cast, and Willow's think time and pass behind it: their own wait is open. */
async function playerWaitingOnStack(): Promise<FakeScreen> {
  const s = withPlayer(table(HUMAN, 'play1'), HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000) }));
  const ui = open(s);
  expect(ui.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' })).toBe(true);
  await vi.advanceTimersByTimeAsync(1200);
  expect(ui.by(BOT)).toEqual(['passPriority']);
  expect(ui.driver.playerWait?.kind).toBe('stack');
  return ui;
}

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('WillowDriver: Willow plays', () => {
  it('runs in plain node', () => {
    expect(typeof document).toBe('undefined');
  });

  it('plays her turn to the end, waits for the player before damage, and hands the turn over', async () => {
    // Her deck holds only Cancels, which she keeps for an answer: what she draws changes nothing.
    let s = withPlayer(table(BOT, 'replenish'), BOT, (ps) => ({
      ...ps, hand: cards('landscape', 1, 9100), battlefield: cards('merfolk', 1, 9200), deck: cards('cancel', 5, 9400),
    }));
    s = { ...s, p2TurnCount: 2, turnNumber: 4 };
    const ui = open(s);
    const wp = getPlayerState(s, HUMAN).willPower;
    ui.driver.schedule(ui.gameState);
    expect(ui.driver.botRunning).toBe(true);
    // Her draw, her landscape and her attack; then the player's window before damage.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ui.by(BOT).slice(0, 4)).toEqual(['advancePhase', 'advancePhase', 'playCard', 'advancePhase']);
    expect(ui.by(BOT)).toContain('declareAttackers');
    expect(ui.driver.playerWait?.kind).toBe('predamage');
    expect(ui.driver.waitingOnPlayer).toBe(true);
    expect(getPlayerState(ui.ctl.state, HUMAN).willPower).toBe(wp);
    ui.handlePassPriority();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getPlayerState(ui.ctl.state, HUMAN).willPower).toBeLessThan(wp);
    expect(ui.ctl.state.currentTurn).toBe(HUMAN);
    expect(ui.turnPopups).toEqual([HUMAN]);
    expect(ui.driver.botRunning).toBe(false);
    // What the screen took in is the live state again once her quiet moves are over.
    expect(ui.gameState).toBe(ui.ctl.state);
  });

  it('while Misty Isle prevents all damage she keeps her attack and her Ignite, and plays the rest', async () => {
    const s = withPlayer(table(BOT, 'play1'), BOT, (ps) => ({
      ...ps, hand: [...cards('ignite', 1, 9100), ...cards('insect', 1, 9110)],
      battlefield: [...cards('merfolk', 1, 9200), ...cards('landscape', 1, 9210)], deck: cards('cancel', 5, 9400),
    }));
    const herTurn = async (state: GameState): Promise<{ cards: number; attacks: boolean }> => {
      const ui = open(state);
      ui.driver.schedule(ui.gameState);
      while (ui.ctl.state.currentTurn === BOT_UID) {
        await vi.advanceTimersByTimeAsync(500);
        if (ui.driver.playerWait) ui.handlePassPriority();
      }
      ui.driver.dispose();
      return { cards: ui.by(BOT).filter((t) => t === 'playCard').length, attacks: ui.by(BOT).includes('declareAttackers') };
    };
    expect(await herTurn({ ...s, turnNumber: 4, p2TurnCount: 2, mistTurn: 4 })).toEqual({ cards: 1, attacks: false });
    // In any other turn she does both.
    expect(await herTurn({ ...s, turnNumber: 4, p2TurnCount: 2 })).toEqual({ cards: 2, attacks: true });
  });

  it('picks her Ancient at random, as a quiet move: live at once, not yet what the screen took in', () => {
    vi.mocked(Math.random).mockReturnValue(0.999);
    const ui = open(genesis());
    const shown = ui.gameState;
    ui.driver.pickAncient();
    expect(getPlayerState(ui.ctl.state, BOT).ancient?.defId).toBe(ANCIENTS[ANCIENTS.length - 1]);
    expect(ui.gameState).toBe(shown);
  });

  it('answers with a Cancel on the card it is meant for, and nothing else is stopped', async () => {
    let s = withPlayer(table(HUMAN, 'play1'), HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 2, 9000) }));
    s = withPlayer(s, BOT, (ps) => ({ ...ps, hand: cards('cancel', 1, 9100) }));
    const ui = open(s);
    vi.spyOn(ui.driver.willow, 'shouldCounter').mockReturnValue({ action: 'respond_cancel', confidence: 1 });
    const wp = getPlayerState(s, BOT).willPower;
    ui.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' });
    const spell = ui.ctl.state.stack[0].id;
    await until(() => ui.driver.isWaitingFor('stack'));
    expect(ui.ctl.state.stack.map((e) => [e.cardDefId, e.target])).toEqual([['ignite', 'opponent'], ['cancel', spell]]);

    // The player puts a second Ignite on top: the Cancel still takes the first one.
    ui.act({ t: 'playCard', cardId: 'c9001', target: 'opponent' });
    await until(() => ui.driver.isWaitingFor('stack'));
    ui.handlePassPriority();
    await vi.advanceTimersByTimeAsync(0);
    expect(ui.ctl.state.stack).toEqual([]);
    // The Cancel, and 3 from the Ignite on top: 1 more for the other one on the stack.
    expect(getPlayerState(ui.ctl.state, BOT).willPower).toBe(wp - 3 - 3);
    expect(ui.ctl.state.log).toContain('Cancel countered Ignite.');
  });

  it('strikes her final blow after her think time, and the blow decides the game', async () => {
    let s = withPlayer(table(BOT, 'play1'), BOT, (ps) => ({
      ...ps, willPower: 0, hand: cards('ignite', 1, 9300), battlefield: cards('landscape', 1, 9200),
    }));
    s = withPlayer(s, HUMAN, (ps) => ({ ...ps, willPower: 2 }));
    s = { ...s, finalBlow: { uid: BOT_UID, both: false } };
    const ui = open(s);
    ui.driver.schedule(ui.gameState);
    await vi.advanceTimersByTimeAsync(1199);
    expect(ui.by(BOT)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ui.by(BOT)).toEqual(['sacrificeLandscape', 'playCard']);
    // She passes over her own blow; the player may answer, and passes.
    await vi.advanceTimersByTimeAsync(1200);
    expect(ui.driver.playerWait?.kind).toBe('stack');
    ui.handlePassPriority();
    await vi.advanceTimersByTimeAsync(0);
    expect(ui.ctl.state.winner).toBe(BOT);
    expect(ui.ctl.state.endReason).toBe('finalBlow');
  });
});

/** Willow's turn with one landscape, `hand` and `wp` Will-Power, against a player with `playersWp` and nothing on the table. */
function willowsTurn(hand: CardInstance[], wp: number, playersWp = 25): GameState {
  const s = withPlayer(table(BOT, 'replenish'), BOT, (ps) => ({
    ...ps, willPower: wp, hand, battlefield: cards('landscape', 1, 9200), deck: cards('landscape', 5, 9400),
  }));
  return { ...withPlayer(s, HUMAN, (ps) => ({ ...ps, willPower: playersWp })), p2TurnCount: 2, turnNumber: 4 };
}

describe('WillowDriver: what Willow pays', () => {
  it('she keeps her last Will-Power: at 0 she would lose', async () => {
    const ui = open(willowsTurn(cards('ignite', 1, 9300), 1));
    ui.driver.schedule(ui.gameState);
    await until(() => ui.ctl.state.currentTurn === HUMAN);
    expect(getPlayerState(ui.ctl.state, BOT).willPower).toBe(1);
    expect(getPlayerState(ui.ctl.state, BOT).hand.map((c) => c.id)).toContain('c9300');
  });

  it('she pays it for the card that wins', async () => {
    const ui = open(willowsTurn(cards('ignite', 1, 9300), 1, 2));
    ui.driver.schedule(ui.gameState);
    await until(() => ui.driver.isWaitingFor('stack'));
    ui.handlePassPriority();
    await until(() => !!ui.ctl.state.winner);
    expect(ui.ctl.state.winner).toBe(BOT);
  });

  it.each([[3, 'passes'], [4, 'cancels']] as const)('with %i Will-Power and a Cancel over the player\'s Grow, she %s', async (wp, does) => {
    let s = withPlayer(table(HUMAN, 'play1'), HUMAN, (ps) => ({ ...ps, hand: cards('grow', 1, 9000) }));
    s = withPlayer(s, BOT, (ps) => ({ ...ps, willPower: wp, hand: cards('cancel', 1, 9100) }));
    const ui = open(s);
    ui.act({ t: 'playCard', cardId: 'c9000' });
    await vi.advanceTimersByTimeAsync(1_200);
    expect(ui.by(BOT)).toEqual([does === 'cancels' ? 'playCard' : 'passPriority']);
  });

  it.each([
    ['three landscapes and an Ignite: the third landscape', 3, 'ignite', { exhausted: 3, yard: [] }],
    ['two landscapes and a Shroon: the Shroon', 2, 'shroon', { exhausted: 2, yard: ['c9300'] }],
    ['two landscapes and no other card: she keeps it', 2, null, null],
  ] as const)('her Wasp costs her what it costs the player. %s', async (_what, landscapes, other, paid) => {
    const s = withPlayer(willowsTurn([...cards('wasp', 1, 9310), ...(other ? cards(other, 1, 9300) : [])], 25), BOT, (ps) => ({
      ...ps, battlefield: cards('landscape', landscapes, 9200), deck: [],
    }));
    const ui = open(s);
    ui.driver.schedule(ui.gameState);
    // Until she plays it, or her turn is over, which wins her the game: her deck is empty.
    await until(() => ui.by(BOT).includes('playCard') || !!ui.ctl.state.winner);
    const hers = getPlayerState(ui.ctl.state, BOT);
    if (paid === null) {
      expect(hers.hand.map((c) => c.id)).toEqual(['c9310']);
      return;
    }
    expect(ui.ctl.state.stack.map((e) => e.cardInstanceId)).toEqual(['c9310']);
    expect({ exhausted: hers.battlefield.filter((c) => c.exhausted).length, yard: hers.yard.map((c) => c.id) }).toEqual(paid);
  });
});

describe('WillowDriver: her turn after its end, and after an error', () => {
  it('when her attack has won, she tries nothing more', async () => {
    const s = willowsTurn(cards('landscape', 2, 9300), 25, 2);
    const ui = open(withPlayer(s, BOT, (ps) => ({ ...ps, battlefield: [...ps.battlefield, ...cards('merfolk', 1, 9210)] })));
    ui.driver.schedule(ui.gameState);
    await until(() => ui.driver.isWaitingFor('predamage'));
    ui.handlePassPriority();
    await until(() => !!ui.ctl.state.winner);
    const tried = ui.moves.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ui.ctl.state.winner).toBe(BOT);
    expect(ui.moves).toHaveLength(tried);
    expect(ui.moves.filter((m) => !m.ok)).toEqual([]);
    expect(ui.gameState).toBe(ui.ctl.state); // the screen has the end
  });

  it.each([
    ['choosing her attack', 'recommendAttackStrategy'],
    ['choosing what to play', 'recommendPlayOrder'],
  ] as const)('an error while %s: her time runs out, and the player\'s turn comes', async (_name, where) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = willowsTurn([], 25);
    const ui = open(withPlayer(s, BOT, (ps) => ({ ...ps, battlefield: [...ps.battlefield, ...cards('merfolk', 1, 9210)] })));
    vi.spyOn(ui.driver.willow, where).mockImplementation(() => { throw new Error('broken'); });
    ui.driver.schedule(ui.gameState);
    await until(() => {
      if (ui.driver.waitingOnPlayer) ui.handlePassPriority(); // her combat's window before damage is theirs as ever
      return ui.ctl.state.currentTurn === HUMAN;
    });
    expect(warn).toHaveBeenCalled();
    expect(ui.by(BOT)).toContain('claimTimeout');
    expect(ui.gameState).toBe(ui.ctl.state);
    expect(ui.turnPopups).toEqual([HUMAN]);
    expect(ui.driver.botRunning).toBe(false);
  });

  it('an error while she thinks about an answer: she passes', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = withPlayer(table(HUMAN, 'play1'), HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000) }));
    const ui = open(s);
    vi.spyOn(ui.driver.willow, 'shouldCounter').mockImplementation(() => { throw new Error('broken'); });
    ui.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' });
    await until(() => ui.driver.isWaitingFor('stack'));
    ui.handlePassPriority();
    await vi.advanceTimersByTimeAsync(0);
    expect([ui.ctl.state.stack.length, getPlayerState(ui.ctl.state, BOT).willPower]).toEqual([0, 23]);
  });

  it('a being that is nearly dead is no safe blocker: the damage it has taken is not strength', () => {
    const ui = open(table(HUMAN, 'play1'));
    const shroon = { ...cards('shroon', 1, 9500)[0], counters: 4 };
    const insect = cards('insect', 1, 9600)[0];
    const s = withPlayer(withPlayer(ui.gameState, BOT, (ps) => ({ ...ps, battlefield: [shroon] })), HUMAN, (ps) => ({ ...ps, battlefield: [insect] }));
    const blocks = (blocker: CardInstance) => ui.driver.willow.recommendBlockers(s, BOT, [insect.id], [blocker]);
    expect(blocks(shroon)).toEqual({});
    expect(blocks({ ...shroon, counters: 0 })).toEqual({ [insect.id]: shroon.id });
  });
});

describe('WillowDriver: waiting for the player', () => {
  it('Study is an answer like a card from the hand: it ends the wait, and both pass again before it happens', async () => {
    const ui = await playerWaitingOnStack();
    // Test setup: an Ignite in the yard, and a landscape to pay for it.
    const s = withPlayer(ui.ctl.state, HUMAN, (ps) => ({ ...ps, yard: cards('ignite', 1, 9020), battlefield: cards('landscape', 1, 9030) }));
    const again = open(s);
    again.driver.schedule(again.gameState);
    await vi.advanceTimersByTimeAsync(0);
    expect(again.driver.playerWait?.kind).toBe('stack');
    expect(again.act({ t: 'study', yardSpellId: 'c9020', sacrificeIds: ['c9030'], target: 'opponent' })).toBe(true);
    expect(again.driver.playerWait).toBeNull();
    const wp = getPlayerState(s, BOT).willPower;

    // She thinks and passes, and the player has a new wait; with their pass both Ignites happen.
    await vi.advanceTimersByTimeAsync(1200);
    expect(again.by(BOT)).toEqual(['passPriority']);
    expect([again.driver.playerWait?.kind, again.ctl.state.stack.length]).toEqual(['stack', 2]);
    again.handlePassPriority();
    await vi.advanceTimersByTimeAsync(5_000);
    // Each deals 1 more for the other one.
    expect([again.ctl.state.stack.length, getPlayerState(again.ctl.state, BOT).willPower]).toEqual([0, wp - 6]);
    expect(getPlayerState(again.ctl.state, HUMAN).exile.map((c) => c.id)).toEqual(['c9020']);
  });

  it('what costs no priority leaves the wait open: the card for two landscapes, and Last Breath', async () => {
    const ui = await playerWaitingOnStack();
    const s = withPlayer(ui.ctl.state, HUMAN, (ps) => ({
      ...ps, ritualZone: cards('landscape', 2, 9040), yard: cards('landscape', 10, 9050),
    }));
    const again = open(s);
    again.driver.schedule(again.gameState);
    await vi.advanceTimersByTimeAsync(0);
    for (const t of ['ritualDraw', 'lastBreath'] as const) {
      expect(again.act({ t })).toBe(true);
      expect([again.driver.playerWait?.kind, again.ctl.state.priorityPlayer]).toEqual(['stack', HUMAN]);
    }
    again.handlePassPriority();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(again.ctl.state.stack).toEqual([]);
  });

  it('gives the player 30 s over a stack, then claims their timeout', async () => {
    const ui = await playerWaitingOnStack();
    expect(ui.driver.waitingOnPlayer).toBe(true);
    expect(ui.driver.priorityTimerOwner).toBe('you');
    expect(ui.driver.priorityTimerEndMs).toBe(Date.now() + 30_000);
    const wp = getPlayerState(ui.ctl.state, BOT).willPower;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(ui.ctl.state.stack).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ui.by(HUMAN)).toEqual(['playCard', 'claimTimeout']);
    expect(ui.ctl.state.stack).toEqual([]);
    expect(getPlayerState(ui.ctl.state, BOT).willPower).toBeLessThan(wp);
    expect(ui.driver.waitingOnPlayer).toBe(false);
  });

  it('a pause keeps what was left of the wait, however long it lasts', async () => {
    const ui = await playerWaitingOnStack();
    await vi.advanceTimersByTimeAsync(10_000);
    ui.pause();
    expect(ui.driver.isHalted()).toBe(true);
    expect(ui.driver.priorityTimerEndMs).toBeNull();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(ui.ctl.state.stack).toHaveLength(1);
    expect(ui.by(HUMAN)).toEqual(['playCard']);
    ui.resume();
    expect(ui.driver.priorityTimerEndMs).toBe(Date.now() + 20_000);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(ui.ctl.state.stack).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ui.by(HUMAN)).toEqual(['playCard', 'claimTimeout']);
  });

  it.each([
    ['in the middle of it', 'waiting', 12_000],
    ['at once, before the driver waits for them', 'at once', 0],
  ] as const)('a spell cast while blocking, %s: it is played out, and the blocks go on with a new clock', async (_name, when, later) => {
    const ui = open(blockingTable());
    ui.driver.schedule(ui.gameState);
    await until(() => ui.gameState.combatStep === 'blocks' && (when === 'at once' || ui.driver.isWaitingFor('blocks')));
    expect(ui.driver.isWaitingFor('blocks')).toBe(when === 'waiting');
    await vi.advanceTimersByTimeAsync(later);
    const wp = getPlayerState(ui.ctl.state, BOT).willPower;
    expect(ui.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' })).toBe(true);

    // Willow passes after her think time, then the player does: the Ignite resolves.
    await until(() => ui.driver.isWaitingFor('stack'));
    expect(ui.by(BOT).at(-1)).toBe('passPriority');
    ui.handlePassPriority();
    await vi.advanceTimersByTimeAsync(0);
    expect([ui.ctl.state.stack.length, getPlayerState(ui.ctl.state, BOT).willPower]).toEqual([0, wp - 2]);
    expect([ui.ctl.state.combatStep, ui.ctl.state.priorityPlayer]).toEqual(['blocks', HUMAN]);
    expect(ui.driver.isWaitingFor('blocks')).toBe(true);
    expect(ui.driver.priorityTimerOwner).toBe('blocks');
    expect(ui.driver.priorityTimerEndMs).toBe(Date.now() + 30_000);

    // They block and are done: on to the window before damage.
    expect(ui.act({ t: 'declareBlockers', pairs: [['c9010', 'c9200']] })).toBe(true);
    expect(ui.driver.isWaitingFor('blocks')).toBe(true);
    ui.handlePassPriority();
    await until(() => ui.driver.isWaitingFor('predamage'));
    expect(ui.ctl.state.combatStep).toBe('pre-damage');
    expect(getPlayerState(ui.ctl.state, HUMAN).blockers).toEqual({ c9010: 'c9200' });
    expect(ui.moves.filter((m) => m.t === 'finishBlocks')).toHaveLength(1);
  });

  it('a move that leaves the window open gives the whole time again: a blocker, an Ancient, a landscape given up', async () => {
    const start = withPlayer(blockingTable('nest_of_swarm'), HUMAN, (ps) => ({ ...ps, battlefield: [...ps.battlefield, ...cards('landscape', 2, 9020)] }));
    const ui = open(start);
    ui.driver.schedule(ui.gameState);
    await until(() => ui.driver.isWaitingFor('blocks'));
    for (const move of [{ t: 'declareBlockers', pairs: [['c9010', 'c9200']] }, { t: 'useAncient' }, { t: 'sacrificeLandscape', cardId: 'c9020' }] as GameAction[]) {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(ui.act(move), move.t).toBe(true);
      expect([ui.driver.isWaitingFor('blocks'), ui.driver.priorityTimerEndMs], move.t).toEqual([true, Date.now() + 30_000]);
    }
    await vi.advanceTimersByTimeAsync(29_999);
    expect(ui.ctl.state.combatStep).toBe('blocks');
    await vi.advanceTimersByTimeAsync(1);
    expect(ui.ctl.state.combatStep).toBe('pre-damage');
  });

  it.each(['blocks', 'pre-damage', 'stack'] as const)('Cavern of the See at %s: who doesn\'t choose has the card chosen for them, and then their window again', async (where) => {
    let ui: FakeScreen;
    const held = (s: GameState) => withPlayer(s, BOT, (ps) => ({ ...ps, hand: cards('cancel', 2, 9110), deck: cards('cancel', 5, 9400) }));
    if (where === 'stack') {
      ui = open(withPlayer(held(table(HUMAN, 'play1', 'cavern_of_the_see')), HUMAN, (ps) => ({ ...ps, hand: cards('ignite', 1, 9000) })));
      vi.spyOn(ui.driver.willow, 'shouldCounter').mockReturnValue({ action: 'respond_pass', confidence: 1 } as never);
      ui.act({ t: 'playCard', cardId: 'c9000', target: 'opponent' });
    } else {
      const s = held(blockingTable('cavern_of_the_see'));
      ui = open(where === 'blocks' ? s : withPlayer(s, HUMAN, (ps) => ({ ...ps, battlefield: [] })));
      ui.driver.schedule(ui.gameState);
    }
    const kind = where === 'pre-damage' ? 'predamage' : where;
    await until(() => ui.driver.isWaitingFor(kind));
    expect(ui.act({ t: 'useAncient' })).toBe(true);
    expect(ui.ctl.state.pendingRecycle).toEqual({ uid: HUMAN });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(ui.by(HUMAN).at(-1)).toBe('claimTimeout');
    expect(ui.ctl.state.pendingRecycle).toBeUndefined();
    expect([ui.driver.isWaitingFor(kind), ui.driver.priorityTimerEndMs]).toEqual([true, Date.now() + 30_000]);
    // They pass, and so does Willow, who may answer what they did: the game goes on.
    const before = ui.ctl.state;
    ui.handlePassPriority();
    await vi.advanceTimersByTimeAsync(1_300);
    expect([ui.ctl.state.stack.length, ui.ctl.state.combatStep]).not.toEqual([before.stack.length, before.combatStep]);
    expect(ui.moves.filter((m) => !m.ok)).toEqual([]);
  });

  it('a player who lets the window before damage run out has claimed their own timeout', async () => {
    const ui = open(withPlayer(blockingTable(), HUMAN, (ps) => ({ ...ps, battlefield: [] })));
    ui.driver.schedule(ui.gameState);
    await until(() => ui.driver.isWaitingFor('predamage'));
    const wp = getPlayerState(ui.ctl.state, HUMAN).willPower;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ui.by(HUMAN)).toEqual(['claimTimeout']);
    await until(() => ui.ctl.state.currentTurn === HUMAN);
    expect(getPlayerState(ui.ctl.state, HUMAN).willPower).toBe(wp - 2);
  });

  it('a player who only watches is done blocking after 30 s', async () => {
    const ui = open(blockingTable());
    ui.driver.schedule(ui.gameState);
    await until(() => ui.driver.isWaitingFor('blocks'));
    const end = ui.driver.priorityTimerEndMs!;
    await vi.advanceTimersByTimeAsync(end - Date.now() - 1);
    expect(ui.ctl.state.combatStep).toBe('blocks');
    await vi.advanceTimersByTimeAsync(1);
    expect(ui.ctl.state.combatStep).toBe('pre-damage');
  });

  it.each([
    ['a pause', (ui: FakeScreen) => { ui.gamePaused = true; }, (ui: FakeScreen) => { ui.gamePaused = false; }],
    ['a phase stop', (ui: FakeScreen) => { ui.breakpointHitPhase = 'play1'; }, (ui: FakeScreen) => { ui.breakpointHitPhase = null; }],
  ])('Willow sits still through %s and goes on afterwards', async (_name, stop, go) => {
    const ui = open(table(BOT, 'replenish'));
    stop(ui);
    ui.driver.schedule(ui.gameState);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ui.moves).toEqual([]);
    go(ui);
    ui.driver.resumeAfterHalt();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ui.by(BOT).slice(0, 2)).toEqual(['advancePhase', 'advancePhase']);
  });
});

describe('WillowDriver: with the game', () => {
  it('its watchdog hands priority back when nothing drives Willow', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ui = open({ ...table(HUMAN, 'play1'), priorityPlayer: BOT });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1 + 1_500);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(ui.by(BOT)).toEqual(['passPriority']);
    expect(ui.ctl.state.priorityPlayer).toBe(HUMAN);
  });

  it('the move that ends the game stops every clock and lets the open wait go', async () => {
    const ui = await playerWaitingOnStack();
    expect(ui.act({ t: 'concede' }, 'commit')).toBe(true);
    expect(ui.driver.waitingOnPlayer).toBe(false);
    expect(ui.driver.priorityTimerEndMs).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ui.by(HUMAN)).toEqual(['playCard', 'concede']);
  });

  it('closing the controller in the middle of her turn ends it: nothing moves, nothing is left running', async () => {
    const ui = open(withPlayer(table(BOT, 'replenish'), BOT, (ps) => ({ ...ps, hand: cards('landscape', 3, 9100) })));
    ui.driver.schedule(ui.gameState);
    await vi.advanceTimersByTimeAsync(1_100);
    const before = ui.by(BOT);
    expect(before.length).toBeGreaterThan(2);
    ui.ctl.dispose();
    expect(ui.driver.isHalted()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ui.by(BOT)).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start anything for a game that is already over', () => {
    open({ ...table(HUMAN, 'play1'), winner: HUMAN, endReason: 'life' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a game has one driver: starting again ends the one before', () => {
    const ui = open(table(HUMAN, 'play1'));
    const second = ui.ctl.startWillow(ui, ui.clock);
    expect(ui.driver.isHalted()).toBe(true);
    expect(second.isHalted()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);  // one watchdog
  });
});
