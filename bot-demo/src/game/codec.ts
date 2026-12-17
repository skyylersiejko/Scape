// Serialising game state (Phase 0, design D3 §2.8).
//
// canonicalJson is the one byte-exact text form of a value. The digest hashes it, so
// two clients holding equal states compute equal digests. encodeState/decodeState turn
// a state into text and back, for local saves, fixtures and debug snapshots; online
// play sends actions, never states.
import type { CombatStep, GamePhase, GameState, PendingKind } from '../types';
import { CARD_DEFS } from './constants';
import { sanitizeGameState, stripUndefined } from './engine';
import { isRngState } from './rng';

export { stripUndefined };

/**
 * Stable JSON text for plain data (objects, arrays, strings, numbers, booleans, null):
 *
 * - object keys are sorted by UTF-16 code unit (the default `Array.prototype.sort`);
 * - object properties whose value is `undefined` or `null` are left out. RTDB stores
 *   neither, and the engine treats a null field like a missing one, so a state and its
 *   RTDB round trip give the same text. Empty arrays and objects are kept: they can
 *   carry meaning (an open priority window over an empty stack);
 * - inside arrays, `undefined`, `null` and holes are written as `null`, as JSON.stringify does;
 * - strings and numbers are written by JSON.stringify, so non-finite numbers become `null`;
 * - functions and symbols count as `undefined`; there is no whitespace.
 *
 * Throws TypeError for a bigint, as JSON.stringify does.
 */
export function canonicalJson(value: unknown): string {
  return write(value) ?? 'null';
}

function write(v: unknown): string | undefined {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'string':
      return JSON.stringify(v);
    case 'number':
      return Number.isFinite(v) ? JSON.stringify(v) : 'null';
    case 'boolean':
      return v ? 'true' : 'false';
    case 'bigint':
      throw new TypeError('canonicalJson: a bigint has no JSON form');
    case 'object':
      break;
    default:
      return undefined; // undefined, function, symbol
  }
  if (Array.isArray(v)) {
    const items: string[] = [];
    for (let i = 0; i < v.length; i++) items.push(write(v[i]) ?? 'null');
    return `[${items.join(',')}]`;
  }
  const obj = v as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(obj).sort()) {
    const item = obj[key];
    if (item === null) continue;
    const text = write(item);
    if (text !== undefined) parts.push(`${JSON.stringify(key)}:${text}`);
  }
  return `{${parts.join(',')}}`;
}

/** A state as text: its canonical JSON. decodeState reads it back. */
export function encodeState(state: GameState): string {
  return canonicalJson(state);
}

export type DecodeResult = { ok: true; state: GameState } | { ok: false; reason: string };

/**
 * Reads a state from encodeState's text, a JSON.parse result or an RTDB snapshot value:
 * parse (text only), stripUndefined, sanitizeGameState (restores what RTDB and
 * canonicalJson leave out, adds rng/nextId to states from before Phase 0), then
 * validateGameState. Never throws; `reason` names the first problem found.
 * decodeState(encodeState(s)) has the same digest as s for every state the engine makes.
 */
export function decodeState(input: unknown): DecodeResult {
  let raw = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch {
      return { ok: false, reason: 'not valid JSON' };
    }
  }
  if (!isObject(raw)) return { ok: false, reason: 'state: not an object' };
  try {
    const state = sanitizeGameState(stripUndefined(raw) as unknown as GameState);
    const problem = validateGameState(state);
    return problem === null ? { ok: true, state } : { ok: false, reason: problem };
  } catch (e) {
    return { ok: false, reason: `unreadable state (${e instanceof Error ? e.message : String(e)})` };
  }
}

// ─── Validation ──────────────────────────────────────────────────────────────

class Invalid extends Error {}

function fail(path: string, problem: string): never {
  throw new Invalid(`${path}: ${problem}`);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** RTDB and canonicalJson treat null like a missing field, and so does validation. */
function absent(v: unknown): v is null | undefined {
  return v === null || v === undefined;
}

function has(table: object, key: unknown): boolean {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key);
}

// Records keyed by every member of a union, so the compiler keeps them complete.
const PHASES: Record<GamePhase, true> = { replenish: true, draw: true, play1: true, combat: true, play2: true, end: true };
const COMBAT_STEPS: Record<CombatStep, true> = {
  none: true, pre: true, attackers: true, blocks: true, 'pre-damage': true, damage: true,
};
const PENDING_KINDS: Record<PendingKind, true> = {
  pregame: true, discard: true, finalBlow: true, damageChoice: true, blocks: true, stack: true, predamage: true,
  early: true, respond: true, main: true,
};
const POPUP_TYPES = { info: true, warning: true, success: true };

const NUMBER_FIELDS = [
  'startedAt', 'turnNumber', 'p1LandscapesThisTurn', 'p2LandscapesThisTurn',
  'p1ConsecutiveTurnsNoLandscape', 'p2ConsecutiveTurnsNoLandscape', 'p1ConsecutiveTurnsNoSpell',
  'p2ConsecutiveTurnsNoSpell', 'p1FieldOfImaginationSacCount', 'p2FieldOfImaginationSacCount',
  'p1TurnCount', 'p2TurnCount', 'p1Rank', 'p2Rank', 'seq',
] as const satisfies ReadonlyArray<keyof GameState>;

const ZONES = ['hand', 'deck', 'battlefield', 'limbo', 'yard', 'exile', 'ritualZone'] as const;

function obj(v: unknown, path: string): Record<string, unknown> {
  if (!isObject(v)) fail(path, 'not an object');
  return v;
}

function list(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) fail(path, 'not a list');
  return v;
}

function str(v: unknown, path: string, nonEmpty = false): string {
  if (typeof v !== 'string' || (nonEmpty && v === '')) fail(path, nonEmpty ? 'not a non-empty string' : 'not a string');
  return v;
}

function num(v: unknown, path: string, min = -Infinity): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min) fail(path, `not a finite number${min > -Infinity ? ` >= ${min}` : ''}`);
  return v;
}

function int(v: unknown, path: string, min = 0): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) fail(path, `not a whole number >= ${min}`);
  return v;
}

function bool(v: unknown, path: string): boolean {
  if (typeof v !== 'boolean') fail(path, 'not a boolean');
  return v;
}

const COUNTER_ID = /^c(\d{1,15})$/;

/** Every card and stack-entry id seen, which must be unique, and one past the highest c<n>. */
class IdBook {
  private readonly seen = new Set<string>();
  floor = 0;
  add(id: string, path: string): void {
    if (this.seen.has(id)) fail(path, `duplicate id "${id}"`);
    this.seen.add(id);
    const m = COUNTER_ID.exec(id);
    if (m) this.floor = Math.max(this.floor, Number(m[1]) + 1);
  }
}

function cardDef(v: unknown, path: string): void {
  if (!has(CARD_DEFS, str(v, path))) fail(path, `unknown card ${JSON.stringify(v)}`);
}

function card(v: unknown, path: string, ids: IdBook): void {
  const c = obj(v, path);
  ids.add(str(c.id, `${path}.id`, true), `${path}.id`);
  cardDef(c.defId, `${path}.defId`);
  bool(c.exhausted, `${path}.exhausted`);
  num(c.counters, `${path}.counters`);
  str(c.owner, `${path}.owner`, true);
  if (!absent(c.summonedThisTurn)) bool(c.summonedThisTurn, `${path}.summonedThisTurn`);
}

function player(v: unknown, path: string, uid: string, ids: IdBook): void {
  const p = obj(v, path);
  if (p.uid !== uid) fail(`${path}.uid`, `not ${JSON.stringify(uid)}`);
  num(p.willPower, `${path}.willPower`);
  for (const zone of ZONES) list(p[zone], `${path}.${zone}`).forEach((c, i) => card(c, `${path}.${zone}[${i}]`, ids));
  if (!absent(p.ancient)) card(p.ancient, `${path}.ancient`, ids);
  list(p.attackers, `${path}.attackers`).forEach((a, i) => str(a, `${path}.attackers[${i}]`, true));
  for (const [k, blocked] of Object.entries(obj(p.blockers, `${path}.blockers`))) str(blocked, `${path}.blockers.${k}`, true);
  bool(p.ready, `${path}.ready`);
  num(p.landscapeCountThisTurn, `${path}.landscapeCountThisTurn`);
  if (!absent(p.needsNewAncient)) bool(p.needsNewAncient, `${path}.needsNewAncient`);
  num(p.igniteBoost, `${path}.igniteBoost`);
}

/**
 * Checks that `state` has the shape the engine expects: field types, known phases and
 * card definitions, players where uids belong, unique card and stack-entry ids, a
 * well-formed `rng`, and a `nextId` above every `c<n>` id. Optional fields may be
 * missing or null. Unknown extra fields are allowed. Returns null when the state is
 * valid, otherwise the first problem as "path: problem". Never throws.
 */
export function validateGameState(state: unknown): string | null {
  try {
    check(state);
    return null;
  } catch (e) {
    return e instanceof Invalid ? e.message : `state: unreadable (${e instanceof Error ? e.message : String(e)})`;
  }
}

function check(state: unknown): void {
  const s = obj(state, 'state');
  str(s.id, 'id');
  const p1 = str(s.player1, 'player1', true);
  const p2 = str(s.player2, 'player2', true);
  if (p1 === p2) fail('player2', 'same as player1');
  const isPlayer = (v: unknown, path: string): void => {
    if (v !== p1 && v !== p2) fail(path, `not a player: ${JSON.stringify(v)}`);
  };
  isPlayer(s.currentTurn, 'currentTurn');
  isPlayer(s.priorityPlayer, 'priorityPlayer');
  if (!has(PHASES, s.phase)) fail('phase', `unknown phase ${JSON.stringify(s.phase)}`);
  if (!has(COMBAT_STEPS, s.combatStep)) fail('combatStep', `unknown step ${JSON.stringify(s.combatStep)}`);
  for (const key of NUMBER_FIELDS) num(s[key], key);

  const ids = new IdBook();
  player(s.p1State, 'p1State', p1, ids);
  player(s.p2State, 'p2State', p2, ids);
  list(s.stack, 'stack').forEach((v, i) => {
    const path = `stack[${i}]`;
    const e = obj(v, path);
    ids.add(str(e.id, `${path}.id`, true), `${path}.id`);
    str(e.cardInstanceId, `${path}.cardInstanceId`, true);
    cardDef(e.cardDefId, `${path}.cardDefId`);
    isPlayer(e.playerId, `${path}.playerId`);
    if (!absent(e.target)) str(e.target, `${path}.target`, true);
  });
  list(s.log, 'log').forEach((line, i) => str(line, `log[${i}]`));
  list(s.stackHistoryPlays, 'stackHistoryPlays').forEach((v, i) => {
    const h = obj(v, `stackHistoryPlays[${i}]`);
    cardDef(h.defId, `stackHistoryPlays[${i}].defId`);
    isPlayer(h.playerId, `stackHistoryPlays[${i}].playerId`);
  });

  if (!absent(s.winner)) isPlayer(s.winner, 'winner');
  if (!absent(s.stackWarPlayer)) isPlayer(s.stackWarPlayer, 'stackWarPlayer');
  if (!absent(s.pendingRitualPopup)) str(s.pendingRitualPopup, 'pendingRitualPopup');
  if (!absent(s.pendingRitualTarget)) {
    const t = obj(s.pendingRitualTarget, 'pendingRitualTarget');
    str(t.ritualName, 'pendingRitualTarget.ritualName', true);
    isPlayer(t.uid, 'pendingRitualTarget.uid');
    if (!absent(t.igniteBoost)) num(t.igniteBoost, 'pendingRitualTarget.igniteBoost');
  }
  if (!absent(s.stackPassedOnce)) bool(s.stackPassedOnce, 'stackPassedOnce');
  if (!absent(s.stackPassPriority)) {
    const w = obj(s.stackPassPriority, 'stackPassPriority');
    for (const key of ['stackOrder', 'passOrder'] as const) {
      for (const [k, pos] of Object.entries(obj(w[key], `stackPassPriority.${key}`))) int(pos, `stackPassPriority.${key}.${k}`, 1);
    }
  }
  if (!absent(s.pendingDamageChoice)) bool(s.pendingDamageChoice, 'pendingDamageChoice');
  if (!absent(s.finalBlow)) {
    const f = obj(s.finalBlow, 'finalBlow');
    isPlayer(f.uid, 'finalBlow.uid');
    bool(f.both, 'finalBlow.both');
  }
  if (!absent(s.globalPopup)) {
    const g = obj(s.globalPopup, 'globalPopup');
    str(g.message, 'globalPopup.message');
    if (!absent(g.type) && !has(POPUP_TYPES, g.type)) fail('globalPopup.type', `unknown type ${JSON.stringify(g.type)}`);
  }

  // Phase 0 fields.
  if (!absent(s.rng) && !isRngState(s.rng)) fail('rng', 'not four unsigned 32-bit integers');
  if (!absent(s.nextId)) {
    const n = int(s.nextId, 'nextId');
    if (n < ids.floor) fail('nextId', `${n} would reuse an id (the highest is c${ids.floor - 1})`);
  }
  if (!absent(s.started)) bool(s.started, 'started');
  if (!absent(s.deadline)) {
    const d = obj(s.deadline, 'deadline');
    list(d.actors, 'deadline.actors').forEach((a, i) => isPlayer(a, `deadline.actors[${i}]`));
    if (!has(PENDING_KINDS, d.kind)) fail('deadline.kind', `unknown kind ${JSON.stringify(d.kind)}`);
    num(d.at, 'deadline.at');
    for (const key of ['since', 'windowAt'] as const) if (!absent(d[key])) num(d[key], `deadline.${key}`);
    if (!absent(d.acted) && d.acted !== true) fail('deadline.acted', 'neither absent nor true');
  }
  if (!absent(s.pendingDiscard)) {
    const d = obj(s.pendingDiscard, 'pendingDiscard');
    isPlayer(d.uid, 'pendingDiscard.uid');
    int(d.n, 'pendingDiscard.n', 1);
  }
  if (!absent(s.timeouts)) {
    for (const [uid, count] of Object.entries(obj(s.timeouts, 'timeouts'))) {
      isPlayer(uid, `timeouts.${uid}`);
      int(count, `timeouts.${uid}`);
    }
  }
  if (!absent(s.endReason)) str(s.endReason, 'endReason');
  if (!absent(s.aborted)) str(obj(s.aborted, 'aborted').why, 'aborted.why');
  if (!absent(s.cfg)) {
    const c = obj(s.cfg, 'cfg');
    int(c.afkLimit, 'cfg.afkLimit');
    bool(c.strictWasp, 'cfg.strictWasp');
    const t = obj(c.timers, 'cfg.timers');
    for (const key of ['priority', 'blocks', 'early', 'pregame'] as const) num(t[key], `cfg.timers.${key}`, 0);
    num(c.abandonMs, 'cfg.abandonMs', 0);
    for (const key of ['windowMs', 'windowShownMs'] as const) if (!absent(c[key])) num(c[key], `cfg.${key}`, 0);
  }
  if (!absent(s.v)) num(s.v, 'v');
}
