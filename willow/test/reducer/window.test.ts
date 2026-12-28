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
import { digest } from '../../src/game/digest';
import { freshRound } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { computeDeadline, endsByWindow, getPending, timeoutCountsTowardAfk, turnWindow } from '../../src/game/pending';
import { toActOf } from '../../src/match/online/moves';
import {
  P1, P2, T0, accepted, card, cid, combatState, local, online, other, patchPlayer, pregameState, rejected, run, turnState, withStack,
} from './fixtures';

const SEATS = [['seat a', P1], ['seat b', P2]] as const;
const advance = { t: 'advancePhase' };
const pass = { t: 'passPriority' };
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
  ['playing a landscape', me => turnState(me), me => ({ t: 'playCard', cardId: cid(me, 'land') })],
  // Whoever casts a card keeps priority.
  ['playing a creature', me => turnState(me), me => ({ t: 'playCard', cardId: cid(me, 'ins') })],
  ['casting a spell', me => turnState(me), me => ({ t: 'playCard', cardId: cid(me, 'ign1'), target: 'opponent' })],
  ['studying a spell', me => patchPlayer(turnState(me), me, { yard: [card('c804', 'ignite')] }),
    me => ({ t: 'study', yardSpellId: 'c804', sacrificeIds: [cid(me, 'l1')], target: 'opponent' })],
  ['answering a card with one of your own', me => withStack(turnState(other(me)), other(me), me),
    me => ({ t: 'playCard', cardId: cid(me, 'ign1'), target: 'opponent' })],
  ['sacrificing a landscape', me => turnState(me), me => ({ t: 'sacrificeLandscape', cardId: cid(me, 'l1') })],
  ['three cards of the hand for a new one', me => turnState(me),
    me => ({ t: 'discardThree', cardIds: [cid(me, 'ign1'), cid(me, 'ign2'), cid(me, 'ign3')] })],
  ['a Cancel of the hand for a new Ancient', me => turnState(me), me => ({ t: 'exileCancel', cardId: cid(me, 'can') })],
  ['a card into the ritual zone', me => turnState(me), me => ({ t: 'ritualAdd', cardId: cid(me, 'l1') })],
  ['a card out of the ritual zone', me => patchPlayer(turnState(me), me, { ritualZone: [card('c801', 'landscape')] }),
    () => ({ t: 'ritualRemove', cardId: 'c801' })],
  ['two landscapes for a card', me => patchPlayer(turnState(me), me, { ritualZone: [card('c806', 'landscape'), card('c807', 'landscape')] }),
    () => ({ t: 'ritualDraw' })],
  ['the target of a ritual', me => turnState(me, me, { pendingRitualTarget: { ritualName: 'Ignite Surge', uid: me } }),
    () => ({ t: 'resolveRitualTarget', target: 'opponent' })],
  ['a ritual without its target', me => turnState(me, me, { pendingRitualTarget: { ritualName: 'Ignite Surge', uid: me } }),
    () => ({ t: 'cancelRitualTarget' })],
  ['Evolve', me => turnState(me), me => ({ t: 'evolve', wp: 3, landscapeId: cid(me, 'l1') })],
  ['Cultivate', me => patchPlayer(turnState(me), me, { yard: [card('c802', 'merfolk')] }),
    me => ({ t: 'cultivate', yardBeingId: 'c802', sacrificeIds: [cid(me, 'mer')] })],
  ['Nourish', me => patchPlayer(turnState(me), me, { yard: [card('c803', 'landscape')] }),
    me => ({ t: 'nourish', beingId: cid(me, 'mer'), yardLandscapeId: 'c803' })],

  ['Last Breath', me => patchPlayer(turnState(me), me, { yard: Array.from({ length: 10 }, (_, i) => card(`c81${i}`, 'landscape')) }),
    () => ({ t: 'lastBreath' })],
  ['the Ancient and two landscapes for three cards', me => turnState(me),
    me => ({ t: 'sacAncientAndLandscapes', landscapeIds: [cid(me, 'l1'), cid(me, 'l2')] })],
  ['the discard that asks for', me => turnState(me, me, { pendingDiscard: { uid: me, n: 1 } }),
    me => ({ t: 'discard', cardId: cid(me, 'ign1') })],
  ['a new Ancient after Grow', me => patchPlayer(turnState(me), me, { needsNewAncient: true }),
    () => ({ t: 'reselectAncient', defId: 'nest_of_swarm' })],
  ['using the Ancient', me => turnState(me), () => ({ t: 'useAncient' })],
  ['the card that Cavern of the See asks for', me => turnState(me, me, { pendingRecycle: { uid: me } }),
    me => ({ t: 'recycle', cardId: cid(other(me), 'ign1') })],
  ['choosing attackers', me => combatState(me, 'attackers'), me => ({ t: 'declareAttackers', cardIds: [cid(me, 'mer')], on: true })],
  ['going on with an attack: both may answer it, its player first', me => patchPlayer(combatState(me, 'attackers'), me, { attackers: [cid(me, 'mer')] }),
    () => advance],
  ['going on without an attack, to the second main phase', me => combatState(me, 'attackers'), () => advance],
  ['choosing blockers', me => combatState(other(me), 'blocks', me),
    me => ({ t: 'declareBlockers', pairs: [[cid(me, 'mer'), cid(other(me), 'mer')]] })],
  ['taking a block back', me => patchPlayer(combatState(other(me), 'blocks', me), me, { blockers: { [cid(me, 'mer')]: cid(other(me), 'mer') } }),
    me => ({ t: 'withdrawBlockers', cardIds: [cid(me, 'mer')] })],
  ['forming the ritual of the ritual zone', me => patchPlayer(turnState(me), me, {
    ritualZone: [card('c810', 'landscape'), card('c811', 'landscape'), card('c812', 'ignite'), card('c813', 'merfolk')],
  }), () => ({ t: 'ritualForm' })],
  ['choosing the damage mode', me => ({ ...combatState(me, 'pre-damage'), pendingDamageChoice: true }),
    () => ({ t: 'chooseDamageMode', mode: 'additive' })],
  ['a blow in your own final-blow window', me => {
    const s = patchPlayer(turnState(other(me), me, { finalBlow: { uid: me, both: false } }), me, { willPower: 0 });
    return freshRound(patchPlayer(s, me, { hand: [card('c805', 'ignite')], willPower: 1 }), me);
  }, () => ({ t: 'playCard', cardId: 'c805', target: 'opponent' })],
  ['a timeout claimed while the attackers are chosen', me => combatState(me, 'attackers'), () => claim],
];

/** `me` acts and the game waits for the other player. */
const ENDS: readonly Row[] = [
  ['the pass after a card of your own', me => withStack(turnState(me), me, me), () => pass],
  ['answering a card with a pass', me => withStack(turnState(other(me)), other(me), me), () => pass],
  // The turn player goes on: the other player may still act in the step.
  ['the draw step', me => turnState(me, me, { phase: 'draw' }), () => pass],
  ['main phase to combat', me => turnState(me), () => advance],
  ['going on to the attackers: the other player may answer first', me => combatState(me, 'pre'), () => advance],
  ['the pass once the attackers are chosen', me => combatState(me, 'attacked'), () => pass],
  ['the pass before damage', me => combatState(me, 'pre-damage'), () => pass],
  ['the pass after the damage', me => combatState(me, 'after'), () => pass],
  ['second main phase to the end step', me => turnState(me, me, { phase: 'play2' }), () => advance],
  ['the end step', me => turnState(me, me, { phase: 'end' }), () => advance],
  ['End Turn', me => turnState(me), () => ({ t: 'endTurn' })],
  ['done blocking', me => combatState(other(me), 'blocks', me), () => ({ t: 'finishBlocks' })],
  ["a pass in the other player's turn", me => turnState(other(me), me), () => pass],
  ['a timeout claimed in a main phase', me => turnState(me), () => claim],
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
    // Nobody is chosen to attack: the second main phase comes, and the game still waits for the same player.
    const acted = waiting(combatState(me, 'attackers'), T0 + 1_000, T0);
    for (const s of [acted, idle(acted)]) {
      const next = act(s, other(me), claim, T0 + 1_000 + L.turnMs);
      expect(next.deadline).toMatchObject({ actors: [me], windowAt: T0, since: T0 + 1_000 + L.turnMs });
      expect(next.deadline!.acted).toBe(s.deadline!.acted);
    }
  });

  it('a turn handed over and back starts afresh: casting, the answer, the passes, and the resolution', () => {
    const you = other(me);
    const ignite = (uid: Uid) => ({ t: 'playCard', cardId: cid(uid, 'ign1'), target: 'opponent' });
    let s = act(waiting(turnState(me), T0 + 5_000, T0), me, ignite(me), T0 + 5_500);
    expect(s.deadline).toEqual({ actors: [me], kind: 'stack', since: T0 + 5_500, windowAt: T0, at: T0 + 7_500, acted: true });
    s = act(s, me, pass, T0 + 6_000);
    s = act(s, you, ignite(you), T0 + 6_500);
    s = act(s, you, pass, T0 + 7_000);
    // What the caster did before the pass was in the window before this one.
    expect(s.deadline).toEqual({ actors: [me], kind: 'stack', since: T0 + 7_000, windowAt: T0 + 7_000, at: T0 + 9_000 });
    // The caster's own pass resolves the answer in its own turn, and it is first over the card under that: the same window goes on.
    s = act(s, me, pass, T0 + 7_500);
    expect([s.stack.length, s.deadline]).toEqual([1, {
      actors: [me], kind: 'stack', since: T0 + 7_500, windowAt: T0 + 7_000, at: T0 + 9_500, acted: true,
    }]);
    // The other player's pass resolves the last card: a whole new window again.
    s = act(act(s, me, pass, T0 + 8_000), you, pass, T0 + 8_500);
    expect([s.stack.length, s.deadline]).toEqual([0, {
      actors: [me], kind: 'main', since: T0 + 8_500, windowAt: T0 + 8_500, at: T0 + 10_500,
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

  it('under the production limits: 30 s a step, 165 s a window', () => {
    const s = (since: number) => waiting(turnState(P1), T0 + since, T0, LIMITS).deadline!.at - T0;
    expect([s(0), s(100_000), s(135_000), s(135_001), s(164_000)]).toEqual([30_000, 130_000, 165_000, 165_000, 165_000]);
  });
});

describe('who has a window', () => {
  const game = turnState(P1);
  const windowless = { afkLimit: 3, timers: { priority: 2_000, blocks: 2_000, pregame: 2_000 } };

  it('a local game never has one, whatever its config says', () => {
    const s = { ...game, cfg: onlineGameConfig(L) };
    expect(computeDeadline(s, local(T0))).toEqual({ actors: [P1], kind: 'main', at: T0 + L.turnShownMs });
    expect([turnWindow(s, false), endsByWindow({ ...s, deadline: { actors: [P1], kind: 'main', at: 1, since: 5, windowAt: 0 } }, false)])
      .toEqual([null, false]);
  });

  it('an online game has the one its config names, and half a window is none', () => {
    const plain = { actors: [P1], kind: 'main', at: T0 + 2_000 };
    expect(computeDeadline({ ...game, cfg: windowless }, online(T0))).toEqual(plain);
    expect(computeDeadline({ ...game, cfg: { ...windowless, windowMs: 9_000 } }, online(T0))).toEqual(plain);
    expect(computeDeadline({ ...game, cfg: { ...windowless, windowShownMs: 8_000 } }, online(T0))).toEqual(plain);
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
    expect(s.deadline).toEqual({ actors: [P1], kind: 'main', at: T0 + 700 + L.turnShownMs, since: T0 + 700, windowAt: T0 + 700 });
  });
});

describe('which timeouts count toward AFK', () => {
  /** The kinds that count at all, each waiting for `me` (a final-blow decline ends the game instead). */
  const KINDS: ReadonlyArray<readonly [label: string, PendingKind, (me: Uid) => GameState]> = [
    ['main', 'main', me => turnState(me)],
    ['stack', 'stack', me => withStack(turnState(other(me)), other(me), me)],
    ["respond in the other player's turn", 'respond', me => turnState(other(me), me)],
    ['respond in the own draw step', 'respond', me => turnState(me, me, { phase: 'draw' })],
    ['respond to the own attack', 'respond', me => combatState(me, 'attacked')],
    ['respond after the damage', 'respond', me => combatState(me, 'after')],
    ['blocks', 'blocks', me => combatState(other(me), 'blocks', me)],
    ['predamage', 'predamage', me => combatState(me, 'pre-damage')],
    ['damageChoice', 'damageChoice', me => ({ ...combatState(me, 'pre-damage'), pendingDamageChoice: true })],
    ['discard', 'discard', me => turnState(me, me, { pendingDiscard: { uid: me, n: 1 } })],
    ['recycle', 'recycle', me => turnState(me, me, { pendingRecycle: { uid: me } })],
  ];
  const lastWhole = L.windowShownMs - L.turnShownMs;

  describe.each(SEATS)('%s', (_seat, me) => {
    it.each(KINDS)('%s: every timeout counts, except one the window cut short for a player who has acted in it; whoever claims', (_label, kind, state) => {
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
  const stepOf = (s: GameState) => (s.phase === 'combat' ? `combat/${s.combatStep}` : s.phase);

  /** Claims every wait of `me`'s from `s` on, each `lag` ms after the one before, until the game waits for the other player or ends. */
  function claimAll(s: GameState, by: Uid, from: number, lag = 60): { state: GameState; steps: string[]; counts: number[]; at: number } {
    const steps: string[] = [];
    const counts: number[] = [];
    let at = from;
    let state = s;
    while (!state.winner && toActOf(state) === me) {
      steps.push(stepOf(state));
      state = act(state, by, claim, at);
      counts.push(count(state));
      at += lag;
    }
    return { state, steps, counts, at: at - lag };
  }

  it('a player who acts all the time and runs out of the window loses the step, not the match', () => {
    let s = waiting(turnState(me), T0, T0);
    for (const [card, at] of [['l1', 1_500], ['l2', 3_000]] as const) {
      s = act(s, me, { t: 'sacrificeLandscape', cardId: cid(me, card) }, T0 + at);
    }
    s = act(s, me, { t: 'useAncient' }, T0 + 4_500);
    s = act(s, me, { t: 'playCard', cardId: cid(me, 'land') }, T0 + 6_300);
    expect([endsByWindow(s, true), s.deadline!.at]).toEqual([true, T0 + L.windowShownMs]);

    // Their own client, at the shown end; or the waiting player, 1 s later. The other player
    // may still act in the step, and with their pass the turn goes on, with a whole new window.
    for (const [by, from] of [[me, L.windowShownMs], [you, L.windowMs]] as const) {
      const r = claimAll(s, by, T0 + from);
      expect([r.steps, r.counts, r.state.winner, toActOf(r.state)]).toEqual([['play1'], [0], undefined, you]);
      const back = act(r.state, you, pass, r.at + 1_000);
      expect([stepOf(back), back.deadline]).toEqual(['combat/pre', {
        actors: [me], kind: 'respond', since: r.at + 1_000, windowAt: r.at + 1_000, at: r.at + 1_000 + L.turnShownMs,
      }]);
      const plain = act(claimAll(noBeings(s, me), by, T0 + from).state, you, pass, r.at + 1_000);
      expect([stepOf(plain), count(plain), plain.winner]).toEqual(['play2', 0, undefined]);
    }
  });

  it('a run of claims that takes the next step along costs them no strike either; in a game whose timeouts all count it ends the match', () => {
    let s = waiting(combatState(me, 'attackers'), T0, T0);
    for (const [t, at] of [['ritualAdd', 1_500], ['ritualRemove', 3_000], ['ritualAdd', 4_500], ['ritualRemove', 6_300]] as const) {
      s = act(s, me, { t, cardId: cid(me, 'l1') }, T0 + at);
    }
    expect([endsByWindow(s, true), s.deadline!.at]).toEqual([true, T0 + L.windowShownMs]);

    // Nobody is chosen to attack, so the second main phase follows in the same window: both are free.
    // In the end step a new window begins, in which they do nothing: that one counts.
    for (const [by, from] of [[me, L.windowShownMs], [you, L.windowMs]] as const) {
      const run = claimAll(s, by, T0 + from);
      expect([run.steps, run.counts, run.state.winner, toActOf(run.state)]).toEqual([['combat/attackers', 'play2'], [0, 0], undefined, you]);
      const back = act(run.state, you, pass, run.at + 1_000);
      const last = claimAll(back, by, back.deadline!.at + (by === you ? 1_000 : 0));
      expect([last.steps, last.counts, last.state.winner]).toEqual([['end'], [1], undefined]);
      const yours = act(last.state, you, pass, last.at + 1_000);
      expect([yours.currentTurn, yours.phase, count(yours)]).toEqual([you, 'draw', 1]);
    }

    // What the rule is for: without it the same three claims are three strikes.
    const { windowMs: _ms, windowShownMs: _shown, ...noWindow } = s.cfg!;
    const counted = claimAll({ ...s, cfg: noWindow, deadline: null }, me, T0 + L.windowShownMs);
    expect([counted.steps, counted.counts]).toEqual([['combat/attackers', 'play2'], [1, 2]]);
    const lost = claimAll(act(counted.state, you, pass, counted.at + 1_000), me, counted.at + 1_000 + L.turnShownMs);
    expect([lost.steps, lost.state.winner, lost.state.endReason]).toEqual([['end'], you, 'afk']);
  });

  /** When the waiting player may claim the step, under the production limits: 45 s after it began. */
  const WAITING_CLAIM = 45_150;

  /** `me` does nothing: `by` claims each of their steps `wait` ms after it began, and the other player passes at once. */
  function away(from: GameState, by: Uid, wait: number): { state: GameState; steps: unknown[][]; ms: number } {
    const steps: unknown[][] = [];
    let state = waiting(from, T0, T0, LIMITS);
    let now = T0;
    for (let i = 0; i < 12 && !state.winner; i++) {
      if (toActOf(state) === you) {
        now += 60;
        state = act(state, you, pass, now);
        continue;
      }
      const step = [stepOf(state), state.deadline!.kind, endsByWindow(state, true)];
      now += wait;
      state = act(state, by, claim, now);
      steps.push([...step, count(state), state.winner]);
    }
    return { state, steps, ms: now - T0 };
  }

  it('a player who does nothing at all loses the match with their third step, before any window of theirs ends', () => {
    const r = away(turnState(me), you, WAITING_CLAIM);
    expect(r.steps).toEqual([
      ['play1', 'main', false, 1, undefined], ['combat/pre', 'respond', false, 2, undefined], ['combat/attackers', 'main', false, 3, you],
    ]);
    expect([r.state.endReason, r.state.deadline]).toEqual(['afk', null]);
    // Here the last two steps share a window: the claims come 45 s and 90 s into its 180 s.
    const shared = away(combatState(me, 'pre'), you, WAITING_CLAIM);
    expect(shared.steps).toEqual([
      ['combat/pre', 'respond', false, 1, undefined], ['combat/attackers', 'main', false, 2, undefined], ['play2', 'main', false, 3, you],
    ]);
    expect([shared.state.endReason, shared.state.deadline]).toEqual(['afk', null]);
  });

  it('one act in the window is enough: the same player loses only the rest of the turn', () => {
    let s = waiting(combatState(me, 'attackers'), T0, T0, LIMITS);
    s = act(s, you, claim, T0 + WAITING_CLAIM);
    expect([stepOf(s), count(s), s.deadline!.windowAt, s.deadline!.acted]).toEqual(['play2', 1, T0, undefined]);
    // In the last second before anyone may claim; their own move also clears the count.
    s = act(s, me, { t: 'sacrificeLandscape', cardId: cid(me, 'l1') }, T0 + 164_900);
    expect([count(s), s.deadline]).toEqual([0, {
      actors: [me], kind: 'main', since: T0 + 164_900, windowAt: T0, at: T0 + 165_000, acted: true,
    }]);
    let rest = claimAll(s, you, T0 + 180_150);
    expect([rest.steps, rest.counts]).toEqual([['play2'], [0]]);
    // The end step comes with a window of its own, and there they are away again.
    rest = claimAll(act(rest.state, you, pass, T0 + 181_000), you, T0 + 181_000 + WAITING_CLAIM);
    expect([rest.steps, rest.counts]).toEqual([['end'], [1]]);
    s = act(rest.state, you, pass, rest.at + 1_000);
    expect([s.winner, s.currentTurn]).toEqual([undefined, you]);
  });

  it('a player who plays on in the next turn starts with a clean count and a whole window', () => {
    // Away in the last two steps of the turn.
    let s = claimAll(waiting(turnState(me, me, { phase: 'play2' })), you, T0 + 3_000).state;
    s = claimAll(act(s, you, pass, T0 + 4_000), you, T0 + 7_000).state;
    s = act(s, you, pass, T0 + 8_000);
    expect([s.currentTurn, count(s)]).toEqual([you, 2]);
    // The other player goes to their end step at once. There this player may still act, and their pass begins their own turn.
    s = act(s, you, { t: 'endTurn' }, T0 + 12_000);
    expect([count(s), s.deadline]).toEqual([2, {
      actors: [me], kind: 'respond', since: T0 + 12_000, windowAt: T0 + 12_000, at: T0 + 12_000 + L.turnShownMs,
    }]);
    s = act(s, me, pass, T0 + 12_500);
    expect([s.currentTurn, s.phase, count(s)]).toEqual([me, 'draw', 0]);
    expect([s.deadline!.windowAt, s.deadline!.acted, endsByWindow(s, true)]).toEqual([T0 + 12_000, true, false]);
  });

  it('a player who is away, their client running: it claims each step at the shown 30 s, and they lose in the same turn (production limits)', () => {
    const r = away(turnState(me), me, 30_000 + 80); // the way to the server
    expect(r.steps.map(([, , cut, n]) => [cut, n])).toEqual([[false, 1], [false, 2], [false, 3]]);
    expect([r.state.winner, r.state.endReason, r.state.currentTurn, Math.round(r.ms / 1_000)]).toEqual([you, 'afk', me, 90]);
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
});
