// Time in an online game, worked out a second time (CONTRACT.md §6.8; not a test file). The
// engine carries both players' clocks in the state from move to move. ClockWatch keeps its own,
// from what the log alone says: when each entry came and whose it was, whom the game waited for,
// and which steps of the turn began. After every move the two must be the same to the
// millisecond, and so must the wait that begins, and what the screen shows of both clocks at any
// moment of it. Beside it stand the short rules:
// - in every state (clockFindings): nobody has used less than nothing or more than their turn
//   clock has, 0 to 4 extra times, 0 to 2 turns toward the next one, and the deadline is what the
//   clocks of the player who is asked give;
// - from one state to the next (ClockWatch.step): no clock gives time back, nobody's moves while
//   the other player is asked, a wait that goes on keeps the time from which its clock runs, and
//   nobody loses on time who has some left.
// A game meets few of the ways in which clocks can stand. So whatIf gives a state others that the
// rules allow, often just at a limit, and asks for the same.
// rulesClock counts the game clock the way the database's rules do, from the head (§4.7).
//
// The numbers are written from the spec, not imported from the engine; the lengths of the clocks
// are the limits'.
import type { CardInstance, GameState, PlayerClock } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { clockView } from '../../../src/game/clock';
import { CARD_DEFS } from '../../../src/game/constants';
import { applyAction } from '../../../src/game/reducer';
import type { Limits, MatchHead } from '../../../src/net/contract';
import { stateDigest, toActOf } from '../../../src/match/online/moves';
import type { Found } from './invariants';
import { NOT_AN_ACT, other, show, stepOf, type Step } from './model';

type Bad = (id: string, detail: string) => void;

/** What is left of a turn clock, with the extra time. */
const leftOf = (c: PlayerClock, L: Limits): number => c.length - c.used + c.extra * L.extraTimeMs;

/** What holds for the clocks of every state of an online game, and for the deadline that follows from them. */
export function clockFindings(s: GameState, L: Limits): Found {
  const out: Found = [];
  const bad: Bad = (id, detail) => out.push([id, detail]);
  const players = [s.player1, s.player2];
  const clocks = s.clocks ?? {};
  if (Object.keys(clocks).length !== 2 || !players.every(uid => clocks[uid])) return [['clock', `the clocks of ${show(Object.keys(clocks))}`]];
  const whole = (n: number, most = Infinity) => Number.isInteger(n) && n >= 0 && n <= most;
  for (const uid of players) {
    const c = clocks[uid];
    if (!whole(c.length) || !whole(c.used, c.length)) bad('clock', `${uid} has used ${c.used} of ${c.length} ms`);
    // The move that ends a game may have begun a turn, whose clocks nobody has any more.
    if (!s.winner && c.length < (uid === s.currentTurn ? L.turnClockMs : L.answerClockMs)) bad('clock', `${uid}'s turn clock has only ${c.length} ms`);
    if (!whole(c.extra, L.extraTimeMax)) bad('clock', `${uid} has ${c.extra} extra times`);
    if (!whole(c.quick, L.quickTurns - 1)) bad('clock', `${uid} has ${c.quick} turns toward the next extra time`);
    if (!whole(c.game) || !whole(c.idle, c.game)) bad('clock', `${uid} was asked for ${c.game} ms in all, for ${c.idle} ms of them without an answer`);
  }

  const wait = s.deadline;
  if (!wait || s.winner) return out;
  const c = clocks[wait.actors[0]];
  const { at, since, from } = wait;
  if (since === undefined || from === undefined) {
    bad('deadline', `a deadline without its beginning: ${show(wait)}`);
  } else {
    // The turn clock with the extra time, or the game clock when that ends first.
    const expected = Math.min(Math.max(since, from) + leftOf(c, L), since + L.gameClockMs - c.game);
    if (at !== expected) bad('deadline', `the deadline is ${at - since} ms after the last move, the clocks say ${expected - since} (${show(wait)}, ${show(c)})`);
    if (from > since + L.clockDelayMs) bad('deadline', `the turn clock waits ${from - since} ms after the last move to run`);
  }
  return out;
}

/**
 * The game clock of `uid` as the rules count it at `now`, from the head and nothing else (§4.7): all their
 * waits that are over, and the one that runs. The last wait of the player who isn't asked, from pw to ws,
 * is not yet among those that the head has added up.
 */
export const rulesClock = (head: MatchHead, a: Uid, uid: Uid, now: number): number =>
  (uid === a ? head.ta : head.tb) + (uid === head.toAct ? now - head.ws : head.ws - head.pw);

// ─── The time that is added ──────────────────────────────────────────────────

/** The moves that complete nothing: passes, what can be taken back, and the answers to what a move has asked. Each other one is complete. */
const COMPLETES_NOTHING: ReadonlySet<string> = new Set<GameAction['t']>([
  'passPriority', 'advancePhase', 'endTurn', 'finishBlocks',
  'declareAttackers', 'declareBlockers', 'withdrawBlockers', 'ritualAdd', 'ritualRemove', 'cultivate',
  'chooseDamageMode', 'selectAncient', 'reselectAncient', 'resolveRitualTarget', 'cancelRitualTarget', 'recycle', 'discard',
  'concede', 'claimTimeout', 'claimAbandon',
]);

/** Whose clock gets the time: the turn player's or the other one's; the other one's up to answerClockMs left; and of a choice, up to its own seconds left. */
type Side = 'turn' | 'other' | 'other, up to 45 s' | 'turn, for the choice' | 'other, for the choice';

/** What a move adds, moment by moment, in seconds (§6.8, the table of the added time). */
function addedTime(prev: GameState, by: Uid, action: GameAction, next: GameState): Array<[moment: string, side: Side, seconds: number]> {
  const turn = next.currentTurn;
  const foe = other(next, turn);
  const inPlay = (uid: Uid): CardInstance[] => {
    const ps = uid === next.player1 ? next.p1State : next.p2State;
    return [...ps.battlefield, ...ps.ritualZone];
  };
  const isBeing = (c: CardInstance) => CARD_DEFS[c.defId].type === 'being';
  const flies = (c: CardInstance) => CARD_DEFS[c.defId].isFlyer === true;
  const began = (step: string) => stepOf(next) === step && stepOf(prev) !== step;
  const out: Array<[string, Side, number]> = [];

  if (!COMPLETES_NOTHING.has(action.t)) out.push(by === turn ? ['a move', 'turn', 7] : ['their move', 'other, up to 45 s', 7]);
  if (began('pre')) out.push(['the combat', 'other, up to 45 s', 15]);
  if (began('attackers')) {
    const { battlefield } = turn === next.player1 ? next.p1State : next.p2State;
    const able = battlefield.filter(c => isBeing(c) && !c.exhausted).length;
    out.push(['the attackers', 'turn', 20 + 2 * Math.min(able, inPlay(foe).filter(isBeing).length)]);
  }
  if (began('attacked')) out.push(['an attack', 'turn', 7]);
  // Nobody can block: the step of the blockers goes by, and its time stays.
  const goneBy = began('pre-damage') && stepOf(prev) === 'attacked';
  if (began('blocks') || goneBy) {
    const { attackers } = turn === next.player1 ? next.p1State : next.p2State;
    const attacking = inPlay(turn).filter(c => attackers.includes(c.id));
    const able = inPlay(foe).filter(c => isBeing(c) && !c.exhausted && attacking.some(x => flies(c) || !flies(x))).length;
    const moment = goneBy ? 'nobody to block' : 'the blockers';
    out.push([moment, 'turn', 15], [moment, 'other', 10 + 3 * Math.min(able, attacking.length)]);
  }
  if (began('after')) out.push(['the damage', 'turn', 7], ['the damage', 'other, up to 45 s', 7]);
  if (began('play2')) out.push(['the second play phase', 'other', 15]);
  if (began('end') && stepOf(prev) !== 'play2') out.push(['past the second play phase', 'other', 15]);
  if (next.finalBlow && !prev.finalBlow) out.push(['a final blow', next.finalBlow.uid === turn ? 'turn' : 'other', 20]);
  const chooses = (s: GameState, uid: Uid) => (uid === s.player1 ? s.p1State : s.p2State).needsNewAncient === true;
  for (const uid of [turn, foe]) if (chooses(next, uid) && !chooses(prev, uid)) out.push(['a new Ancient', uid === turn ? 'turn, for the choice' : 'other, for the choice', 15]);
  return out;
}

// ─── The second count ────────────────────────────────────────────────────────

/** What the clocks met, to show that these checks are not vacuous. */
export interface ClockStats {
  /** Answers of the player who was asked, by where their clock stood: in the delay, before the rope, on it, on extra time, after the deadline. */
  answers: { delay: number; clock: number; rope: number; extra: number; late: number };
  /** How often each moment added time, and how often the 45 s kept some of it back. */
  added: Record<string, number>;
  capped: number;
  /** Extra times earned and spent, and turns without the rope that earned none because four were kept. */
  extra: { earned: number; spent: number; kept: number };
  /**
   * Waits that went on for the same player; that a new turn began anew for them; that began with nothing left; that the
   * game clock ends before the turn clock does; and that began after the end of the game clock.
   */
  waits: { wentOn: number; anew: number; empty: number; byGameClock: number; overdue: number };
  /** Losses on time, those of them in a final-blow window, losses by not being there, and those that such a window prevented. */
  losses: { time: number; timeInWindow: number; afk: number; afkPrevented: number };
}
export const noClockStats = (): ClockStats => ({
  answers: { delay: 0, clock: 0, rope: 0, extra: 0, late: 0 }, added: {}, capped: 0, extra: { earned: 0, spent: 0, kept: 0 },
  waits: { wentOn: 0, anew: 0, empty: 0, byGameClock: 0, overdue: 0 }, losses: { time: 0, timeInWindow: 0, afk: 0, afkPrevented: 0 },
});

const FIELDS = ['used', 'length', 'rope', 'quick', 'extra', 'game', 'idle'] as const satisfies ReadonlyArray<keyof PlayerClock>;
const lossOf = (s: GameState): 'time' | 'afk' | null => (s.endReason === 'time' || s.endReason === 'afk' ? s.endReason : null);

/** Both players' clocks, entry after entry of one game, and what breaks the rules above. */
export class ClockWatch {
  private mine: Record<Uid, PlayerClock>;
  /** The wait that runs: for whom, since when (the last entry), and from when their turn clock runs. */
  private asked: Uid;
  private since: number;
  private runs: number;

  /** `start` is S0 and `at` its time: the first wait begins with the later pick. Everybody begins with a full clock and no extra time. */
  constructor(start: GameState, at: number, private readonly limits: Limits, private readonly stats: ClockStats) {
    const fresh = (uid: Uid): PlayerClock => ({
      used: 0, length: uid === start.currentTurn ? limits.turnClockMs : limits.answerClockMs, rope: false, quick: 0, extra: 0, game: 0, idle: 0,
    });
    this.mine = { [start.player1]: fresh(start.player1), [start.player2]: fresh(start.player2) };
    this.asked = toActOf(start) as Uid;
    this.since = at;
    this.runs = at + limits.clockDelayMs;
  }

  /** Goes on from the clocks and the wait that `s` has. */
  static from(s: GameState, limits: Limits, stats: ClockStats): ClockWatch {
    const watch = new ClockWatch(s, s.deadline!.since!, limits, stats);
    watch.mine = { ...s.clocks! };
    watch.runs = s.deadline!.from!;
    return watch;
  }

  /** The clocks and the wait of S0. */
  start(s: GameState): Found {
    const out: Found = [];
    this.compare(s, 'at the start', (id, detail) => out.push([id, detail]));
    return out;
  }

  /** One entry of the log, made of `prev` into `next`. */
  step(prev: GameState, { by, action, at }: Pick<Step, 'by' | 'action' | 'at'>, next: GameState): Found {
    const out: Found = [];
    const bad: Bad = (id, detail) => out.push([id, detail]);
    const L = this.limits;
    const P = this.asked;
    const what = `${show(action)} by ${by}, ${at - this.since} ms after the last move`;
    const claim = action.t === 'claimTimeout';
    const asked = this.mine[P];

    // Who loses on time. It was settled when the wait began: the claim's own time says no more than that it is up.
    const end = this.end(prev);
    const lost = lossOf(next);
    if (lost !== (claim ? end.loses : null) || (lost && next.winner !== other(prev, P))) {
      const became = next.winner ? `${next.winner} won (${next.endReason})` : 'the game goes on';
      bad('loss', `${what}: ${became}, by the clocks ${P} ${claim && end.loses ? `loses (${end.loses})` : 'has not lost'}`);
    }
    const ran = Math.max(0, at - Math.max(this.since, this.runs));
    const game = asked.game + at - this.since;
    const idle = asked.idle + ran;
    // The waiting player claims turnGraceMs after the time is up: by then all of it is really gone.
    if (claim && by !== P && lost === 'time' && game < L.gameClockMs + L.turnGraceMs) bad('loss', `${what}: ${P} loses on time after ${game} ms`);
    if (claim && by !== P && lost === 'afk' && idle < L.idleMs + L.turnGraceMs) bad('loss', `${what}: ${P} loses after ${idle} ms without an answer`);
    if (claim) {
      if (lost) this.stats.losses[lost] += 1;
      if (lost === 'time' && prev.finalBlow) this.stats.losses.timeInWindow += 1;
      if (!lost && prev.finalBlow && asked.idle + leftOf(asked, L) >= L.idleMs) this.stats.losses.afkPrevented += 1;
    }
    if (next.winner) {
      // The wait in which the game ends is on its player's clock too, for the screen.
      const shown = next.clocks?.[P].game;
      if (shown !== game) bad('clock', `${what} ends the game: ${P} was asked for ${game} ms in all, the clock has ${String(shown)}`);
      return out;
    }
    shortRules(prev, by, action, next, what, bad);

    // The wait that is over: a claimed timeout has spent all there was.
    const { used, spent, length } = this.after(asked, claim ? Infinity : ran);
    const answered = by === P && !NOT_AN_ACT.has(action.t);
    const roped = length - used < L.ropeMs;
    if (answered) {
      const { answers } = this.stats;
      answers[at > end.at ? 'late' : ran === 0 ? 'delay' : spent > 0 ? 'extra' : roped ? 'rope' : 'clock'] += 1;
    }
    this.stats.extra.spent += spent;
    const clocks: Record<Uid, PlayerClock> = {
      ...this.mine,
      [P]: {
        used, length, extra: asked.extra - spent, quick: asked.quick,
        rope: asked.rope || (P === prev.currentTurn && roped),
        game,
        idle: answered ? 0 : idle,
      },
    };

    // A new turn gives both a full clock, and the one that is over counts toward extra time. In a turn, time is added.
    const newTurn = next.turnNumber !== prev.turnNumber;
    if (newTurn) {
      const over = clocks[prev.currentTurn];
      if (!over.rope && over.extra === L.extraTimeMax) this.stats.extra.kept += 1;
      else if (!over.rope) {
        const earned = over.quick + 1 === L.quickTurns;
        clocks[prev.currentTurn] = { ...over, quick: earned ? 0 : over.quick + 1, extra: over.extra + (earned ? 1 : 0) };
        if (earned) this.stats.extra.earned += 1;
      }
      for (const uid of [prev.player1, prev.player2]) {
        clocks[uid] = { ...clocks[uid], used: 0, rope: false, length: uid === next.currentTurn ? L.turnClockMs : L.answerClockMs };
      }
    } else {
      for (const [moment, side, seconds] of addedTime(prev, by, action, next)) {
        const uid = side.startsWith('turn') ? next.currentTurn : other(next, next.currentTurn);
        const c = clocks[uid];
        const ms = seconds * L.addedSecondMs;
        const most = side === 'other, up to 45 s' ? L.answerClockMs : side.endsWith('for the choice') ? ms : Infinity;
        const room = Math.max(0, most - (c.length - c.used));
        clocks[uid] = { ...c, length: c.length + Math.min(ms, room) };
        this.stats.added[moment] = (this.stats.added[moment] ?? 0) + 1;
        if (ms > room) this.stats.capped += 1;
      }
    }
    this.mine = clocks;

    // The wait that begins: with the delay, unless the game goes on asking the same player in the same turn, or they have nothing left.
    const Q = toActOf(next) as Uid;
    const goesOn = Q === P && !newTurn;
    const nothing = leftOf(clocks[Q], L) === 0;
    this.asked = Q;
    this.since = at;
    if (!goesOn) this.runs = at + (nothing ? 0 : L.clockDelayMs);
    this.compare(next, what, bad);

    const { waits } = this.stats;
    if (goesOn) waits.wentOn += 1;
    if (Q === P && newTurn) waits.anew += 1;
    if (nothing) waits.empty += 1;
    if (at + L.gameClockMs - clocks[Q].game < Math.max(at, this.runs) + leftOf(clocks[Q], L)) waits.byGameClock += 1;
    if (clocks[Q].game > L.gameClockMs) waits.overdue += 1;
    return out;
  }

  /**
   * What the screen shows of both clocks at `now` (clockView), in the wait that runs in `s`: what is left of the turn clock,
   * or of the extra time that runs, how much extra time is left after that, the rope while the player is asked, from 1 to 0
   * over the last ropeMs of either clock, and what is left of the game clock, which is low once that is a third of it.
   */
  view(s: GameState, now: number): Found {
    const out: Found = [];
    const L = this.limits;
    for (const uid of [s.player1, s.player2]) {
      const c = this.mine[uid];
      const asked = uid === this.asked;
      const { used, spent, length } = this.after(c, asked ? Math.max(0, now - Math.max(this.since, this.runs)) : 0);
      const turn = length - used;
      const game = Math.max(0, L.gameClockMs - c.game - (asked ? now - this.since : 0));
      const left = Math.min(turn, game);
      const mine = { asked, turn, rope: asked && left < L.ropeMs ? left / L.ropeMs : null, extra: c.extra - spent, game, low: game <= L.gameClockMs / 3 };
      const shown = clockView(s, uid, now);
      const wrong = Object.fromEntries(Object.entries(mine).filter(([key, v]) => shown?.[key as keyof typeof mine] !== v));
      if (Object.keys(wrong).length > 0) out.push(['view', `${uid}'s clocks ${now - this.since} ms after the last move: the screen shows ${show(shown)}, by the log ${show(wrong)}`]);
    }
    return out;
  }

  /** A turn clock after `ran` more ms of it: extra time is spent when it runs out, one after the other, and past the last it stands at its end. */
  private after(c: PlayerClock, ran: number): { used: number; spent: number; length: number } {
    const { extraTimeMs } = this.limits;
    const used = Math.min(c.length + c.extra * extraTimeMs, c.used + ran);
    const spent = Math.max(0, Math.ceil((used - c.length) / extraTimeMs));
    return { used, spent, length: c.length + spent * extraTimeMs };
  }

  /** When the running wait ends, and what its player then loses by: the end of the game clock, or too long without an answer. A final-blow window decides itself. */
  private end(s: GameState): { at: number; loses: 'time' | 'afk' | null } {
    const L = this.limits;
    const c = this.mine[this.asked];
    const turn = Math.max(this.since, this.runs) + leftOf(c, L);
    const game = this.since + L.gameClockMs - c.game;
    if (game <= turn) return { at: game, loses: 'time' };
    return { at: turn, loses: c.idle + leftOf(c, L) >= L.idleMs && !s.finalBlow ? 'afk' : null };
  }

  /** The engine's clocks and its running wait against these. */
  private compare(s: GameState, what: string, bad: Bad): void {
    for (const uid of [s.player1, s.player2]) {
      const engine = s.clocks?.[uid];
      const mine = this.mine[uid];
      const wrong = FIELDS.filter(f => engine?.[f] !== mine[f]);
      if (wrong.length > 0) bad('clock', `${what}: ${uid}'s ${wrong.map(f => `${f} is ${String(engine?.[f])}, by the log ${String(mine[f])}`).join('; ')}`);
    }
    const { at } = this.end(s);
    const wait = s.deadline;
    if (!wait || wait.actors[0] !== this.asked || wait.since !== this.since || wait.from !== this.runs || wait.at !== at) {
      bad('deadline', `${what}: the wait is ${show(wait)}, by the log ${show({ actors: [this.asked], at, since: this.since, from: this.runs })}`);
    }
  }
}

/** The short rules of a move after which the game goes on, from its two states alone. */
function shortRules(prev: GameState, by: Uid, action: GameAction, next: GameState, what: string, bad: Bad): void {
  const wait = prev.deadline!;
  const asked = wait.actors[0];
  const newTurn = next.turnNumber !== prev.turnNumber;
  for (const uid of [prev.player1, prev.player2]) {
    const was = prev.clocks![uid];
    const is = next.clocks![uid];
    const seen = `${what}: ${uid}'s clock ${show(was)} became ${show(is)}`;
    if (is.game < was.game) bad('clock', `${seen}, and the game clock gives no time back`);
    const answered = by === uid && !NOT_AN_ACT.has(action.t);
    if (answered ? is.idle !== 0 : is.idle < was.idle) bad('clock', `${seen}, ${answered ? 'though they answered' : 'without an answer of theirs'}`);
    if (newTurn ? is.used !== 0 || is.rope : is.used < was.used || is.length < was.length) bad('clock', `${seen}, ${newTurn ? 'in a new turn' : 'in the same turn'}`);
    const turnClockMoved = is.used !== was.used || is.rope !== was.rope || is.quick !== was.quick || is.extra !== was.extra;
    if (uid !== asked && (is.game !== was.game || is.idle !== was.idle || (!newTurn && turnClockMoved))) bad('still', `${seen} while ${asked} was asked`);
  }
  const { actors, from } = next.deadline!;
  if (!newTurn && actors[0] === asked && from !== wait.from) {
    bad('wait', `${what}: ${asked} is still asked, and their clock runs from ${String(from)} instead of ${String(wait.from)}`);
  }
}

// ─── Other clocks ────────────────────────────────────────────────────────────

/**
 * `s` as if the game had come to it in other time: with any clocks that the rules allow, often just at a limit (a turn
 * clock that is full, on the rope or used up; four extra times; a game clock that ends with the turn clock, or is over;
 * idleMs without an answer as the turn clock runs out). The wait begins as it did, or goes on from before.
 */
export function withOtherClocks(s: GameState, L: Limits, rand: () => number): GameState {
  const one = <T>(...xs: T[]): T => xs[Math.floor(rand() * xs.length)];
  const upTo = (n: number) => Math.floor(rand() * (n + 1));
  const near = (n: number) => Math.max(0, n + one(-1, 0, 1));
  const since = s.deadline!.since!;
  const clocks: Record<Uid, PlayerClock> = {};
  for (const uid of [s.player1, s.player2]) {
    const own = uid === s.currentTurn;
    const length = (own ? L.turnClockMs : L.answerClockMs) + one(0, upTo(60)) * L.addedSecondMs + one(0, upTo(L.extraTimeMax)) * L.extraTimeMs;
    const used = Math.min(length, one(0, length, near(length - L.ropeMs), upTo(length)));
    const c = { used, length, rope: own && (length - used < L.ropeMs || rand() < 0.3), quick: upTo(L.quickTurns - 1), extra: upTo(L.extraTimeMax) };
    const left = leftOf({ ...c, game: 0, idle: 0 }, L);
    const game = rand() < 0.7 ? upTo(L.gameClockMs / 2) : one(near(L.gameClockMs - left), L.gameClockMs + upTo(L.turnClockMs));
    clocks[uid] = { ...c, game, idle: Math.min(game, one(0, upTo(L.idleMs / 2), near(L.idleMs - left))) };
  }
  const c = clocks[s.deadline!.actors[0]];
  const left = leftOf(c, L);
  const from = one(since + (left > 0 ? L.clockDelayMs : 0), since + upTo(L.clockDelayMs), since - upTo(L.turnClockMs));
  return { ...s, clocks, deadline: { ...s.deadline!, at: Math.min(Math.max(since, from) + left, since + L.gameClockMs - c.game), since, from } };
}

/**
 * The move that made `prev` into `next`, and the claims of both players in its stead, had the clocks stood as they do in
 * `stood` (withOtherClocks): the rules of the clocks hold for each of them, at whatever time it comes, and all else that
 * it does is the same.
 */
export function whatIf(
  prev: GameState, { by, action }: Pick<Step, 'by' | 'action'>, next: GameState, stood: GameState, L: Limits, stats: ClockStats, rand: () => number,
): Found {
  const out: Found = [];
  const wait = stood.deadline!;
  const P = wait.actors[0];
  const W = other(prev, P);
  const claim: GameAction = { t: 'claimTimeout' };
  const later = (from: number) => from + [0, 1, Math.floor(rand() * 2 * L.turnClockMs)][Math.floor(rand() * 3)];
  const tries: Array<[Uid, GameAction, number]> = [
    [P, claim, later(Math.max(wait.since!, wait.at))],
    [P, claim, later(wait.since!)],
    [W, claim, later(Math.max(wait.since!, wait.at + L.turnGraceMs))],
  ];
  if (action.t !== 'claimTimeout') tries.push([by, action, later(wait.since!)], [by, action, Math.max(wait.since!, wait.at - Math.floor(rand() * 2))]);
  const plain = applyAction(prev, P, claim, { now: prev.deadline!.at, online: true });
  const stands = `with the clocks ${show(stood.clocks)} and the wait ${show(wait)}`;
  for (const [who, what, at] of tries) {
    const told = `${stands}: ${show(what)} by ${who}, ${at - wait.since!} ms after the last move`;
    const r = applyAction(stood, who, what, { now: at, online: true });
    if (!r.ok) {
      out.push(['claim', `${told}: ${r.reason}`]);
      continue;
    }
    const watch = ClockWatch.from(stood, L, stats);
    for (const [id, detail] of [...watch.view(stood, at), ...watch.step(stood, { by: who, action: what, at }, r.state)]) out.push([id, `${stands}: ${detail}`]);
    for (const [id, detail] of clockFindings(r.state, L)) out.push([id, `${told}: ${detail}`]);
    // Apart from a loss on time, what the move does has nothing to do with the clocks.
    const same = what === action ? next : plain.ok ? plain.state : null;
    if (same && !lossOf(r.state) && !lossOf(same) && stateDigest(r.state) !== stateDigest(same)) out.push(['digest', `${told}, does something else`]);
  }
  return out;
}
