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
// Since 27 Dec 2026 the cards of the stack resolve one at a time, each once both players have
// passed, and whoever casts a card keeps priority: of the two passes over it theirs is the first.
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
import type { MoveWrite, ResultClaim } from '../../src/net/contract';
import { headOfLog, seatOf } from '../lib/log';
import { chooseNew, resolveAll, resolveTop } from '../lib/stack';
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
  Array.from({ length: count }, (_, i) => card(id(uid, 60 + i), 'landscape'));

const landsOf = (s: GameState, uid: string) =>
  getPlayerState(s, uid).battlefield.filter(c => c.defId === 'landscape').length;

const withImagination = (s: GameState, uid: string, uses: number): GameState =>
  uid === s.player1 ? { ...s, p1FieldOfImaginationSacCount: uses } : { ...s, p2FieldOfImaginationSacCount: uses };

/** `me`'s play1 with 3 WP, nine landscapes and Grow in hand; the fixture deck's top card is a landscape. */
function growPosition(me: string): GameState {
  return patchPlayer(turnState(me), me, {
    willPower: 3, battlefield: landscapes(me, 9), hand: [card(id(me, 50), 'grow')],
  });
}

/** `me` casts Grow with its last 3 WP and passes: the opponent holds priority over it. */
function growOnStack(me: string, ctx: ApplyCtx): GameState {
  const s = step(growPosition(me), me, { t: 'playCard', cardId: id(me, 50) }, ctx).state;
  expect([s.winner, getPlayerState(s, me).willPower]).toEqual([undefined, 0]);
  return step(s, me, { t: 'passPriority' }, ctx).state;
}

/** `me` at `wp` WP with nine landscapes, three Insects and Grow in the yard studies it: three power, and 2 × 3 WP of damage. */
function studyGrow(me: string, wp: number, ctx: ApplyCtx): GameState {
  const insects = [80, 81, 82].map(n => card(id(me, n), 'insect'));
  const s = patchPlayer(turnState(me), me, {
    willPower: wp, battlefield: [...landscapes(me, 9), ...insects], yard: [card(id(me, 51), 'grow')],
  });
  return step(s, me, { t: 'study', yardSpellId: id(me, 51), sacrificeIds: insects.map(c => c.id) }, ctx).state;
}

/** `me` at `wp` WP after four Field of Imagination uses casts Ignite (1 WP; by default its last), and holds priority over it. */
function imaginationPosition(me: string, ctx: ApplyCtx, wp = 1): GameState {
  let s = patchPlayer(turnState(me), me, { willPower: wp, ancient: card(id(me, 30), 'field_of_imagination') });
  s = withImagination(s, me, 4);
  s = step(s, me, { t: 'playCard', cardId: cid(me, 'ign1'), target: 'opponent' }, ctx).state;
  expect([s.winner, getPlayerState(s, me).willPower, s.priorityPlayer]).toEqual([undefined, wp - 1, me]);
  return s;
}

/** Both players hold nine landscapes and Grow; `me`, the turn player, casts it and the opponent answers with theirs. */
function bothGrow(me: string, ctx: ApplyCtx): GameState {
  let s = turnState(me);
  for (const uid of [me, other(me)]) {
    s = patchPlayer(s, uid, { battlefield: landscapes(uid, 9), hand: [card(id(uid, 50), 'grow')] });
  }
  s = step(s, me, { t: 'playCard', cardId: id(me, 50) }, ctx).state;
  s = step(s, me, { t: 'passPriority' }, ctx).state;
  s = step(s, other(me), { t: 'playCard', cardId: id(other(me), 50) }, ctx).state;
  s = step(s, other(me), { t: 'passPriority' }, ctx).state;
  return step(s, me, { t: 'passPriority' }, ctx).state;
}

describe.each(MODES)('%s: ten landscapes', (_mode, ctx) => {
  it('those in the ritual zone count: the tenth one wins as it comes into play, wherever the others lie', () => {
    for (const me of [P1, P2]) {
      const [parked, ...lying] = landscapes(me, 9);
      const s = patchPlayer(turnState(me), me, { battlefield: lying, ritualZone: [parked] });
      const { state, events } = step(s, me, { t: 'playCard', cardId: cid(me, 'land') }, ctx());
      expect([state.winner, state.endReason]).toEqual([me, 'landscapes']);
      expect(events.filter(e => e.k === 'gameOver')).toEqual([{ k: 'gameOver', winner: me, why: 'landscapes' }]);
    }
  });
});

describe.each(MODES)('C3, %s: a completed win beats being at 0 WP, in either seat', (_mode, ctx) => {
  it('Grow cast with the last 3 WP lands the tenth landscape: the caster wins by landscapes', () => {
    const { seatA, seatB } = inBothSeats(me => step(growOnStack(me, ctx()), other(me), { t: 'passPriority' }, ctx()).state);
    expect(seatB).toEqual(seatA);
    expect(seatA).toEqual({ winner: 'me', why: 'landscapes' });

    const { state, events } = step(growOnStack(P2, ctx()), P1, { t: 'passPriority' }, ctx());
    expect([landsOf(state, P2), getPlayerState(state, P2).willPower]).toEqual([10, 0]);
    expect(events.filter(e => e.k === 'gameOver')).toEqual([{ k: 'gameOver', winner: P2, why: 'landscapes' }]);
  });

  it('studying Grow at 6 WP has lost: its damage counts before the tenth landscape; at 7 WP the Grow lands it and wins', () => {
    const lost = inBothSeats(me => studyGrow(me, 6, ctx()));
    expect(lost.seatB).toEqual(lost.seatA);
    expect(lost.seatA).toEqual({ winner: 'opponent', why: 'life' });

    const { seatA, seatB } = inBothSeats(me => {
      const passed = step(studyGrow(me, 7, ctx()), me, { t: 'passPriority' }, ctx()).state;
      return step(passed, other(me), { t: 'passPriority' }, ctx()).state;
    });
    expect(seatB).toEqual(seatA);
    expect(seatA).toEqual({ winner: 'me', why: 'landscapes' });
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
      let s = step(growOnStack(me, ctx()), other(me), { t: 'useAncient' }, ctx()).state;
      if (!resolve) return s;
      s = step(s, other(me), { t: 'passPriority' }, ctx()).state;
      return step(s, me, { t: 'passPriority' }, ctx()).state;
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
      s = step(s, me, { t: 'passPriority' }, ctx()).state;
      s = step(s, other(me), { t: 'playCard', cardId: cid(other(me), 'ign1'), target: 'opponent' }, ctx()).state;
      s = step(s, other(me), { t: 'passPriority' }, ctx()).state;
      return step(s, me, { t: 'passPriority' }, ctx()).state;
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
        hand: [card(id(me, 50), 'grow'), card(cid(me, 'ign1'), 'ignite')],
      });
      s = patchPlayer(s, other(me), { willPower: 2 });
      s = step(s, me, { t: 'playCard', cardId: cid(me, 'ign1'), target: 'opponent' }, ctx()).state;
      s = step(s, me, { t: 'playCard', cardId: id(me, 50) }, ctx()).state;
      s = step(s, me, { t: 'passPriority' }, ctx()).state;
      return step(s, other(me), { t: 'passPriority' }, ctx());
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
      let s = patchPlayer(turnState(other(me)), me, { ancient: card(id(me, 30), 'field_of_imagination') });
      s = patchPlayer(withImagination(s, me, 4), other(me), { willPower: 1 });
      s = step(s, other(me), { t: 'playCard', cardId: cid(other(me), 'ign1'), target: 'opponent' }, ctx()).state;
      s = step(s, other(me), { t: 'passPriority' }, ctx()).state;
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

// A win completed with cards left on the stack stops there as a zero does (zero-WP plan E3:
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
    willPower: 6, battlefield: landscapes(me, 9), hand: [...getPlayerState(s, me).hand, card(id(me, 50), 'grow')],
  });
}

/**
 * The turn player and its opponent trade Ignites, two each; `me` then casts Grow on top,
 * the fifth card (STACK WAR's player), and both pass. Resolved to its last card, the stack
 * would bring Flame Wave (Ignite, Ignite, Grow) and the STACK WAR draw.
 */
function midStackMoves(me: string, turn: string): Array<[string, GameAction]> {
  const opp = other(me);
  const second = other(turn);
  const ignite = (uid: string, name: 'ign1' | 'ign2'): GameAction => ({ t: 'playCard', cardId: cid(uid, name), target: 'opponent' });
  return [
    [turn, ignite(turn, 'ign1')], [turn, PASS], [second, ignite(second, 'ign1')], [second, PASS],
    [turn, ignite(turn, 'ign2')], [turn, PASS], [second, ignite(second, 'ign2')],
    // The turn player's opponent holds priority: in its own turn it has to pass it to `me`.
    ...(turn === me ? [[opp, PASS] as [string, GameAction]] : []),
    [me, { t: 'playCard', cardId: id(me, 50) }], [me, PASS], [opp, PASS],
  ];
}

describe.each(MODES)('C3, %s: a win completed with cards left on the stack stops there (E3)', (_mode, ctx) => {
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
    // The history stays: the last-card rule reads it.
    expect([state.stackHistoryPlays, state.stackWarPlayer]).toEqual([s.stackHistoryPlays, me]);
    expect([toActOf(state), getPending(state)]).toEqual(['', null]);
  });

  it.each(CASES)("%s's Grow lies between two Ignites, on %s's turn: the upper one resolves, both may act again, and then the Grow lands the tenth landscape: the lower Ignite stays on the stack", (me, turn) => {
    const opp = other(me);
    const ignite = (uid: string): GameAction => ({ t: 'playCard', cardId: cid(uid, 'ign1'), target: 'opponent' });
    const moves: Array<[string, GameAction]> = [
      ...(turn === me ? [] : [[opp, PASS] as [string, GameAction]]),
      [me, ignite(me)], [me, { t: 'playCard', cardId: id(me, 50) }], [me, PASS], [opp, ignite(opp)],
    ];
    let s = patchPlayer(midStackStart(me, turn), me, { willPower: 8 });
    for (const [by, action] of moves) s = step(s, by, action, ctx()).state;
    // The opponent's Ignite deals 3, for `me`'s own under it counts too: 1 WP is left of 8 - 1 - 3.
    const between = resolveTop(s, ctx()).state;
    expect([between.stack, getPlayerState(between, me).willPower, landsOf(between, me)]).toEqual([s.stack.slice(0, 2), 1, 9]);
    expect([outcome(between, me), getPending(between)]).toEqual([{ winner: 'none', why: undefined }, { kind: 'stack', actors: [turn] }]);

    const { state, events } = resolveTop(between, ctx());
    expect(outcome(state, me)).toEqual({ winner: 'me', why: 'landscapes' });
    expect([state.stack, state.stackHistoryPlays]).toEqual([s.stack.slice(0, 1), s.stackHistoryPlays]);
    expect([landsOf(state, me), getPlayerState(state, me).willPower, getPlayerState(state, opp).willPower]).toEqual([10, 1, 24]);
    expect(events).toEqual([
      { k: 'log', lines: [`${me} WINS!`, 'Grow resolved.'] },
      { k: 'gameOver', winner: me, why: 'landscapes' },
    ]);
  });
});

// With both players below 1 WP a completed win does not count, between two cards of the stack either, where both
// may act. Once one of them is back at 1 WP it does count, and it beats the other one's 0 WP.
describe.each(MODES)('C3, %s: a tenth landscape that lands between two cards while both players are at 0 WP', (_mode, ctx) => {
  /** `opp`'s ways back to 1 WP: a landscape given up, or the ten cards of its yard. */
  const BACK: Array<[string, (opp: string) => GameAction]> = [
    ['a harvest', opp => ({ t: 'sacrificeLandscape', cardId: cid(opp, 'l1') })],
    ['Last Breath', () => ({ t: 'lastBreath' })],
  ];

  /** The opponent's last WP went into an Ignite at `me`; `me`'s Grow over it, for its last 3, has landed the tenth landscape, and `me` has chosen the new Ancient. */
  function landed(me: string, turn: string): GameState {
    const opp = other(me);
    let s = patchPlayer(midStackStart(me, turn), me, { willPower: 3 });
    s = patchPlayer(s, opp, {
      willPower: 1, hand: [card(cid(opp, 'ign1'), 'ignite')], yard: Array.from({ length: 10 }, (_, i) => card(id(opp, 80 + i), 'insect')),
    });
    const moves: Array<[string, GameAction]> = [
      ...(turn === me ? [[me, PASS] as [string, GameAction]] : []),
      [opp, { t: 'playCard', cardId: cid(opp, 'ign1'), target: 'opponent' }], [opp, PASS], [me, { t: 'playCard', cardId: id(me, 50) }],
    ];
    for (const [by, action] of moves) s = step(s, by, action, ctx()).state;
    s = resolveTop(s, ctx()).state;
    expect([landsOf(s, me), getPlayerState(s, me).willPower, getPlayerState(s, opp).willPower]).toEqual([10, 0, 0]);
    expect([outcome(s, me), getPending(s)]).toEqual([{ winner: 'none', why: undefined }, { kind: 'newAncient', actors: [me] }]);
    return chooseNew(s, ctx()).state;
  }

  /** From there the opponent goes back to 1 WP, once it holds priority. */
  function cameBack(me: string, turn: string, how: (opp: string) => GameAction): GameState {
    const s = turn === me ? step(landed(me, turn), me, PASS, ctx()).state : landed(me, turn);
    return step(s, other(me), how(other(me)), ctx()).state;
  }

  it.each(CASES)("%s's Grow lands it on %s's turn, over the opponent's Ignite: nobody has hit zero, so nothing is decided and both may act again; the Ignite then makes it a FINAL BLOW, and the Grow was the last card", (me, turn) => {
    const s = landed(me, turn);
    expect([outcome(s, me), s.stack.map(e => [e.playerId, e.cardDefId])]).toEqual([{ winner: 'none', why: undefined }, [[other(me), 'ignite']]]);
    expect([getPending(s), s.passedBy]).toEqual([{ kind: 'stack', actors: [turn] }, undefined]);

    // The opponent holds no blow, so no window opens for it.
    const { state } = resolveTop(s, ctx());
    expect([outcome(state, me), state.stack]).toEqual([{ winner: 'me', why: 'finalBlow' }, []]);
    expect(state.log[state.log.length - 1]).toBe(`⚡ FINAL BLOW: Both players at 0 WP! ${me} wins!`);
  });

  it.each(CASES)("%s's Grow lands it on %s's turn, and the opponent harvests before its Ignite resolves: at 1 WP it is no FINAL BLOW any more, and the ten landscapes win", (me, turn) => {
    const { state } = resolveAll(cameBack(me, turn, BACK[0][1]), ctx());
    expect([outcome(state, me), getPlayerState(state, me).willPower, getPlayerState(state, other(me)).willPower])
      .toEqual([{ winner: 'me', why: 'landscapes' }, 0, 1]);
  });

  it.each(BACK)('%s that brings the opponent back to 1 WP decides it at once: it gets no chance to pay that WP again and make it a FINAL BLOW', (_how, how) => {
    const won: Outcome = { winner: 'me', why: 'landscapes' };
    expect(inBothSeats(me => cameBack(me, other(me), how))).toEqual({ seatA: won, seatB: won });
  });
});

describe('C3 online: a win completed with cards left on the stack', () => {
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

    const log = writes.map((w, i): [number, unknown] => [w.seq, { by: seatOf(P1, w.by), a: w.a, at: T0 + i + 1, h: w.h }]);
    const tip = writes[writes.length - 1];
    const head = headOfLog(start, writes, seq => T0 + seq);
    const claim: ResultClaim = { w: me, why: 'game', by: tip.by, at: T0 + tip.seq, seq: tip.seq, h: tip.h };
    const replayed = replay(start, log, { head, claim });
    expect(replayed.finding).toBeNull();
    expect([replayed.ok, replayed.seq]).toEqual([true, moves.length]);
    expect(replayed.digests).toEqual([stateDigest(start), ...writes.map(w => w.h)]);
    expect(replayed.state).toEqual(s);
  });
});

describe('C3 online: the move that ends the game carries the claim', () => {
  it("seat a's pass resolves the Grow that seat b paid its last WP for: the pass claims the game for seat b", () => {
    const r = prepareMove(growOnStack(P2, online()), P1, { t: 'passPriority' }, { mid: MID, seq: 3, now: T0 });
    if (!r.ok) throw new Error(r.reason);
    expect([r.write.by, r.write.toAct, r.write.claim]).toEqual([P1, '', { w: P2, why: 'game' }]);
  });

  it("seat b's own pass resolves that Grow when seat a has used its Ancient over it: it claims the game for seat b too", () => {
    let s = step(growOnStack(P2, online()), P1, { t: 'useAncient' }, online()).state;
    s = step(s, P1, { t: 'passPriority' }, online()).state;
    const r = prepareMove(s, P2, { t: 'passPriority' }, { mid: MID, seq: 5, now: T0 });
    if (!r.ok) throw new Error(r.reason);
    expect([r.write.by, r.write.toAct, r.write.claim]).toEqual([P2, '', { w: P2, why: 'game' }]);
  });
});

// What a turn's end decides (an empty deck, no landscape in play) is looked at once both players
// have passed in the end step. The other player holds priority there after the turn player's pass,
// and what comes of their answer counts first.
describe.each(MODES)("the end of a turn, %s: its wins wait for the other player's pass", (_mode, ctx) => {
  const NOTHING: Outcome = { winner: 'none', why: undefined };
  /** `me` ends its turn with an empty deck, at 2 WP and with no card to strike with: the opponent holds priority in the end step. */
  const emptyDeck = (me: string): GameState =>
    step(patchPlayer(turnState(me), me, { willPower: 2, deck: [], hand: [] }), me, { t: 'endTurn' }, ctx()).state;
  /** `me` ends its turn, and the opponent, who holds Grow, has no landscape left in play. */
  const landlessOpponent = (me: string): GameState => {
    const opp = other(me);
    const s = patchPlayer(turnState(me), opp, { battlefield: [], hand: [card(id(opp, 50), 'grow')] });
    return step(s, me, { t: 'endTurn' }, ctx()).state;
  };
  /** The opponent answers with `action` in the end step, and both pass over it. */
  const answered = (s: GameState, me: string, action: GameAction): GameState => resolveTop(step(s, other(me), action, ctx()).state, ctx()).state;
  const passed = (s: GameState, me: string): GameState => step(s, other(me), PASS, ctx()).state;

  it("an empty deck wins with the opponent's pass, unless its answer has brought the turn player to zero", () => {
    expect(inBothSeats(emptyDeck)).toEqual({ seatA: NOTHING, seatB: NOTHING });
    const won: Outcome = { winner: 'me', why: 'deck' };
    expect(inBothSeats(me => passed(emptyDeck(me), me))).toEqual({ seatA: won, seatB: won });
    const lost: Outcome = { winner: 'opponent', why: 'life' };
    expect(inBothSeats(me => answered(emptyDeck(me), me, { t: 'playCard', cardId: cid(other(me), 'ign1'), target: 'opponent' })))
      .toEqual({ seatA: lost, seatB: lost });
  });

  it.each<GameAction>([PASS, { t: 'advancePhase' }, { t: 'endTurn' }])("the opponent uses its Ancient in the end step and passes: the turn player's $t is the second pass in a row, and the empty deck wins", (last) => {
    const won: Outcome = { winner: 'me', why: 'deck' };
    expect(inBothSeats(me => {
      const s = passed(step(emptyDeck(me), other(me), { t: 'useAncient' }, ctx()).state, me);
      expect([outcome(s, me), s.phase, s.priorityPlayer]).toEqual([NOTHING, 'end', me]);
      return step(s, me, last, ctx()).state;
    })).toEqual({ seatA: won, seatB: won });
  });

  it('an opponent without a landscape loses with its own pass, unless its Grow has brought one', () => {
    expect(inBothSeats(landlessOpponent)).toEqual({ seatA: NOTHING, seatB: NOTHING });
    const won: Outcome = { winner: 'me', why: 'noLandscapes' };
    expect(inBothSeats(me => passed(landlessOpponent(me), me))).toEqual({ seatA: won, seatB: won });
    const saved = (me: string): GameState => {
      const s = answered(landlessOpponent(me), me, { t: 'playCard', cardId: id(other(me), 50) });
      expect([s.phase, s.priorityPlayer, landsOf(s, other(me))]).toEqual(['end', me, 1]);
      expect(getPending(s)).toEqual({ kind: 'newAncient', actors: [other(me)] });
      const next = passed(step(chooseNew(s, ctx()).state, me, PASS, ctx()).state, me);
      expect(next.currentTurn).toBe(other(me));
      return next;
    };
    expect(inBothSeats(saved)).toEqual({ seatA: NOTHING, seatB: NOTHING });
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
