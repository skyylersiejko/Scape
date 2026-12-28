// A match in a small in-memory database whose clock the test sets, so the turn
// window (CONTRACT.md §4.7 rule 3, §6.6, §6.8) can be checked to the
// millisecond, which no emulator allows. Moves are built by the session's own
// builders (contract.ts), judged by the head rule of the generated rules, run
// as JavaScript, and replayed. Not a test file. The same on the real database:
// test/match/resilience/window.emulator.test.ts.
import { buildRulesText } from '../../../tools/rules/lib/rules.mjs';
import type { GameState } from '../../../src/types';
import type { ActionType, Uid } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import { encodeAction, parseAction } from '../../../src/game/actions/parse';
import {
  PROTOCOL_VERSION, moveUpdate, startUpdate, type ActionEntry, type Limits, type MatchHead, type MatchNode, type ServerStamp,
} from '../../../src/net/contract';
import { applyEntry, buildStartState, type StartState } from '../../../src/match/online/replay';
import { stateDigest, toActOf, whyOf } from '../../../src/match/online/moves';
import type { Finding } from '../../../src/match/online/types';
import { seatOf } from '../../lib/log';

export const A = 'uidAAAAAAAAAAAAAAAAAAAAAAAA1';
export const B = 'uidBBBBBBBBBBBBBBBBBBBBBBBB2';
export const MID = '-NwindowMatch0000001';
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

/** A place in a database: as much of the rules' snapshots as the head rule reads. */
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
  isNumber(): boolean {
    return typeof this.val() === 'number';
  }
}

/** Whether the head rule of the generated rules lets `uid` turn `before` into `after` at server time `now`. */
type HeadRule = (before: Tree, after: Tree, uid: Uid, now: number) => boolean;

const compiled = new Map<Limits, HeadRule>();

/** matches/$m/head/.write as the generator writes it for `limits`. Its text is also JavaScript, but for one name. */
function headRule(limits: Limits): HeadRule {
  let rule = compiled.get(limits);
  if (!rule) {
    const text: unknown = JSON.parse(buildRulesText({ limits })).rules.matches.$m.head['.write'];
    if (typeof text !== 'string' || !text.includes(`>= ${limits.windowMs}`)) throw new Error('no head rule with a turn window');
    const run = new Function('auth', 'now', 'data', 'newData', 'root', '$m', `return (${text.replaceAll('.beginsWith(', '.startsWith(')});`);
    const at = ['matches', MID, 'head'];
    rule = (before, after, uid, now) => run({ uid }, now, new Place(before, at), new Place(after, at), new Place(before), MID) === true;
    compiled.set(limits, rule);
  }
  return rule;
}

/** One attempted move: what the database and the replay each say about it. */
export interface Attempt {
  readonly by: Uid;
  readonly at: number;
  /** An honest client would send it: its own engine allows it on its own clock. */
  readonly honest: boolean;
  /** The database takes it. */
  readonly rules: boolean;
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

export interface WindowMatchOptions {
  readonly limits: Limits;
  readonly seed: string;
  /** The picks' server times, ms after T0 (default 5000 and 6000). */
  readonly pickA?: number;
  readonly pickB?: number;
  /** How long after the later pick the start marker is written (default 0). */
  readonly markerLag?: number;
}

export class WindowMatch {
  readonly limits: Limits;
  readonly start: StartState;
  state: GameState;
  seq = 0;
  /** Server time of the last entry (the later pick before there is one): the replay's turn clock. */
  prevAt: number;
  private db: Tree;

  constructor(o: WindowMatchOptions) {
    this.limits = o.limits;
    const meta = { a: A, b: B, at: T0, mode: 'casual', v: PROTOCOL_VERSION } as const;
    const anc = { [A]: { d: 'nest_of_swarm', at: T0 + (o.pickA ?? 5_000) }, [B]: { d: 'misty_isle', at: T0 + (o.pickB ?? 6_000) } };
    const start = buildStartState({ mid: MID, meta, seed: o.seed, picks: anc, limits: o.limits });
    if (!start.ok) throw new Error(start.reason);
    this.start = start;
    this.state = start.state;
    this.prevAt = start.at;
    const before: Tree = { matches: { [MID]: { meta, setup: { anc } } } };
    const now = start.at + (o.markerLag ?? 0);
    const after = updated(before, startUpdate(MID, A, start.toAct, start.digest, STAMP), now);
    if (!headRule(o.limits)(before, after, A, now)) throw new Error('the rules refuse the start marker');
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

  /**
   * `by` sends `raw`, which reaches the server at `at`; `by`'s own clock is `skew` ms
   * off. Nothing is written yet (see `land`). A claim that `by`'s own engine refuses as
   * too early is signed as a modified client would sign it: the state is the same, as it
   * does not depend on the claim's time.
   */
  attempt(by: Uid, raw: unknown, at: number, skew = 0): Attempt {
    const parsed = parseAction(raw);
    if (!parsed.ok) throw new Error(parsed.reason);
    const { action } = parsed;
    const n = this.seq + 1;
    let r = applyAction(this.state, by, action, { now: at + skew, online: true });
    const honest = r.ok;
    if (!r.ok && action.t === 'claimTimeout') r = applyAction(this.state, by, action, { now: this.state.deadline!.at, online: true });
    if (!r.ok) throw new Error(`${action.t} by ${by}: ${r.reason}`);
    const signed = r.state;
    const why = whyOf(signed);
    const move = {
      mid: MID, seq: n, by, a: encodeAction(action), h: stateDigest(signed), toAct: toActOf(signed),
      ...(signed.winner && why ? { claim: { w: signed.winner, why } } : {}),
    };
    const db = updated(this.db, moveUpdate(move, STAMP, { meta: { a: A, b: B }, head: this.head }), at);
    const rules = headRule(this.limits)(this.db, db, by, at);
    const entry: ActionEntry = { by: seatOf(A, by), a: move.a, at, h: move.h };
    const e = applyEntry(this.state, n, entry, { prevAt: this.prevAt, turnMs: this.limits.turnMs });
    return {
      by, at, honest, rules, replay: e.ok, finding: e.ok ? null : e.finding, signed, replayed: e.ok ? e.applied.state : null, db, n, t: action.t, entry,
    };
  }

  /** Writes an attempt that both accepted. */
  land(x: Attempt): void {
    if (!x.rules || !x.replayed) throw new Error(`not accepted by both: rules ${x.rules}, replay ${JSON.stringify(x.finding)}`);
    this.db = x.db;
    this.state = x.replayed;
    this.seq = x.n;
    this.prevAt = x.at;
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
    const m = new WindowMatch({ limits, seed });
    if (m.pending === uid && ok(m.state)) return seed;
  }
  throw new Error('no seed found');
}
