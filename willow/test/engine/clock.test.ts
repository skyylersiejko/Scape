// The time in an online game (src/game/clock.ts, CONTRACT.md §6.8), by the rules of MTG Arena: when the clocks run
// and for how long, what adds to them, the rope and the extra time, and what comes of a time that is up. All of it goes
// through the reducer, as both peers and a replay play a game. What the screen reads (clockView) stands at the end.
//
// The games are built by hand (test/reducer/fixtures.ts: each player has three landscapes and a Merfolk that can
// attack). They are told in seconds after T0, when the game begins to wait, and every number is worked out by hand.
// The waiting player's claims against the rules and the replay: test/match/online. The board: test/screens/board-clocks.test.ts.
import { describe, expect, it } from 'vitest';
import type { GameState, PendingKind, PlayerClock } from '../../src/types';
import { STACK_TIMEOUT_LOG } from '../../src/game/actions/turn';
import { ACTION_FAMILIES, type Uid } from '../../src/game/actions/types';
import { clockView, timeUp } from '../../src/game/clock';
import { digest } from '../../src/game/digest';
import { createInitialGameState, freshRound, getPlayerState } from '../../src/game/engine';
import { getPending } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { LIMITS, TEST_LIMITS, onlineGameConfig } from '../../src/net/contract';
import {
  ONLINE_CFG, P1, P2, T0, accepted, card, cid, combatState, local, online, other, patchPlayer, pregameState, rejected, run, turnState,
  waiting, withStack,
} from '../reducer/fixtures';

const SEATS = [['player 1', P1], ['player 2', P2]] as const;

const PASS = { t: 'passPriority' };
const ADVANCE = { t: 'advancePhase' };
const END_TURN = { t: 'endTurn' };
const CLAIM = { t: 'claimTimeout' };
const ANCIENT = { t: 'useAncient' };
const landscape = (uid: Uid) => ({ t: 'playCard', cardId: cid(uid, 'land') });
const ignite = (uid: Uid) => ({ t: 'playCard', cardId: cid(uid, 'ign1'), target: 'opponent' });
const attack = (uid: Uid, on: boolean) => ({ t: 'declareAttackers', cardIds: [cid(uid, 'mer')], on });
const block = (uid: Uid) => ({ t: 'declareBlockers', pairs: [[cid(uid, 'mer'), cid(other(uid), 'mer')]] });

// ── Seconds ───────────────────────────────────────────────────────────────

const at = (second: number): number => T0 + Math.round(second * 1000);
const TIMES = ['used', 'length', 'game', 'idle'] as const;
/** The times of a clock, each turned by `turn`. */
const times = <C extends Partial<PlayerClock>>(c: C, turn: (n: number) => number): C =>
  ({ ...c, ...Object.fromEntries(TIMES.flatMap(key => (c[key] === undefined ? [] : [[key, turn(c[key])]]))) });

/** `state` begins to wait at second 0. Both clocks are new, but for what `clocks` says of them, in seconds. */
const begun = (state: GameState, clocks: Record<Uid, Partial<PlayerClock>> = {}): GameState =>
  waiting(state, T0, Object.fromEntries(Object.entries(clocks).map(([uid, c]) => [uid, times(c, n => Math.round(n * 1000))])));
const act = (s: GameState, by: Uid, action: unknown, second: number): GameState => accepted(run(applyAction, s, by, action, online(at(second))));
const refusal = (s: GameState, by: Uid, action: unknown, second: number): string => rejected(run(applyAction, s, by, action, online(at(second))));

/** A player's clocks, in seconds. */
const clock = (s: GameState, uid: Uid): PlayerClock => times(s.clocks![uid], n => n / 1000);
/** The running wait: whom the game asks, since when, and from when until when their turn clock runs. */
function wait(s: GameState): { uid: Uid; since: number; from: number; until: number } {
  const { actors, since, from, at: until } = s.deadline!;
  const [a, b, c] = [since!, from!, until].map(ms => (ms - T0) / 1000);
  return { uid: actors[0], since: a, from: b, until: c };
}
const step = (s: GameState): string => (s.phase === 'combat' ? `combat/${s.combatStep}` : s.phase);

// ── Moves ─────────────────────────────────────────────────────────────────

type Row = readonly [label: string, state: (me: Uid) => GameState, action: (me: Uid) => unknown];
/** ... and the seconds that the move adds to the clock of its player, and of the other one. */
type Added = readonly [...row: Row, seconds: readonly [mine: number, theirs: number]];

const NOTHING = [0, 0] as const;
/** What a complete move of their own gives a player. */
const MOVE = [7, 0] as const;

/** `me` acts and the game goes on asking `me`. */
const KEEPS: readonly Added[] = [
  ['playing a landscape', me => turnState(me), landscape, MOVE],
  // Whoever casts a card keeps priority.
  ['playing a being', me => turnState(me), me => ({ t: 'playCard', cardId: cid(me, 'ins') }), MOVE],
  ['casting a spell', me => turnState(me), ignite, MOVE],
  ['studying a spell', me => patchPlayer(turnState(me), me, { yard: [card('c804', 'ignite')] }),
    me => ({ t: 'study', yardSpellId: 'c804', sacrificeIds: [cid(me, 'l1')], target: 'opponent' }), MOVE],
  ['answering a card with one of your own', me => withStack(turnState(other(me)), other(me), me), ignite, MOVE],
  ['a pass in your own turn that resolves a card: you have priority again', me => ({ ...withStack(turnState(me), other(me), me), passedBy: other(me) }),
    () => PASS, NOTHING],
  ['sacrificing a landscape', me => turnState(me), me => ({ t: 'sacrificeLandscape', cardId: cid(me, 'l1') }), MOVE],
  ['three cards of the hand for a new one', me => turnState(me),
    me => ({ t: 'discardThree', cardIds: [cid(me, 'ign1'), cid(me, 'ign2'), cid(me, 'ign3')] }), MOVE],
  ['a Cancel of the hand for a new Ancient', me => turnState(me), me => ({ t: 'exileCancel', cardId: cid(me, 'can') }), MOVE],
  ['a card into the ritual zone', me => turnState(me), me => ({ t: 'ritualAdd', cardId: cid(me, 'l1') }), NOTHING],
  ['a card out of the ritual zone', me => patchPlayer(turnState(me), me, { ritualZone: [card('c801', 'landscape')] }),
    () => ({ t: 'ritualRemove', cardId: 'c801' }), NOTHING],
  ['two landscapes for a card', me => patchPlayer(turnState(me), me, { ritualZone: [card('c806', 'landscape'), card('c807', 'landscape')] }),
    () => ({ t: 'ritualDraw' }), MOVE],
  ['forming the ritual of the ritual zone', me => patchPlayer(turnState(me), me, {
    ritualZone: [card('c810', 'landscape'), card('c811', 'landscape'), card('c812', 'ignite'), card('c813', 'merfolk')],
  }), () => ({ t: 'ritualForm' }), MOVE],
  ['the target of a ritual', me => turnState(me, me, { pendingRitualTarget: { ritualName: 'Ignite Surge', uid: me } }),
    () => ({ t: 'resolveRitualTarget', target: 'opponent' }), NOTHING],
  ['a ritual without its target', me => turnState(me, me, { pendingRitualTarget: { ritualName: 'Ignite Surge', uid: me } }),
    () => ({ t: 'cancelRitualTarget' }), NOTHING],
  ['Evolve', me => turnState(me), me => ({ t: 'evolve', wp: 3, landscapeId: cid(me, 'l1') }), MOVE],
  // It is free, and can be turned back.
  ['Cultivate', me => patchPlayer(turnState(me), me, { yard: [card('c802', 'merfolk')] }),
    me => ({ t: 'cultivate', yardBeingId: 'c802', sacrificeIds: [cid(me, 'mer')] }), NOTHING],
  ['Nourish', me => patchPlayer(turnState(me), me, { yard: [card('c803', 'landscape')] }),
    me => ({ t: 'nourish', beingId: cid(me, 'mer'), yardLandscapeId: 'c803' }), MOVE],
  ['Last Breath', me => patchPlayer(turnState(me), me, { yard: Array.from({ length: 10 }, (_, i) => card(`c82${i}`, 'landscape')) }),
    () => ({ t: 'lastBreath' }), MOVE],
  ['the Ancient and two landscapes for three cards', me => turnState(me),
    me => ({ t: 'sacAncientAndLandscapes', landscapeIds: [cid(me, 'l1'), cid(me, 'l2')] }), MOVE],
  ['the discard that asks for', me => turnState(me, me, { pendingDiscard: { uid: me, n: 1 } }),
    me => ({ t: 'discard', cardId: cid(me, 'ign1') }), NOTHING],
  ['a new Ancient after Grow', me => patchPlayer(turnState(me), me, { needsNewAncient: true }),
    () => ({ t: 'reselectAncient', defId: 'nest_of_swarm' }), NOTHING],
  ['using the Ancient', me => turnState(me), () => ANCIENT, MOVE],
  ['the card that Cavern of the See asks for', me => turnState(me, me, { pendingRecycle: { uid: me } }),
    me => ({ t: 'recycle', cardId: cid(other(me), 'ign1') }), NOTHING],
  ['choosing an attacker', me => combatState(me, 'attackers'), me => attack(me, true), NOTHING],
  ['taking an attacker back', me => patchPlayer(combatState(me, 'attackers'), me, { attackers: [cid(me, 'mer')] }), me => attack(me, false), NOTHING],
  ['going on with an attack: both may answer it, its player first', me => patchPlayer(combatState(me, 'attackers'), me, { attackers: [cid(me, 'mer')] }),
    () => ADVANCE, MOVE],
  ['going on without an attack, to the second play phase', me => combatState(me, 'attackers'), () => ADVANCE, [0, 15]],
  ['choosing a blocker', me => combatState(other(me), 'blocks', me), block, NOTHING],
  ['taking a block back', me => patchPlayer(combatState(other(me), 'blocks', me), me, { blockers: { [cid(me, 'mer')]: cid(other(me), 'mer') } }),
    me => ({ t: 'withdrawBlockers', cardIds: [cid(me, 'mer')] }), NOTHING],
  ['choosing how the damage counts', me => ({ ...combatState(me, 'pre-damage'), pendingDamageChoice: true }),
    () => ({ t: 'chooseDamageMode', mode: 'additive' }), NOTHING],
  ['a blow in your own final-blow window', me => {
    const s = patchPlayer(turnState(other(me), me, { finalBlow: { uid: me, both: false } }), me, { hand: [card('c805', 'ignite')], willPower: 1 });
    return freshRound(s, me);
  }, () => ({ t: 'playCard', cardId: 'c805', target: 'opponent' }), MOVE],
];

/** `me` acts and the game asks the other player, whose clock gets the seconds at the end of a row: most of these moves add no time. */
const ENDS: ReadonlyArray<readonly [...row: Row, theirs?: number]> = [
  ['the pass after a card of your own', me => withStack(turnState(me), me, me), () => PASS],
  ['answering a card with a pass', me => withStack(turnState(other(me)), other(me), me), () => PASS],
  ["a pass in the other player's turn that resolves a card", me => ({ ...withStack(turnState(other(me)), other(me), me), passedBy: other(me) }), () => PASS],
  // The turn player goes on: the other player may still act in the step.
  ['the draw step', me => turnState(me, me, { phase: 'draw' }), () => PASS],
  ['the first play phase', me => turnState(me), () => ADVANCE],
  ['before the attackers', me => combatState(me, 'pre'), () => ADVANCE],
  ['the pass once the attack is made', me => combatState(me, 'attacked'), () => PASS],
  ['done blocking', me => combatState(other(me), 'blocks', me), () => ({ t: 'finishBlocks' })],
  ['the pass before the damage', me => combatState(me, 'pre-damage'), () => PASS],
  ['the pass after the damage', me => combatState(me, 'after'), () => PASS],
  ['the second play phase', me => turnState(me, me, { phase: 'play2' }), () => ADVANCE],
  ['the end step', me => turnState(me, me, { phase: 'end' }), () => ADVANCE],
  ['End Turn', me => turnState(me, me, { phase: 'play2' }), () => END_TURN],
  ['End Turn from the first play phase, past the second one', me => turnState(me), () => END_TURN, 15],
  ["a pass in the other player's turn", me => turnState(other(me), me), () => PASS],
];

// ──────────────────────────────────────────────────────────────────────────

it('the numbers of the live game', () => {
  expect(onlineGameConfig(LIMITS)).toEqual({
    pregameMs: 60_000,
    clock: {
      delayMs: 2_000, turnMs: 61_000, answerMs: 45_000, ropeMs: 30_000, extraMs: 30_000, extraMax: 4, quickTurns: 3, addedMs: 1_000,
      idleMs: 150_000, gameMs: 900_000,
    },
  });
});

describe.each(SEATS)('when the turn clock runs (%s)', (_seat, me) => {
  const you = other(me);

  it('not before both Ancients are chosen: the second pick, whoever makes it, begins both clocks and the first wait', () => {
    const pick = { t: 'selectAncient', defId: 'misty_isle' };
    for (const [first, second] of [[me, you], [you, me]]) {
      const one = act(pregameState({ currentTurn: me, priorityPlayer: me, cfg: ONLINE_CFG }), first, pick, 3);
      expect([one.clocks, one.deadline]).toEqual([undefined, { actors: [second], kind: 'pregame', at: at(63) }]);
      const s = act(one, second, pick, 5);
      expect(wait(s)).toEqual({ uid: me, since: 5, from: 7, until: 68 });
      const fresh = { used: 0, rope: false, quick: 0, extra: 0, game: 0, idle: 0 };
      expect([clock(s, me), clock(s, you)]).toEqual([{ ...fresh, length: 61 }, { ...fresh, length: 45 }]);
    }
  });

  it('2 s after the game begins to wait for the player, once: not again while it goes on asking them', () => {
    let s = begun(turnState(me));
    expect(wait(s)).toEqual({ uid: me, since: 0, from: 2, until: 63 });
    s = act(s, me, { t: 'ritualAdd', cardId: cid(me, 'l1') }, 0.5);
    expect([wait(s), clock(s, me).used]).toEqual([{ uid: me, since: 0.5, from: 2, until: 63 }, 0]);
    s = act(s, me, { t: 'ritualRemove', cardId: cid(me, 'l1') }, 10);
    expect([wait(s), clock(s, me).used]).toEqual([{ uid: me, since: 10, from: 2, until: 63 }, 8]);
    s = act(s, me, { t: 'ritualAdd', cardId: cid(me, 'l1') }, 25);
    expect([wait(s), clock(s, me).used]).toEqual([{ uid: me, since: 25, from: 2, until: 63 }, 23]);
  });

  it('it stands while the other player is asked, who has 45 s and 2 s of their own; what is used stays used, and the 2 s come again', () => {
    let s = act(begun(turnState(me, me, { phase: 'draw' })), me, PASS, 10);
    expect([wait(s), clock(s, me).used]).toEqual([{ uid: you, since: 10, from: 12, until: 57 }, 8]);
    s = act(s, you, PASS, 20);
    expect([step(s), wait(s), clock(s, me).used, clock(s, you).used]).toEqual(['play1', { uid: me, since: 20, from: 22, until: 75 }, 8, 8]);
    // Quicker than the 2 s: nothing is used.
    s = act(s, me, PASS, 21.999);
    expect([wait(s), clock(s, me).used]).toEqual([{ uid: you, since: 21.999, from: 23.999, until: 60.999 }, 8]);
  });

  it('no 2 s for a player with nothing left: the answer is due at once. With extra time left they have them', () => {
    expect(wait(begun(turnState(me), { [me]: { used: 61 } }))).toEqual({ uid: me, since: 0, from: 0, until: 0 });
    expect(wait(begun(turnState(me), { [me]: { used: 61, extra: 1 } }))).toEqual({ uid: me, since: 0, from: 2, until: 32 });
    expect(wait(begun(turnState(me), { [me]: { used: 60.999 } }))).toEqual({ uid: me, since: 0, from: 2, until: 2.001 });
  });

  it('a new turn: both have a full clock again, and the 2 s come again, also for the player who was asked until then', () => {
    const before = {
      [me]: { used: 70, length: 112, rope: true, quick: 1, extra: 2, game: 80, idle: 5 },
      [you]: { used: 40, length: 88, rope: true, quick: 2, extra: 1, game: 90, idle: 6 },
    };
    const s = act(begun(turnState(me, you, { phase: 'end', passedBy: me }), before), you, PASS, 12);
    // 61 s, and the 30 of their extra time.
    expect([s.currentTurn, step(s), wait(s)]).toEqual([you, 'draw', { uid: you, since: 12, from: 14, until: 105 }]);
    // What a player keeps for the whole game stays.
    expect(clock(s, me)).toEqual({ used: 0, length: 45, rope: false, quick: 1, extra: 2, game: 80, idle: 5 });
    expect(clock(s, you)).toEqual({ used: 0, length: 61, rope: false, quick: 2, extra: 1, game: 102, idle: 0 });
  });

  it("guard: a move whose time lies before the wait's, as a client's own clock may have it, takes no time", () => {
    const s = act(begun(turnState(me)), me, { t: 'ritualAdd', cardId: cid(me, 'l1') }, -1);
    expect(clock(s, me)).toMatchObject({ used: 0, game: 0, idle: 0 });
    expect(wait(s)).toEqual({ uid: me, since: -1, from: 2, until: 63 });
  });

  it('guard: a state with clocks and no running wait keeps them', () => {
    const s = act({ ...begun(turnState(me), { [me]: { used: 20, game: 40 }, [you]: { used: 5 } }), deadline: null }, me, PASS, 7);
    expect([clock(s, me), clock(s, you), wait(s)]).toMatchObject([{ used: 20, game: 40 }, { used: 5, game: 0 }, { uid: you, since: 7, from: 9, until: 49 }]);
  });
});

it('the two lists of moves cover every action of a running game, but those that end it and the claimed timeout', () => {
  const listed = [...KEEPS, ...ENDS].map(([, , action]) => (action(P1) as { t: string }).t);
  expect([...new Set(listed)].sort()).toEqual(
    Object.values(ACTION_FAMILIES).flat().filter(t => !['selectAncient', 'concede', 'claimAbandon', 'claimTimeout'].includes(t)).sort(),
  );
});

describe.each(SEATS)('every move (%s)', (_seat, me) => {
  const you = other(me);
  /** The lengths of new clocks. */
  const lengths = (s: GameState) => (s.currentTurn === me ? [61, 45] : [45, 61]);
  // The player has 8 s on their clock when they act, and the other one has used 20: nobody is so full that time is lost.
  const acts = (state: GameState, action: unknown) => act(begun(state, { [you]: { used: 20 } }), me, action, 10);

  it.each(KEEPS)('the same player goes on, on the same clock: %s', (_label, state, action, [mine, theirs]) => {
    const [length, others] = lengths(state(me));
    const s = acts(state(me), action(me));
    expect(wait(s)).toEqual({ uid: me, since: 10, from: 2, until: 2 + length + mine });
    expect(clock(s, me)).toMatchObject({ used: 8, length: length + mine, game: 10, idle: 0 });
    expect(clock(s, you)).toMatchObject({ used: 20, length: others + theirs, game: 0 });
  });

  it.each(ENDS.map(([label, state, action, theirs = 0]) => [label, state, action, theirs] as const))('the other player is asked, after 2 s of their own: %s', (_label, state, action, theirs) => {
    const [length, others] = lengths(state(me));
    const s = acts(state(me), action(me));
    expect(wait(s)).toEqual({ uid: you, since: 10, from: 12, until: 12 + others + theirs - 20 });
    expect(clock(s, me)).toMatchObject({ used: 8, length, game: 10, idle: 0 });
    expect(clock(s, you)).toMatchObject({ used: 20, length: others + theirs, game: 0 });
  });

  it('going to and fro gains nobody time: an attacker, a card of the ritual zone, a blocker, one being for another of the yard', () => {
    let s = begun(combatState(me, 'attackers'));
    for (const second of [4, 8, 12, 16]) {
      s = act(act(s, me, attack(me, true), second), me, attack(me, false), second + 1);
      s = act(act(s, me, { t: 'ritualAdd', cardId: cid(me, 'l1') }, second + 2), me, { t: 'ritualRemove', cardId: cid(me, 'l1') }, second + 3);
    }
    expect([clock(s, me), wait(s).until]).toMatchObject([{ used: 17, length: 61 }, 63]);
    s = begun(combatState(you, 'blocks', me));
    for (const second of [4, 8, 12, 16]) {
      s = act(act(s, me, block(me), second), me, { t: 'withdrawBlockers', cardIds: [cid(me, 'mer')] }, second + 1);
    }
    expect([clock(s, me), wait(s).until]).toMatchObject([{ used: 15, length: 45 }, 47]);
    s = begun(patchPlayer(turnState(me), me, { yard: [card('c802', 'merfolk')] }));
    const swap = (yardBeingId: string, given: string) => ({ t: 'cultivate', yardBeingId, sacrificeIds: [given] });
    for (const second of [4, 8, 12, 16]) s = act(act(s, me, swap('c802', cid(me, 'mer')), second), me, swap(cid(me, 'mer'), 'c802'), second + 1);
    expect([clock(s, me), wait(s).until]).toMatchObject([{ used: 15, length: 61 }, 63]);
  });
});

describe.each(SEATS)('the time that is added (%s has the turn)', (_seat, me) => {
  const you = other(me);

  /** `uid`'s beings, one for each letter: `.` stands, `x` lies, `w` is a Wasp, which flies. */
  const beings = (uid: Uid, line: string) => [...line].map((k, i) =>
    card(`c${uid === P1 ? 3 : 4}0${i}`, k === 'w' ? 'wasp' : 'merfolk', { exhausted: k === 'x' }));
  const board = (s: GameState, uid: Uid, line: string): GameState => patchPlayer(s, uid, { battlefield: [card(cid(uid, 'l1'), 'landscape'), ...beings(uid, line)] });
  /** The turn player has passed: with the pass of the other one the step is over. */
  const passed = (s: GameState): GameState => ({ ...s, passedBy: me });
  /** `by`'s move in second 2, before anything of their clock is used: the seconds that it adds to the turn player and to the other one, who has used `used` before. */
  function added(state: GameState, by: Uid, action: unknown, used = 45): [number, number] {
    const s = act(begun(state, { [you]: { used } }), by, action, 2);
    return [clock(s, me).length - 61, clock(s, you).length - 45];
  }

  /** The pass of whoever holds priority lets the card resolve that brings them to 0, and they can strike back. */
  const dying = (s: GameState): GameState =>
    [me, you].reduce<GameState>((state, uid) => patchPlayer(state, uid, { willPower: 2 }), { ...s, passedBy: other(s.priorityPlayer!) });

  // Nothing is left to the other player here, so that nothing of what they get is lost.
  const MOMENTS: ReadonlyArray<readonly [string, GameState, Uid, unknown, readonly [number, number]]> = [
    ['a card of the turn player', turnState(me), me, landscape(me), [7, 0]],
    ['a card of the other player', withStack(turnState(me), me, you), you, ignite(you), [0, 7]],
    ['the Ancient of the turn player', turnState(me), me, ANCIENT, [7, 0]],
    ['the Ancient of the other player', turnState(me, you), you, ANCIENT, [0, 7]],
    ['a ritual of the turn player', patchPlayer(turnState(me), me, { ritualZone: [card('c806', 'landscape'), card('c807', 'landscape')] }), me,
      { t: 'ritualDraw' }, [7, 0]],
    ['the draw step is over', passed(turnState(me, you, { phase: 'draw' })), you, PASS, [0, 0]],
    ['the combat begins', passed(turnState(me, you)), you, PASS, [0, 15]],
    ['the attackers are to be chosen', passed(combatState(me, 'pre', you)), you, PASS, [22, 0]],
    ['the attack is made', patchPlayer(combatState(me, 'attackers'), me, { attackers: [cid(me, 'mer')] }), me, ADVANCE, [7, 0]],
    ['the blockers are to be chosen', passed(combatState(me, 'attacked', you)), you, PASS, [15, 13]],
    // The step goes by, as Arena's does, with its time.
    ['nobody can block', board(passed(combatState(me, 'attacked', you)), you, 'x'), you, PASS, [15, 10]],
    ['the blocks are over', combatState(me, 'blocks', you), you, { t: 'finishBlocks' }, [0, 0]],
    ['the damage is dealt', passed(combatState(me, 'pre-damage', you)), you, PASS, [7, 7]],
    ['the second play phase begins after the combat', passed(combatState(me, 'after', you)), you, PASS, [0, 15]],
    ['the second play phase begins without an attack', combatState(me, 'attackers'), me, ADVANCE, [0, 15]],
    ['the second play phase begins without a combat', board(passed(turnState(me, you)), me, ''), you, PASS, [0, 15]],
    ['the end step begins', passed(turnState(me, you, { phase: 'play2' })), you, PASS, [0, 0]],
    ['the turn goes from its first play phase to its end', turnState(me), me, END_TURN, [0, 15]],
    ['... and from its second one', turnState(me, me, { phase: 'play2' }), me, END_TURN, [0, 0]],
    ['a final blow of the turn player', dying(withStack(turnState(me), you, me)), me, PASS, [20, 0]],
    ['a final blow of the other player', dying(withStack(turnState(me), me, you)), you, PASS, [0, 20]],
  ];
  it.each(MOMENTS)('%s', (_moment, state, by, action, seconds) => {
    expect(added(state, by, action)).toEqual(seconds);
  });

  it.each([
    // [the turn player's beings, the other one's, the seconds of the attackers step]
    ['.', '.', 22],
    ['...', '..', 24],
    ['..', '....', 24],
    ['...', '', 20],
    ['.xx', '...', 22],
    ['...', 'xx', 24],
    ['w.', '..', 24],
  ])('attackers: 20 s, and 2 s for each being that can attack, but no more of them than the other player has beings: %j against %j', (mine, theirs, seconds) => {
    expect(added(board(board(passed(combatState(me, 'pre', you)), me, mine), you, theirs), you, PASS)).toEqual([seconds, 0]);
  });

  it.each([
    // [the attackers, the defender's beings, the seconds of the defender]
    ['.', '.', 13],
    ['..', '.', 13],
    ['.', '...', 13],
    ['...', '..', 16],
    ['...', '....', 19],
    ['..', '.x', 13],
    // Only a flyer blocks a flyer.
    ['ww', 'w..', 13],
    ['w.', '..', 16],
    // Nobody can block: they are not asked, and have the time all the same.
    ['w', '..', 10],
    ['..', '', 10],
  ])('blockers: 10 s, and 3 s for each being that can block one of the attackers, but no more of them than there are attackers: %j against %j', (attackers, theirs, seconds) => {
    const s = board(board(passed(combatState(me, 'attacked', you)), me, attackers), you, theirs);
    expect(added(patchPlayer(s, me, { attackers: beings(me, attackers).map(c => c.id) }), you, PASS)).toEqual([15, seconds]);
  });

  it('a being in the ritual zone is in play: it counts among those of the other player and those that can block, but it cannot attack', () => {
    const inZone = (s: GameState, uid: Uid, line: string) => patchPlayer(board(s, uid, ''), uid, { ritualZone: beings(uid, line) });
    const mine = passed(combatState(me, 'pre', you));
    expect(added(inZone(board(mine, me, '..'), you, '..'), you, PASS)).toEqual([24, 0]);
    const one = getPlayerState(board(mine, me, '.'), me);
    expect(added(patchPlayer(board(mine, you, '..'), me, { battlefield: one.battlefield, ritualZone: [card('c801', 'merfolk')] }), you, PASS)).toEqual([22, 0]);
    expect(added(inZone(passed(combatState(me, 'attacked', you)), you, '.'), you, PASS)).toEqual([15, 13]);
  });

  it.each([
    // [what the other player has used of their 45 s, and gets as the combat begins, for a card, for the damage, for the blocks, and as the second play phase begins]
    [0, 0, 0, 0, 13, 15],
    [4, 4, 4, 4, 13, 15],
    [7, 7, 7, 7, 13, 15],
    [14, 14, 7, 7, 13, 15],
    [15, 15, 7, 7, 13, 15],
    [30, 15, 7, 7, 13, 15],
  ])('the other player has used %i s: the combat, a card and the damage fill their clock up to 45 s left at most, the blocks and the second play phase go past that', (used, ...seconds) => {
    const states: Array<[GameState, unknown]> = [
      [passed(turnState(me, you)), PASS],
      [withStack(turnState(me), me, you), ignite(you)],
      [passed(combatState(me, 'pre-damage', you)), PASS],
      [passed(combatState(me, 'attacked', you)), PASS],
      [passed(combatState(me, 'after', you)), PASS],
    ];
    expect(states.map(([s, action]) => added(s, you, action, used)[1])).toEqual(seconds);
  });

  it('whoever has more than 45 s left keeps it, and extra time does not count as left', () => {
    const combat = passed(turnState(me, you));
    expect(clock(act(begun(combat, { [you]: { used: 5, length: 65 } }), you, PASS, 2), you)).toMatchObject({ used: 5, length: 65 });
    expect(clock(act(begun(combat, { [you]: { used: 35, extra: 4 } }), you, PASS, 2), you)).toMatchObject({ used: 35, length: 60, extra: 4 });
  });

  // [who chooses, what they have used of the whole, what is left for the choice: with the 7 s of the Cancel, and 15 s at least]
  it.each([[me, 60, 61, 15], [me, 50, 61, 17], [me, 0, 61, 67], [you, 45, 45, 15], [you, 30, 45, 21], [you, 0, 45, 45]] as const)(
    'a new Ancient to choose: %s, who has used %i of %i s, has %i s left for it', (who, used, _whole, left) => {
      const start = begun(patchPlayer(turnState(me, who), who, { hand: [card('c805', 'cancel')] }), { [who]: { used } });
      const s = act(start, who, { t: 'exileCancel', cardId: 'c805' }, 3);
      expect(getPending(s)).toEqual({ kind: 'newAncient', actors: [who] });
      expect(wait(s).until - 3).toBeCloseTo(left, 6);
    });

  it('a new Ancient to choose after the other player has passed over the Grow: 15 s, also when nothing was left, and the 2 s before them', () => {
    const grow = patchPlayer(turnState(me), me, { hand: [card('c805', 'grow')], willPower: 20 });
    let s = act(begun(grow, { [me]: { used: 60 } }), me, { t: 'playCard', cardId: 'c805' }, 2.5);
    s = act(act(s, me, CLAIM, 10), you, PASS, 11);
    expect([getPending(s), wait(s), clock(s, you).length]).toEqual([{ kind: 'newAncient', actors: [me] }, { uid: me, since: 11, from: 13, until: 28 }, 45]);
    // The time is up: they keep the Ancient that they have.
    expect(getPlayerState(act(s, you, CLAIM, 28), me).ancient).toEqual(getPlayerState(grow, me).ancient);
  });

  it('a card costs its time first: what it takes of the clock is charged before its 7 s come', () => {
    const s = act(begun(turnState(me)), me, landscape(me), 62);
    expect([clock(s, me), wait(s)]).toMatchObject([{ used: 60, length: 68 }, { since: 62, until: 70 }]);
  });

  it('a second of added time is as long as the config says', () => {
    let s = act(pregameState({ currentTurn: me, priorityPlayer: me, cfg: onlineGameConfig(TEST_LIMITS) }), me, { t: 'selectAncient', defId: 'misty_isle' }, 0);
    s = act(s, you, { t: 'selectAncient', defId: 'misty_isle' }, 0);
    expect(wait(s)).toEqual({ uid: me, since: 0, from: 0.2, until: 2.2 });
    s = act(s, me, landscape(me), 1);
    expect([clock(s, me), wait(s).until]).toMatchObject([{ used: 0.8, length: 2.14 }, 2.34]);
  });
});

describe.each(SEATS)('move by move (%s has the turn)', (_seat, me) => {
  const you = other(me);
  type Clock = readonly [used: number, length: number];
  /** [second, who, what, the turn player's clock after it, the other one's, whom the game asks then, from when and until when] */
  type Moves = ReadonlyArray<readonly [number, Uid, unknown, Clock, Clock, Uid, number, number]>;
  /** Plays them, checks the clocks after each, and gives the last state. */
  function checked(moves: Moves): GameState {
    let s = begun(turnState(me));
    for (const [second, by, action, mine, theirs, asked, from, until] of moves) {
      s = act(s, by, action, second);
      const clocks = [me, you].map(uid => [clock(s, uid).used, clock(s, uid).length]);
      expect([clocks, wait(s)], `second ${second}`).toEqual([[mine, theirs], { uid: asked, since: second, from, until }]);
    }
    return s;
  }

  it('a card, an answer to it, and both resolve', () => {
    const s = checked([
      [5, me, ignite(me), [3, 68], [0, 45], me, 2, 70],
      [10, me, PASS, [8, 68], [0, 45], you, 12, 57],
      [20, you, ignite(you), [8, 68], [8, 52], you, 12, 64],
      [25, you, PASS, [8, 68], [13, 52], me, 27, 87],
      [30, me, PASS, [11, 68], [13, 52], me, 27, 87], // the answer resolves, and the turn player is asked first again: no new 2 s
      [35, me, PASS, [16, 68], [13, 52], you, 37, 76],
      [40, you, PASS, [16, 68], [16, 52], me, 42, 94],
    ]);
    expect([step(s), s.stack]).toEqual(['play1', []]);
  });

  /** A whole turn with an attack, a move every 10 s. */
  const TURN: Moves = [
    [10, me, PASS, [8, 61], [0, 45], you, 12, 57], // the first play phase
    [20, you, PASS, [8, 61], [8, 53], me, 22, 75], // the combat begins: up to 45 s left
    [30, me, PASS, [16, 61], [8, 53], you, 32, 77],
    [40, you, PASS, [16, 83], [16, 53], me, 42, 109], // the attackers: 22 s
    [50, me, attack(me, true), [24, 83], [16, 53], me, 42, 109],
    [60, me, ADVANCE, [34, 90], [16, 53], me, 42, 116], // the attack is made: 7 s
    [70, me, PASS, [44, 90], [16, 53], you, 72, 109],
    [80, you, PASS, [44, 105], [24, 66], you, 72, 122], // the blockers: 15 s, and 13 s
    [90, you, block(you), [44, 105], [34, 66], you, 72, 122],
    [100, you, { t: 'finishBlocks' }, [44, 105], [44, 66], me, 102, 163],
    [110, me, PASS, [52, 105], [44, 66], you, 112, 134],
    [120, you, PASS, [52, 112], [52, 73], me, 122, 182], // the damage: 7 s each
    [130, me, PASS, [60, 112], [52, 73], you, 132, 153],
    [140, you, PASS, [60, 112], [60, 88], me, 142, 194], // the second play phase: 15 s
    [150, me, PASS, [68, 112], [60, 88], you, 152, 180],
    [160, you, PASS, [68, 112], [68, 88], me, 162, 206],
    [170, me, PASS, [76, 112], [68, 88], you, 172, 192], // the end step
    [180, you, PASS, [0, 45], [0, 61], you, 182, 243], // the other player's turn
  ];

  it('a whole turn with an attack', () => {
    const s = checked(TURN);
    expect([s.currentTurn, step(s)]).toEqual([you, 'draw']);
    // Together they were asked the whole time. The turn went by without the rope: 36 s were left.
    expect(clock(s, me)).toMatchObject({ game: 90, idle: 0, quick: 1, rope: false });
    expect(clock(s, you)).toMatchObject({ game: 90, idle: 0, quick: 0, rope: false });
  });

  it('played at another pace, or by a client whose clock is wrong, the turn has the same digest after every move: no time is in it', () => {
    const played = (pace: number): GameState[] => {
      let s = begun(turnState(me));
      return TURN.map(([second, by, action]) => (s = act(s, by, action, second * pace)));
    };
    const digests = (states: GameState[], timeless: boolean) => states.map(s => digest(s, { timeless }));
    const once = played(1);
    for (const pace of [0, 0.1, 25]) {
      const again = played(pace);
      expect(digests(again, true), `${pace}`).toEqual(digests(once, true));
      expect(digests(again, false).filter((d, i) => d === digest(once[i])), `${pace}`).toEqual([]);
    }
    // Whom the game asks, for what, and by which rules is in it.
    const s = once[4];
    const others: GameState[] = [
      { ...s, deadline: { ...s.deadline!, actors: [you] } }, { ...s, deadline: { ...s.deadline!, kind: 'respond' } }, { ...s, cfg: onlineGameConfig(TEST_LIMITS) },
    ];
    for (const o of others) expect(digest(o, { timeless: true })).not.toBe(digest(s, { timeless: true }));
  });
});

describe.each(SEATS)('the rope and the extra time (%s)', (_seat, me) => {
  const you = other(me);

  it("the rope is the last 30 s of a turn clock of one's own: it has shown once less than that is left", () => {
    const passedAt = (second: number) => clock(act(begun(turnState(me)), me, PASS, second), me);
    expect(passedAt(33)).toMatchObject({ used: 31, rope: false });
    expect(passedAt(33.001)).toMatchObject({ used: 31.001, rope: true });
    // In the other player's turn nobody counts, however little is left.
    expect(clock(act(begun(turnState(you, me)), me, PASS, 46), me)).toMatchObject({ used: 44, length: 45, rope: false });
  });

  it('once it has shown it has, whatever is added after it: the turn does not count', () => {
    let s = act(begun(turnState(me), { [me]: { quick: 2 } }), me, landscape(me), 34);
    expect(clock(s, me)).toMatchObject({ used: 32, length: 68, rope: true });
    s = act(s, me, END_TURN, 35);
    expect(clock(s, me)).toMatchObject({ used: 33, length: 68, rope: true });
    s = act(s, you, PASS, 36);
    expect([s.currentTurn, clock(s, me)]).toMatchObject([you, { rope: false, quick: 2, extra: 0 }]);
  });

  /**
   * The players take turns, `me` first, each with nothing but a landscape in play. In every turn its player ends it after
   * `thoughts` seconds, the other one passes at once. What `me` has after each turn of their own: [turns counted, extra times].
   */
  function turns(thoughts: readonly number[]): Array<[number, number]> {
    const spells = (uid: Uid) => Array.from({ length: 90 }, (_, i) => card(`c${uid === P1 ? 5 : 6}${String(i).padStart(2, '0')}`, 'spike'));
    let s = turnState(me);
    for (const uid of [me, you]) s = patchPlayer(s, uid, { deck: spells(uid), hand: [], battlefield: [card(cid(uid, 'l1'), 'landscape')] });
    s = begun(s);
    let second = 0;
    return thoughts.map(thought => {
      s = act(act(s, me, END_TURN, second += thought), you, PASS, second += 1);
      const counted: [number, number] = [clock(s, me).quick, clock(s, me).extra];
      // The other player always takes too long: they have the rope in each of their turns, and never an extra time.
      s = act(act(s, you, END_TURN, second += 40), me, PASS, second += 1);
      expect([s.currentTurn, clock(s, you)]).toMatchObject([me, { quick: 0, extra: 0 }]);
      return counted;
    });
  }

  it('nobody begins with extra time: three turns of their own without the rope earn it once, and four are kept at most', () => {
    expect(turns(Array(14).fill(10))).toEqual([
      [1, 0], [2, 0], [0, 1], [1, 1], [2, 1], [0, 2], [1, 2], [2, 2], [0, 3], [1, 3], [2, 3], [0, 4], [0, 4], [0, 4],
    ]);
  });

  it('a turn with the rope does not count, and takes nothing away', () => {
    // 33 s are 31 on the clock, and 30 are left: no rope. A second more, and it shows.
    expect(turns([10, 34, 33, 34, 34, 10, 10])).toEqual([[1, 0], [1, 0], [2, 0], [2, 0], [2, 0], [0, 1], [1, 1]]);
  });

  it('it is spent by itself when the clock runs out, once each time, and not before', () => {
    const start = begun(turnState(me), { [me]: { extra: 2 } });
    expect(wait(start)).toEqual({ uid: me, since: 0, from: 2, until: 123 });
    for (const [second, used, length, extra] of [
      [62, 60, 61, 2], [63, 61, 61, 2], [63.001, 61.001, 91, 1], [93, 91, 91, 1], [93.001, 91.001, 121, 0], [123, 121, 121, 0],
      // An answer after that, but before anybody has claimed the time: the clock stands at its end.
      [130, 121, 121, 0],
    ]) {
      expect(clock(act(start, me, PASS, second), me), `second ${second}`).toMatchObject({ used, length, extra });
    }
  });

  it("in the other player's turn too; what is begun lasts for the turn and is gone with it", () => {
    let s = begun(turnState(you, me, { phase: 'play2' }), { [me]: { used: 5, extra: 1 } });
    expect(wait(s)).toEqual({ uid: me, since: 0, from: 2, until: 72 });
    s = act(s, me, PASS, 50);
    expect(clock(s, me)).toMatchObject({ used: 53, length: 75, extra: 0 });
    s = act(act(s, you, ADVANCE, 51), you, PASS, 52);
    expect([step(s), wait(s)]).toEqual(['end', { uid: me, since: 52, from: 54, until: 76 }]);
    s = act(s, me, PASS, 53);
    expect([s.currentTurn, wait(s), clock(s, me)]).toMatchObject([me, { uid: me, since: 53, from: 55, until: 116 }, { used: 0, length: 61, extra: 0 }]);
  });
});

/** The game waits for `me`, for each kind of answer, and the move that it makes for them when their time is up. */
const ANSWERS: ReadonlyArray<readonly [label: string, PendingKind, (me: Uid) => GameState, (me: Uid) => unknown]> = [
  ['a play phase: they pass', 'main', me => turnState(me), () => PASS],
  ['the attackers, none chosen: no attack', 'main', me => combatState(me, 'attackers'), () => ADVANCE],
  ['the attackers, one chosen: the attack goes on as it is', 'main', me => patchPlayer(combatState(me, 'attackers'), me, { attackers: [cid(me, 'mer')] }), () => ADVANCE],
  ["a step of the other player's: they pass", 'respond', me => turnState(other(me), me), () => PASS],
  ['their own draw step: they pass', 'respond', me => turnState(me, me, { phase: 'draw' }), () => PASS],
  ['a card on the stack: they pass', 'stack', me => withStack(turnState(other(me)), other(me), me), () => PASS],
  ['the blocks: those chosen so far', 'blocks', me => patchPlayer(combatState(other(me), 'blocks', me), me, { blockers: { [cid(me, 'mer')]: cid(other(me), 'mer') } }),
    () => ({ t: 'finishBlocks' })],
  ['how the damage counts: it adds up', 'damageChoice', me => ({ ...combatState(me, 'pre-damage'), pendingDamageChoice: true }), () => ({ t: 'chooseDamageMode', mode: 'additive' })],
  ['before the damage: they pass', 'predamage', me => combatState(me, 'pre-damage'), () => PASS],
  ['a discard: the last card of their hand', 'discard', me => turnState(me, me, { pendingDiscard: { uid: me, n: 1 } }), me => ({ t: 'discard', cardId: cid(me, 'land') })],
  ["the Cavern's card: the last one of the other hand", 'recycle', me => turnState(me, me, { pendingRecycle: { uid: me } }), me => ({ t: 'recycle', cardId: cid(other(me), 'land') })],
  ['their final blow: they decline', 'finalBlow', me => turnState(other(me), me, { finalBlow: { uid: me, both: false } }), () => PASS],
];

describe.each(SEATS)('time up (%s)', (_seat, me) => {
  const you = other(me);

  it.each(ANSWERS)('the game answers as if they had: %s', (_label, kind, state, move) => {
    const start = begun(state(me));
    const length = start.currentTurn === me ? 61 : 45;
    expect([start.deadline!.kind, wait(start), timeUp(start, true)]).toEqual([kind, { uid: me, since: 0, from: 2, until: 2 + length }, 'answer']);
    expect(refusal(start, you, CLAIM, length + 1.999)).toBe('the deadline has not passed');
    /** The game without its clocks and its count of the deadlines missed; the log says of a pass on the stack that it was the game's. */
    const game = ({ clocks: _c, deadline: _d, timeouts: _t, log, ...rest }: GameState) => ({ ...rest, log: log.filter(line => line !== STACK_TIMEOUT_LOG) });
    const theirs = act(start, me, move(me), length + 2);
    for (const by of [me, you]) {
      const r = run(applyAction, start, by, CLAIM, online(at(length + 2)));
      const s = accepted(r);
      expect(game(s)).toEqual(game(theirs));
      expect([s.timeouts, s.log.length - theirs.log.length]).toEqual([{ [me]: 1 }, kind === 'stack' ? 1 : 0]);
      expect(r.ok && r.events.filter(e => e.k === 'timeout')).toEqual([{ k: 'timeout', uid: me, kind }]);
      if (!s.winner) expect(clock(s, me)).toMatchObject({ used: length, idle: length, game: length + 2, extra: 0 });
    }
  });

  it('the extra time comes first, all of it: then nothing is left', () => {
    const start = begun(turnState(me), { [me]: { extra: 2 } });
    expect([wait(start).until, refusal(start, you, CLAIM, 122.999)]).toEqual([123, 'the deadline has not passed']);
    for (const by of [me, you]) expect(clock(act(start, by, CLAIM, 123), me)).toMatchObject({ used: 121, length: 121, extra: 0, rope: true });
  });

  it('at once for whatever else the game asks them in that turn; time that is added later can be used again, after the 2 s', () => {
    let s = act(begun(turnState(me)), me, CLAIM, 63);
    s = act(s, you, PASS, 70);
    expect([step(s), wait(s)]).toEqual(['combat/pre', { uid: me, since: 70, from: 70, until: 70 }]);
    s = act(act(s, you, CLAIM, 70), you, PASS, 80);
    // The attackers step adds 22 s.
    expect([step(s), wait(s), timeUp(s, true)]).toEqual(['combat/attackers', { uid: me, since: 80, from: 82, until: 104 }, 'answer']);
    s = act(s, me, attack(me, true), 90);
    s = act(s, me, CLAIM, 104);
    // They are asked on, for their attack is made: its 7 s run at once.
    expect([step(s), wait(s)]).toMatchObject(['combat/attacked', { uid: me, since: 104, until: 111 }]);
    s = act(act(s, me, CLAIM, 111), you, ANCIENT, 115);
    // The other player's Ancient asks them once more in the same step: nothing is left again.
    s = act(s, you, PASS, 116);
    expect([step(s), wait(s)]).toEqual(['combat/attacked', { uid: me, since: 116, from: 116, until: 116 }]);
  });

  it('a player who acts all the time and runs out loses the step, not the game', () => {
    let s = begun(turnState(me));
    for (const [second, action, used, length] of [
      [20, { t: 'sacrificeLandscape', cardId: cid(me, 'l1') }, 18, 68], [40, { t: 'sacrificeLandscape', cardId: cid(me, 'l2') }, 38, 75],
      [60, ANCIENT, 58, 82], [80, landscape(me), 78, 89],
    ] as const) {
      s = act(s, me, action, second);
      expect(clock(s, me)).toMatchObject({ used, length });
    }
    expect([wait(s), timeUp(s, true)]).toEqual([{ uid: me, since: 80, from: 2, until: 91 }, 'answer']);
    for (const [by, second] of [[me, 91], [you, 106]] as const) {
      const next = act(s, by, CLAIM, second);
      expect([step(next), next.priorityPlayer, next.winner, next.timeouts, clock(next, me).idle]).toEqual(['play1', you, undefined, { [me]: 1 }, second - 80]);
    }
  });
});

describe.each(SEATS)('a player who gives no answer (%s)', (_seat, me) => {
  const you = other(me);

  it.each([
    // [in whose turn, for how long they gave none until now, their extra times, when their clock runs out, and what comes of it]
    ['their own', 0, 0, 63, 'answer'],
    ['their own', 88.999, 0, 63, 'answer'],
    ['their own', 89, 0, 63, 'afk'],
    ['their own', 28.999, 2, 123, 'answer'],
    ['their own', 29, 2, 123, 'afk'],
    ['their own', 0, 3, 153, 'afk'],
    ["the other player's", 104.999, 0, 47, 'answer'],
    ["the other player's", 105, 0, 47, 'afk'],
  ] as const)('150 s of being asked, as their clock runs out, lose the game: %s turn, %f s before this wait, %i extra times', (turn, idle, extra, until, up) => {
    const s = begun(turn === 'their own' ? turnState(me) : turnState(you, me), { [me]: { idle, extra } });
    expect([wait(s).until, timeUp(s, true)]).toEqual([until, up]);
    for (const by of [me, you]) {
      const next = act(s, by, CLAIM, until);
      expect([next.winner, next.endReason, next.timeouts]).toEqual(up === 'afk' ? [you, 'afk', undefined] : [undefined, undefined, { [me]: 1 }]);
    }
  });

  it('only the end of the turn clock loses it: until then they can answer, and an answer of their own sets the time back', () => {
    let s = begun(turnState(me), { [me]: { idle: 149 } });
    expect(timeUp(s, true)).toBe('afk');
    s = act(s, me, { t: 'ritualAdd', cardId: cid(me, 'l1') }, 62);
    expect([clock(s, me).idle, wait(s).until, timeUp(s, true)]).toEqual([0, 63, 'answer']);
    s = act(s, me, CLAIM, 63);
    expect([s.winner, clock(s, me).idle]).toEqual([undefined, 1]);
  });

  /**
   * `me` does nothing, from their first play phase on. `by` claims each time that is up, `lag` seconds after it, and the
   * other player passes a second after they are asked. Every wait of `me`'s: where the game is, when their clock runs out, and
   * for how long they have given no answer when that is claimed.
   */
  function away(by: Uid, lag: number): { waits: unknown[][]; end: unknown[] } {
    const waits: unknown[][] = [];
    let s = begun(turnState(me));
    let second = 0;
    for (let i = 0; i < 40 && !s.winner; i++) {
      if (wait(s).uid === you) {
        s = act(s, you, PASS, second += 1);
        continue;
      }
      const [where, { until }] = [`${s.currentTurn === me ? 'own' : 'their'} ${step(s)}`, wait(s)];
      s = act(s, by, CLAIM, second = until + lag);
      waits.push([where, until, s.winner ? s.endReason : clock(s, me).idle]);
    }
    return { waits, end: [s.winner, s.endReason, second] };
  }

  it('answers that the game gives for them add up: who does nothing at all loses in the turn after, three minutes later', () => {
    // Their own client claims each time as it is up.
    expect(away(me, 0)).toEqual({
      waits: [
        ['own play1', 63, 61], ['own combat/pre', 64, 61], ['own combat/attackers', 89, 83], ['own play2', 89, 83], ['own end', 90, 83],
        ['their draw', 139, 128], ['their play1', 140, 128], ['their combat/pre', 158, 143], ['their play2', 177, 'afk'],
      ],
      end: [you, 'afk', 177],
    });
    // The other player's does, 15 s later each time. They are asked for that long, too.
    expect(away(you, 15)).toEqual({
      waits: [
        ['own play1', 63, 76], ['own combat/pre', 79, 91], ['own combat/attackers', 119, 128], ['own play2', 134, 143], ['own end', 150, 158],
        ['their draw', 214, 'afk'],
      ],
      end: [you, 'afk', 229],
    });
  });
});

/** The game waits for `me` in a final-blow window. */
const WINDOWS: ReadonlyArray<readonly [string, PendingKind, (me: Uid) => GameState]> = [
  ['their own, nothing on the stack', 'finalBlow', me => turnState(other(me), me, { finalBlow: { uid: me, both: false } })],
  ['their own, over their blow', 'stack', me => ({ ...withStack(turnState(me), me, me), finalBlow: { uid: me, both: false } })],
  ["the other player's, over that one's blow", 'stack', me => ({ ...withStack(turnState(other(me)), other(me), me), finalBlow: { uid: other(me), both: false } })],
];

describe.each(SEATS)('a final-blow window (%s)', (_seat, me) => {
  const you = other(me);

  it.each(WINDOWS)('%s: nobody loses it by giving no answer, it decides the game itself', (_window, kind, state) => {
    const s = begun(state(me), { [me]: { idle: 600 } });
    expect([s.deadline!.kind, timeUp(s, true)]).toEqual([kind, 'answer']);
    const next = act(s, you, CLAIM, wait(s).until);
    expect([next.winner, next.endReason]).toEqual(kind === 'finalBlow' ? [you, 'life'] : [undefined, undefined]);
  });

  it.each(WINDOWS)('%s: the game clock loses it, as anywhere else', (_window, _kind, state) => {
    const s = begun(state(me), { [me]: { game: 890, idle: 600 } });
    expect([wait(s).until, timeUp(s, true)]).toEqual([10, 'time']);
    const next = act(s, you, CLAIM, 10);
    expect([next.winner, next.endReason, next.finalBlow, next.deadline]).toEqual([you, 'time', undefined, null]);
  });
});

describe.each(SEATS)('the game clock (%s)', (_seat, me) => {
  const you = other(me);

  it('runs whenever the game waits for the player, the 2 s included, and stands while the other one is asked', () => {
    let s = act(begun(turnState(me)), me, landscape(me), 1);
    expect(clock(s, me)).toMatchObject({ used: 0, game: 1 });
    s = act(s, me, PASS, 11);
    expect([clock(s, me), clock(s, you)]).toMatchObject([{ used: 9, game: 11 }, { game: 0 }]);
    s = act(s, you, PASS, 41);
    expect([clock(s, me), clock(s, you)]).toMatchObject([{ used: 9, game: 11 }, { used: 28, game: 30 }]);
    s = act(s, me, PASS, 44.5);
    expect([clock(s, me), clock(s, you)]).toMatchObject([{ used: 10.5, game: 14.5 }, { game: 30 }]);
    // A time that is up at 78.5 and claimed 15 s later: they were asked until then.
    s = act(s, me, CLAIM, 93.5);
    expect(clock(s, you)).toMatchObject({ used: 60, game: 79 });
  });

  it.each([
    // [what they have used of their 15 minutes, when the wait ends, and what comes of it]
    [836.999, 63, 'answer'],
    [837, 63, 'time'],
    [850, 50, 'time'],
    // Also in the 2 s before the turn clock runs.
    [899, 1, 'time'],
    [900, 0, 'time'],
    [905, -5, 'time'],
  ] as const)('%f s of its 900 are used: whichever clock ends first ends the wait, and at the same moment it is this one', (game, until, up) => {
    const s = begun(turnState(me), { [me]: { game } });
    expect([wait(s), timeUp(s, true)]).toEqual([{ uid: me, since: 0, from: 2, until }, up]);
    for (const by of [me, you]) {
      const next = act(s, by, CLAIM, Math.max(until, 0));
      expect([next.winner, next.endReason, step(next), next.timeouts]).toEqual(up === 'time' ? [you, 'time', 'play1', undefined] : [undefined, undefined, 'play1', { [me]: 1 }]);
    }
  });

  it('it comes before the loss of a player who gives no answer', () => {
    expect(timeUp(begun(turnState(me), { [me]: { idle: 600, game: 890 } }), true)).toBe('time');
    expect(timeUp(begun(turnState(me), { [me]: { idle: 89, game: 837 } }), true)).toBe('time');
    expect(timeUp(begun(turnState(me), { [me]: { idle: 89, game: 836.999 } }), true)).toBe('afk');
  });

  it('a move after its end counts, if nobody has claimed it; the next wait for its player is over as it begins', () => {
    let s = act(begun(turnState(me), { [me]: { game: 890 } }), me, PASS, 15);
    expect([s.winner, clock(s, me).game, wait(s)]).toEqual([undefined, 905, { uid: you, since: 15, from: 17, until: 62 }]);
    s = act(s, you, PASS, 20);
    expect([wait(s), timeUp(s, true)]).toEqual([{ uid: me, since: 20, from: 22, until: 15 }, 'time']);
    expect(act(s, you, CLAIM, 20)).toMatchObject({ winner: you, endReason: 'time' });
  });

  it('the wait in which the game ends is on it too: whoever loses on time has nothing left', () => {
    const lost = act(begun(turnState(me), { [me]: { game: 850 } }), me, CLAIM, 50);
    expect([lost.endReason, clock(lost, me).game, clockView(lost, me, at(50))!.game]).toEqual(['time', 900, 0]);
    const left = act(begun(turnState(me), { [me]: { game: 100 } }), me, { t: 'concede' }, 30);
    expect([left.endReason, clock(left, me).game]).toEqual(['concede', 130]);
  });
});

describe.each(SEATS)('the player who waits (%s waits)', (_seat, you) => {
  const me = other(you);

  it('has no move that touches the wait: each one is refused, and so is their claim until the time is up', () => {
    for (const [label, state, action] of [...KEEPS, ...ENDS]) {
      expect(applyAction(begun(state(me)), you, action(you), online(at(10))).ok, label).toBe(false);
    }
    expect(refusal(begun(turnState(me)), you, CLAIM, 62.999)).toBe('the deadline has not passed');
  });

  it('may end the game at any time, by a concession or for a player who went away; their own clocks stay as they are', () => {
    const s = begun(turnState(me), { [you]: { used: 20, extra: 1, game: 300, idle: 12 } });
    for (const [action, winner, why] of [[{ t: 'concede' }, me, 'concede'], [{ t: 'claimAbandon' }, you, 'abandon']] as const) {
      const over = act(s, you, action, 10);
      expect([over.winner, over.endReason, over.deadline, over.clocks![you]]).toEqual([winner, why, null, s.clocks![you]]);
    }
  });
});

describe.each(SEATS)('the time of a claim (%s)', (_seat, me) => {
  const you = other(me);

  it.each([
    ['answer', {}, 63],
    ['afk', { idle: 89 }, 63],
    ['time', { game: 850 }, 50],
  ] as const)("what a timeout does is settled as the wait begins, whoever claims it and when: '%s'", (up, clocks, until) => {
    const s = begun(turnState(me), { [me]: clocks });
    // Their own client may come early, the other one's not; both may come late.
    const claimed = [...[0, 1, 30, until, until + 15, 3600].map(second => act(s, me, CLAIM, second)), ...[until, until + 15, 3600].map(second => act(s, you, CLAIM, second))];
    for (const next of claimed) {
      expect(digest(next, { timeless: true })).toBe(digest(claimed[0], { timeless: true }));
      expect(next.endReason).toBe(up === 'answer' ? undefined : up);
    }
  });

  it('after it nothing is left of the turn clock and the extra time, however early it came', () => {
    const s = begun(turnState(me), { [me]: { extra: 1 } });
    for (const second of [1, 30, 93, 108]) expect(clock(act(s, me, CLAIM, second), me)).toMatchObject({ used: 91, length: 91, extra: 0, rope: true });
  });
});

describe('a game without clocks', () => {
  it('against Willow: 30 s for every answer, whatever the config says, and no time that loses the game', () => {
    for (const cfg of [undefined, ONLINE_CFG]) {
      let s = createInitialGameState('r', P1, P2, { seed: '00112233445566778899aabbccddeeff', now: T0, cfg });
      const [first, second] = [s.currentTurn, other(s.currentTurn)];
      const play = (by: Uid, action: unknown, ms: number) => (s = accepted(run(applyAction, s, by, action, local(ms))));
      play(first, { t: 'selectAncient', defId: 'misty_isle' }, T0);
      play(second, { t: 'selectAncient', defId: 'nest_of_swarm' }, T0 + 5_000);
      for (let n = 1, now = T0 + 5_000; n <= 12; n++, now += 30_000) {
        expect([s.clocks, s.deadline]).toEqual([undefined, { ...getPending(s), at: now + 30_000 }]);
        expect([timeUp(s, false), clockView(s, first, now), clockView(s, second, now)]).toEqual(['answer', null, null]);
        play(s.priorityPlayer, CLAIM, now + 30_000);
        expect(s.winner).toBeUndefined();
      }
    }
  });

  it('guard: an online game whose config names none, and one before the Ancients are chosen', () => {
    const s = accepted(run(applyAction, turnState(P1), P1, PASS, online(at(1))));
    expect([s.clocks, s.deadline, timeUp(s, true), clockView(s, P1, at(1))]).toEqual([undefined, { actors: [P2], kind: 'respond', at: at(31) }, 'answer', null]);
    const picking = pregameState({ cfg: ONLINE_CFG, deadline: { actors: [P1, P2], kind: 'pregame', at: at(60) } });
    expect([timeUp(picking, true), clockView(picking, P1, at(1))]).toEqual(['answer', null]);
  });
});

describe('what the screen reads of a clock', () => {
  /** In seconds. */
  const view = (s: GameState, uid: Uid, second: number) => {
    const { turn, game, ...rest } = clockView(s, uid, at(second))!;
    return { ...rest, turn: turn / 1000, game: game / 1000 };
  };

  it('of the player who is asked: the turn clock from 2 s on, the rope once less than 30 s are left, and the game clock at once', () => {
    const s = begun(turnState(P1));
    for (const [second, turn, rope, game] of [
      [0, 61, null, 900], [1, 61, null, 899], [2, 61, null, 898], [12, 51, null, 888], [33, 30, null, 867], [33.001, 29.999, 29_999 / 30_000, 866.999],
      [48, 15, 0.5, 852], [63, 0, 0, 837], [70, 0, 0, 830],
    ] as const) {
      expect(view(s, P1, second), `second ${second}`).toEqual({ asked: true, turn, rope, extra: 0, game, low: false });
      expect(view(s, P2, second), `second ${second}`).toEqual({ asked: false, turn: 45, rope: null, extra: 0, game: 900, low: false });
    }
  });

  it('the extra time that runs is shown for itself, with those that are left after it', () => {
    const s = begun(turnState(P1), { [P1]: { extra: 2 } });
    for (const [second, turn, extra] of [[63, 0, 2], [63.5, 29.5, 1], [93, 0, 1], [93.5, 29.5, 0], [123, 0, 0], [130, 0, 0]] as const) {
      expect(view(s, P1, second), `second ${second}`).toMatchObject({ turn, extra });
    }
  });

  it('the rope is that of the game clock where that ends first; from a third of it on it is low, asked or not', () => {
    const s = begun(turnState(P1), { [P1]: { game: 885 }, [P2]: { used: 20, game: 600 } });
    expect([0, 7.5, 15, 20].map(second => view(s, P1, second))).toMatchObject([
      { turn: 61, game: 15, rope: 0.5, low: true }, { turn: 55.5, game: 7.5, rope: 0.25 }, { turn: 48, game: 0, rope: 0 }, { game: 0, rope: 0 },
    ]);
    // Nobody has a rope while they wait, however little they have.
    expect(view(s, P2, 0)).toMatchObject({ turn: 25, game: 300, low: true, rope: null });
    expect([0, 0.001].map(second => view(begun(turnState(P1), { [P1]: { game: 599.999 } }), P1, second).low)).toEqual([false, true]);
  });
});
