// The turn window in the replay (CONTRACT.md §6.6 step 3, §6.8) against the
// generated head rule itself (window-db.ts): what the rules accept passes the
// replay, and the replay accepts nothing the rules would refuse, to the
// millisecond, for both seats and under the test and the production limits.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { LIMITS, TEST_LIMITS, actionKey, headAfter, type Limits } from '../../../src/net/contract';
import { stateDigest, toActOf } from '../../../src/match/online/moves';
import { checkTurn, replay } from '../../../src/match/online/replay';
import { getPlayerState } from '../../../src/game/engine';
import { PENDING_RULES } from '../../../src/game/pending';
import { chooseAction, seededRandom } from './driver';
import { A, B, T0, WindowMatch, seedFor, type Attempt } from './window-db';

const claim = { t: 'claimTimeout' };
const other = (uid: Uid | ''): Uid => (uid === A ? B : A);

/** The other client's replay of the whole log, from the start state. */
const replayed = (m: WindowMatch) => replay(m.start.state, m.node.actions, { startAt: m.start.at, limits: m.limits, head: m.head });

/** A seed whose first player is `uid`, with a landscape in both hands and an Insect in theirs (WINDOWS). */
const dealFor = (uid: Uid, limits: Limits): string => seedFor(uid, limits, s =>
  [s.p1State, s.p2State].every(ps => ps.hand.some(c => c.defId === 'landscape')) && getPlayerState(s, uid).hand.some(c => c.defId === 'insect'));

/** A move of `by` in the state it is made in. */
type Move = (s: GameState, by: Uid) => unknown;
const pass: Move = () => ({ t: 'passPriority' });
const endTurn: Move = () => ({ t: 'endTurn' });
const useAncient: Move = () => ({ t: 'useAncient' });
const playCard = (defId: string): Move => (s, by) => ({ t: 'playCard', cardId: getPlayerState(s, by).hand.find(c => c.defId === defId)!.id });
const threeForOne: Move = (s, by) => ({ t: 'discardThree', cardIds: getPlayerState(s, by).hand.slice(0, 3).map(c => c.id) });
/** A landscape in play goes into the ritual zone, and back. */
const intoTheZone: Move = (s, by) => ({ t: 'ritualAdd', cardId: getPlayerState(s, by).battlefield.find(c => c.defId === 'landscape')!.id });
const outOfTheZone: Move = (s, by) => ({ t: 'ritualRemove', cardId: getPlayerState(s, by).ritualZone[0].id });
/** An Insect that attacks, or no longer. */
const attack = (on: boolean): Move => (s, by) => ({ t: 'declareAttackers', cardIds: [getPlayerState(s, by).battlefield.find(c => c.defId === 'insect')!.id], on });

/** Five moves of a play phase that keep the turn. */
const KEEPS: readonly Move[] = [playCard('landscape'), threeForOne, threeForOne, intoTheZone, outOfTheZone];

interface WindowSpec {
  /** Who has the first turn of the match. */
  readonly turn: 'me' | 'you';
  /** The moves that open the window. */
  readonly moves: ReadonlyArray<readonly ['me' | 'you', Move]>;
  /** Five moves of yours that keep it. */
  readonly keeps: readonly Move[];
}
/** Windows in which `me` waits for `you`. */
const WINDOWS = {
  // Your play phase in the first turn: the later pick opens it.
  first: { turn: 'you', moves: [], keeps: KEEPS },
  // Your play phase in the second turn: my pass in your draw step opens it.
  second: { turn: 'me', moves: [['me', endTurn], ['you', pass], ['you', pass], ['me', pass]], keeps: KEEPS },
  // The end step of my turn. With your pass your own turn begins, in the same window.
  end: {
    turn: 'you',
    moves: [['you', playCard('landscape')], ['you', endTurn], ['me', pass], ['me', pass], ['you', pass], ['me', endTurn]],
    keeps: [pass, intoTheZone, outOfTheZone, threeForOne, threeForOne],
  },
  // The step before your attackers. I have answered your pass there with my Ancient, so your next one
  // ends it, and the attackers and your play 2 follow in the same window: three waits in a row.
  attack: {
    turn: 'you',
    moves: [
      ['you', playCard('landscape')], ['you', playCard('insect')], ['you', pass], ['me', pass], ['you', pass], ['me', pass],
      ['you', pass], ['me', useAncient], ['me', pass],
    ],
    keeps: [pass, attack(true), attack(false), threeForOne, threeForOne],
  },
} as const satisfies Record<string, WindowSpec>;

/**
 * The pending player keeps the turn by acting just before each turn time runs out, until
 * its last action lands `last` ms after the start of its window (none when `last` is 0).
 */
function keepTurnUntil(m: WindowMatch, last: number, keeps = KEEPS): void {
  const me = m.pending as Uid;
  const from = m.head.ws;
  const times: number[] = [];
  for (let t = m.limits.turnMs - 100; t < last; t += m.limits.turnMs - 100) times.push(t);
  if (last > 0) times.push(last);
  times.forEach((t, i) => m.play(me, keeps[i](m.state, me), from + t));
  if (m.pending !== me || m.head.ws !== from) throw new Error('the turn was handed over');
}

describe.each([['the test limits', TEST_LIMITS], ['the production limits', LIMITS]] as const)('%s', (_name, limits) => {
  const { turnMs, windowMs } = limits;
  // The last action's time in its window: the turn time ends first, 1 ms before the window,
  // with it, 1 ms after it, and long after it.
  const LAST = [0, turnMs - 1, windowMs - turnMs - 1, windowMs - turnMs, windowMs - turnMs + 1, windowMs - 1_000, windowMs - 1];

  describe.each([['seat a', A], ['seat b', B]] as const)('%s waits for the other player', (_seat, me) => {
    const you = other(me);
    const seed = { you: dealFor(you, limits), me: dealFor(me, limits) };

    /** One of the other player's windows, held by them until `last`. */
    const opened = (which: keyof typeof WINDOWS, last: number): WindowMatch => {
      const { turn, moves, keeps }: WindowSpec = WINDOWS[which];
      const m = new WindowMatch({ limits, seed: seed[turn] });
      for (const [who, move] of moves) {
        const by = who === 'me' ? me : you;
        m.play(by, move(m.state, by), m.head.at + 700);
      }
      keepTurnUntil(m, last, keeps);
      expect([m.pending, m.waiting]).toEqual([you, me]);
      return m;
    };

    it.each(['first', 'second', 'end', 'attack'] as const)('its claim in the %s window: the rules and the replay take it from the same millisecond on', (which) => {
      for (const last of LAST) {
        const m = opened(which, last);
        const ws = m.head.ws;
        const byTurn = ws + last + turnMs;
        const byWindow = ws + windowMs;
        for (const at of new Set([byTurn - 1, byTurn, byTurn + 1, byWindow - 1, byWindow, byWindow + 1].filter(t => t > ws + last))) {
          const due = at >= Math.min(byTurn, byWindow);
          const x = m.attempt(me, claim, at);
          expect({ last, at: at - ws, rules: x.rules, replay: x.replay }).toEqual({ last, at: at - ws, rules: due, replay: due });
          if (due) continue;
          expect(x.finding).toEqual({
            seq: m.seq + 1,
            why: 'toAct',
            detail: `claimTimeout by ${me}, ${at - ws - last} ms after the previous entry; the waiting player needs ${turnMs} ms, `
              + `or ${windowMs} ms of ${other(me)}'s turn window (${at - ws} ms so far)`,
          });
        }
      }
    });

    it('the gap: a claim that only the window allows is honest, whatever the clock of the player who sends it', () => {
      const m = opened('second', windowMs - 1_000);
      for (const skew of [2_000, 900, 0, -500]) {
        const x = m.attempt(me, claim, m.head.ws + windowMs, skew);
        expect({ skew, honest: x.honest, rules: x.rules, replay: x.replay }).toEqual({ skew, honest: true, rules: true, replay: true });
        // The player has acted in this window: they lose the step and take no strike, in the
        // state its writer signed and in the replay.
        expect([x.signed.timeouts, x.replayed!.timeouts, x.replayed!.winner]).toEqual([undefined, undefined, undefined]);
      }
    });

    it('a claim that the turn time allows takes a strike, whatever the clock of the player who sends it', () => {
      const m = opened('second', 0);
      [turnMs - 1_500, turnMs - 1_000].forEach((at, i) => m.play(you, KEEPS[i](m.state, you), m.head.ws + at));
      const last = m.head.at;
      for (const skew of [2_000, 0, -800]) {
        const x = m.attempt(me, claim, last + turnMs, skew);
        expect({ skew, rules: x.rules, replay: x.replay }).toEqual({ skew, rules: true, replay: true });
        expect([x.signed.timeouts, x.replayed!.timeouts]).toEqual([{ [you]: 1 }, { [you]: 1 }]);
      }
    });

    it('a player who does nothing in their window: each step is a strike, also one that only the window allows, and the third ends the match', () => {
      const m = opened('attack', 0);
      const [from, over] = [m.head.ws, m.head.ws + windowMs];
      const steps: Array<readonly [byWindowOnly: boolean, strikes: number]> = [];
      while (m.state.winner === undefined) {
        // Each step as soon as its turn time allows, plus 100 ms; from the window's end on at once.
        const at = m.head.at < over ? Math.min(m.head.at + turnMs + 100, over) : m.head.at + 40;
        const byWindowOnly = at < m.head.at + turnMs;
        const early = m.head.at < over ? m.attempt(me, claim, Math.min(m.head.at + turnMs, over) - 1) : null;
        expect(early && [early.rules, early.replay]).toEqual(early && [false, false]);
        const tries = [2_000, 0, -800].map(skew => m.attempt(me, claim, at, skew));
        for (const x of tries) {
          expect({ at: at - from, rules: x.rules, replay: x.replay }).toEqual({ at: at - from, rules: true, replay: true });
          // Whatever the clock of the player who sends it.
          expect([x.signed.timeouts, x.signed.winner]).toEqual([x.replayed!.timeouts, x.replayed!.winner]);
        }
        m.land(tries[1]);
        steps.push([byWindowOnly, m.state.timeouts?.[you] ?? 0]);
      }
      expect(steps.map(([, strikes]) => strikes)).toEqual([1, 2, 3]);
      // Three turn times are shorter than the window in production, and as long as the test limits' one.
      expect(steps.filter(([byWindowOnly]) => byWindowOnly)).toHaveLength(3 * turnMs < windowMs ? 0 : 1);
      expect([m.state.winner, m.state.endReason, m.pending, m.head.at <= over]).toEqual([me, 'afk', '', true]);
      expect(replayed(m)).toMatchObject({ ok: true, seq: m.seq });
    });

    // Your draw step, or your attackers and then your play 2: no strike for any of them.
    it.each([['end', 1, 'draw'], ['attack', 2, 'play2']] as const)(
      'once the %s window is over, every further step can be claimed at once, until the turn is handed over', (which, steps, phase) => {
        const m = opened(which, windowMs - 1_000);
        const turn = m.state.turnNumber;
        let at = m.head.ws + windowMs;
        let claimed = 0;
        while (m.pending === you) {
          m.play(me, claim, at);
          at += 40;
          claimed += 1;
        }
        expect(claimed).toBe(steps);
        expect([m.state.turnNumber, m.state.phase, m.state.winner, m.state.timeouts]).toEqual([turn, phase, undefined, undefined]);
        // The new window is a whole one: the player who waited is now the one on the clock.
        const early = m.attempt(you, claim, m.head.at + turnMs - 1);
        expect([early.rules, early.replay]).toEqual([false, false]);
        expect(replayed(m)).toMatchObject({ ok: true, seq: m.seq });
      },
    );

    it('only claimTimeout: the window lets the waiting player do nothing else', () => {
      const m = opened('second', windowMs - 1_000);
      const at = m.head.ws + windowMs + 5_000;
      for (const t of ['useAncient', 'advancePhase']) {
        expect(checkTurn(m.state, { seq: m.seq + 1, by: me, action: { t } as { t: 'advancePhase' }, at }, { prevAt: m.prevAt, turnMs }))
          .toMatchObject({ why: 'toAct' });
      }
    });
  });

  it('the first window counts from the later pick, in both orders, also when the start marker comes later', () => {
    for (const first of [A, B]) {
      const seed = dealFor(first, limits);
      for (const [pickA, pickB] of [[5_000, 6_000], [6_000, 5_000]] as const) {
        for (const markerLag of [0, 700]) {
          const m = new WindowMatch({ limits, seed, pickA, pickB, markerLag });
          const later = T0 + 6_000;
          expect(m.state.deadline).toMatchObject({ actors: [first], since: later, windowAt: later });
          expect(m.head.ws).toBe(later + markerLag);
          keepTurnUntil(m, windowMs - 1_000);
          const tries = [-1, 0, markerLag - 1, markerLag].map(dt => {
            const x = m.attempt(m.waiting, claim, later + windowMs + dt);
            return [x.rules, x.replay];
          });
          // The rules measure from the marker, the replay from the pick: never later than the rules.
          expect(tries).toEqual(markerLag === 0
            ? [[false, false], [true, true], [false, false], [true, true]]
            : [[false, false], [false, true], [false, true], [true, true]]);
        }
      }
    }
  });
});

describe('random play: the rules and the replay agree on every attempt', () => {
  // Every client's clock is wrong by up to 3 s, the pending player acts, claims or idles, now
  // and then for a whole window, or takes nearly all the time of each step. The waiting player
  // tries to claim at random moments and right at both edges, or only some time after the first.
  // With the production limits a window outlasts its 180 s only after a long run of one player's moves, and most
  // passes end it: more games to see it. The last limits are in no use: their window ends in the second wait of a
  // player who does nothing (the end of the other's turn, then their own draw step).
  it.each([
    ['the test limits', 24, TEST_LIMITS],
    ['the production limits', 64, LIMITS],
    ['a window shorter than two turn times', 24, { ...TEST_LIMITS, windowMs: 5_000, windowShownMs: 4_000 }],
  ] as const)('%s, %i games', (_name, games, base) => {
    const limits: Limits = { ...base, maxSeq: 3_000, maxActsPerPlayer: 1_499 };
    const { turnMs, windowMs } = limits;
    const seen = { byTurn: 0, byWindowOnly: 0, refused: 0, strikes: 0, strikesByWindow: 0, slow: 0, won: 0, moves: 0 };
    const wrong: unknown[] = [];
    for (let g = 0; g < games; g++) {
      const rand = seededRandom(1_000 + g);
      const m = new WindowMatch({ limits, seed: g.toString(16).padStart(32, '0'), pickA: 5_000 + Math.floor(rand() * 2_000) });
      const skew: Record<Uid, number> = { [A]: Math.round(rand() * 6_000 - 3_000), [B]: Math.round(rand() * 6_000 - 3_000) };
      const check = (x: Attempt, what: string) => {
        if (x.rules !== x.replay) wrong.push({ g, seq: m.seq, what, at: x.at - m.head.at, rules: x.rules, finding: x.finding });
      };
      // What the log alone says about the running window: whether its player has made a move in
      // it that is no claim. And whether they will stay away for all of it, or be slow in it.
      let [acted, away, slow] = [false, false, false];
      // The head that another client works out from the log, beside the stored one.
      let head = m.head;
      /** Lands `x`. The strikes it gives are checked against that, the limits and the kind of the step. A move of their own wipes them out. */
      const land = (x: Attempt) => {
        const P = m.pending;
        const claimed = x.t === 'claimTimeout';
        const strikes = (s: GameState) => s.timeouts?.[P] ?? 0;
        if (!claimed && strikes(x.replayed!) > 0) wrong.push({ g, seq: m.seq, what: 'strikes', after: x.t });
        if (claimed) {
          const cut = m.head.at + limits.turnShownMs > m.head.ws + limits.windowShownMs;
          const counts = PENDING_RULES[m.state.deadline!.kind].countsTowardAfk;
          const due = counts && !(cut && acted) ? 1 : 0;
          const got = strikes(x.replayed!) - strikes(m.state);
          if (got !== due) wrong.push({ g, seq: m.seq, what: 'strikes', got, due, cut, acted });
          if (due) seen.strikes += 1;
          if (due && cut) seen.strikesByWindow += 1;
          if (counts && !due) seen.slow += 1;
        }
        m.land(x);
        head = headAfter({ meta: { a: A, b: B }, head }, { seq: x.n, by: x.by, toAct: toActOf(m.state), h: stateDigest(m.state) }, x.at);
        if (JSON.stringify(head) !== JSON.stringify(m.head)) wrong.push({ g, seq: m.seq, what: 'the head', head, stored: m.head });
        if (m.pending !== P) [acted, away, slow] = [false, rand() < 0.12, rand() < 0.3];
        else acted ||= !claimed;
      };
      for (let i = 0; i < 70 && m.pending !== '' && wrong.length < 5; i++) {
        const [P, W] = [m.pending, m.waiting];
        const last = m.head.at;
        const edges = [last + turnMs, m.head.ws + windowMs];
        const thinks = slow ? 0.9 + 0.1 * rand() : rand();
        const acts = !away && (slow || rand() < 0.75) ? last + 1 + Math.floor(thinks * (turnMs - 1)) : Infinity;
        const claims = rand() < 0.3 ? [last + Math.floor(turnMs * (1 + 0.3 * rand()))] : edges.flatMap(e => [e - 1, e]);
        const tries = [...claims, ...Array.from({ length: 3 }, () => last + 1 + Math.floor(rand() * turnMs * 1.3))]
          .filter(t => t > last && t < acts)
          .sort((x, y) => x - y);
        let landed = false;
        for (const at of tries) {
          const x = m.attempt(W, claim, at, skew[W]);
          check(x, 'claim by the waiting player');
          if (!x.rules || !x.replay) {
            seen.refused += 1;
            continue;
          }
          if (at >= edges[0]) seen.byTurn += 1;
          else seen.byWindowOnly += 1;
          land(x);
          landed = true;
          break;
        }
        if (landed) continue;
        const own = rand() < 0.15;
        const action = own ? claim : chooseAction(m.state, P, acts + skew[P], rand, rand() < 0.6 ? 'rush' : 'random');
        const x = m.attempt(P, action, acts, skew[P]);
        check(x, 'a move by the pending player');
        if (x.rules && x.replay) land(x);
        seen.moves += 1;
      }
      if (m.state.winner) seen.won += 1;
      // Another client reads the whole log later: the same states, digests and end.
      const r = replayed(m);
      if (!r.ok || r.seq !== m.seq || JSON.stringify(r.state) !== JSON.stringify(m.state)) wrong.push({ g, what: 'the whole replay', finding: r.finding });
    }
    expect(wrong).toEqual([]);
    // Not vacuous: each case came up often. Only a strike by the window alone takes the short window:
    // whoever does nothing waits hardly ever three times in a row (the attack window above).
    for (const [what, n] of Object.entries(seen)) {
      expect({ what, often: n >= 5 }).toEqual({ what, often: what !== 'strikesByWindow' || 2 * turnMs > windowMs });
    }
  });
});

describe('what else the replay holds on to', () => {
  it('a game without a window in its config has only the turn time', () => {
    const m = new WindowMatch({ limits: TEST_LIMITS, seed: dealFor(A, TEST_LIMITS) });
    const { windowMs: _ms, windowShownMs: _shown, ...cfg } = m.state.cfg!;
    const move = { seq: 1, by: B, action: claim as { t: 'claimTimeout' }, at: m.start.at + TEST_LIMITS.windowMs + 60_000 };
    const clock = { prevAt: move.at - TEST_LIMITS.turnMs + 1, turnMs: TEST_LIMITS.turnMs };
    expect(checkTurn(m.state, move, clock)).toBeNull();
    expect(checkTurn({ ...m.state, cfg }, move, clock)?.detail).toBe(
      `claimTimeout by ${B}, ${TEST_LIMITS.turnMs - 1} ms after the previous entry; the waiting player needs ${TEST_LIMITS.turnMs} ms`,
    );
  });

  it('a claim 1 ms before the window ends is found in a log, whatever head let it in', () => {
    // The rules fix a head's ws, but a modified client can lie in its toAct (turn-check.test.ts).
    const m = new WindowMatch({ limits: TEST_LIMITS, seed: dealFor(A, TEST_LIMITS) });
    keepTurnUntil(m, TEST_LIMITS.windowMs - 1_000);
    const x = m.attempt(B, claim, m.head.ws + TEST_LIMITS.windowMs - 1);
    const log = { ...m.node.actions, [actionKey(x.n)]: x.entry };
    expect(replay(m.start.state, log, { startAt: m.start.at, limits: TEST_LIMITS }))
      .toMatchObject({ ok: false, seq: m.seq, finding: { seq: x.n, why: 'toAct' } });
  });
});
