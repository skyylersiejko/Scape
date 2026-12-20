// The turn window in the engine (CONTRACT.md §6.8), online only: a player may keep
// the turn for windowMs without handing it over. Which actions end a window and
// which do not, what an act in it is, the deadline at its edges, which timeouts count
// toward AFK, and whole turns of a slow, an idle and an absent player. The real
// reducer, both seats.
// The replay against the rules is in test/match/online/window.test.ts.
import { describe, expect, it } from 'vitest';
import type { GameState, PendingKind } from '../../src/types';
import { ACTION_FAMILIES, type Uid } from '../../src/game/actions/types';
import { LIMITS, TEST_LIMITS as L, onlineGameConfig, type Limits } from '../../src/net/contract';
import { decodeState, encodeState, validateGameState } from '../../src/game/codec';
import { digest } from '../../src/game/digest';
import { beginPriorityWindow } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import {
  computeDeadline, defaultGameConfig, endsByWindow, gameConfig, getPending, timeoutCountsTowardAfk, turnWindow,
} from '../../src/game/pending';
import { toActOf } from '../../src/match/online/moves';
import {
  P1, P2, T0, accepted, card, cid, combatState, local, online, other, patchPlayer, pregameState, rejected, run, turnState, withStack,
} from './fixtures';

const SEATS = [['seat a', P1], ['seat b', P2]] as const;
const advance = { t: 'advancePhase' };
const claim = { t: 'claimTimeout' };

/**
 * `s` online under `limits`, waiting for its pending player since `since`, in a window that
 * started at `windowAt`. When the two differ, an act of the player's began the wait.
 */
function waiting(s: GameState, since = T0, windowAt = since, limits: Limits = L): GameState {
  const game: GameState = { ...s, cfg: onlineGameConfig(limits), deadline: null };
  const opened: GameState = { ...game, deadline: computeDeadline(game, online(windowAt)) };
  return since === windowAt ? opened : { ...opened, deadline: computeDeadline(opened, online(since)) };
}

/** The same wait of a player who has done nothing since their window began. */
function idle(s: GameState): GameState {
  const { acted: _acted, ...deadline } = s.deadline!;
  return { ...s, deadline };
}

/**
 * One action through the real reducer (inputs frozen), or an error. The deadline it
 * leaves says `acted: true` or nothing at all: both clients hash the state.
 */
function act(s: GameState, by: Uid, action: unknown, now: number): GameState {
  const next = accepted(run(applyAction, s, by, action, online(now)));
  if (next.deadline && 'acted' in next.deadline) expect(next.deadline.acted).toBe(true);
  return next;
}

const noBeings = (s: GameState, uid: Uid): GameState => patchPlayer(s, uid, {
  battlefield: (uid === s.player1 ? s.p1State : s.p2State).battlefield.filter(c => c.defId !== 'merfolk'),
});

type Row = readonly [label: string, state: (me: Uid) => GameState, action: (me: Uid) => unknown];

/** `me` acts and the game still waits for `me`. */
const KEEPS: readonly Row[] = [
  ['replenish to draw', me => turnState(me, me, { phase: 'replenish' }), () => advance],
  ['draw to the first main phase', me => turnState(me, me, { phase: 'draw' }), () => advance],
  ['playing a landscape', me => turnState(me), me => ({ t: 'playCard', cardId: cid(me, 'land') })],
  ['sacrificing a landscape', me => turnState(me), me => ({ t: 'sacrificeLandscape', cardId: cid(me, 'l1') })],
  ['sacrificing the Ancient', me => turnState(me), () => ({ t: 'sacrificeAncient' })],
  ['a card into the ritual zone', me => turnState(me), me => ({ t: 'ritualAdd', cardId: cid(me, 'l1') })],
  ['a card out of the ritual zone', me => patchPlayer(turnState(me), me, { ritualZone: [card('c801', 'landscape', me)] }),
    () => ({ t: 'ritualRemove', cardId: 'c801' })],
  ['the target of a ritual', me => turnState(me, me, { pendingRitualTarget: { ritualName: 'Ignite Surge', uid: me } }),
    () => ({ t: 'resolveRitualTarget', target: 'opponent' })],
  ['a ritual without its target', me => turnState(me, me, { pendingRitualTarget: { ritualName: 'Ignite Surge', uid: me } }),
    () => ({ t: 'cancelRitualTarget' })],
  ['Evolve', me => turnState(me), me => ({ t: 'evolve', wp: 3, landscapeId: cid(me, 'l1') })],
  ['Cultivate', me => patchPlayer(turnState(me), me, { yard: [card('c802', 'merfolk', me)] }),
    me => ({ t: 'cultivate', yardBeingId: 'c802', sacrificeIds: [cid(me, 'mer')] })],
  ['Nourish', me => patchPlayer(turnState(me), me, { yard: [card('c803', 'landscape', me)] }),
    me => ({ t: 'nourish', beingId: cid(me, 'mer'), yardLandscapeId: 'c803' })],
  ['Study, which needs no answer', me => patchPlayer(turnState(me), me, { yard: [card('c804', 'ignite', me)] }),
    me => ({ t: 'study', yardSpellId: 'c804', sacrificeIds: [cid(me, 'l1')], target: 'opponent' })],
  ['Last Breath', me => patchPlayer(turnState(me), me, { yard: Array.from({ length: 10 }, (_, i) => card(`c81${i}`, 'landscape', me)) }),
    () => ({ t: 'lastBreath' })],
  ['the Ancient and two landscapes for three cards', me => turnState(me),
    me => ({ t: 'sacAncientAndLandscapes', landscapeIds: [cid(me, 'l1'), cid(me, 'l2')] })],
  ['the discard that asks for', me => turnState(me, me, { pendingDiscard: { uid: me, n: 1 } }),
    me => ({ t: 'discard', cardId: cid(me, 'ign1') })],
  ['a new Ancient after Grow', me => patchPlayer(turnState(me), me, { needsNewAncient: true }),
    () => ({ t: 'reselectAncient', defId: 'nest_of_swarm' })],
  ['using the Ancient', me => turnState(me), () => ({ t: 'useAncient' })],
  ['main phase to combat', me => turnState(me), () => advance],
  ['combat to the attackers step', me => combatState(me, 'pre'), () => advance],
  ['choosing attackers', me => combatState(me, 'attackers'), me => ({ t: 'declareAttackers', cardIds: [cid(me, 'mer')], on: true })],
  ['going on without an attack, up to the pass before damage', me => combatState(me, 'attackers'), () => advance],
  ['choosing blockers', me => combatState(other(me), 'blocks', me),
    me => ({ t: 'declareBlockers', pairs: [[cid(me, 'mer'), cid(other(me), 'mer')]] })],
  ['choosing the damage mode', me => ({ ...combatState(me, 'pre-damage'), pendingDamageChoice: true }),
    () => ({ t: 'chooseDamageMode', mode: 'additive' })],
  ['second main phase to the end step', me => turnState(me, me, { phase: 'play2' }), () => advance],
  ['a blow in your own final-blow window', me => {
    const s = patchPlayer(turnState(other(me), me, { finalBlow: { uid: me, both: false } }), me, { willPower: 0 });
    return beginPriorityWindow(patchPlayer(s, me, { hand: [card('c805', 'ignite', me)], willPower: 1 }), me);
  }, () => ({ t: 'playCard', cardId: 'c805', target: 'opponent' })],
  ['a timeout claimed in a main phase', me => turnState(me), () => claim],
];

/** `me` acts and the game waits for the other player. */
const ENDS: readonly Row[] = [
  ['playing a creature', me => turnState(me), me => ({ t: 'playCard', cardId: cid(me, 'ins') })],
  ['casting a spell', me => turnState(me), me => ({ t: 'playCard', cardId: cid(me, 'ign1'), target: 'opponent' })],
  ['an attack the other player can block', me => patchPlayer(combatState(me, 'attackers'), me, { attackers: [cid(me, 'mer')] }), () => advance],
  ['done blocking', me => combatState(other(me), 'blocks', me), () => ({ t: 'finishBlocks' })],
  ['the pass before damage', me => combatState(me, 'pre-damage'), () => ({ t: 'passPriority' })],
  ['answering a card with a pass', me => withStack(turnState(other(me)), other(me), me), () => ({ t: 'passPriority' })],
  ['answering a card with one of your own', me => withStack(turnState(other(me)), other(me), me),
    me => ({ t: 'playCard', cardId: cid(me, 'ign1'), target: 'opponent' })],
  ['handing priority back', me => turnState(other(me), me), () => ({ t: 'passPriority' })],
  ['End Turn', me => turnState(me), () => ({ t: 'endTurn' })],
  ['the end step', me => turnState(me, me, { phase: 'end' }), () => advance],
  ['a timeout claimed in the end step', me => turnState(me, me, { phase: 'end' }), () => claim],
];

it('the two lists cover every action of a running game, except those that end it', () => {
  const listed = [...KEEPS, ...ENDS].map(([, , action]) => (action(P1) as { t: string }).t);
  expect([...new Set(listed)].sort()).toEqual(
    Object.values(ACTION_FAMILIES).flat().filter(t => !['selectAncient', 'concede', 'claimAbandon'].includes(t)).sort(),
  );
});

describe.each(SEATS)('which actions end a turn window (%s)', (_seat, me) => {
  it.each(KEEPS)('goes on: %s', (_label, state, action) => {
    const acted = waiting(state(me), T0 + 1_000, T0);
    expect(acted.deadline).toMatchObject({ actors: [me], windowAt: T0, acted: true });
    for (const s of [acted, idle(acted)]) {
      const next = act(s, me, action(me), T0 + 2_500);
      expect(toActOf(next)).toBe(me);
      expect(next.deadline).toMatchObject({ actors: [me], windowAt: T0, since: T0 + 2_500 });
      // From here on they have acted in this window. A claimed timeout is no act: that stays as it was.
      expect(next.deadline!.acted).toBe(action(me) === claim ? s.deadline!.acted : true);
    }
  });

  it.each(ENDS)('ends, and the other player gets a whole one, not yet acted in: %s', (_label, state, action) => {
    const s = waiting(state(me), T0 + 1_000, T0);
    const you = other(me);
    const next = act(s, me, action(me), T0 + 2_500);
    expect(toActOf(next)).toBe(you);
    expect(next.deadline).toMatchObject({ actors: [you], windowAt: T0 + 2_500, since: T0 + 2_500 });
    expect(next.deadline).not.toHaveProperty('acted');
  });

  it('a timeout claimed by the waiting player is no act either', () => {
    const acted = waiting(turnState(me), T0 + 1_000, T0);
    for (const s of [acted, idle(acted)]) {
      const next = act(s, other(me), claim, T0 + 1_000 + L.turnMs);
      expect(next.deadline).toMatchObject({ actors: [me], windowAt: T0, since: T0 + 1_000 + L.turnMs });
      expect(next.deadline!.acted).toBe(s.deadline!.acted);
    }
  });

  it('a turn handed over and back starts afresh: casting, the pass, and the resolution', () => {
    const you = other(me);
    let s = act(waiting(turnState(me), T0 + 5_000, T0), me, { t: 'playCard', cardId: cid(me, 'ign1'), target: 'opponent' }, T0 + 5_500);
    s = act(s, you, { t: 'passPriority' }, T0 + 6_000);
    // What the caster did before the cast was in the window before this one.
    expect(s.deadline).toEqual({ actors: [me], kind: 'stack', since: T0 + 6_000, windowAt: T0 + 6_000, at: T0 + 8_000 });
    // The caster's own pass resolves the stack in its own turn: the same window goes on.
    s = act(s, me, { t: 'passPriority' }, T0 + 6_500);
    expect([s.stack.length, s.deadline]).toEqual([0, {
      actors: [me], kind: 'main', since: T0 + 6_500, windowAt: T0 + 6_000, at: T0 + 8_500, acted: true,
    }]);
  });
});

describe('the deadline: the earlier of the turn time and the shown end of the window', () => {
  // [how long after the window's start this wait began, the deadline after that start, cut short]
  const { turnShownMs: turn, windowShownMs: shown } = L;
  const ROWS: ReadonlyArray<readonly [number, number, boolean]> = [
    [0, turn, false],
    [1_000, 1_000 + turn, false],
    [shown - turn - 1, shown - 1, false],
    [shown - turn, shown, false],
    [shown - turn + 1, shown, true],
    [shown - 1, shown, true],
    [shown, shown, true],
    [shown + 5_000, shown, true],
  ];
  describe.each(SEATS)('%s', (_seat, me) => {
    it.each(ROWS)('a wait that began %i ms into the window ends %i ms into it; cut short: %s', (since, at, cut) => {
      const s = waiting(turnState(me), T0 + since, T0);
      const deadline = { actors: [me], kind: 'main', at: T0 + at, since: T0 + since, windowAt: T0 };
      expect(s.deadline).toEqual(since === 0 ? deadline : { ...deadline, acted: true });
      expect(endsByWindow(s, true)).toBe(cut);
      // Free only where the window cuts the step short, and only for a player who has acted in it.
      expect(timeoutCountsTowardAfk(s, getPending(s)!, true)).toBe(!cut);
      expect(timeoutCountsTowardAfk(idle(s), getPending(s)!, true)).toBe(true);
    });

    it('the waiting player may claim from that moment on, not 1 ms before', () => {
      for (const [since, at] of ROWS) {
        const s = waiting(turnState(me), T0 + since, T0);
        expect(applyAction(s, other(me), claim, online(T0 + at)).ok, `${since}`).toBe(true);
        expect(rejected(run(applyAction, s, other(me), claim, online(T0 + at - 1)))).toBe('the deadline has not passed');
      }
    });
  });

  it('a replenish or draw step has its own, shorter turn time', () => {
    const s = (since: number) => waiting(turnState(P1, P1, { phase: 'draw' }), T0 + since, T0);
    expect(s(shown - L.earlyMs).deadline).toMatchObject({ kind: 'early', at: T0 + shown });
    expect(endsByWindow(s(shown - L.earlyMs), true)).toBe(false);
    expect(endsByWindow(s(shown - L.earlyMs + 1), true)).toBe(true);
  });

  it('under the production limits: 30 s a step, 165 s a window', () => {
    const s = (since: number) => waiting(turnState(P1), T0 + since, T0, LIMITS).deadline!.at - T0;
    expect([s(0), s(100_000), s(135_000), s(135_001), s(164_000)]).toEqual([30_000, 130_000, 165_000, 165_000, 165_000]);
  });
});

describe('who has a window', () => {
  const game = turnState(P1);
  const windowless = { afkLimit: 3, strictWasp: true, timers: { priority: 2_000, blocks: 2_000, early: 1_000, pregame: 2_000 }, abandonMs: 3_000 };

  it('a local game never has one, whatever its config says', () => {
    const s = { ...game, cfg: onlineGameConfig(L) };
    expect(computeDeadline(s, local(T0))).toEqual({ actors: [P1], kind: 'main', at: T0 + L.turnShownMs });
    expect([turnWindow(s, false), endsByWindow({ ...s, deadline: { actors: [P1], kind: 'main', at: 1, since: 5, windowAt: 0 } }, false)])
      .toEqual([null, false]);
    expect(defaultGameConfig(false)).not.toHaveProperty('windowMs');
    expect(defaultGameConfig(false)).not.toHaveProperty('windowShownMs');
  });

  it('an online game has the one its config names: no default fills it in, and half a window is none', () => {
    const plain = { actors: [P1], kind: 'main', at: T0 + 2_000 };
    expect(computeDeadline({ ...game, cfg: windowless }, online(T0))).toEqual(plain);
    expect(computeDeadline({ ...game, cfg: { ...windowless, windowMs: 9_000 } }, online(T0))).toEqual(plain);
    expect(computeDeadline({ ...game, cfg: { ...windowless, windowShownMs: 8_000 } }, online(T0))).toEqual(plain);
    expect(computeDeadline({ ...game, cfg: { ...windowless, windowMs: 9_000, windowShownMs: Number.NaN } }, online(T0))).toEqual(plain);
    expect(gameConfig(game, true)).not.toHaveProperty('windowMs');
    expect(gameConfig({ ...game, cfg: onlineGameConfig(L) }, true)).toEqual(onlineGameConfig(L));
    expect(turnWindow({ ...game, cfg: onlineGameConfig(LIMITS) }, true)).toEqual({ ms: 180_000, shownMs: 165_000 });
  });

  it('nobody has one before both Ancients are chosen; the first starts with the second pick', () => {
    let s: GameState = { ...pregameState(), cfg: onlineGameConfig(L) };
    s = { ...s, deadline: computeDeadline(s, online(T0)) };
    expect(s.deadline).toEqual({ actors: [P1, P2], kind: 'pregame', at: T0 + L.ancientMs });
    s = act(s, P2, { t: 'selectAncient', defId: 'misty_isle' }, T0 + 100);
    expect(s.deadline).toEqual({ actors: [P1], kind: 'pregame', at: T0 + 100 + L.ancientMs });
    s = act(s, P1, { t: 'selectAncient', defId: 'misty_isle' }, T0 + 700);
    // The pick is no act in the window that it starts.
    expect(s.deadline).toEqual({ actors: [P1], kind: 'early', at: T0 + 700 + L.earlyMs, since: T0 + 700, windowAt: T0 + 700 });
  });
});

describe('which timeouts count toward AFK', () => {
  /** The kinds that count at all, each waiting for `me` (a final-blow decline ends the game instead). */
  const KINDS: ReadonlyArray<readonly [PendingKind, (me: Uid) => GameState]> = [
    ['main', me => turnState(me)],
    ['stack', me => withStack(turnState(other(me)), other(me), me)],
    ['respond', me => turnState(other(me), me)],
    ['blocks', me => combatState(other(me), 'blocks', me)],
    ['predamage', me => combatState(me, 'pre-damage')],
    ['damageChoice', me => ({ ...combatState(me, 'pre-damage'), pendingDamageChoice: true })],
    ['discard', me => turnState(me, me, { pendingDiscard: { uid: me, n: 1 } })],
  ];
  const lastWhole = L.windowShownMs - L.turnShownMs;

  describe.each(SEATS)('%s', (_seat, me) => {
    it.each(KINDS)('%s: every timeout counts, except one the window cut short for a player who has acted in it; whoever claims', (kind, state) => {
      const whole = waiting(state(me), T0 + lastWhole, T0);
      const cut = waiting(state(me), T0 + lastWhole + 1, T0);
      expect([whole, cut].map(s => [s.deadline!.kind, endsByWindow(s, true)])).toEqual([[kind, false], [kind, true]]);
      for (const by of [me, other(me)]) {
        for (const s of [whole, idle(whole), idle(cut)]) {
          expect(act(s, by, claim, s.deadline!.at).timeouts).toEqual({ [me]: 1 });
          expect(act({ ...s, timeouts: { [me]: 2 } }, by, claim, s.deadline!.at)).toMatchObject({ winner: other(me), endReason: 'afk' });
        }
        expect(act(cut, by, claim, cut.deadline!.at).timeouts).toBeUndefined();
        // The count from before stays as it is: the timeout is no move of the player's either.
        const third = act({ ...cut, timeouts: { [me]: 2 } }, by, claim, cut.deadline!.at);
        expect([third.timeouts, third.winner]).toEqual([{ [me]: 2 }, undefined]);
      }
    });

    it('a replenish or draw step never counts, whether the player has acted or not', () => {
      const cut = waiting(turnState(me, me, { phase: 'draw' }), T0 + L.windowShownMs - 1, T0);
      for (const s of [cut, idle(cut)]) {
        for (const by of [me, other(me)]) expect(act(s, by, claim, s.deadline!.at).timeouts).toBeUndefined();
      }
    });

    it('the moment of the claim takes no part: the writer\'s clock and the server\'s give the same state', () => {
      // The waiting player's clock 2 s ahead of the server, the case of the emulator test; and a claim that arrives late.
      const waits = [lastWhole, lastWhole + 1, L.windowShownMs - 1].map(since => waiting(turnState(me), T0 + since, T0));
      for (const s of [...waits, ...waits.map(idle)]) {
        const at = T0 + L.windowMs;
        const signed = act(s, other(me), claim, at + 2_000);
        for (const server of [at, at + 1, at + 1_999, at + 30_000]) {
          const replayed = act(s, other(me), claim, server);
          expect(digest(replayed, { timeless: true })).toBe(digest(signed, { timeless: true }));
          expect(replayed.timeouts).toEqual(signed.timeouts);
        }
        // The pending player's own client, early or late: its claim is legal at any time.
        const own = [-1_500, 0, 5_000].map(dt => digest(act(s, me, claim, at + dt), { timeless: true }));
        expect(new Set(own).size).toBe(1);
      }
    });
  });
});

describe.each(SEATS)('whole turns (%s)', (_seat, me) => {
  const you = other(me);
  const count = (s: GameState) => s.timeouts?.[me] ?? 0;

  /** Claims every wait of `me`'s from `s` on, each `lag` ms after the one before, until the game waits for the other player or ends. */
  function claimAll(s: GameState, by: Uid, from: number, lag = 60): { state: GameState; phases: string[]; counts: number[]; at: number } {
    const phases: string[] = [];
    const counts: number[] = [];
    let at = from;
    let state = s;
    while (!state.winner && toActOf(state) === me) {
      phases.push(state.phase === 'combat' ? `combat/${state.combatStep}` : state.phase);
      state = act(state, by, claim, at);
      counts.push(count(state));
      at += lag;
    }
    return { state, phases, counts, at: at - lag };
  }

  it('a player who acts all the time and runs out of the window loses the turn, not the match', () => {
    let s = waiting(turnState(me), T0, T0);
    for (const [card, at] of [['l1', 1_500], ['l2', 3_000], ['l3', 4_500]] as const) {
      s = act(s, me, { t: 'sacrificeLandscape', cardId: cid(me, card) }, T0 + at);
    }
    s = act(s, me, { t: 'sacrificeAncient' }, T0 + 6_300);
    expect([endsByWindow(s, true), s.deadline!.at]).toEqual([true, T0 + L.windowShownMs]);

    // Their own client, at the shown end; or the waiting player, 1 s later. The rest of the
    // turn goes in one run, with no strike, and then the game waits for the other player.
    for (const [by, from] of [[me, L.windowShownMs], [you, L.windowMs]] as const) {
      const r = claimAll(s, by, T0 + from);
      // A creature could attack, so the run ends where combat asks the other player. With
      // the answer the turn comes back, in the second main phase, with a whole new window.
      expect(r.phases).toEqual(['play1', 'combat/none', 'combat/pre', 'combat/attackers', 'combat/pre-damage']);
      expect(r.counts).toEqual([0, 0, 0, 0, 0]);
      expect([r.state.winner, toActOf(r.state)]).toEqual([undefined, you]);
      const back = act(r.state, you, { t: 'passPriority' }, r.at + 1_000);
      expect([back.phase, back.deadline]).toEqual(['play2', {
        actors: [me], kind: 'main', since: r.at + 1_000, windowAt: r.at + 1_000, at: r.at + 1_000 + L.turnShownMs,
      }]);
      const plain = claimAll(noBeings(s, me), by, T0 + from);
      expect(plain.phases).toEqual(['play1', 'play2', 'end']);
      expect([plain.state.winner, count(plain.state), plain.state.currentTurn, plain.state.phase]).toEqual([undefined, 0, you, 'replenish']);
    }

    // What the rule is for: the same run in a game whose timeouts all count ends the match
    // at the third claim, before the player even reaches the attackers step.
    const { windowMs: _ms, windowShownMs: _shown, ...noWindow } = s.cfg!;
    const counted = claimAll({ ...s, cfg: noWindow, deadline: null }, me, T0 + L.windowShownMs);
    expect([counted.phases, counted.state.winner, counted.state.endReason]).toEqual([['play1', 'combat/none', 'combat/pre'], you, 'afk']);
  });

  /**
   * The production limits, the idle player's client claiming nothing: the waiting one claims each
   * step 45 s after it began and, once 3 minutes are over, every further step at once.
   */
  const WAITING_CLAIMS = [45_150, 90_300, 135_450, 180_150, 180_250] as const;

  it('a player who does nothing in their window loses the match when it ends', () => {
    let s = waiting(turnState(me, me, { phase: 'replenish' }), T0, T0, LIMITS);
    const steps = WAITING_CLAIMS.map(at => {
      const step = [s.deadline!.kind, endsByWindow(s, true)];
      s = act(s, you, claim, T0 + at);
      return [...step, count(s), s.winner];
    });
    // The replenish and the draw step never count. The last two waits are the window's, and they count.
    expect(steps).toEqual([
      ['early', false, 0, undefined], ['early', false, 0, undefined], ['main', false, 1, undefined],
      ['main', true, 2, undefined], ['main', true, 3, you],
    ]);
    expect([s.endReason, s.deadline]).toEqual(['afk', null]);
  });

  it('one act in the window is enough: the same player loses only the rest of the turn', () => {
    let s = waiting(noBeings(turnState(me, me, { phase: 'replenish' }), me), T0, T0, LIMITS);
    for (const at of WAITING_CLAIMS.slice(0, 3)) s = act(s, you, claim, T0 + at);
    expect([count(s), s.deadline!.acted]).toEqual([1, undefined]);
    // In the last second before anyone may claim; their own move also clears the count.
    s = act(s, me, { t: 'sacrificeLandscape', cardId: cid(me, 'l1') }, T0 + 164_900);
    expect([count(s), s.deadline]).toEqual([0, {
      actors: [me], kind: 'main', since: T0 + 164_900, windowAt: T0, at: T0 + 165_000, acted: true,
    }]);
    const rest = claimAll(s, you, T0 + 180_150);
    expect([rest.phases, rest.counts]).toEqual([['play2', 'end'], [0, 0]]);
    expect([rest.state.winner, rest.state.currentTurn]).toEqual([undefined, you]);
  });

  it('a player who plays on in the next turn starts with a clean count and a whole window', () => {
    const s = waiting(noBeings(turnState(me), me), T0 + 7_000, T0);
    let next = claimAll(s, you, T0 + L.windowMs).state;
    next = act(next, you, { t: 'endTurn' }, T0 + 12_000);
    expect(next.deadline).toEqual({ actors: [me], kind: 'early', since: T0 + 12_000, windowAt: T0 + 12_000, at: T0 + 12_000 + L.earlyMs });
    next = act(next, me, advance, T0 + 12_500);
    expect([count(next), next.deadline!.acted, endsByWindow(next, true)]).toEqual([0, true, false]);
  });

  it('a player who is away, their client running: AFK in the same turn, as before (production limits)', () => {
    // The client claims each replenish and draw step after 1 s and each other step at the shown 30 s.
    let s = waiting(turnState(me, me, { phase: 'replenish' }), T0, T0, LIMITS);
    let at = T0;
    const counts: number[] = [];
    for (const wait of [1_000, 1_000, 30_000, 30_000, 30_000]) {
      at += wait + 80; // the way to the server
      s = act(s, me, claim, at);
      counts.push(count(s));
    }
    expect(counts).toEqual([0, 0, 1, 2, 3]);
    expect([s.winner, s.endReason, Math.round((at - T0) / 1_000)]).toEqual([you, 'afk', 92]);
  });
});

describe('the window and the stored state', () => {
  const s = act(waiting(turnState(P1), T0 + 1_000, T0), P1, { t: 'sacrificeLandscape', cardId: cid(P1, 'l1') }, T0 + 2_000);

  it('the timeless digest leaves out the window\'s times; the player, the kind and whether they have acted stay in', () => {
    const timeless = (x: GameState) => digest(x, { timeless: true });
    const d = s.deadline!;
    expect(d).toEqual({ actors: [P1], kind: 'main', at: T0 + 4_000, since: T0 + 2_000, windowAt: T0, acted: true });
    expect(timeless({ ...s, deadline: { ...d, at: 1, since: 2, windowAt: 3 } })).toBe(timeless(s));
    expect(timeless({ ...s, deadline: { actors: d.actors, kind: d.kind, at: 1, acted: true } })).toBe(timeless(s));
    expect(timeless({ ...s, deadline: { ...d, actors: [P2] } })).not.toBe(timeless(s));
    expect(timeless({ ...s, deadline: { ...d, kind: 'early' } })).not.toBe(timeless(s));
    // It decides a later strike, and both clients know it from the log alone.
    expect(timeless(idle(s))).not.toBe(timeless(s));
    expect(digest({ ...s, deadline: { ...d, windowAt: 3 } })).not.toBe(digest(s));
    // Both clients must agree on the length, so that is in the digest.
    expect(timeless({ ...s, cfg: { ...s.cfg!, windowMs: 1 } })).not.toBe(timeless(s));
  });

  it('survives the codec, which refuses a window that is no number, and an act that is neither true nor absent', () => {
    for (const x of [s, idle(s)]) {
      const back = decodeState(encodeState(x));
      expect(back.ok && [back.state.deadline, back.state.cfg]).toEqual([x.deadline, x.cfg]);
      expect(validateGameState(x)).toBeNull();
    }
    const reason = (over: Partial<GameState>) => validateGameState({ ...s, ...over });
    for (const acted of [false, 1, 'true']) {
      expect(reason({ deadline: { ...s.deadline!, acted: acted as boolean } })).toMatch(/^deadline\.acted: neither absent nor true/);
    }
    expect(reason({ deadline: { ...s.deadline!, since: Number.NaN } })).toMatch(/^deadline\.since: not a finite number/);
    expect(reason({ deadline: { ...s.deadline!, windowAt: '5' as unknown as number } })).toMatch(/^deadline\.windowAt: not a finite number/);
    expect(reason({ cfg: { ...s.cfg!, windowMs: -1 } })).toMatch(/^cfg\.windowMs: not a finite number >= 0/);
    expect(reason({ cfg: { ...s.cfg!, windowShownMs: Infinity } })).toMatch(/^cfg\.windowShownMs: not a finite number >= 0/);
  });
});
