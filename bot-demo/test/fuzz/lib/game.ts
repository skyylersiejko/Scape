// One fuzz game (not a test file): the start, the steps that land, the log and head the
// database would hold, and every check that runs as the game goes.
//
// Online, a step is a write that reaches the server at `at` (its server time), signed by
// its writer at `signedAt` (the writer's own clock, which may be off by seconds). The
// head rule's turn check is modelled here (CONTRACT §4.7 rule 3, §6.6 step 3): the
// writer must be head.toAct, except concede, claimAbandon, and the waiting player's
// claimTimeout once `turnMs` has passed since head.at or `windowMs` since head.ws. A
// step the model refuses does not land, as a refused write would not. The state every
// check looks at is the one both peers rebuild from the log: the entry applied at its
// server time.
//
// The same class replays a fixed list of steps for the shrinker: a step that no longer
// fits is skipped.
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import { createInitialGameState } from '../../../src/game/engine';
import { getPending } from '../../../src/game/pending';
import { digest } from '../../../src/game/digest';
import { decodeState, encodeState } from '../../../src/game/codec';
import { encodeAction } from '../../../src/game/actions/parse';
import {
  LIMITS, TEST_LIMITS, actionKey, type ActionEntry, type Limits, type MatchHead, type ResultClaim,
} from '../../../src/net/contract';
import { buildStartState, type StartState } from '../../../src/match/online/replay';
import { stateDigest, toActOf, whyOf } from '../../../src/match/online/moves';
import { deepFreeze } from '../../reducer/fixtures';
import { stateFindings, stepFindings, type StateCtx } from './invariants';
import {
  COUNTS_TOWARD_AFK, NOT_AN_ACT, T0, cardsIn, other, show, timerMs, type GameSpec, type Step, type Violation,
} from './model';

/**
 * Findings that are recorded without ending the game, because the game itself is fine:
 * `roundtrip-order`, a state decoded from its JSON that plays on with the same cards in
 * another order (combat resolves blockers in the order their keys were added, which the
 * JSON does not keep).
 */
export const NOTES: ReadonlySet<string> = new Set(['roundtrip-order']);

/** How much is checked: `ci` samples the costlier checks, `full` runs all of them on every step. */
export type Level = 'ci' | 'full';

const CLAIM: GameAction = { t: 'claimTimeout' };

export type Submit = 'landed' | 'rules' | 'engine' | 'signer';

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
  claims: { own: number; waiting: number; windowOnly: number; struck: number; freeByWindow: number };
  refusedByRules: number;
  windowsOpened: number;
  rituals: number;
  illegalTried: number;
  roundTrips: number;
  alternatives: number;
  /** Games whose idle player's end was checked: the AFK bound (silent) and the abandon claim (gone). */
  bounds: { afk: number; abandon: number };
}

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
  /** The head as the database holds it (online). */
  head: MatchHead;
  claim: ResultClaim | null = null;
  readonly violations: Violation[] = [];
  readonly stats: GameStats = {
    byType: {}, claims: { own: 0, waiting: 0, windowOnly: 0, struck: 0, freeByWindow: 0 }, refusedByRules: 0,
    windowsOpened: 0, rituals: 0, illegalTried: 0, roundTrips: 0, alternatives: 0, bounds: { afk: 0, abandon: 0 },
  };
  /** Server time of the last entry; the later pick before the first (the replay's turn clock). */
  lastAt: number;
  /** When the pending player's window began, as the log says (the engine's windowAt). */
  windowAt: number;
  /** Whether the pending player has acted in that window, as the log says. */
  acted = false;
  /** Whether that window began with the pending player's own turn (at S0, or when the turn changed hands). */
  ownTurnWindow = true;
  /** Whether toAct has changed hands since the start (before, the head's ws is the start marker's at). */
  private handedOver = false;
  /** The idle scenario: from when the idle player did nothing, and when its first own-turn window began. */
  idleSince: number | null = null;
  idleWindowAt: number | null = null;
  readonly probe?: (prev: GameState, step: Step, next: GameState) => string | null;
  private decoded: GameState | null = null;

  constructor(spec: GameSpec, opts: GameOptions) {
    this.spec = spec;
    this.level = opts.level;
    this.probe = opts.probe;
    this.online = spec.mode === 'online';
    this.limits = this.online ? (spec.limits === 'prod' ? LIMITS : TEST_LIMITS) : null;
    this.ctx = { online: this.online, limits: this.limits };
    if (this.online) {
      const start = buildStartState({
        mid: spec.mid, meta: { a: spec.a, b: spec.b, at: T0 }, seed: spec.matchSeed, picks: spec.picks, limits: this.limits!,
      });
      if (!start.ok) throw new Error(`fuzz: no start state: ${start.reason}`);
      this.start = start;
      this.state = deepFreeze(start.state);
      this.lastAt = start.at;
      this.windowAt = start.at;
      const markerAt = start.at + spec.markerLag;
      this.head = { seq: 0, by: spec.a, at: markerAt, toAct: start.toAct, h: start.digest, na: 0, nb: 0, ws: markerAt };
    } else {
      this.start = null;
      let s = createInitialGameState(spec.mid, spec.a, spec.b, 100, 100, { seed: spec.matchSeed, now: T0 });
      for (const uid of [spec.a, spec.b]) {
        const r = applyAction(s, uid, { t: 'selectAncient', defId: spec.picks[uid].d }, { now: spec.picks[uid].at, online: false });
        if (!r.ok) throw new Error(`fuzz: local pick refused: ${r.reason}`);
        s = r.state;
      }
      this.state = deepFreeze(s);
      this.lastAt = Math.max(spec.picks[spec.a].at, spec.picks[spec.b].at);
      this.windowAt = this.lastAt;
      this.head = { seq: 0, by: spec.a, at: this.lastAt, toAct: toActOf(s), h: '', na: 0, nb: 0, ws: this.lastAt };
    }
    this.states = [this.state];
    this.checkState(this.state, 0);
    if (this.online) this.checkStartWindow();
  }

  get ended(): boolean {
    return !!this.state.winner || !!this.state.aborted;
  }

  /** The player who must act now ('' once the game is over). */
  get toAct(): Uid | '' {
    return toActOf(this.state);
  }

  /**
   * The idle scenario begins: from `at` on, its player does nothing. The bound counts from
   * the window of that player's own turn that is running now, if they have not acted in it,
   * or else from the next one.
   */
  beginIdle(at: number): void {
    this.idleSince = at;
    const who = this.spec.idle?.who;
    if (this.online && who && this.toAct === who && this.ownTurnWindow && !this.acted) this.idleWindowAt = this.windowAt;
  }

  violate(id: string, detail: string, step = this.steps.length, refused?: Step): void {
    this.violations.push({ id, step, detail, ...(refused ? { refused } : {}) });
  }

  /** A broken invariant that ends the game (every one but the notes). */
  get stopped(): boolean {
    return this.violations.some(v => !NOTES.has(v.id));
  }

  /** The earliest server time the rules let the waiting player claim the pending player's timeout. */
  waitingClaimAt(): number {
    const L = this.limits!;
    return Math.min(this.head.at + L.turnMs, this.head.ws + L.windowMs);
  }

  /** The head rule's writer check (rule 3), for a write that reaches the server at `at`. */
  rulesAllow(by: Uid, action: GameAction, at: number): boolean {
    if (!this.online) return true;
    if (at < this.head.at) return false;
    if (by === this.head.toAct) return true;
    if (action.t === 'concede' || action.t === 'claimAbandon') return true;
    if (action.t === 'claimTimeout') return at - this.head.at >= this.limits!.turnMs || at - this.head.ws >= this.limits!.windowMs;
    return false;
  }

  /**
   * One write: the rules' check, the writer's own apply at its clock, the apply both
   * peers make at the server time, then every check. Nothing lands unless all three
   * accept it.
   */
  submit(step: Step): Submit {
    if (this.ended) return 'engine';
    if (!this.rulesAllow(step.by, step.action, step.at)) {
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
    const next = deepFreeze(r.state);
    const n = this.steps.length + 1;
    this.steps.push(step);
    this.states.push(next);
    this.state = next;
    this.count(step, prev, next);

    // What the engine promises about any step, then the state it leads to.
    for (const [id, detail] of stepFindings(prev, step.by, step.action, next, r.events, this.ctx)) this.violate(id, detail, n);
    this.checkState(next, n);
    this.checkRoundTrip(step, next, n);

    if (this.online) {
      // Both clients sign the same digest, whatever their clocks: the writer's state and
      // the one its peer rebuilds from the server time agree, toAct included.
      const h = stateDigest(signed);
      if (h !== stateDigest(next)) this.violate('clocks', `the writer signed ${h} at ${step.signedAt}, the server time ${step.at} gives ${stateDigest(next)}`, n);
      if (toActOf(signed) !== toActOf(next)) this.violate('clocks', `toAct ${toActOf(signed)} signed, ${toActOf(next)} replayed`, n);
      this.checkWindow(prev, step, next, n);
      this.record(step, signed, h, n);
    } else {
      this.checkLocalStrikes(prev, step, next, n);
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
      if (step.by === P) this.stats.claims.own += 1;
      else this.stats.claims.waiting += 1;
      if ((next.timeouts?.[P] ?? 0) > (prev.timeouts?.[P] ?? 0)) this.stats.claims.struck += 1;
    }
  }

  /** The log entry and the head after it, as the writer's update leaves them (CONTRACT §6.5). */
  private record(step: Step, signed: GameState, h: string, n: number): void {
    this.entries[actionKey(n)] = { n, by: step.by, t: step.action.t, a: encodeAction(step.action), at: step.at, h };
    const toAct = toActOf(signed);
    const isA = step.by === this.spec.a;
    const changed = toAct !== this.head.toAct;
    if (changed) this.handedOver = true;
    this.head = {
      seq: n, by: step.by, at: step.at, toAct, h,
      na: this.head.na + (isA ? 1 : 0), nb: this.head.nb + (isA ? 0 : 1), ws: changed ? step.at : this.head.ws,
    };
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

  /** S0: the first window starts at the later pick, and the first deadline with it (CONTRACT §6.8, §7). */
  private checkStartWindow(): void {
    const d = this.state.deadline;
    const at = this.start!.at;
    if (!d || d.windowAt !== at || d.since !== at || d.acted !== undefined) this.violate('window', `S0 deadline ${show(d)}, the later pick at ${at}`, 0);
  }

  /**
   * The turn window (CONTRACT §6.8), from what the log alone says:
   * - a new window starts exactly when the turn changes hands, at that entry's time, and
   *   goes on while the same player is to act; the head's ws says the same;
   * - `acted` is true exactly when the player has made a move in the window that is not a claim;
   * - a claimed timeout takes a strike when its kind counts, unless only the window ended
   *   the step and the player has acted in it; three strikes end the match, unless the
   *   default ended it or opened a final-blow window;
   * - whoever claims, and whenever, the state after the claim is the same.
   */
  private checkWindow(prev: GameState, step: Step, next: GameState, n: number): void {
    const L = this.limits!;
    const P = toActOf(prev) as Uid;
    const W = other(prev, P);
    const t = step.action.t;
    if (t === 'claimTimeout') {
      const kind = getPending(prev)!.kind;
      const cut = this.lastAt + timerMs(kind, L) > this.windowAt + L.windowShownMs;
      const due = COUNTS_TOWARD_AFK[kind] && !(cut && this.acted) ? 1 : 0;
      const was = prev.timeouts?.[P] ?? 0;
      const got = (next.timeouts?.[P] ?? 0) - was;
      if (cut && step.at - this.lastAt < L.turnMs && step.by === W) this.stats.claims.windowOnly += 1;
      if (cut && this.acted && COUNTS_TOWARD_AFK[kind]) this.stats.claims.freeByWindow += 1;
      if (got !== due) {
        this.violate('strikes', `${kind} timeout of ${P} claimed by ${step.by === P ? 'itself' : 'the waiting player'}: ${got} strike(s), the rule says ${due} (window cut ${cut}, acted ${this.acted})`, n);
      }
      if ((next.timeouts?.[W] ?? 0) !== (prev.timeouts?.[W] ?? 0)) this.violate('strikes', `a claim changed the claimer's strikes (${W})`, n);
      const forfeit = due === 1 && was + 1 >= L.afkLimit && !(next.winner && next.endReason !== 'afk') && !next.finalBlow;
      const afk = !prev.winner && next.endReason === 'afk';
      if (forfeit !== afk || (afk && next.winner !== W)) {
        this.violate('afk', `strikes ${was} → ${was + got}, limit ${L.afkLimit}: forfeit expected ${forfeit}, got ${afk ? `afk, winner ${next.winner}` : String(next.endReason ?? 'none')}`, n);
      }
    }
    if (this.level === 'full' || t === 'claimTimeout') this.checkAlternatives(prev, n);

    if (next.winner) return;
    const Q = toActOf(next);
    const d = next.deadline!;
    const actedNow = this.acted || (step.by === P && !NOT_AN_ACT.has(t));
    if (Q === P) {
      if (d.windowAt !== this.windowAt) this.violate('window', `${P} is still to act, but the window moved from ${this.windowAt} to ${d.windowAt} on ${t}`, n);
      this.acted = actedNow;
    } else {
      // A window that began with its player's own turn, in which that player made no
      // move at all, ends only with the game: the replenish and draw steps take no
      // strike, and three steps that do come before the turn can change hands.
      if (this.ownTurnWindow && !actedNow) {
        this.violate('afk-window', `${P} made no move in the window of its own turn (from ${this.windowAt}), which ended at ${step.at} with ${next.timeouts?.[P] ?? 0} strike(s), and the game goes on`, n);
      }
      if (d.windowAt !== step.at) this.violate('window', `the turn went to ${Q} at ${step.at}, but its window starts at ${d.windowAt}`, n);
      this.windowAt = step.at;
      this.acted = false;
      this.ownTurnWindow = next.currentTurn === Q && prev.currentTurn !== Q;
      if (this.ownTurnWindow && this.idleSince !== null && this.idleWindowAt === null && this.spec.idle?.who === Q
        && step.at >= this.idleSince) this.idleWindowAt = step.at;
    }
    if ((d.acted === true) !== this.acted) this.violate('acted', `deadline.acted ${String(d.acted)}, the log says ${this.acted} (${t} by ${step.by})`, n);
    if (d.since !== step.at) this.violate('window', `deadline since ${d.since}, the entry's time ${step.at}`, n);
    const ws = Q === this.head.toAct ? this.head.ws : step.at;
    if ((this.handedOver || Q !== this.head.toAct) && ws !== this.windowAt) this.violate('window', `head ws ${ws}, the engine's window ${this.windowAt}`, n);
  }

  /**
   * "Both clients count the same strikes, whoever claims and whenever": the pending
   * player's own claim at once, at its shown deadline and later, and the waiting
   * player's as soon as the rules allow it and later, all give the same state. Each of
   * these is a claim the engine must take.
   */
  private checkAlternatives(prev: GameState, n: number): void {
    const P = toActOf(prev) as Uid;
    if (!P || !prev.deadline) return;
    const W = other(prev, P);
    const due = this.waitingClaimAt();
    const L = this.limits!;
    const tries: Array<[Uid, number]> = [
      [P, this.lastAt], [P, prev.deadline.at], [P, prev.deadline.at + L.turnMs], [W, due], [W, due + 2 * L.turnMs],
    ];
    const seen = new Map<string, string>();
    for (const [who, now] of tries) {
      const r = applyAction(prev, who, CLAIM, { now, online: true });
      if (!r.ok) {
        this.violate('claim', `${who === P ? 'the pending player\'s own' : 'the waiting player\'s'} claim at ${now} refused (rules allow it from ${due}): ${r.reason}`, n);
        continue;
      }
      seen.set(`${who === P ? 'own' : 'waiting'}@${now - this.lastAt}`, `${stateDigest(r.state)} strikes ${show(r.state.timeouts ?? {})}`);
    }
    this.stats.alternatives += 1;
    if (new Set(seen.values()).size > 1) this.violate('strikes', `the claims differ: ${show(Object.fromEntries(seen))}`, n);
  }

  /** Local games: a claimed timeout counts by its kind alone (no window), and never ends the game. */
  private checkLocalStrikes(prev: GameState, step: Step, next: GameState, n: number): void {
    if (step.action.t !== 'claimTimeout') return;
    const pending = getPending(prev)!;
    const P = pending.actors[0];
    const got = (next.timeouts?.[P] ?? 0) - (prev.timeouts?.[P] ?? 0);
    const due = COUNTS_TOWARD_AFK[pending.kind] ? 1 : 0;
    if (got !== due) this.violate('strikes', `local ${pending.kind} timeout: ${got} strike(s), expected ${due}`, n);
    if (next.endReason === 'afk') this.violate('afk', 'a local game ended by AFK', n);
  }

  /**
   * A JSON round trip keeps the digest, and the decoded state plays on the same: the
   * step after a decoded state gives the same state as after the original. Every state
   * at level `full`, every eighth at `ci`.
   */
  private checkRoundTrip(step: Step, next: GameState, n: number): void {
    if (this.decoded) {
      const r = applyAction(this.decoded, step.by, step.action, { now: step.at, online: this.online });
      if (!r.ok) this.violate('roundtrip', `${show(step.action)} refused after a round trip: ${r.reason}`, n);
      else if (JSON.stringify(r.state) !== JSON.stringify(next) && digest(r.state) !== digest(next)) {
        const moved = sameCardsPerZone(r.state, next);
        this.violate(moved ? 'roundtrip-order' : 'roundtrip', `${show(step.action)} after a round trip gives another state${moved ? `: the same cards, in another order (${moved})` : ''}`, n);
      }
      this.decoded = null;
    }
    if (this.level !== 'full' && n % 8 !== 0 && !next.winner) return;
    const decoded = decodeState(encodeState(next));
    this.stats.roundTrips += 1;
    if (!decoded.ok) {
      this.violate('roundtrip', `decodeState refuses its own encoding: ${decoded.reason}`, n);
      return;
    }
    if (digest(decoded.state) !== digest(next)) this.violate('roundtrip', 'the digest changed in a JSON round trip', n);
    const parsed = decodeState(JSON.parse(encodeState(next)) as unknown);
    if (!parsed.ok || digest(parsed.state) !== digest(next)) this.violate('roundtrip', 'the digest changed in a JSON.parse round trip', n);
    this.decoded = decoded.state;
  }
}

/**
 * The zones whose cards are the same in both states but in another order, as text, or ''
 * when anything else differs.
 */
function sameCardsPerZone(x: GameState, y: GameState): string {
  // A card as text whatever the order of its keys: a decoded state has them sorted.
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

