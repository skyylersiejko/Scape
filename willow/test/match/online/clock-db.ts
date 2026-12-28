// A match in a small in-memory database whose clock the test sets, so the clocks
// of a game (CONTRACT.md §4.7 rule 3, §6.6, §6.8) can be checked to the
// millisecond, which no emulator allows. Moves are built by the session's own
// builders (contract.ts), judged by the generated rules for the head and the
// claim, run as JavaScript, and replayed. Not a test file. The same on the real
// database: test/match/resilience/*.emulator.test.ts.
import { buildRulesText } from '../../../tools/rules/lib/rules.mjs';
import type { GameState } from '../../../src/types';
import type { ActionType, Uid } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import { encodeAction, parseAction } from '../../../src/game/actions/parse';
import {
  PROTOCOL_VERSION, moveUpdate, pickUpdate, startUpdate,
  type ActionEntry, type Limits, type LogWhy, type MatchHead, type MatchNode, type ServerStamp,
} from '../../../src/net/contract';
import { applyEntry, buildStartState, type StartState } from '../../../src/match/online/replay';
import { claimDue, stateDigest, toActOf, whyOf } from '../../../src/match/online/moves';
import type { Finding } from '../../../src/match/online/types';
import { seatOf } from '../../lib/log';

export const A = 'uidAAAAAAAAAAAAAAAAAAAAAAAA1';
export const B = 'uidBBBBBBBBBBBBBBBBBBBBBBBB2';
export const MID = '-NclocksMatch0000001';
export const T0 = 1_764_770_000_000;

type Tree = Record<string, unknown>;
const isTree = (v: unknown): v is Tree => typeof v === 'object' && v !== null;

/** The server's timestamp token, as the SDK sends it. */
const STAMP = { '.sv': 'timestamp' } as unknown as ServerStamp;

/** `value` with every timestamp token replaced by the server's `now`. */
function stamped(value: unknown, now: number): unknown {
  if (!isTree(value)) return value;
  if (value['.sv'] === 'timestamp') return now;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stamped(v, now)]));
}

/** The database after one multi-path update at server time `now`. */
function updated(db: Tree, update: Record<string, unknown>, now: number): Tree {
  const put = (node: unknown, path: readonly string[], value: unknown): unknown => {
    if (path.length === 0) return value;
    const here = isTree(node) ? node : {};
    return { ...here, [path[0]]: put(here[path[0]], path.slice(1), value) };
  };
  return Object.entries(update).reduce<Tree>((t, [path, v]) => put(t, path.split('/').filter(Boolean), stamped(v, now)) as Tree, db);
}

/** A place in a database: as much of the rules' snapshots as these rules read. */
class Place {
  constructor(private readonly db: Tree, private readonly path: readonly string[] = []) {}
  child(path: string): Place {
    return new Place(this.db, [...this.path, ...path.split('/')]);
  }
  parent(): Place {
    return new Place(this.db, this.path.slice(0, -1));
  }
  val(): unknown {
    let v: unknown = this.db;
    for (const key of this.path) v = isTree(v) && Object.prototype.hasOwnProperty.call(v, key) ? v[key] : null;
    return v ?? null;
  }
  exists(): boolean {
    return this.val() !== null;
  }
  hasChild(path: string): boolean {
    return this.child(path).exists();
  }
  isNumber(): boolean {
    return typeof this.val() === 'number';
  }
  isString(): boolean {
    return typeof this.val() === 'string';
  }
}

/** Whether a rule lets `uid` turn `before` into `after` at server time `now`. */
type Rule = (before: Tree, after: Tree, uid: Uid, now: number) => boolean;
interface Rules {
  /** matches/$m/head/.write and matches/$m/result/claim/.write. */
  readonly head: Rule;
  readonly claim: Rule;
}

const compiled = new Map<Limits, Rules>();

/** The rules as the generator writes them for `limits`. Their text is also JavaScript, but for one name. */
function rulesFor(limits: Limits): Rules {
  let rules = compiled.get(limits);
  if (!rules) {
    const { head, result } = JSON.parse(buildRulesText({ limits })).rules.matches.$m;
    const rule = (text: unknown, ...path: string[]): Rule => {
      // Both know the end of the game clock, with the grace after it.
      if (typeof text !== 'string' || !text.includes(`>= ${limits.gameClockMs + limits.turnGraceMs}`)) throw new Error(`no game clock in the rule of ${path.join('/')}`);
      const run = new Function('auth', 'now', 'data', 'newData', 'root', '$m', `return (${text.replaceAll('.beginsWith(', '.startsWith(')});`);
      const at = ['matches', MID, ...path];
      return (before, after, uid, now) => run({ uid }, now, new Place(before, at), new Place(after, at), new Place(before), MID) === true;
    };
    rules = { head: rule(head['.write'], 'head'), claim: rule(result.claim['.write'], 'result', 'claim') };
    compiled.set(limits, rules);
  }
  return rules;
}

/** One attempted move: what the database and the replay each say about it. */
export interface Attempt {
  readonly by: Uid;
  readonly at: number;
  /** An honest client would send it: its own engine allows it on its own clock. */
  readonly honest: boolean;
  /** The database takes it: the rule of the head lets it in, and that of the claim when the move ends the match. */
  readonly rules: boolean;
  readonly headRule: boolean;
  /** The other client accepts it from the log. */
  readonly replay: boolean;
  readonly finding: Finding | null;
  /** The state its writer signed, and the state of the replay (null when refused). */
  readonly signed: GameState;
  readonly replayed: GameState | null;
  readonly db: Tree;
  /** The seq of the entry, what kind of move it is, and the entry itself. */
  readonly n: number;
  readonly t: ActionType;
  readonly entry: ActionEntry;
}

export interface ClockMatchOptions {
  readonly limits: Limits;
  readonly seed: string;
  /** The picks' server times, ms after T0 (default 5000 and 6000). */
  readonly pickA?: number;
  readonly pickB?: number;
  /** How long after the later pick the start marker is written (default 0: in the same update, as a rule). */
  readonly markerLag?: number;
  /** Since when a marker that comes later says that the first player is asked (default: the later pick). */
  readonly markerSince?: number;
}

export class ClockMatch {
  readonly limits: Limits;
  readonly start: StartState;
  state: GameState;
  seq = 0;
  private db: Tree;

  constructor(o: ClockMatchOptions) {
    this.limits = o.limits;
    const meta = { a: A, b: B, at: T0, mode: 'casual', v: PROTOCOL_VERSION } as const;
    const anc = { [A]: { d: 'nest_of_swarm', at: T0 + (o.pickA ?? 5_000) }, [B]: { d: 'misty_isle', at: T0 + (o.pickB ?? 6_000) } } as const;
    const start = buildStartState({ mid: MID, meta, seed: o.seed, picks: anc, limits: o.limits });
    if (!start.ok) throw new Error(start.reason);
    this.start = start;
    this.state = start.state;
    // Whoever picks last writes the marker with the pick. When that failed, either player writes it later.
    const last = anc[A].at > anc[B].at ? A : B;
    const lag = o.markerLag ?? 0;
    const picked = lag > 0 ? anc : { [last === A ? B : A]: anc[last === A ? B : A] };
    const before: Tree = { matches: { [MID]: { meta, setup: { anc: picked } } } };
    const marker = lag > 0
      ? startUpdate(MID, A, start.toAct, start.digest, STAMP, o.markerSince ?? start.at)
      : { ...pickUpdate(MID, last, anc[last].d, STAMP), ...startUpdate(MID, last, start.toAct, start.digest, STAMP) };
    const after = updated(before, marker, start.at + lag);
    if (!rulesFor(o.limits).head(before, after, lag > 0 ? A : last, start.at + lag)) throw new Error('the rules refuse the start marker');
    this.db = after;
  }

  /** matches/{mid} as the database holds it. */
  get node(): MatchNode {
    return (this.db.matches as Record<string, MatchNode>)[MID];
  }
  get head(): MatchHead {
    return this.node.head!;
  }
  get pending(): Uid | '' {
    return toActOf(this.state);
  }
  get waiting(): Uid {
    return this.pending === A ? B : A;
  }
  /** When the game clock of the player who is asked is over, as the head has it. */
  get gameOver(): number {
    const { toAct, ws, ta, tb } = this.head;
    return ws + this.limits.gameClockMs - (toAct === A ? ta : tb);
  }

  /** The same match, to be played on in another way. */
  fork(): ClockMatch {
    return Object.assign(Object.create(ClockMatch.prototype) as ClockMatch, this);
  }

  /**
   * `by` sends `raw`, which reaches the server at `at`; `by`'s own clock is `skew` ms
   * off. Nothing is written yet (see `land`). What `by`'s own engine refuses is signed as a
   * modified client would sign it: a claim that is too early as if its time had come (the
   * state is the same, as it does not depend on the claim's time), any other move as one
   * that changes nothing. A client that `lies` says that the match ends otherwise by this
   * move, or leaves out from when on its claim counts (`due: null`).
   */
  attempt(by: Uid, raw: unknown, at: number, skew = 0, lies: { readonly ends?: { w: Uid; why: LogWhy }; readonly due?: null } = {}): Attempt {
    const parsed = parseAction(raw);
    if (!parsed.ok) throw new Error(parsed.reason);
    const { action } = parsed;
    const n = this.seq + 1;
    let r = applyAction(this.state, by, action, { now: at + skew, online: true });
    const honest = r.ok && !lies.ends && lies.due !== null;
    if (!r.ok && action.t === 'claimTimeout') r = applyAction(this.state, by, action, { now: this.state.deadline!.at, online: true });
    const signed = r.ok ? r.state : this.state;
    const claim = lies.ends ?? (signed.winner ? { w: signed.winner, why: whyOf(signed)! } : undefined);
    const from = lies.due === null ? undefined : claimDue(this.state, by, action, this.limits);
    const due = from === undefined ? {} : { due: from };
    const move = { mid: MID, seq: n, by, a: encodeAction(action), h: stateDigest(signed), toAct: claim ? '' : toActOf(signed), ...(claim ? { claim } : {}), ...due } as const;
    const db = updated(this.db, moveUpdate(move, STAMP, { meta: { a: A, b: B }, head: this.head }), at);
    const rules = rulesFor(this.limits);
    const headRule = rules.head(this.db, db, by, at);
    const entry: ActionEntry = { by: seatOf(A, by), a: move.a, at, h: move.h, ...due };
    const e = applyEntry(this.state, n, entry, this.limits);
    return {
      by, at, honest, headRule, rules: headRule && (!claim || rules.claim(this.db, db, by, at)),
      replay: e.ok, finding: e.ok ? null : e.finding, signed, replayed: e.ok ? e.applied.state : null, db, n, t: action.t, entry,
    };
  }

  /** Writes an attempt that both accepted. */
  land(x: Attempt): void {
    if (!x.rules || !x.replayed) throw new Error(`not accepted by both: rules ${x.rules}, replay ${JSON.stringify(x.finding)}`);
    this.db = x.db;
    this.state = x.replayed;
    this.seq = x.n;
  }

  /** An attempt that has to land. */
  play(by: Uid, raw: unknown, at: number, skew = 0): void {
    this.land(this.attempt(by, raw, at, skew));
  }
}

/** A seed whose first player is `uid` (the engine draws it from the seed), and whose start state is `ok`. */
export function seedFor(uid: Uid, limits: Limits, ok: (s: GameState) => boolean = () => true): string {
  for (let i = 0; i < 64; i++) {
    const seed = i.toString(16).padStart(32, '0');
    const m = new ClockMatch({ limits, seed });
    if (m.pending === uid && ok(m.state)) return seed;
  }
  throw new Error('no seed found');
}
