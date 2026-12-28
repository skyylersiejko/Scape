// One fuzz game (not a test file): the start, the steps that land, the log and head the
// database would hold, and every check that runs as the game goes.
//
// Online, a step is a write that reaches the server at `at` (its server time), signed by
// its writer at `signedAt` (the writer's own clock, which may be off by seconds). Three
// look at it before it lands, as in a match:
// - the rules' turn check, modelled here (CONTRACT §4.7 rule 3): the writer must be
//   head.toAct, except concede, claimAbandon, and the waiting player's claimTimeout once
//   `turnGraceMs` has passed since head.at, or since the end of the game clock that the head
//   counts for the other player (clocks.ts, rulesClock), and never before the time that the
//   claim itself names (`due`). A loss on time goes in with its result, and there only that
//   game clock counts (§4.9). `turnGraceMs` after its end its player can only claim or concede;
// - the engine, by the writer's clock and by the server's;
// - the replay's exact check of a waiting player's claim (§6.6 step 3): `turnGraceMs` after
//   the deadline. The rules can't make it, for they don't know the turn clocks: an honest
//   client's claim names that time, a modified one may leave it out.
// A step that one of them refuses does not land. The state every check looks at is the one
// both peers rebuild from the log: the entry applied at its server time.
//
// The same class replays a fixed list of steps for the shrinker: a step that no longer
// fits is skipped.
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import { createInitialGameState } from '../../../src/game/engine';
import { getPending } from '../../../src/game/pending';
import { digest } from '../../../src/game/digest';
import { encodeAction } from '../../../src/game/actions/parse';
import {
  LIMITS, actionKey, headAfter, type ActionEntry, type Limits, type MatchHead, type ResultClaim,
} from '../../../src/net/contract';
import { planTurnDeadline } from '../../../src/match/online/deadlines';
import { buildStartState, checkTurn, type StartState } from '../../../src/match/online/replay';
import { claimDue, stateDigest, toActOf, whyOf } from '../../../src/match/online/moves';
import { seatOf } from '../../lib/log';
import { throughJson } from '../../lib/state';
import { seededRandom } from '../../match/online/driver';
import { deepFreeze } from '../../reducer/fixtures';
import { ClockWatch, noClockStats, rulesClock, whatIf, withOtherClocks, type ClockStats } from './clocks';
import { stateFindings, stepFindings, type StateCtx } from './invariants';
import { PriorityWatch, noPriorityStats, type PriorityStats } from './priority';
import { COUNTS_AS_MISSED, LIMIT_SETS, T0, WILLOW_MS, cardsIn, other, show, type GameSpec, type Step, type Violation } from './model';

/**
 * Findings that are recorded without ending the game, because the game itself is fine:
 * - `roundtrip-order`: a state read back from its JSON plays on with the same cards in
 *   another order (combat resolves blockers in the order their keys were added, which the
 *   JSON does not keep).
 */
export const NOTES: ReadonlySet<string> = new Set(['roundtrip-order']);

/** How much is checked: `ci` samples the costlier checks, `full` runs all of them on every step. */
export type Level = 'ci' | 'full';

const CLAIM: GameAction = { t: 'claimTimeout' };

/** What became of a step: it landed, or who refused it (`signer`: its writer's own engine). */
export type Submit = 'landed' | 'rules' | 'engine' | 'signer' | 'replay';

export interface GameOptions {
  readonly level: Level;
  /**
   * An extra check on every step that lands: a finding's text, or null. The tests use it
   * to plant a failure and see it reported and shortened.
   */
  readonly probe?: (prev: GameState, step: Step, next: GameState) => string | null;
}

/** What happened, for the statistics and to show the fuzz is not vacuous. */
export interface GameStats {
  byType: Record<string, number>;
  /** Timeouts claimed by the player whose time it was (`skipped`: with time left), and by the waiting player; and those that counted as a missed deadline. */
  claims: { own: number; skipped: number; waiting: number; missed: number };
  /** Claims of a modified client of the waiting player's, tried at times that give no right to one, by who refused them. */
  forbidden: { rules: number; engine: number; replay: number };
  refusedByRules: number;
  windowsOpened: number;
  rituals: number;
  illegalTried: number;
  roundTrips: number;
  alternatives: number;
  concedes: number;
  priority: PriorityStats;
  clocks: ClockStats;
  /** The same for moves tried with other clocks than the game's own, and how many states got others. */
  otherClocks: ClockStats & { states: number };
  /** Games whose idle player's end was checked: the bound of their waits (silent) and the abandon claim (gone). */
  bounds: { idle: number; abandon: number };
}
export const noGameStats = (): GameStats => ({
  byType: {}, claims: { own: 0, skipped: 0, waiting: 0, missed: 0 }, forbidden: { rules: 0, engine: 0, replay: 0 }, refusedByRules: 0,
  windowsOpened: 0, rituals: 0, illegalTried: 0, roundTrips: 0, alternatives: 0, concedes: 0,
  priority: noPriorityStats(), clocks: noClockStats(), otherClocks: { ...noClockStats(), states: 0 }, bounds: { idle: 0, abandon: 0 },
});

/** The start of the running wait's clock and its end, as the state has them. */
const waitOf = (s: GameState): { from: number; at: number } => {
  const { at, since, from } = s.deadline!;
  return { from: Math.max(since!, from!), at };
};

export class FuzzGame {
  readonly spec: GameSpec;
  readonly online: boolean;
  readonly limits: Limits | null;
  readonly start: StartState | null;
  readonly ctx: StateCtx;
  readonly level: Level;
  state: GameState;
  /** states[i] is the state after step i; states[0] is the start (S0 online). */
  readonly states: GameState[];
  readonly steps: Step[] = [];
  readonly entries: Record<string, ActionEntry> = {};
  /** The head as the database holds it (online), and the one after each step: heads[0] is the start marker. */
  head: MatchHead;
  readonly heads: MatchHead[];
  claim: ResultClaim | null = null;
  readonly violations: Violation[] = [];
  readonly stats: GameStats = noGameStats();
  private readonly priority = new PriorityWatch(this.stats.priority);
  private readonly clocks: ClockWatch | null = null;
  /** Server time of the last entry; the later pick before the first (the first wait begins with it). */
  lastAt: number;
  private readonly began: number;
  /** When the game began to wait for the player it waits for, and for the other one before, as the log says; and the moves of each. */
  private readonly log: { ws: number; pw: number; na: number; nb: number };
  /** The idle scenario: from when the idle player did nothing, how long their clock has run since, and the longest it had left as a wait of theirs began. */
  idleSince: number | null = null;
  idleRan = 0;
  idleLongest = 0;
  readonly probe?: (prev: GameState, step: Step, next: GameState) => string | null;
  /** The last state read back from its JSON, until the next step is played on from it too (checkRoundTrip). */
  private readBack: GameState | null = null;

  constructor(spec: GameSpec, opts: GameOptions) {
    this.spec = spec;
    this.level = opts.level;
    this.probe = opts.probe;
    this.online = spec.mode === 'online';
    const limits = LIMIT_SETS[spec.limits];
    this.limits = this.online ? { ...limits, gameClockMs: spec.gameMs ?? limits.gameClockMs } : null;
    this.ctx = { online: this.online, limits: this.limits };
    if (this.online) {
      const start = buildStartState({
        mid: spec.mid, meta: { a: spec.a, b: spec.b, at: T0 }, seed: spec.matchSeed, picks: spec.picks, limits: this.limits!,
      });
      if (!start.ok) throw new Error(`fuzz: no start state: ${start.reason}`);
      this.start = start;
      this.state = deepFreeze(start.state);
      // The first wait begins with the later pick, whichever player's it is.
      this.lastAt = Math.max(spec.picks[spec.a].at, spec.picks[spec.b].at);
      this.clocks = new ClockWatch(this.state, this.lastAt, this.limits!, this.stats.clocks);
      this.head = {
        seq: 0, by: spec.a, at: this.lastAt + spec.markerLag, toAct: start.toAct, h: start.digest, na: 0, nb: 0, ws: this.lastAt, pw: this.lastAt, ta: 0, tb: 0,
      };
    } else {
      this.start = null;
      let s = createInitialGameState(spec.mid, spec.a, spec.b, { seed: spec.matchSeed, now: T0 });
      for (const uid of [spec.a, spec.b]) {
        const r = applyAction(s, uid, { t: 'selectAncient', defId: spec.picks[uid].d }, { now: spec.picks[uid].at, online: false });
        if (!r.ok) throw new Error(`fuzz: local pick refused: ${r.reason}`);
        s = r.state;
      }
      this.state = deepFreeze(s);
      this.lastAt = Math.max(spec.picks[spec.a].at, spec.picks[spec.b].at);
      this.head = { seq: 0, by: spec.a, at: this.lastAt, toAct: toActOf(s), h: '', na: 0, nb: 0, ws: this.lastAt, pw: this.lastAt, ta: 0, tb: 0 };
    }
    this.began = this.lastAt;
    this.log = { ws: this.began, pw: this.began, na: 0, nb: 0 };
    this.heads = [this.head];
    this.states = [this.state];
    this.checkState(this.state, 0);
    if (this.start && this.start.at !== this.lastAt) this.violate('start', `S0's time is ${this.start.at}, the later pick was at ${this.lastAt}`, 0);
    for (const [id, detail] of this.clocks?.start(this.state) ?? []) this.violate(id, detail, 0);
    if (this.online) this.checkSides(this.state, this.head.at, 0);
  }

  get ended(): boolean {
    return !!this.state.winner || !!this.state.aborted;
  }

  /** The player who must act now ('' once the game is over). */
  get toAct(): Uid | '' {
    return toActOf(this.state);
  }

  /** The idle scenario begins: from `at` on, its player does nothing. */
  beginIdle(at: number): void {
    this.idleSince = at;
  }

  violate(id: string, detail: string, step = this.steps.length, refused?: Step): void {
    this.violations.push({ id, step, detail, ...(refused ? { refused } : {}) });
  }

  /** A broken invariant that ends the game (every one but the notes). */
  get stopped(): boolean {
    return this.violations.some(v => !NOTES.has(v.id));
  }

  /**
   * The earliest server time at which a claim of the waiting player counts: `turnGraceMs` after the deadline. Before
   * the first move the rules measure from the start marker, which may be later than the pick with which the wait began.
   */
  waitingClaimAt(s: GameState = this.state): number {
    const { turnGraceMs, gameClockMs } = this.limits!;
    const { head } = this;
    const exact = Math.max(this.lastAt, head.at, s.deadline!.at + turnGraceMs);
    if (head.seq > 0) return exact;
    const overAt = head.at + gameClockMs - rulesClock(head, this.spec.a, head.toAct as Uid, head.at);
    return Math.max(exact, Math.min(head.at, overAt) + turnGraceMs);
  }

  /**
   * The rules' check of who writes, for a write on `s` that reaches the server at `at`: rule 3 of the head (§4.7), and
   * that of the result, when the waiting player claims a loss on time (§4.9). `due`: what such a claim says of itself.
   */
  rulesAllow(by: Uid, action: GameAction, at: number, s: GameState = this.state, due?: number): boolean {
    if (!this.online) return true;
    const { head } = this;
    if (at < head.at) return false;
    if (action.t === 'concede' || action.t === 'claimAbandon') return true;
    const { turnGraceMs, gameClockMs } = this.limits!;
    const over = rulesClock(head, this.spec.a, head.toAct as Uid, at) >= gameClockMs + turnGraceMs;
    if (by === head.toAct) return action.t === 'claimTimeout' || !over;
    if (action.t !== 'claimTimeout' || (due !== undefined && at < due)) return false;
    if (over) return true;
    if (at - head.at < turnGraceMs) return false;
    const claimed = applyAction(s, head.toAct as Uid, CLAIM, { now: at, online: true });
    return !(claimed.ok && claimed.state.endReason === 'time');
  }

  /** The replay's turn check (§6.6 step 3) of a write that the rules let through. Only a waiting player's claim can still fail it. */
  private replayAllows(s: GameState, by: Uid, action: GameAction, at: number): boolean {
    const allowed = by === toActOf(s) || action.t !== 'claimTimeout' || at >= s.deadline!.at + this.limits!.turnGraceMs;
    const finding = checkTurn(s, { seq: this.head.seq + 1, by, action, at }, this.limits!);
    if (allowed !== (finding === null) || (finding && finding.why !== 'toAct')) {
      const says = finding ? `${finding.why} (${finding.detail})` : 'nothing';
      this.violate('turn', `${show(action)} by ${by} at ${at}, the deadline at ${s.deadline!.at}: the replay says ${says}`, this.head.seq + 1);
    }
    return allowed;
  }

  /**
   * One write: the rules' check, the writer's own apply at its clock, the apply both
   * peers make at the server time after the replay's turn check, then every check.
   * Nothing lands unless all of them accept it.
   */
  submit(step: Step): Submit {
    if (this.ended) return 'engine';
    if (!this.rulesAllow(step.by, step.action, step.at, this.state, step.due)) {
      this.stats.refusedByRules += 1;
      return 'rules';
    }
    const prev = this.state;
    const r = applyAction(prev, step.by, step.action, { now: step.at, online: this.online });
    if (!r.ok) {
      if (r.reason.startsWith('internal error')) this.violate('internal', `${show(step.action)} by ${step.by}: ${r.reason}`, this.steps.length + 1);
      return 'engine';
    }
    let signed = r.state;
    if (this.online && step.signedAt !== step.at) {
      const w = applyAction(prev, step.by, step.action, { now: step.signedAt, online: true });
      if (!w.ok) return 'signer';
      signed = w.state;
    }
    if (this.online && !this.replayAllows(prev, step.by, step.action, step.at)) return 'replay';
    const next = deepFreeze(r.state);
    const n = this.steps.length + 1;
    this.steps.push(step);
    this.states.push(next);
    this.state = next;
    this.count(step, prev, next);

    // What the engine promises about any step, then the state it leads to.
    for (const [id, detail] of stepFindings(prev, step.by, step.action, next, r.events, this.ctx)) this.violate(id, detail, n);
    for (const [id, detail] of this.priority.step(prev, step.by, step.action, next)) this.violate(id, detail, n);
    this.checkState(next, n);
    this.checkRoundTrip(step, next, n);

    if (this.online) {
      // Both clients sign the same digest, whatever their clocks: the writer's state and
      // the one its peer rebuilds from the server time agree, toAct included.
      const h = stateDigest(signed);
      if (h !== stateDigest(next)) this.violate('clocks', `the writer signed ${h} at ${step.signedAt}, the server time ${step.at} gives ${stateDigest(next)}`, n);
      if (toActOf(signed) !== toActOf(next)) this.violate('clocks', `toAct ${toActOf(signed)} signed, ${toActOf(next)} replayed`, n);
      this.checkSides(prev, step.at, n);
      for (const [id, detail] of [...this.clocks!.view(prev, step.at), ...this.clocks!.step(prev, step, next)]) this.violate(id, detail, n);
      if (this.level === 'full' || n % 3 === 0 || prev.finalBlow) {
        this.checkPlan(prev, n);
        this.checkOtherClocks(prev, step, next, n);
      }
      if (step.action.t === 'claimTimeout') this.checkClaim(prev, step, next, n);
      if (this.level === 'full' || step.action.t === 'claimTimeout') this.checkAlternatives(prev, n);
      if (this.idleSince !== null && toActOf(prev) === this.spec.idle?.who && !prev.finalBlow) {
        const { from, at } = waitOf(prev);
        this.idleRan += Math.max(0, step.at - from);
        this.idleLongest = Math.max(this.idleLongest, at - from);
      }
      this.record(step, signed, h, n);
      if (!next.winner) this.checkSides(next, step.at, n);
    } else {
      this.checkLocal(prev, step, next, n);
      this.lastAt = step.at;
    }
    const probed = this.probe?.(prev, step, next);
    if (probed) this.violate('probe', probed, n);
    return 'landed';
  }

  private count(step: Step, prev: GameState, next: GameState): void {
    const t = step.action.t;
    this.stats.byType[t] = (this.stats.byType[t] ?? 0) + 1;
    if (!prev.finalBlow && next.finalBlow) this.stats.windowsOpened += 1;
    if (next.pendingRitualPopup !== undefined) this.stats.rituals += 1;
    if (t === 'claimTimeout') {
      const P = toActOf(prev);
      if (step.by !== P) this.stats.claims.waiting += 1;
      else this.stats.claims[step.kind === 'skip' ? 'skipped' : 'own'] += 1;
      if ((next.timeouts?.[P] ?? 0) > (prev.timeouts?.[P] ?? 0)) this.stats.claims.missed += 1;
    }
  }

  /** The log entry and the head after it, as the writer's update leaves them (CONTRACT §6.5). */
  private record(step: Step, signed: GameState, h: string, n: number): void {
    this.entries[actionKey(n)] = { by: seatOf(this.spec.a, step.by), a: encodeAction(step.action), at: step.at, h, ...(step.due !== undefined && { due: step.due }) };
    const toAct = toActOf(signed);
    const before = this.head;
    this.head = headAfter({ meta: this.spec, head: before }, { seq: n, by: step.by, toAct, h }, step.at);
    this.heads.push(this.head);
    // The head's numbers but for the sums of the waits (checkSides), counted here from the log.
    const { log } = this;
    log[step.by === this.spec.a ? 'na' : 'nb'] += 1;
    if (toAct !== before.toAct) [log.pw, log.ws] = [log.ws, step.at];
    const expected = { seq: n, by: step.by, at: step.at, toAct, h, ...log };
    const wrong = Object.entries(expected).filter(([key, v]) => this.head[key as keyof MatchHead] !== v);
    if (wrong.length > 0) this.violate('head', `the head ${show(this.head)}, by the log ${show(Object.fromEntries(wrong))}`, n);
    if (signed.winner) {
      const why = whyOf(signed);
      if (!why) this.violate('end', `no claim reason for ${String(signed.endReason)}`, n);
      else this.claim = { w: signed.winner, why, by: step.by, at: step.at, seq: n, h };
    }
    this.lastAt = step.at;
  }

  private checkState(s: GameState, n: number): void {
    for (const [id, detail] of stateFindings(s, this.ctx)) this.violate(id, detail, n);
  }

  /**
   * The two sides count the same game clocks: the rules from the head alone (§4.7: ta or tb, and now - ws for the
   * player who is asked), the engine from its own waits, to the millisecond, at `now` in the wait that runs in `s`.
   * And together the two clocks are the time since the first wait began: it always runs for one of the players.
   */
  private checkSides(s: GameState, now: number, n: number): void {
    const P = toActOf(s);
    for (const uid of [this.spec.a, this.spec.b]) {
      const engine = s.clocks![uid].game + (uid === P ? now - s.deadline!.since! : 0);
      const rules = rulesClock(this.head, this.spec.a, uid, now);
      if (engine !== rules) this.violate('sides', `at ${now} the rules count ${rules} ms of ${uid}'s game clock, the engine ${engine} (${show(this.head)})`, n);
    }
    const both = s.clocks![this.spec.a].game + s.clocks![this.spec.b].game;
    const all = s.deadline!.since! - this.began;
    if (both !== all) this.violate('sides', `the two game clocks have ${both} ms together, ${all} ms after the first wait began`, n);
  }

  /**
   * When the clients claim the wait that runs in `s` (match/online/deadlines.ts): the player's own at the deadline, the
   * other one's turnGraceMs after it, with a few seconds to spare at most. While the opponent is gone, and their own client
   * is about to claim the match for that, it holds a claim by which they would lose on time or give up a final blow.
   */
  private checkPlan(s: GameState, n: number): void {
    const P = toActOf(s) as Uid;
    const { turnGraceMs } = this.limits!;
    const { at, kind } = s.deadline!;
    const head = { ...this.head, toAct: P };
    const claimed = applyAction(s, P, CLAIM, { now: at, online: true });
    const loses = kind === 'finalBlow' || (claimed.ok && (claimed.state.endReason === 'time' || claimed.state.endReason === 'afk'));
    for (const viewer of [P, other(s, P)]) {
      for (const abandonPending of [false, true]) {
        const plan = planTurnDeadline({
          viewer, limits: { turnGraceMs, maxSeq: LIMITS.maxSeq }, phase: 'playing', state: s, head, result: null, abandonPending,
        });
        const mine = viewer === P;
        const due = plan?.autoClaimAt ?? null;
        const spare = due === null ? -1 : due - at - (mine ? 0 : turnGraceMs);
        if (abandonPending && mine && loses ? due !== null : !(spare >= 0 && spare <= (mine ? 0 : 5_000))) {
          const who = `the client of the ${mine ? 'player who is asked' : 'waiting player'}${abandonPending ? ', whose opponent is gone,' : ''}`;
          this.violate('plan', `${who} claims at ${String(due)}, the deadline is ${at} (${kind}${loses ? ', and the claim loses' : ''})`, n);
        }
      }
    }
  }

  /** The same move, and claims in its stead, with other clocks: more often in a final-blow window, which few games have. */
  private checkOtherClocks(prev: GameState, step: Step, next: GameState, n: number): void {
    const { otherClocks } = this.stats;
    // From the step's time alone, so that a shorter list of steps meets the same clocks.
    const rand = seededRandom(Math.imul(step.at, 0x9e3779b1));
    for (let i = 0; i < (prev.finalBlow ? 8 : 1); i++) {
      const stood = deepFreeze(withOtherClocks(prev, this.limits!, rand));
      otherClocks.states += 1;
      for (const [id, detail] of whatIf(prev, step, next, stood, this.limits!, otherClocks, rand)) this.violate(id, detail, n);
      this.checkPlan(stood, n);
    }
  }

  /**
   * What a claimed timeout counts as (§6.8), beside the time that it takes (clocks.ts): one more missed deadline of
   * the player who was asked, when its kind is one and nobody loses by it, and none of the other player's.
   */
  private checkClaim(prev: GameState, step: Step, next: GameState, n: number): void {
    const P = toActOf(prev) as Uid;
    const W = other(prev, P);
    const { kind } = getPending(prev)!;
    const lost = next.endReason === 'time' || next.endReason === 'afk';
    const due = COUNTS_AS_MISSED[kind] && !lost ? 1 : 0;
    const got = (next.timeouts?.[P] ?? 0) - (prev.timeouts?.[P] ?? 0);
    if (got !== due) this.violate('missed', `${kind} timeout of ${P} claimed by ${step.by === P ? 'itself' : 'the waiting player'}: ${got} missed deadline(s), the rule says ${due}`, n);
    if ((next.timeouts?.[W] ?? 0) !== (prev.timeouts?.[W] ?? 0)) this.violate('missed', `a claim changed the count of the player who was not asked (${W})`, n);
  }

  /**
   * Whoever claims the wait of `prev`, and whenever, the same comes of it: the player's own claim at once, at their
   * deadline and much later, and the waiting player's as soon as it counts and later. The same player loses by it,
   * or the same answer is given for them, with the same missed deadlines and the same turn clocks and extra time;
   * only how long the wait took differs. Each of these is a claim that the rules, the engine and the replay take,
   * and a millisecond before it counts the waiting player's is not: the rules refuse it as soon as it says itself when it
   * does. A concede counts at any moment of the wait, by either player, and says the same whenever it comes: only the
   * clock of the player who is asked shows the moment.
   */
  private checkAlternatives(prev: GameState, n: number): void {
    const P = toActOf(prev) as Uid;
    const W = other(prev, P);
    const due = this.waitingClaimAt(prev);
    const late = 2 * this.limits!.turnClockMs;
    const now = Math.max(this.lastAt, this.head.at);
    const deadline = Math.max(now, prev.deadline!.at);
    const outcome = (s: GameState) => {
      const seen = s.endReason === 'concede' ? [W] : [P, W];
      const clocks = seen.map(uid => { const { used, length, rope, quick, extra } = s.clocks![uid]; return [used, length, rope, quick, extra]; });
      return `${s.winner ? `${s.winner} wins (${s.endReason})` : 'goes on'}, ${stateDigest(s)}, missed ${show(s.timeouts ?? {})}, clocks ${show(clocks)}`;
    };
    const compare = (action: GameAction, tries: ReadonlyArray<readonly [Uid, number]>) => {
      const seen = new Map<string, string>();
      for (const [who, at] of tries) {
        const what = `${show(action)} by the ${who === P ? 'player who is asked' : 'waiting player'} ${at - now} ms after the last move`;
        const r = applyAction(prev, who, action, { now: at, online: true });
        if (!r.ok) this.violate('claim', `${what} (the deadline ${deadline - now}): the engine says ${r.reason}`, n);
        else if (!this.rulesAllow(who, action, at, prev)) this.violate('claim', `${what} (the deadline ${deadline - now}): the rules refuse it`, n);
        else if (!this.replayAllows(prev, who, action, at)) this.violate('claim', `${what} (the deadline ${deadline - now}): the replay refuses it`, n);
        else seen.set(what, outcome(r.state));
      }
      if (new Set(seen.values()).size > 1) this.violate('claim', `they differ: ${show(Object.fromEntries(seen))}`, n);
    };
    compare(CLAIM, [[P, now], [P, deadline], [P, deadline + late], [W, due], [W, due + late]]);
    this.stats.alternatives += 1;
    if (due - 1 >= now && this.rulesAllow(W, CLAIM, due - 1, prev) && this.replayAllows(prev, W, CLAIM, due - 1)) {
      this.violate('claim', `the waiting player's claim counts ${due - 1 - now} ms after the last move already, the deadline is ${deadline - now}`, n);
    }
    const says = claimDue(prev, W, CLAIM, this.limits!);
    if (says === undefined || !this.rulesAllow(W, CLAIM, due, prev, says) || (due - 1 >= now && this.rulesAllow(W, CLAIM, due - 1, prev, says))) {
      this.violate('claim', `the waiting player's claim counts from ${due - now} ms after the last move on, and says ${String(says && says - now)} itself`, n);
    }
    if (n % 4 !== 0) return;
    for (const who of [P, W]) compare({ t: 'concede' }, [[who, now], [who, deadline], [who, due + late]]);
    this.stats.concedes += 1;
  }

  /**
   * Local games have no clocks: 30 s for each answer, from the last move of the player who is asked or the beginning
   * of the wait, whichever is later. A claimed timeout counts by its kind alone, and nobody loses by it.
   */
  private checkLocal(prev: GameState, step: Step, next: GameState, n: number): void {
    const before = getPending(prev)!;
    const after = getPending(next);
    const P = before.actors[0];
    if (after) {
      const again = step.by === P || step.action.t === 'claimTimeout' || after.kind !== before.kind || after.actors[0] !== P;
      const at = again ? step.at + WILLOW_MS : prev.deadline!.at;
      if (next.deadline?.at !== at) this.violate('deadline', `a local deadline at ${String(next.deadline?.at)}, the rule says ${at}`, n);
    }
    if (next.endReason === 'time' || next.endReason === 'afk') this.violate('loss', `a local game ended by ${next.endReason}`, n);
    if (step.action.t !== 'claimTimeout') return;
    const got = (next.timeouts?.[P] ?? 0) - (prev.timeouts?.[P] ?? 0);
    const due = COUNTS_AS_MISSED[before.kind] ? 1 : 0;
    if (got !== due) this.violate('missed', `local ${before.kind} timeout: ${got} missed deadline(s), expected ${due}`, n);
  }

  /**
   * A JSON round trip keeps the digest, and the state read back plays on the same: the
   * step after it gives the same state as after the original. Every state at level `full`,
   * every eighth at `ci`.
   */
  private checkRoundTrip(step: Step, next: GameState, n: number): void {
    if (this.readBack) {
      const r = applyAction(this.readBack, step.by, step.action, { now: step.at, online: this.online });
      if (!r.ok) this.violate('roundtrip', `${show(step.action)} refused after a round trip: ${r.reason}`, n);
      else if (JSON.stringify(r.state) !== JSON.stringify(next) && digest(r.state) !== digest(next)) {
        const moved = sameCardsPerZone(r.state, next);
        this.violate(moved ? 'roundtrip-order' : 'roundtrip', `${show(step.action)} after a round trip gives another state${moved ? `: the same cards, in another order (${moved})` : ''}`, n);
      }
      this.readBack = null;
    }
    if (this.level !== 'full' && n % 8 !== 0 && !next.winner) return;
    this.readBack = throughJson(next);
    this.stats.roundTrips += 1;
    if (digest(this.readBack) !== digest(next)) this.violate('roundtrip', 'the digest changed in a JSON round trip', n);
  }
}

/**
 * The zones whose cards are the same in both states but in another order, as text, or ''
 * when anything else differs.
 */
function sameCardsPerZone(x: GameState, y: GameState): string {
  // A card as text whatever the order of its keys: a state read back has them sorted.
  const text = (card: object) => JSON.stringify(Object.fromEntries(Object.entries(card).sort(([a], [b]) => (a < b ? -1 : 1))));
  const zones = (s: GameState) => {
    const out = new Map<string, string[]>();
    for (const { card, uid, zone } of cardsIn(s)) out.set(`${uid}.${zone}`, [...(out.get(`${uid}.${zone}`) ?? []), text(card)]);
    return out;
  };
  const strip = (s: GameState) => digest({ ...s, p1State: { ...s.p1State, ...EMPTY }, p2State: { ...s.p2State, ...EMPTY } });
  if (strip(x) !== strip(y)) return '';
  const zx = zones(x);
  const zy = zones(y);
  const moved: string[] = [];
  for (const key of new Set([...zx.keys(), ...zy.keys()])) {
    const a = zx.get(key) ?? [];
    const b = zy.get(key) ?? [];
    if ([...a].sort().join() !== [...b].sort().join()) return '';
    if (a.join() !== b.join()) moved.push(key);
  }
  return moved.join(', ');
}
const EMPTY = { hand: [], deck: [], battlefield: [], limbo: [], yard: [], exile: [], ritualZone: [], ancient: null };

