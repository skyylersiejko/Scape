// The clocks of an online game (CONTRACT.md §6.8) in the generated rules and in
// the replay, side by side and to the millisecond (clock-db.ts). The rules know
// every player's game clock from the heads, the engine works it out from the
// log: where it decides, and where a player has nothing left of the turn clock,
// both take the waiting player's claim from the same millisecond on, for both
// seats and under the test and the production limits. Of a turn clock that still
// runs the rules know only what the claim says itself (`due`). From a modified client
// that leaves it out they take more than the replay, never less. A player's own timeout the
// replay takes at any time, and the rules once it is due by what it says.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { timeUp, turnLeft } from '../../../src/game/clock';
import { getOpponentState, getPlayerState } from '../../../src/game/engine';
import { getPending } from '../../../src/game/pending';
import { LIMITS, TEST_LIMITS, actionKey, headAfter, type Limits } from '../../../src/net/contract';
import { stateDigest, toActOf } from '../../../src/match/online/moves';
import { replay } from '../../../src/match/online/replay';
import { chooseAction, seededRandom } from './driver';
import { A, B, ClockMatch, T0, seedFor, type Attempt } from './clock-db';

const claim = { t: 'claimTimeout' } as const;
const other = (uid: Uid | ''): Uid => (uid === A ? B : A);
/** Room for as many moves as a test needs. */
const roomy = (limits: Limits): Limits => ({ ...limits, maxSeq: 3_000, maxActsPerPlayer: 1_499 });

/** The other client's replay of the whole log, from the start state. */
const replayed = (m: ClockMatch) => replay(m.start.state, m.node.actions, { limits: m.limits, head: m.head, claim: m.node.result?.claim ?? null });
/** What each of the two says of an attempt. */
const verdicts = (x: Attempt) => [x.rules, x.replay];
/** What an ended wait has made of the match: who has won and why, and the deadlines missed in a row. */
const outcome = (s: GameState | null) => s && [s.winner, s.endReason, s.timeouts];
/** What is left of both turn clocks, and the extra times. */
const turnClocks = (s: GameState) => [A, B].map(uid => [turnLeft(s.clocks![uid]), s.clocks![uid].extra]);
const tooEarly = (m: ClockMatch, late: number) =>
  `claimTimeout by ${m.waiting}, ${late} ms after ${m.pending}'s deadline; the waiting player needs ${m.limits.turnGraceMs} ms`;

/** The seed of a match that begins with `uid`'s turn and a landscape in their hand. */
const dealFor = (uid: Uid, limits: Limits): string => seedFor(uid, limits, s => getPlayerState(s, uid).hand.some(c => c.defId === 'landscape'));

/** What the player who is asked does to get on with it: a pass, an answer, nothing more. */
function passOn(s: GameState): GameAction {
  const p = getPending(s)!;
  const uid = p.actors[0];
  switch (p.kind) {
    case 'main': return { t: 'advancePhase' };
    case 'blocks': return { t: 'finishBlocks' };
    case 'damageChoice': return { t: 'chooseDamageMode', mode: 'additive' };
    case 'discard': return { t: 'discard', cardId: getPlayerState(s, uid).hand.at(-1)!.id };
    case 'recycle': return { t: 'recycle', cardId: getOpponentState(s, uid).hand[0].id };
    case 'newAncient': return { t: 'reselectAncient', defId: 'misty_isle' };
    default: return { t: 'passPriority' };
  }
}

/** A move of the turn player's that keeps the turn and adds no time, as often as one likes: a landscape goes into the ritual zone, and back. */
function toAndFro(s: GameState, uid: Uid): GameAction {
  const { hand, battlefield, ritualZone } = getPlayerState(s, uid);
  const land = battlefield.find(c => c.defId === 'landscape');
  if (ritualZone.length > 0) return { t: 'ritualRemove', cardId: ritualZone[0].id };
  return land ? { t: 'ritualAdd', cardId: land.id } : { t: 'playCard', cardId: hand.find(c => c.defId === 'landscape')!.id };
}

/** The player who is asked keeps the turn: a move each time before the other one may claim, and the last one at `last`. */
function keepActing(m: ClockMatch, last: number): ClockMatch {
  const me = m.pending as Uid;
  for (let at = m.head.at + m.limits.turnGraceMs - 1; at < last; at += m.limits.turnGraceMs - 1) m.play(me, toAndFro(m.state, me), at);
  m.play(me, toAndFro(m.state, me), last);
  if (m.pending !== me) throw new Error('the turn was handed over');
  return m;
}

/** Plays on until `until`: `slow` takes all but a few ms of the turn clock each time, the other player answers at once. */
function slowGame(m: ClockMatch, slow: Uid, until: (m: ClockMatch) => boolean): ClockMatch {
  while (!until(m)) {
    const uid = m.pending as Uid;
    const at = uid === slow ? Math.max(m.head.at + 1, m.state.deadline!.at - 40) : m.head.at + 50;
    m.play(uid, passOn(m.state), at);
  }
  return m;
}

/** Whether the head and the engine have the same time on both game clocks. The start marker may be later than the first wait. */
function sameClocks(m: ClockMatch): boolean {
  const { seq, at, toAct, ws, pw, ta, tb } = m.head;
  const asked = (uid: Uid) => (uid === A ? ta : tb) + (uid === toAct ? at - ws : ws - pw);
  return seq === 0 || toAct === '' || [A, B].every(uid => m.state.clocks![uid].game === asked(uid));
}

describe.each([['the test limits', roomy(TEST_LIMITS)], ['the production limits', LIMITS]] as const)('%s', (_name, limits) => {
  const { clockDelayMs, turnClockMs, answerClockMs, gameClockMs, turnGraceMs } = limits;

  describe.each([['seat a', A], ['seat b', B]] as const)('%s waits for the other player', (_seat, me) => {
    const you = other(me);
    const fresh = () => new ClockMatch({ limits, seed: dealFor(you, limits) });
    /** The other player, whose turn it is, has kept the turn until just before their time for the whole game is over. */
    const nearlyOver = keepActing(fresh(), fresh().gameOver - 1);
    const over = nearlyOver.gameOver;

    it('a player who keeps acting until their game clock is over loses on time turnGraceMs later: the rules and the replay take the claim from the same millisecond on', () => {
      expect(over).toBe(nearlyOver.start.at + gameClockMs);
      const due = over + turnGraceMs;
      for (const past of [0, 1, Math.floor(turnGraceMs / 2), turnGraceMs - 1]) {
        const m = keepActing(nearlyOver.fork(), over + past);
        expect([m.state.deadline!.at, m.gameOver, timeUp(m.state, true)]).toEqual([over, over, 'time']);
        for (const at of [over + past + 1, due - 1, due, due + 1].filter(t => t > m.head.at)) {
          const x = m.attempt(me, claim, at);
          expect({ past, at: at - over, verdicts: verdicts(x) }).toEqual({ past, at: at - over, verdicts: [at >= due, at >= due] });
          if (at < due) expect(x.finding).toEqual({ seq: m.seq + 1, why: 'toAct', detail: tooEarly(m, at - over) });
        }
        m.play(me, claim, due);
        expect([m.state.winner, m.state.endReason, m.pending]).toEqual([me, 'time', '']);
        expect(m.node.result!.claim).toMatchObject({ w: me, why: 'time', by: me, at: due, seq: m.seq });
        expect(replayed(m)).toMatchObject({ ok: true, seq: m.seq });
      }
    });

    it('a player who has nothing left of the turn clock is answered for turnGraceMs after each move, and the match goes on until the game clock is over', () => {
      const m = nearlyOver.fork(); // the last move came 1 ms before the end
      expect(m.state.deadline!.at).toBe(over - 1);
      expect(timeUp(m.state, true)).toBe('answer');
      expect(verdicts(m.attempt(me, claim, over + turnGraceMs - 2))).toEqual([false, false]);
      m.play(me, claim, over + turnGraceMs - 1);
      expect([m.state.winner, m.pending]).toEqual([undefined, me]);
      // The next time they are asked they have lost, turnGraceMs - 1 ms ago: one more is the grace.
      m.play(me, passOn(m.state), m.head.at + 50);
      expect([m.pending, timeUp(m.state, true)]).toEqual([you, 'time']);
      expect(m.state.deadline!.at).toBe(m.head.at - turnGraceMs + 1);
      expect(verdicts(m.attempt(me, claim, m.head.at))).toEqual([false, false]);
      expect(verdicts(m.attempt(me, claim, m.head.at + 1))).toEqual([true, true]);
    });

    it('who plays on after the game clock is over can do so for turnGraceMs, and then only end it: no stream of moves keeps the claim out', () => {
      const m = keepActing(nearlyOver.fork(), over + 10);
      const moves = [{ t: 'endTurn' }, toAndFro(m.state, you), { t: 'advancePhase' }];
      for (const past of [turnGraceMs - 1, turnGraceMs, turnGraceMs + 500, 3_600_000]) {
        for (const move of moves) {
          const x = m.attempt(you, move, over + past);
          const counts = past < turnGraceMs;
          expect({ past, move: move.t, honest: x.honest, verdicts: verdicts(x) }).toEqual({ past, move: move.t, honest: true, verdicts: [counts, counts] });
          // The replay says so too: a head that was false for a while may have kept the time from the rules (turn-check.test.ts).
          if (!counts) expect(x.finding).toEqual({ seq: m.seq + 1, why: 'toAct', detail: `${move.t} by ${you}, ${past} ms after the end of their game clock` });
        }
        for (const move of [claim, { t: 'concede' }]) expect(verdicts(m.attempt(you, move, over + past))).toEqual([true, true]);
      }
    });

    it('who plays on within it gets no new grace', () => {
      // They hand the turn over so long after the end, and are asked again.
      for (const past of [20, Math.floor(turnGraceMs / 2), turnGraceMs - 1]) {
        const m = keepActing(nearlyOver.fork(), over + 10);
        m.play(you, { t: 'endTurn' }, over + past);
        while (m.pending === me) m.play(me, passOn(m.state), m.head.at + 50);
        const asked = m.head.at;
        expect([m.state.deadline!.at, m.gameOver]).toEqual([asked - past, asked - past]);
        for (const at of [asked, asked + turnGraceMs - past - 1, asked + turnGraceMs - past].filter(t => t >= asked)) {
          const due = at >= asked + turnGraceMs - past;
          expect({ past, at: at - asked, verdicts: verdicts(m.attempt(me, claim, at)) }).toEqual({ past, at: at - asked, verdicts: [due, due] });
        }
      }
    });

    it('over many turns: the game clock cuts the turn clock short, and only its own end and the grace make a loss on time', () => {
      const m = slowGame(fresh(), you, ({ state, pending }) => pending === you && timeUp(state, true) === 'time');
      expect(m.state.turnNumber).toBeGreaterThan(5);
      const asked = m.head.at;
      const end = m.gameOver;
      expect(m.state.deadline!.at).toBe(end);
      // The grace after the last entry is over sooner. That is all the head's rule asks for when the claim doesn't say when it is due, and the claim's asks for more.
      expect(asked).toBeLessThan(end);
      for (const at of [asked + turnGraceMs, end, end + turnGraceMs - 1, end + turnGraceMs, end + turnGraceMs + 1].filter(t => t >= asked + turnGraceMs)) {
        const due = at >= end + turnGraceMs;
        for (const says of [true, false]) {
          const x = m.attempt(me, claim, at, 0, says ? {} : { due: null });
          expect({ at: at - end, says, head: x.headRule, verdicts: verdicts(x) }).toEqual({ at: at - end, says, head: due || !says, verdicts: [due, due] });
          expect(outcome(x.signed)).toEqual([me, 'time', m.state.timeouts]);
        }
      }
      expect(replayed(m)).toMatchObject({ ok: true, seq: m.seq });
    });

    it('what comes of a wait is settled when it begins: it makes no difference who claims the timeout, when, and by what clock', () => {
      /** Waits of the other player's that end in each of the three ways. */
      const idle = fresh();
      while (timeUp(idle.state, true) !== 'afk') {
        if (idle.pending === you) idle.play(me, claim, idle.state.deadline!.at + turnGraceMs);
        else idle.play(me, passOn(idle.state), idle.head.at + 50);
      }
      for (const [up, m] of [['answer', fresh()], ['afk', idle], ['time', keepActing(nearlyOver.fork(), over)]] as const) {
        expect([m.pending, timeUp(m.state, true)]).toEqual([you, up]);
        const { at: end, since } = m.state.deadline!;
        const due = end + turnGraceMs;
        const seen = new Set<string>();
        for (const [by, at] of [[you, since!], [you, since! + 1], [you, end], [you, due + 5], [me, due], [me, due + 1], [me, due + 3_600_000]] as const) {
          for (const skew of [2_000, 900, 0, 1 - turnGraceMs]) {
            // Their own timeout before its time: an honest client's is refused, for it says when it is due. One that doesn't say it harms its own player alone.
            const soon = at < end;
            if (soon) expect({ up, at: at - end, skew, verdicts: verdicts(m.attempt(by, claim, at, skew)) }).toEqual({ up, at: at - end, skew, verdicts: [false, true] });
            const x = m.attempt(by, claim, at, skew, soon ? { due: null } : {});
            expect({ up, by, at: at - end, skew, honest: x.honest, verdicts: verdicts(x) }).toEqual({ up, by, at: at - end, skew, honest: !soon, verdicts: [true, true] });
            for (const s of [x.signed, x.replayed!]) seen.add(JSON.stringify([stateDigest(s), outcome(s), turnClocks(s)]));
          }
        }
        expect({ up, outcomes: seen.size }).toEqual({ up, outcomes: 1 });
        expect(m.attempt(me, claim, due).replayed).toMatchObject(up === 'answer' ? { timeouts: { [you]: 1 } } : { winner: me, endReason: up });
      }
    });

    it('once the turn clock is used up, each further request can be claimed turnGraceMs after the last entry, until the turn ends', () => {
      const m = fresh();
      const { turnNumber } = m.state;
      expect(m.state.deadline!.at).toBe(m.head.at + clockDelayMs + turnClockMs);
      m.play(me, claim, m.state.deadline!.at + turnGraceMs);
      let claimed = 0;
      while (m.state.turnNumber === turnNumber && !m.state.winner) {
        if (m.pending === me) {
          m.play(me, passOn(m.state), m.head.at + 50);
          continue;
        }
        const last = m.head.at;
        expect(m.state.deadline!.at).toBe(last);
        for (const dt of [-1, 0]) expect({ claimed, dt, verdicts: verdicts(m.attempt(me, claim, last + turnGraceMs + dt)) }).toEqual({ claimed, dt, verdicts: [dt === 0, dt === 0] });
        m.play(me, claim, last + turnGraceMs);
        claimed++;
      }
      expect(claimed).toBeGreaterThan(0);
      expect([m.state.winner, m.pending]).toEqual([undefined, me]);
      expect(replayed(m)).toMatchObject({ ok: true, seq: m.seq });
      // In the new turn the clocks are whole again. The rules see that only in the claim itself: one of a modified client that doesn't say it they take, and the replay finds it.
      const early = m.attempt(you, claim, m.head.at + turnGraceMs, 0, { due: null });
      expect(verdicts(early)).toEqual([true, false]);
      expect(early.finding).toMatchObject({ why: 'toAct' });
      const due = m.state.deadline!.at + turnGraceMs;
      // An honest client's clock may be far ahead of the server's: its claim is refused until the time has come, and sent again.
      for (const skew of [0, 2_000, 120_000]) expect([m.head.at + turnGraceMs, due - 1, due].map(at => verdicts(m.attempt(you, claim, at, skew)))).toEqual([[false, false], [false, false], [true, true]]);
      expect(m.state.deadline!.at).toBeGreaterThanOrEqual(m.head.at + clockDelayMs + Math.min(turnClockMs, answerClockMs));
    });

    it('only claimTimeout: whatever clock is over, the waiting player can do nothing else', () => {
      const m = keepActing(nearlyOver.fork(), over);
      const at = over + turnGraceMs + 5_000;
      expect(verdicts(m.attempt(me, claim, at))).toEqual([true, true]);
      for (const action of [{ t: 'useAncient' }, { t: 'advancePhase' }, { t: 'passPriority' }, { t: 'endTurn' }]) {
        const x = m.attempt(me, action, at);
        expect({ action, honest: x.honest, verdicts: verdicts(x) }).toEqual({ action, honest: false, verdicts: [false, false] });
        expect(x.finding).toEqual({ seq: m.seq + 1, why: 'toAct', detail: `${action.t} by ${me}, but ${you} is to act` });
      }
    });

    it('the waiting player can\'t say too soon that the time is over; whoever is asked may say it of their own at any time, unless they say when it is', () => {
      const ends = { w: me, why: 'time' } as const;
      const m = fresh();
      const asked = m.head.at;
      for (const at of [asked + turnGraceMs, over - 1, over, over + turnGraceMs - 1]) {
        const lie = m.attempt(me, claim, at, 0, { ends, due: null });
        expect({ at: at - over, head: lie.headRule, rules: lie.rules }).toEqual({ at: at - over, head: true, rules: false });
      }
      expect(m.attempt(me, claim, over + turnGraceMs, 0, { ends, due: null }).rules).toBe(true);
      expect(m.attempt(you, claim, asked + 1, 0, { ends, due: null }).rules).toBe(true);
      expect(m.attempt(you, claim, asked + 1, 0, { ends }).rules).toBe(false);
      // Nobody wins by their own timeout.
      expect(m.attempt(you, claim, asked + 1, 0, { ends: { w: you, why: 'time' }, due: null }).rules).toBe(false);
      expect(m.attempt(me, claim, over + turnGraceMs, 0, { ends: { w: you, why: 'time' } }).rules).toBe(false);
    });

    it('a claim 1 ms before the grace is over is found in a log, whatever head let it in', () => {
      // The rules fix the times of a head, but a modified client can lie in its toAct (turn-check.test.ts).
      const m = keepActing(nearlyOver.fork(), over + 1);
      const x = m.attempt(me, claim, over + turnGraceMs - 1);
      const log = { ...m.node.actions, [actionKey(x.n)]: x.entry };
      expect(replay(m.start.state, log, { limits })).toMatchObject({ ok: false, seq: m.seq, finding: { seq: x.n, why: 'toAct' } });
    });
  });

  it('the first wait counts from the later pick, in both orders, also when the start marker comes later', () => {
    const later = T0 + 6_000;
    for (const first of [A, B]) {
      const seed = dealFor(first, limits);
      for (const [pickA, pickB] of [[5_000, 6_000], [6_000, 5_000]] as const) {
        for (const markerLag of [0, 700]) {
          const m = new ClockMatch({ limits, seed, pickA, pickB, markerLag });
          expect(m.state.deadline).toMatchObject({ actors: [first], since: later, at: later + clockDelayMs + turnClockMs });
          expect(m.head).toMatchObject({ at: later + markerLag, ws: later, pw: later, ta: 0, tb: 0 });
          keepActing(m, later + gameClockMs);
          const due = later + gameClockMs + turnGraceMs;
          expect([-1, 0].map(dt => verdicts(m.attempt(m.waiting, claim, due + dt)))).toEqual([[false, false], [true, true]]);
        }
        // Its writer can't say that the first player was asked at another time.
        for (const markerSince of [later - 1, later + 1, later + 700]) {
          expect(() => new ClockMatch({ limits, seed, pickA, pickB, markerLag: 700, markerSince })).toThrow('the rules refuse the start marker');
        }
      }
    }
  });
});

describe('random play: the rules take whatever the replay takes, and both know the same game clocks', () => {
  // Every client's clock is wrong by up to 3 s. The pending player acts early, late, or as slowly as the time
  // allows, claims their own timeout, or is away for a while; the waiting player tries to claim at every edge and
  // in between, and so does a modified client in their place, which doesn't say from when on the claim counts. The
  // last limits are in no use: with their short game clock more matches end on time.
  it.each([
    ['the test limits', 24, TEST_LIMITS],
    ['the production limits', 16, LIMITS],
    ['a short game clock', 40, { ...TEST_LIMITS, gameClockMs: 9_000 }],
  ] as const)('%s, %i games', (_name, games, base) => {
    const limits = roomy(base);
    const { turnGraceMs } = limits;
    const seen = { moves: 0, own: 0, ownTooSoon: 0, refused: 0, tooSoon: 0, tooLate: 0, turnRanOut: 0, usedUp: 0, afk: 0, time: 0, plays: 0 };
    const wrong: unknown[] = [];
    for (let g = 0; g < games; g++) {
      const rand = seededRandom(1_000 + g);
      const upTo = (n: number) => Math.floor(rand() * n);
      const m = new ClockMatch({ limits, seed: g.toString(16).padStart(32, '0'), pickA: 5_000 + upTo(2_000), markerLag: rand() < 0.3 ? upTo(400) : 0 });
      const skew: Record<Uid, number> = { [A]: upTo(6_000) - 3_000, [B]: upTo(6_000) - 3_000 };
      const slow: Record<Uid, boolean> = { [A]: rand() < 0.7, [B]: rand() < 0.4 };
      const report = (what: string, more: object = {}) => wrong.push({ g, seq: m.seq, what, ...more });
      // The head that another client works out from the log, beside the stored one.
      let head = m.head;
      const land = (x: Attempt) => {
        if (JSON.stringify(outcome(x.signed)) !== JSON.stringify(outcome(x.replayed))) report('the outcome', { t: x.t });
        m.land(x);
        head = headAfter({ meta: { a: A, b: B }, head }, { seq: x.n, by: x.by, toAct: toActOf(m.state), h: x.entry.h }, x.at);
        if (JSON.stringify(head) !== JSON.stringify(m.head)) report('the head', { head, stored: m.head });
        if (!sameClocks(m)) report('the game clocks', { head: m.head, clocks: m.state.clocks });
      };
      // In some matches a player goes away now and then, for some waits in a row.
      const away: Record<Uid, boolean> = { [A]: false, [B]: false };
      const leaves = rand() < 0.35 ? 0.05 : 0;
      for (let i = 0; i < 260 && m.pending !== '' && wrong.length < 5; i++) {
        const [P, W, last, up] = [m.pending, m.waiting, m.head.at, timeUp(m.state, true)];
        const end = m.state.deadline!.at;
        const due = end + turnGraceMs;
        if (end > m.gameOver || (up === 'time') !== (end === m.gameOver)) report('the end of the game clock', { up, end, over: m.gameOver });
        const thinks = slow[P] ? 0.9 + 0.1 * rand() : 0.2 * rand();
        away[P] = rand() < (away[P] ? 0.92 : leaves);
        const acts = away[P] || (up === 'time' && rand() < 0.5) ? Infinity : rand() < 0.1 ? Math.max(last, end) + upTo(turnGraceMs * 1.2) : last + Math.floor(thinks * Math.max(0, end - last));
        // A move of theirs once the grace after their game clock is over.
        if (up === 'time') {
          const late = m.attempt(P, passOn(m.state), Math.max(last, due) + upTo(500), skew[P]);
          if (!late.honest || late.rules || late.replay) report('a move after the game clock and the grace', { honest: late.honest, rules: late.rules, finding: late.finding });
          seen.tooLate++;
        }
        const edges = rand() < 0.4 ? [] : [last + turnGraceMs, due, m.gameOver + turnGraceMs].flatMap(e => [e - 1, e]);
        const tries = [...edges, last + upTo(due - last + 500), ...(acts === Infinity ? [Math.max(last, due) + upTo(500)] : [])]
          .filter(t => t >= last && t < acts).sort((x, y) => x - y);
        let landed = false;
        for (const at of tries) {
          const x = m.attempt(W, claim, at, skew[W]);
          if (x.replay !== at >= due) report('the replay', { at: at - due, finding: x.finding });
          if (x.rules !== x.replay) report('the rules and the replay', { at: at - last, up, rules: x.rules });
          const lie = m.attempt(W, claim, at, skew[W], { due: null });
          if (lie.replay !== x.replay || (x.rules && !lie.rules)) report('the rules refuse what the replay takes', { at: at - last, up });
          if (lie.rules !== lie.replay && (up === 'time' || end <= last)) report('the rules and the replay, of a modified client', { at: at - last, up, rules: lie.rules });
          if (!x.rules || !x.replay) {
            seen[lie.rules ? 'tooSoon' : 'refused']++;
            continue;
          }
          seen[up === 'time' ? 'time' : up === 'afk' ? 'afk' : end <= last ? 'usedUp' : 'turnRanOut']++;
          land(x);
          landed = true;
          break;
        }
        if (!landed) {
          const own = rand() < (acts >= end ? 0.4 : 0.02);
          const plays = !own && rand() < 0.12 ? chooseAction(m.state, P, acts + skew[P], rand, rand() < 0.6 ? 'rush' : 'random') : null;
          const x = m.attempt(P, own ? claim : plays ?? passOn(m.state), acts, skew[P]);
          const tooLate = !own && acts >= m.gameOver + turnGraceMs;
          const tooSoon = own && acts < end;
          if (!x.honest || x.rules !== !(tooLate || tooSoon) || x.replay !== !tooLate) report('a move of the player who is asked', { t: x.t, honest: x.honest, tooLate, tooSoon, rules: x.rules, finding: x.finding });
          else if (x.rules) land(x);
          seen[tooSoon ? 'ownTooSoon' : own ? 'own' : plays ? 'plays' : 'moves']++;
        }
      }
      // Another client reads the whole log later: the same states, digests and end.
      const r = replayed(m);
      if (!r.ok || r.seq !== m.seq || JSON.stringify(r.state) !== JSON.stringify(m.state)) report('the whole replay', { finding: r.finding });
    }
    expect(wrong).toEqual([]);
    // Not vacuous: each case came up often.
    for (const [what, n] of Object.entries(seen)) expect({ what, often: n >= 5 }).toEqual({ what, often: true });
  });
});
