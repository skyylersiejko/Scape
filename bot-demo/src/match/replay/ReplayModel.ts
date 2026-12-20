// The judge's replay of one whole match (CONTRACT.md §4.13, §6.4, §6.6, §7), for the admins'
// Disputes tab. From the match as it is stored, it checks both commitments, derives the seed,
// builds the start state with the game's own code and replays every move with the game's own
// replay (match/online/replay.ts): the checks the players' clients make, and no rules of its
// own. It says where and why the first check fails, who wrote what failed, whose account that
// supports, and the state after any move that passed. Pure: no clock, no network, no storage.
// It is async only for SHA-256.
//
// It never starts from a state decoded from JSON. A state that went through JSON, or through
// the database, which hands object keys back sorted, can play on differently: when two blockers
// of one attacker die together, resolveCombat puts them in the yard in the order of the blocks,
// and a state rebuilt from its JSON may not keep that order (the fuzz harness's
// `roundtrip-order` note, test/fuzz/lib/game.ts). So the start state is the one
// createInitialGameState() builds, every later state comes from the reducer, in memory, and the
// stored match is read only for what it holds as text and numbers: the meta, the commits,
// reveals and picks, the log entries, the head and the result.
//
// Both hands are in these states. Only the Disputes tab shows them (admin/disputes).
import type { GameState } from '../../types';
import type { AncientId, GameAction, Uid } from '../../game/actions/types';
import { decodeAction } from '../../game/actions/parse';
import type { GameEvent } from '../../game/events';
import { applyAction } from '../../game/reducer';
import {
  ANCIENT_IDS,
  LIMITS,
  MATCH_MODES,
  PROTOCOL_VERSION,
  TEST_LIMITS,
  actionEntries,
  onlineGameConfig,
  isUid,
  otherPlayer,
  type DisputeWhy,
  type Limits,
  type MatchHead,
  type MatchId,
  type MatchMeta,
  type MatchMode,
  type MatchResult,
  type ResultClaim,
} from '../../net/contract';
import { E2E_LIMITS } from '../../net/limits';
import { deriveSeed, revealMatchesCommit } from '../online/handshake';
import { stateDigest } from '../online/moves';
import { buildStartState, checkClaim, checkStartMarker, replay, type StartState } from '../online/replay';
import { webCryptoDigest, type DigestProvider } from '../online/sha256';

export interface ReplayInput {
  readonly mid: MatchId;
  /** matches/{mid} as read with val(). Nothing in it is trusted. */
  readonly match: unknown;
  /**
   * The limits the match was played with: this build's (onlineLimits()). The timers are part of
   * the start state and of every digest, so other limits fail the first digest check.
   */
  readonly limits: Limits;
  /** SHA-256: the page's Web Crypto by default; null forces the pure-JS one. */
  readonly digestProvider?: DigestProvider | null;
}

/** One player's part of the handshake (§6.4). */
export type RevealCheck =
  /** The reveal hashes to the commit. */
  | 'ok'
  /** It does not: this player revealed another secret than the one it committed to. */
  | 'mismatch'
  | 'no-commit'
  | 'no-reveal';

export interface HandshakeCheck {
  readonly a: RevealCheck;
  readonly b: RevealCheck;
  /** The joint seed (32 lowercase hex characters), once both reveals check out. */
  readonly seed: string | null;
}

/** The first record that fails a check, and who wrote it. */
export interface Fault {
  /** 0 for the handshake and the start marker, else the move. */
  readonly seq: number;
  readonly why: DisputeWhy;
  /** The replay's own words. */
  readonly detail: string;
  /** What is wrong: a log entry, the head (who is to act, at the tip), the claim, a reveal or the start marker. */
  readonly what: 'entry' | 'head' | 'claim' | 'reveal' | 'start';
  /** Who wrote it: a player of the match, or null when the stored record names nobody of the match. */
  readonly by: Uid | null;
}

export type Verdict =
  /** The match can't be judged by this build: another protocol version, or a meta that can't be read. */
  | { readonly kind: 'refused'; readonly reason: string }
  /** There is nothing (more) to replay: no seed, no picks, or the log stops before its head. */
  | { readonly kind: 'incomplete'; readonly reason: string }
  /** The first check that fails. */
  | { readonly kind: 'fault'; readonly fault: Fault }
  /**
   * Every check passes, through move `seq`. `claim`: a claim of the log was checked against the
   * game; a forfeit claim (noreveal, noancient) was checked by the rules, not here; or none.
   */
  | { readonly kind: 'clean'; readonly seq: number; readonly claim: 'checked' | 'forfeit' | 'none' };

/** One log entry as it is stored, and what the replay made of it. */
export interface MoveRow {
  readonly seq: number;
  /** The player whose seat the entry names; null when it names none. */
  readonly by: Uid | null;
  /** The payload, when it decodes. */
  readonly action: GameAction | null;
  /** The server's time of the entry. */
  readonly at: number | null;
  /** ms since the entry before it, for move 1 since the later Ancient pick. */
  readonly dt: number | null;
  /** The digest its writer signed. */
  readonly h: string | null;
  /** The digest the game computes after it: null for a move it did not apply (for the failing one, see `computed`). */
  readonly ours: string | null;
  /** `ok`: replayed and checked; `fail`: the first failing check is this entry; `after`: not replayed. */
  readonly status: 'ok' | 'fail' | 'after';
  /** The game's events of the move (log lines, timeouts, the end): replayed moves only. */
  readonly events: readonly GameEvent[];
}

export type Support =
  /** The disputer's: what failed was written by its opponent. */
  | 'disputer'
  /** The opponent's: nothing failed, or what failed was the disputer's own record. */
  | 'opponent'
  /** Nobody's yet: the replay could not run to a decision, or what failed names nobody of the match. */
  | 'unclear';

/** One player's dispute against the replay. */
export interface DisputeCheck {
  readonly uid: Uid;
  readonly seq: number | null;
  readonly why: string | null;
  readonly at: number | null;
  readonly supports: Support;
  /** The replay finds what the dispute says: the same move and the same reason. */
  readonly agrees: boolean;
}

export interface ReplayModel {
  readonly mid: MatchId;
  readonly meta: MatchMeta | null;
  readonly mode: MatchMode | null;
  readonly verdict: Verdict;
  readonly handshake: HandshakeCheck | null;
  readonly start: StartState | null;
  readonly head: MatchHead | null;
  readonly result: MatchResult | null;
  /** Every log entry that was read, in seq order, the ones after a failure included. */
  readonly moves: readonly MoveRow[];
  /** The newest move whose state the replay has (0 is the start state); -1 when there is no start state. */
  readonly lastGood: number;
  /** The state after move `seq` (0: the start state) for 0 <= seq <= lastGood; null otherwise. */
  stateAt(seq: number): GameState | null;
  /** The digest of stateAt(seq); null where there is no state. */
  digestAt(seq: number): string | null;
  /**
   * When the failing check is a digest: the state the failing move leads to as the game computes
   * it, and that state's digest, which differs from the one its writer signed.
   */
  readonly computed: { readonly seq: number; readonly state: GameState; readonly digest: string } | null;
  /** Each dispute of the result, by uid. */
  readonly disputes: readonly DisputeCheck[];
  /** Whose account the replay supports for a dispute by `disputer`. */
  supports(disputer: Uid): Support;
}

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** The sentence for a match of another protocol version. */
export function versionRefusal(v: unknown): string {
  const played = typeof v === 'number' ? `This match was played with protocol version ${v}.` : 'This match names no protocol version.';
  return `${played} This build replays version ${PROTOCOL_VERSION} only, so it can't judge it.`;
}

export const MODEL_TEXT = {
  noMeta: "The match can't be read: it has no meta, or not one of a match.",
  noReveal: (who: string) => `The handshake did not finish: ${who} never revealed a secret, so there is no seed to replay from.`,
  noCommit: (who: string) => `The handshake did not finish: ${who} never committed, so there is no seed to replay from.`,
  noPicks: 'Both Ancients were never picked, so the game never started: there is nothing to replay.',
  noStart: (reason: string) => `The start state can't be built: ${reason}.`,
  gap: (last: number, head: number) => `The log stops after move ${last}, but its head is at move ${head}: a move is missing.`,
  reveal: (seat: 'a' | 'b') => `The reveal of player ${seat} does not hash to its commit.`,
  timers: "This match was played with other timers than this build's: its start doesn't match this build's start state, and it does match another build's. Judge it in a build with the players' timers.",
} as const;

function readMeta(v: unknown): MatchMeta | null {
  if (!isObject(v)) return null;
  const { a, b, at, mode } = v;
  if (!isUid(a) || !isUid(b) || a === b || num(at) === null) return null;
  if (!(MATCH_MODES as readonly unknown[]).includes(mode)) return null;
  return v as unknown as MatchMeta;
}

function readHead(v: unknown): MatchHead | null {
  return isObject(v) && num(v.seq) !== null ? (v as unknown as MatchHead) : null;
}

function readPick(v: unknown): { readonly d: AncientId; readonly at: number } | null {
  if (!isObject(v) || !(ANCIENT_IDS as readonly unknown[]).includes(v.d) || num(v.at) === null) return null;
  return { d: v.d as AncientId, at: v.at as number };
}

async function revealCheck(commit: unknown, reveal: unknown, provider: DigestProvider | null): Promise<RevealCheck> {
  if (!isObject(commit) || typeof commit.h !== 'string') return 'no-commit';
  if (!isObject(reveal)) return 'no-reveal';
  return (await revealMatchesCommit(reveal.s, commit.h, provider)) ? 'ok' : 'mismatch';
}

/** The limit sets a build can run on (net/limits.ts). */
const KNOWN_LIMITS: readonly Limits[] = [LIMITS, TEST_LIMITS, E2E_LIMITS];
/** What of the limits the replay depends on: the state's timers and the turn check's turnMs. */
const replayKey = (l: Limits): string => JSON.stringify([onlineGameConfig(l), l.turnMs]);
/** A fault at the start marker or at the first move's digest: what other timers than the players' give. */
const atTheStart = (m: ReplayModel): boolean =>
  m.verdict.kind === 'fault' && ((m.verdict.fault.why === 'start' && m.verdict.fault.seq === 0) || (m.verdict.fault.why === 'digest' && m.verdict.fault.seq === 1));

/**
 * Replays the match `input.match` as stored: never throws. Every answer it gives, a refusal
 * included, is a model; its `verdict` says what came out.
 *
 * The timers are part of the start state, so a match played on other limits than
 * `input.limits` fails at its start marker or its first digest, through nobody's fault.
 * When the match fails there, and it gets further on another limit set a build can run on,
 * the model refuses it instead of naming a player.
 */
export async function buildReplayModel(input: ReplayInput): Promise<ReplayModel> {
  const model = await judge(input);
  if (!atTheStart(model)) return model;
  for (const other of KNOWN_LIMITS) {
    if (replayKey(other) === replayKey(input.limits)) continue;
    const alt = await judge({ ...input, limits: other });
    if (alt.verdict.kind === 'refused' || (alt.verdict.kind === 'incomplete' && alt.lastGood < 1) || atTheStart(alt)) continue;
    const { mid, meta, head, result } = model;
    const draft: Draft = { mid, meta, head, result, log: logOf(input.match), handshake: model.handshake, start: null, states: [], digests: [], events: [], computed: null };
    return finish(draft, { kind: 'refused', reason: MODEL_TEXT.timers });
  }
  return model;
}

function logOf(match: unknown): unknown {
  return isObject(match) ? match.actions : undefined;
}

async function judge(input: ReplayInput): Promise<ReplayModel> {
  const provider = input.digestProvider === undefined ? webCryptoDigest() : input.digestProvider;
  const node = isObject(input.match) ? input.match : null;
  const meta = readMeta(node?.meta);
  const head = readHead(node?.head);
  const result = isObject(node?.result) ? (node.result as MatchResult) : null;
  const log = logOf(node);
  const draft: Draft = { mid: input.mid, meta, head, result, log, handshake: null, start: null, states: [], digests: [], events: [], computed: null };

  if (!meta) return finish(draft, { kind: 'refused', reason: MODEL_TEXT.noMeta });
  if (meta.v !== PROTOCOL_VERSION) return finish(draft, { kind: 'refused', reason: versionRefusal(meta.v) });

  try {
    // The handshake (§6.4): both commitments, then the seed.
    const setup = isObject(node!.setup) ? node!.setup : {};
    const part = (key: 'c' | 'r' | 'anc', uid: Uid): unknown => (isObject(setup[key]) ? (setup[key] as Raw)[uid] : undefined);
    const [a, b] = await Promise.all([
      revealCheck(part('c', meta.a), part('r', meta.a), provider),
      revealCheck(part('c', meta.b), part('r', meta.b), provider),
    ]);
    draft.handshake = { a, b, seed: null };
    for (const [seat, check] of [['a', a], ['b', b]] as const) {
      if (check !== 'mismatch') continue;
      const fault: Fault = { seq: 0, why: 'reveal', what: 'reveal', detail: MODEL_TEXT.reveal(seat), by: meta[seat] };
      return finish(draft, { kind: 'fault', fault });
    }
    for (const [seat, check] of [['a', a], ['b', b]] as const) {
      if (check === 'no-commit') return finish(draft, { kind: 'incomplete', reason: MODEL_TEXT.noCommit(`player ${seat}`) });
      if (check === 'no-reveal') return finish(draft, { kind: 'incomplete', reason: MODEL_TEXT.noReveal(`player ${seat}`) });
    }
    const reveals = setup.r as Raw;
    const seed = await deriveSeed((reveals[meta.a] as Raw).s as string, (reveals[meta.b] as Raw).s as string, input.mid, provider);
    draft.handshake = { a, b, seed };

    // The start state (§7), built by the game's code.
    const pa = readPick(part('anc', meta.a));
    const pb = readPick(part('anc', meta.b));
    if (!pa || !pb) return finish(draft, { kind: 'incomplete', reason: MODEL_TEXT.noPicks });
    const start = buildStartState({ mid: input.mid, meta, seed, picks: { [meta.a]: pa, [meta.b]: pb }, limits: input.limits });
    if (!start.ok) return finish(draft, { kind: 'incomplete', reason: MODEL_TEXT.noStart(start.reason) });
    draft.start = start;
    draft.states = [start.state];
    draft.digests = [start.digest];
    const marker = head ? checkStartMarker(start, head) : null;
    if (marker) return finish(draft, { kind: 'fault', fault: { ...marker, what: 'start', by: playerOf(meta, head!.by) } });

    // The log (§6.6), by the game's replay; then each state again, from the reducer, in memory.
    const claim = logClaim(readClaim(result?.claim));
    const r = replay(start.state, log, { startAt: start.at, limits: input.limits, head, claim });
    let state = start.state;
    for (const [i, move] of r.moves.entries()) {
      const next = applyAction(state, move.by, move.action, { now: move.at, online: true });
      if (!next.ok) throw new Error(`move ${move.seq} replays differently the second time: ${next.reason}`);
      state = next.state;
      draft.states.push(state);
      draft.events.push(r.events[i] ?? []);
    }
    draft.digests = [...r.digests];
    if (draft.states.length !== r.seq + 1 || stateDigest(state) !== r.digests[r.seq]) {
      throw new Error('the replay and the reducer disagree about the last state');
    }

    const f = r.finding;
    if (f) {
      const entry = entryAt(log, f.seq);
      // A failing head or claim belongs to a move that passed (the replay applied it); every other finding is the entry's own.
      const what: Fault['what'] = f.why === 'claim' ? 'claim' : f.why === 'toAct' && r.seq === f.seq ? 'head' : 'entry';
      const by = what === 'claim' ? playerOf(meta, claim?.by) : what === 'head' ? playerOf(meta, head?.by) : writerOf(meta, entry?.by);
      if (f.why === 'digest' && entry) draft.computed = computedAfter(draft.states[f.seq - 1], entry, by, f.seq);
      return finish(draft, { kind: 'fault', fault: { seq: f.seq, why: f.why, detail: f.detail, what, by } });
    }
    if (head && head.seq > r.seq) return finish(draft, { kind: 'incomplete', reason: MODEL_TEXT.gap(r.seq, head.seq) });
    if (claim && claim.seq !== r.seq) {
      // A claim of another move than the last: the game's own claim check, against the state at the claim's move when there is one.
      const at = draft.states[claim.seq!] ?? state;
      const bad = checkClaim(at, claim, head);
      if (bad) return finish(draft, { kind: 'fault', fault: { ...bad, what: 'claim', by: playerOf(meta, claim.by) } });
    }
    return finish(draft, { kind: 'clean', seq: r.seq, claim: claimKind(readClaim(result?.claim)) });
  } catch (e) {
    return finish(draft, { kind: 'incomplete', reason: `The replay stopped: ${e instanceof Error ? e.message : String(e)}` });
  }
}

interface Draft {
  readonly mid: MatchId;
  readonly meta: MatchMeta | null;
  readonly head: MatchHead | null;
  readonly result: MatchResult | null;
  readonly log: unknown;
  handshake: HandshakeCheck | null;
  start: StartState | null;
  /** states[seq], from the start state on. */
  states: GameState[];
  digests: string[];
  /** events[i] are those of move i + 1. */
  events: Array<readonly GameEvent[]>;
  computed: ReplayModel['computed'];
}

function readClaim(v: unknown): ResultClaim | null {
  return isObject(v) ? (v as unknown as ResultClaim) : null;
}

/** The claim that the log can check: one with a seq. Forfeits (noreveal, noancient) have none. */
function logClaim(claim: ResultClaim | null): ResultClaim | null {
  return claim && typeof claim.seq === 'number' ? claim : null;
}

function claimKind(claim: ResultClaim | null): 'checked' | 'forfeit' | 'none' {
  if (!claim) return 'none';
  return logClaim(claim) ? 'checked' : 'forfeit';
}

/** `uid` when it is a player of the match. */
function playerOf(meta: Pick<MatchMeta, 'a' | 'b'>, uid: unknown): Uid | null {
  return typeof uid === 'string' && otherPlayer(meta, uid) !== '' ? uid : null;
}

/** The player of the seat that an entry names as its writer. */
function writerOf(meta: Pick<MatchMeta, 'a' | 'b'> | null, seat: unknown): Uid | null {
  return meta && (seat === 'a' || seat === 'b') ? meta[seat] : null;
}

/**
 * The log's entries in seq order, read as replay() reads them: the `actions` node keyed by
 * actionKey(n), or [n, entry] pairs, where the first copy of a seq counts.
 */
function logEntries(log: unknown): Array<[number, unknown]> {
  if (!Array.isArray(log)) return actionEntries(log);
  const byN = new Map<number, unknown>();
  for (const pair of log as unknown[]) {
    if (!Array.isArray(pair) || !Number.isInteger(pair[0]) || byN.has(pair[0] as number)) continue;
    byN.set(pair[0] as number, pair[1]);
  }
  return [...byN.entries()].sort((x, y) => x[0] - y[0]);
}

function entryAt(log: unknown, seq: number): Raw | null {
  const found = logEntries(log).find(([n]) => n === seq)?.[1];
  return isObject(found) ? found : null;
}

/** What a move whose digest failed leads to, as the game computes it. */
function computedAfter(before: GameState | undefined, entry: Raw, by: Uid | null, seq: number): ReplayModel['computed'] {
  const decoded = decodeAction(entry.a);
  if (!before || !decoded.ok || by === null || num(entry.at) === null) return null;
  const next = applyAction(before, by, decoded.action, { now: entry.at as number, online: true });
  return next.ok ? { seq, state: next.state, digest: stateDigest(next.state) } : null;
}

function finish(d: Draft, verdict: Verdict): ReplayModel {
  const { meta } = d;
  const lastGood = d.states.length - 1;
  const fault = verdict.kind === 'fault' ? verdict.fault : null;
  const moves: MoveRow[] = [];
  let prevAt: number | null = d.start?.at ?? null;
  for (const [n, raw] of logEntries(d.log)) {
    const entry = isObject(raw) ? raw : {};
    const decoded = decodeAction(entry.a);
    const at = num(entry.at);
    const replayed = n >= 1 && n <= lastGood;
    const failed = fault?.what === 'entry' && fault.seq === n;
    moves.push({
      seq: n,
      by: writerOf(meta, entry.by),
      action: decoded.ok ? decoded.action : null,
      at,
      dt: at !== null && prevAt !== null ? at - prevAt : null,
      h: text(entry.h),
      ours: replayed ? d.digests[n] ?? null : failed && d.computed ? d.computed.digest : null,
      status: replayed ? 'ok' : failed ? 'fail' : 'after',
      events: replayed ? d.events[n - 1] ?? [] : [],
    });
    prevAt = at;
  }
  const supports = (disputer: Uid): Support => {
    if (!meta || otherPlayer(meta, disputer) === '') return 'unclear';
    if (verdict.kind === 'clean') return 'opponent';
    if (verdict.kind !== 'fault' || verdict.fault.by === null) return 'unclear';
    return verdict.fault.by === disputer ? 'opponent' : 'disputer';
  };
  const disputes: DisputeCheck[] = [];
  const raw = d.result?.dispute;
  if (meta && isObject(raw)) {
    for (const uid of [meta.a, meta.b]) {
      const one = raw[uid];
      if (!isObject(one)) continue;
      const seq = num(one.seq);
      const why = text(one.why);
      disputes.push({
        uid,
        seq,
        why,
        at: num(one.at),
        supports: supports(uid),
        agrees: fault !== null && fault.seq === seq && fault.why === why,
      });
    }
  }
  const states = d.states;
  return {
    mid: d.mid,
    meta,
    mode: meta?.mode ?? null,
    verdict,
    handshake: d.handshake,
    start: d.start,
    head: d.head,
    result: d.result,
    moves,
    lastGood,
    stateAt: (seq) => (Number.isInteger(seq) && seq >= 0 && seq <= lastGood ? states[seq] : null),
    digestAt: (seq) => (Number.isInteger(seq) && seq >= 0 && seq <= lastGood ? d.digests[seq] ?? null : null),
    computed: d.computed,
    disputes,
    supports,
  };
}
