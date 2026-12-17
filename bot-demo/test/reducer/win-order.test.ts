// Rule C3, "landscape win wins" (owner, Thu 3 Dec 2026): the seat never decides
// who wins. Both players below 1 WP comes first (FINAL BLOW): the player who did not
// put the last card on the stack (else the turn player's opponent) gets a final-blow
// window if it can strike, otherwise the last card's player wins. Then a completed win
// beats being at 0 WP, for either player: ten landscapes first, then Imagination (five
// Field of Imagination uses), each looked at for both players. Two players who complete
// the same one at once are split by FINAL BLOW's rule. Only when nobody completed one
// does a player who hit zero lose ('life'), unless it can strike (its window).
//
// The owner's 0 WP rules of the same day (zero-WP plan 4.0, Q1 = A): a player hits zero
// when damage leaves it below 1 WP, or when it is below 1 on an empty stack. Paying your
// last WP is not hitting zero, and the fifth Field of Imagination use needs 1 WP (E8).
//
// Ported from the engine review of 3 Dec 2026 ("the seat decides the winner when a
// player reaches 0 WP and completes a win condition in the same check"). Every
// scenario is played with the same position in both seats, online and locally,
// and must give the same result relative to its players.
import { describe, expect, it } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { ApplyCtx, GameAction } from '../../src/game/actions/types';
import type { GameEvent } from '../../src/game/events';
import { applyAction } from '../../src/game/reducer';
import { getPlayerState } from '../../src/game/engine';
import { getPending } from '../../src/game/pending';
import { prepareMove, stateDigest, toActOf } from '../../src/match/online/moves';
import { replay } from '../../src/match/online/replay';
import type { MatchHead, MoveWrite, ResultClaim } from '../../src/net/contract';
import { P1, P2, T0, card, cid, deepFreeze, local, online, other, patchPlayer, turnState } from './fixtures';

const MODES = [['online', online], ['local', local]] as const;
const MID = 'MfixEngineWinOrder00';

function step(s: GameState, actor: string, action: unknown, ctx: ApplyCtx): { state: GameState; events: GameEvent[] } {
  const r = applyAction(s, actor, action, ctx);
  if (!r.ok) throw new Error(`${actor} ${JSON.stringify(action)} refused: ${r.reason}`);
  return { state: r.state, events: r.events };
}

/** The winner and why, relative to `me`; `window` names whose final-blow window is open, if any. */
type Outcome = { winner: 'me' | 'opponent' | 'none'; why: string | undefined; window?: 'me' | 'opponent' };

function outcome(s: GameState, me: string): Outcome {
  const relative = (uid: string) => (uid === me ? 'me' : 'opponent');
  return {
    winner: !s.winner ? 'none' : relative(s.winner),
    why: s.endReason,
    ...(s.finalBlow ? { window: relative(s.finalBlow.uid) } : {}),
  };
}

/** The scenario played with `me` as player1 (seat a) and as player2 (seat b), relative to `me`. */
function inBothSeats(scenario: (me: string) => GameState): { seatA: Outcome; seatB: Outcome } {
  return { seatA: outcome(scenario(P1), P1), seatB: outcome(scenario(P2), P2) };
}

/** c1nn for P1, c2nn for P2 (the strict parser wants c<n>); nn stays clear of the fixture's cards. */
const id = (uid: string, n: number) => `c${(uid === P1 ? 1 : 2) * 100 + n}`;

const landscapes = (uid: string, count: number): CardInstance[] =>
  Array.from({ length: count }, (_, i) => card(id(uid, 60 + i), 'landscape', uid));

const landsOf = (s: GameState, uid: string) =>
  getPlayerState(s, uid).battlefield.filter(c => c.defId === 'landscape').length;

const withImagination = (s: GameState, uid: string, uses: number): GameState =>
  uid === s.player1 ? { ...s, p1FieldOfImaginationSacCount: uses } : { ...s, p2FieldOfImaginationSacCount: uses };

/** `me`'s play1 with 3 WP, nine landscapes and Grow in hand; the fixture deck's top card is a landscape. */
function growPosition(me: string): GameState {
  return patchPlayer(turnState(me), me, {
    willPower: 3, battlefield: landscapes(me, 9), hand: [card(id(me, 50), 'grow', me)],
  });
}

/** `me` casts Grow with its last 3 WP and the opponent passes: `me` holds priority over it. */
function growOnStack(me: string, ctx: ApplyCtx): GameState {
  const s = step(growPosition(me), me, { t: 'playCard', cardId: id(me, 50) }, ctx).state;
  expect([s.winner, getPlayerState(s, me).willPower]).toEqual([undefined, 0]);
  return step(s, other(me), { t: 'passPriority' }, ctx).state;
}

/** `me` at 6 WP with nine landscapes, three Merfolk and Grow in the yard (study costs 2 × 3 WP). */
function studyPosition(me: string): GameState {
  return patchPlayer(turnState(me), me, {
    willPower: 6,
    battlefield: [
      ...landscapes(me, 9),
      card(id(me, 80), 'merfolk', me), card(id(me, 81), 'merfolk', me), card(id(me, 82), 'merfolk', me),
    ],
    yard: [card(id(me, 51), 'grow', me)],
  });
}

const studyGrow = (me: string) =>
  ({ t: 'study', yardSpellId: id(me, 51), sacrificeIds: [id(me, 80), id(me, 81), id(me, 82)] });

/** `me` at `wp` WP after four Field of Imagination uses casts Ignite (1 WP; by default its last); the opponent passes. */
function imaginationPosition(me: string, ctx: ApplyCtx, wp = 1): GameState {
  let s = patchPlayer(turnState(me), me, { willPower: wp, ancient: card(id(me, 30), 'field_of_imagination', me) });
  s = withImagination(s, me, 4);
  s = step(s, me, { t: 'playCard', cardId: cid(me, 'ign1'), target: 'opponent' }, ctx).state;
  expect([s.winner, getPlayerState(s, me).willPower]).toEqual([undefined, wp - 1]);
  return step(s, other(me), { t: 'passPriority' }, ctx).state;
}

/** Both players hold nine landscapes and Grow; `me`, the turn player, casts it and the opponent answers with theirs. */
function bothGrow(me: string, ctx: ApplyCtx): GameState {
  let s = turnState(me);
  for (const uid of [me, other(me)]) {
    s = patchPlayer(s, uid, { battlefield: landscapes(uid, 9), hand: [card(id(uid, 50), 'grow', uid)] });
  }
  s = step(s, me, { t: 'playCard', cardId: id(me, 50) }, ctx).state;
  s = step(s, other(me), { t: 'playCard', cardId: id(other(me), 50) }, ctx).state;
  s = step(s, me, { t: 'passPriority' }, ctx).state;
  return step(s, other(me), { t: 'passPriority' }, ctx).state;
}

describe.each(MODES)('C3, %s: a completed win beats being at 0 WP, in either seat', (_mode, ctx) => {
  it('Grow cast with the last 3 WP lands the tenth landscape: the caster wins by landscapes', () => {
    const { seatA, seatB } = inBothSeats(me => step(growOnStack(me, ctx()), me, { t: 'passPriority' }, ctx()).state);
    expect(seatB).toEqual(seatA);
    expect(seatA).toEqual({ winner: 'me', why: 'landscapes' });

    const { state, events } = step(growOnStack(P2, ctx()), P2, { t: 'passPriority' }, ctx());
    expect([landsOf(state, P2), getPlayerState(state, P2).willPower]).toEqual([10, 0]);
    expect(events.filter(e => e.k === 'gameOver')).toEqual([{ k: 'gameOver', winner: P2, why: 'landscapes' }]);
  });

  it('studying Grow at 6 WP lands the tenth landscape at 0 WP: the student wins by landscapes', () => {
    const { seatA, seatB } = inBothSeats(me => step(studyPosition(me), me, studyGrow(me), ctx()).state);
    expect(seatB).toEqual(seatA);
    expect(seatA).toEqual({ winner: 'me', why: 'landscapes' });

    const { state, events } = step(studyPosition(P2), P2, studyGrow(P2), ctx());
    expect([landsOf(state, P2), getPlayerState(state, P2).willPower]).toEqual([10, 0]);
    expect(events.filter(e => e.k === 'gameOver')).toEqual([{ k: 'gameOver', winner: P2, why: 'landscapes' }]);
  });

  it('the fifth Field of Imagination use is refused at 0 WP (E8), and wins by imagination at 1 WP', () => {
    for (const me of [P1, P2]) {
      expect(applyAction(imaginationPosition(me, ctx()), me, { t: 'useAncient' }, ctx()))
        .toEqual({ ok: false, reason: 'you need at least 1 WP for the fifth Field of Imagination' });
    }
    const { seatA, seatB } = inBothSeats(me => step(imaginationPosition(me, ctx(), 2), me, { t: 'useAncient' }, ctx()).state);
    expect(seatB).toEqual(seatA);
    expect(seatA).toEqual({ winner: 'me', why: 'imagination' });
  });

  it("paying the last WP is not hitting zero (Q1 = A): the opponent's Ancient, used before Grow resolves, decides nothing; Grow then wins", () => {
    const play = (me: string, resolve: boolean) => {
      let s = step(growPosition(me), me, { t: 'playCard', cardId: id(me, 50) }, ctx()).state;
      s = step(s, other(me), { t: 'useAncient' }, ctx()).state;
      if (!resolve) return s;
      s = step(s, me, { t: 'passPriority' }, ctx()).state;
      return step(s, other(me), { t: 'passPriority' }, ctx()).state;
    };
    const used = inBothSeats(me => play(me, false));
    expect(used.seatB).toEqual(used.seatA);
    expect(used.seatA).toEqual({ winner: 'none', why: undefined });
    const resolved = inBothSeats(me => play(me, true));
    expect(resolved.seatB).toEqual(resolved.seatA);
    expect(resolved.seatA).toEqual({ winner: 'me', why: 'landscapes' });
  });

  // A completed win stops the resolution (zero-WP plan E3, as decided on the review of
  // fe9901a6): the first caster's Grow, under the win, never resolves.
  it("both players cast Grow for their tenth landscape: the last caster's Grow resolves first and wins, and the other Grow stays on the stack, unresolved", () => {
    const { seatA, seatB } = inBothSeats(me => bothGrow(me, ctx()));
    expect(seatB).toEqual(seatA);
    expect(seatA).toEqual({ winner: 'opponent', why: 'landscapes' });
    const s = bothGrow(P1, ctx());
    expect([landsOf(s, P1), landsOf(s, P2)]).toEqual([9, 10]);
    expect([s.stack.map(e => [e.playerId, e.cardDefId]), getPlayerState(s, P1).limbo.map(c => c.id)])
      .toEqual([[[P1, 'grow']], [id(P1, 50)]]);
  });

  it('FINAL BLOW: both at 0 WP, the last caster wins; the Grow under its Ignite is emptied into the yard, so no tenth landscape', () => {
    const play = (me: string) => {
      let s = patchPlayer(growPosition(me), other(me), { willPower: 1 });
      s = step(s, me, { t: 'playCard', cardId: id(me, 50) }, ctx()).state;
      s = step(s, other(me), { t: 'playCard', cardId: cid(other(me), 'ign1'), target: 'opponent' }, ctx()).state;
      s = step(s, me, { t: 'passPriority' }, ctx()).state;
      return step(s, other(me), { t: 'passPriority' }, ctx()).state;
    };
    const { seatA, seatB } = inBothSeats(play);
    expect(seatB).toEqual(seatA);
    expect(seatA).toEqual({ winner: 'opponent', why: 'finalBlow' });
    // `me` holds no blow (an empty hand), so the window is skipped and the last card wins.
    const s = play(P2);
    expect([landsOf(s, P2), getPlayerState(s, P2).yard.map(c => c.defId)]).toEqual([9, ['grow']]);
    expect(s.log.slice(-2)).toEqual([
      '⚡ Both players hit 0 WP: the stack is emptied (1 card to the yard).',
      `⚡ FINAL BLOW: Both players at 0 WP! ${P1} wins!`,
    ]);
  });
});

// The win check records why it decided, with the winner, as a window's decision does
// (review of 9edd67d5). A completed win also stops the resolution (zero-WP plan E3, as
// decided on the review of fe9901a6): the cards under it stay on the stack, unresolved,
// and a payer left at 0 WP over them cannot relabel the win.
describe.each(MODES)('C3, %s: a completed win keeps the reason that decided it', (_mode, ctx) => {
  it("Grow lands the tenth landscape at 0 WP over its caster's Ignite at the opponent's last 2 WP: won by landscapes; the Ignite stays on the stack, unresolved, and the opponent keeps its 2 WP", () => {
    const play = (me: string) => {
      let s = patchPlayer(turnState(me), me, {
        willPower: 4, battlefield: landscapes(me, 9),
        hand: [card(id(me, 50), 'grow', me), card(cid(me, 'ign1'), 'ignite', me)],
      });
      s = patchPlayer(s, other(me), { willPower: 2 });
      s = step(s, me, { t: 'playCard', cardId: cid(me, 'ign1'), target: 'opponent' }, ctx()).state;
      s = step(s, other(me), { t: 'passPriority' }, ctx()).state;
      s = step(s, me, { t: 'playCard', cardId: id(me, 50) }, ctx()).state;
      s = step(s, other(me), { t: 'passPriority' }, ctx()).state;
      return step(s, me, { t: 'passPriority' }, ctx());
    };
    const { seatA, seatB } = inBothSeats(me => play(me).state);
    expect(seatB).toEqual(seatA);
    expect(seatA).toEqual({ winner: 'me', why: 'landscapes' });

    const { state, events } = play(P2);
    expect([landsOf(state, P2), getPlayerState(state, P2).willPower, getPlayerState(state, P1).willPower]).toEqual([10, 0, 2]);
    expect(state.stack.map(e => [e.playerId, e.cardDefId, e.target])).toEqual([[P2, 'ignite', 'opponent']]);
    expect(state.log.slice(-2)).toEqual([`${P2} WINS!`, 'Grow resolved.']);
    expect(events.filter(e => e.k === 'gameOver')).toEqual([{ k: 'gameOver', winner: P2, why: 'landscapes' }]);
  });

  it('the fifth Field of Imagination use wins by imagination, also while the opponent sits at 0 WP over the Ignite it paid for', () => {
    const play = (me: string) => {
      let s = patchPlayer(turnState(other(me)), me, { ancient: card(id(me, 30), 'field_of_imagination', me) });
      s = patchPlayer(withImagination(s, me, 4), other(me), { willPower: 1 });
      s = step(s, other(me), { t: 'playCard', cardId: cid(other(me), 'ign1'), target: 'opponent' }, ctx()).state;
      expect([s.priorityPlayer, getPlayerState(s, other(me)).willPower, s.stack.length]).toEqual([me, 0, 1]);
      return step(s, me, { t: 'useAncient' }, ctx());
    };
    const { seatA, seatB } = inBothSeats(me => play(me).state);
    expect(seatB).toEqual(seatA);
    expect(seatA).toEqual({ winner: 'me', why: 'imagination' });

    const { events } = play(P1);
    expect(events.filter(e => e.k === 'gameOver')).toEqual([{ k: 'gameOver', winner: P1, why: 'imagination' }]);
  });
});

// A win completed in the middle of a resolution stops it as a zero does (zero-WP plan E3:
// "a window opens or a winner is set ... the rest of it is skipped"; decided on the review
// of fe9901a6). The cards under the Grow stay on the stack, and in limbo, unresolved; no
// stack ritual, STACK WAR, history clear or priority reset follows, and the win's own
// lines end the log. No stack ritual can complete a win itself: none puts a landscape on
// the battlefield or uses Field of Imagination.

const PASS: GameAction = { t: 'passPriority' };
/** [`me`, the turn player]: each seat, on its own turn and on the opponent's. */
const CASES: Array<[string, string]> = [P1, P2].flatMap(uid => [[uid, uid], [uid, other(uid)]] as Array<[string, string]>);

/** `turn`'s play1, `turn` holding priority; `me` has 6 WP, nine landscapes and Grow besides the fixture hand. */
function midStackStart(me: string, turn: string): GameState {
  const s = turnState(turn);
  return patchPlayer(s, me, {
    willPower: 6, battlefield: landscapes(me, 9), hand: [...getPlayerState(s, me).hand, card(id(me, 50), 'grow', me)],
  });
}

/**
 * The turn player and its opponent trade Ignites, two each; `me` then casts Grow on top,
 * the fifth card (STACK WAR's player), and both pass. Resolved in full, the history would
 * fire Flame Wave (Ignite, Ignite, Grow) and the STACK WAR draw.
 */
function midStackMoves(me: string, turn: string): Array<[string, GameAction]> {
  const opp = other(me);
  const second = other(turn);
  const ignite = (uid: string, name: 'ign1' | 'ign2'): GameAction => ({ t: 'playCard', cardId: cid(uid, name), target: 'opponent' });
  return [
    [turn, ignite(turn, 'ign1')], [second, ignite(second, 'ign1')],
    [turn, ignite(turn, 'ign2')], [second, ignite(second, 'ign2')],
    // The turn player holds priority again: on the opponent's turn it passes it to `me`.
    ...(turn === me ? [] : [[opp, PASS] as [string, GameAction]]),
    [me, { t: 'playCard', cardId: id(me, 50) }], [opp, PASS], [me, PASS],
  ];
}

describe.each(MODES)('C3, %s: a win completed in the middle of a resolution stops it (E3)', (_mode, ctx) => {
  it.each(CASES)("%s's Grow lands its tenth landscape on top of four Ignites, on %s's turn: the Ignites stay on the stack and in limbo, and nothing follows the win", (me, turn) => {
    const opp = other(me);
    const moves = midStackMoves(me, turn);
    let s = midStackStart(me, turn);
    for (const [by, action] of moves.slice(0, -1)) s = step(s, by, action, ctx()).state;
    expect([s.stack.length, s.stackWarPlayer, getPlayerState(s, me).willPower, getPlayerState(s, opp).willPower])
      .toEqual([5, me, 1, 23]);
    const [lastBy, lastAction] = moves[moves.length - 1];
    const { state, events } = step(s, lastBy, lastAction, ctx());
    expect(outcome(state, me)).toEqual({ winner: 'me', why: 'landscapes' });
    // The four Ignites under the Grow stay on the stack, unresolved, with their cards in limbo.
    expect(state.stack).toEqual(s.stack.slice(0, 4));
    for (const uid of [me, opp]) {
      expect(getPlayerState(state, uid).limbo.map(c => c.id), uid).toEqual([cid(uid, 'ign1'), cid(uid, 'ign2')]);
    }
    expect([getPlayerState(state, me).willPower, getPlayerState(state, opp).willPower]).toEqual([1, 23]);
    // Only the win's own lines: no Ignite resolves, no Flame Wave, no STACK WAR, no popup.
    expect(events).toEqual([
      { k: 'log', lines: [`${me} WINS!`, 'Grow resolved.'] },
      { k: 'gameOver', winner: me, why: 'landscapes' },
    ]);
    expect([landsOf(state, me), landsOf(state, opp), state.pendingRitualPopup]).toEqual([10, 3, undefined]);
    // Nobody drew: the Grow took only the landscape on top of `me`'s deck.
    for (const uid of [me, opp]) {
      const [before, after] = [getPlayerState(s, uid), getPlayerState(state, uid)];
      expect([after.hand, after.deck], uid).toEqual([before.hand, uid === me ? before.deck.slice(1) : before.deck]);
    }
    // No history clear and no priority reset: the pass window holds both passes.
    expect([state.stackHistoryPlays, state.stackWarPlayer]).toEqual([s.stackHistoryPlays, me]);
    expect([state.priorityPlayer, state.stackPassedOnce, state.stackPassPriority])
      .toEqual([turn, true, { stackOrder: s.stackPassPriority?.stackOrder, passOrder: { [opp]: 1, [me]: 2 } }]);
    expect([toActOf(state), getPending(state)]).toEqual(['', null]);
  });
});

describe('C3 online: a win completed in the middle of a resolution', () => {
  it.each(CASES)("%s's Grow lands its tenth landscape on top of four Ignites, on %s's turn: the resolving pass claims the game, and the log replays to the same digests", (me, turn) => {
    const start = deepFreeze(midStackStart(me, turn));
    const moves = midStackMoves(me, turn);
    let s = start;
    const writes: MoveWrite[] = [];
    moves.forEach(([by, action], i) => {
      const r = prepareMove(s, by, action, { mid: MID, seq: i + 1, now: T0 + i + 1 });
      if (!r.ok) throw new Error(`move ${i + 1}: ${r.reason}`);
      writes.push(r.write);
      s = r.next;
    });
    expect([s.winner, s.endReason, s.stack.length, s.log.slice(-2)]).toEqual([me, 'landscapes', 4, [`${me} WINS!`, 'Grow resolved.']]);
    expect(writes.map(w => w.claim)).toEqual([...Array(moves.length - 1).fill(undefined), { w: me, why: 'game' }]);
    expect(writes[writes.length - 1].toAct).toBe('');

    const log = writes.map((w, i): [number, unknown] => [w.seq, { n: w.seq, by: w.by, t: w.t, a: w.a, at: T0 + i + 1, h: w.h }]);
    const tip = writes[writes.length - 1];
    const head: MatchHead = { seq: tip.seq, by: tip.by, at: T0 + tip.seq, toAct: tip.toAct, h: tip.h, na: 0, nb: 0, ws: T0 };
    const claim: ResultClaim = { w: me, why: 'game', by: tip.by, at: T0 + tip.seq, seq: tip.seq, h: tip.h };
    const replayed = replay(start, log, { startAt: T0, head, claim });
    expect(replayed.finding).toBeNull();
    expect([replayed.ok, replayed.seq]).toEqual([true, moves.length]);
    expect(replayed.digests).toEqual([stateDigest(start), ...writes.map(w => w.h)]);
    expect(replayed.state).toEqual(s);
  });
});

// A win completed while the stack resolves for an advance ends the game there: endTurn
// and advancePhase into combat leave the turn and the phase where they are (zero-WP plan
// E3; review of 584d49ab). Local only: online, neither advance is accepted over a stack.
describe('C3, local: a win completed while an advance resolves the stack', () => {
  it.each([P1, P2])('%s lands its tenth landscape as it ends its turn: the turn stays, and no new turn starts after the win', (me) => {
    let s = patchPlayer(turnState(me, me, { phase: 'end' }), me, {
      willPower: 3, battlefield: landscapes(me, 9), hand: [card(id(me, 50), 'grow', me)],
    });
    s = step(s, me, { t: 'playCard', cardId: id(me, 50) }, local()).state;
    s = step(s, other(me), { t: 'passPriority' }, local()).state;
    const { state, events } = step(s, me, { t: 'advancePhase' }, local());
    expect(outcome(state, me)).toEqual({ winner: 'me', why: 'landscapes' });
    expect([state.phase, state.currentTurn, state.turnNumber, landsOf(state, me)]).toEqual(['end', me, s.turnNumber, 10]);
    expect(state.log.slice(-2)).toEqual([`${me} WINS!`, 'Grow resolved.']);
    expect(events.filter(e => e.k === 'gameOver')).toEqual([{ k: 'gameOver', winner: me, why: 'landscapes' }]);
  });

  it.each([P1, P2])('%s lands its tenth landscape as it advances from play1 into combat: the phase stays play1', (me) => {
    let s = patchPlayer(turnState(me), me, { willPower: 3, battlefield: landscapes(me, 9), hand: [card(id(me, 50), 'grow', me)] });
    s = step(s, me, { t: 'playCard', cardId: id(me, 50) }, local()).state;
    const { state } = step(s, me, { t: 'advancePhase' }, local());
    expect(outcome(state, me)).toEqual({ winner: 'me', why: 'landscapes' });
    expect([state.phase, state.combatStep, state.currentTurn, state.turnNumber]).toEqual(['play1', 'none', me, s.turnNumber]);
    expect(state.log.slice(-2)).toEqual([`${me} WINS!`, 'Grow resolved.']);
  });
});

describe('C3 online: the move that ends the game carries the claim', () => {
  it('seat b resolves the Grow it paid its last WP for: the pass claims the game for seat b', () => {
    const r = prepareMove(growOnStack(P2, online()), P2, { t: 'passPriority' }, { mid: MID, seq: 3, now: T0 });
    if (!r.ok) throw new Error(r.reason);
    expect([r.write.toAct, r.write.claim]).toEqual(['', { w: P2, why: 'game' }]);
  });
});

// The order of the win check itself, on hand-built positions where conditions
// already hold and nothing has checked them yet. The turn player `a` or its
// opponent (holding priority) uses Misty Isle, whose last step is the win check.
// The stack is empty, so a player at 0 WP hits zero at that check.
type Conditions = { lands?: true; imagination?: true; zero?: true };

function checkedPosition(a: string, condA: Conditions, condB: Conditions, actor: 'a' | 'b', ctx: ApplyCtx): GameState {
  const b = other(a);
  let s = turnState(a, actor === 'a' ? a : b);
  for (const [uid, c] of [[a, condA], [b, condB]] as const) {
    if (c.lands) s = patchPlayer(s, uid, { battlefield: landscapes(uid, 10) });
    if (c.zero) s = patchPlayer(s, uid, { willPower: 0 });
    if (c.imagination) s = withImagination(s, uid, 5);
  }
  return step(s, actor === 'a' ? a : b, { t: 'useAncient' }, ctx).state;
}

/** [name, conditions of the turn player `a`, of its opponent, the result relative to `a`]. */
const ORDER: Array<[string, Conditions, Conditions, Outcome]> = [
  ['ten landscapes at 0 WP beat being at 0 WP', { lands: true, zero: true }, {}, { winner: 'me', why: 'landscapes' }],
  ['Imagination at 0 WP beats being at 0 WP', { imagination: true, zero: true }, {}, { winner: 'me', why: 'imagination' }],
  ['with no completed win, the player at 0 WP loses', {}, { zero: true }, { winner: 'me', why: 'life' }],
  ['ten landscapes beat Imagination', { imagination: true }, { lands: true }, { winner: 'opponent', why: 'landscapes' }],
  ['both ten landscapes, empty stack: the turn player', { lands: true }, { lands: true }, { winner: 'me', why: 'landscapes' }],
  ['both Imagination, empty stack: the turn player', { imagination: true }, { imagination: true }, { winner: 'me', why: 'imagination' }],
  // The opponent can harvest and Ignite: its window opens, and its ten landscapes do not win.
  ['FINAL BLOW first: both at 0 WP, the window goes to the turn player\'s opponent, ten landscapes or not', { zero: true }, { lands: true, zero: true }, { winner: 'none', why: undefined, window: 'opponent' }],
];

describe.each(MODES)('C3, %s: the order of the win check, from either seat, whoever acts', (_mode, ctx) => {
  it.each(ORDER)('%s', (_name, condA, condB, expected) => {
    for (const actor of ['a', 'b'] as const) {
      const { seatA, seatB } = inBothSeats(a => checkedPosition(a, condA, condB, actor, ctx()));
      expect({ actor, ...seatB }).toEqual({ actor, ...seatA });
      expect({ actor, ...seatA }).toEqual({ actor, ...expected });
    }
  });
});
