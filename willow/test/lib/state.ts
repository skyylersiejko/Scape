// The shape of a game's state, written down a second time: what the types say and what
// they can't (the players where uids belong, every id once, a counter above them all).
// The fuzz games check every state with it (test/fuzz/lib/invariants.ts).
import type { ClockConfig, CombatStep, GamePhase, GameState, PendingKind } from '../../src/types';
import { CARD_DEFS } from '../../src/game/constants';
import { canonicalJson } from '../../src/game/digest';

/** A state written as canonical JSON and read back: its keys are sorted, its null and undefined fields gone. */
export function throughJson(state: GameState): GameState {
  return JSON.parse(canonicalJson(state)) as GameState;
}

class Invalid extends Error {}

function fail(path: string, problem: string): never {
  throw new Invalid(`${path}: ${problem}`);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** The game treats a null field like a missing one, and so does this check. */
function absent(v: unknown): v is null | undefined {
  return v === null || v === undefined;
}

function has(table: object, key: unknown): boolean {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key);
}

// Records keyed by every member of a union, so the compiler keeps them complete.
const PHASES: Record<GamePhase, true> = { replenish: true, draw: true, play1: true, combat: true, play2: true, end: true };
const COMBAT_STEPS: Record<CombatStep, true> = { none: true, pre: true, attackers: true, attacked: true, blocks: true, 'pre-damage': true, after: true };
const PENDING_KINDS: Record<PendingKind, true> = {
  pregame: true, discard: true, recycle: true, newAncient: true, finalBlow: true, damageChoice: true, blocks: true, stack: true, predamage: true,
  early: true, respond: true, main: true,
};
const CLOCK_CONFIG: Record<keyof ClockConfig, true> = {
  delayMs: true, turnMs: true, answerMs: true, ropeMs: true, extraMs: true, extraMax: true, quickTurns: true, addedMs: true, idleMs: true, gameMs: true,
};

const NUMBER_FIELDS = [
  'startedAt', 'turnNumber', 'p1LandscapesThisTurn', 'p2LandscapesThisTurn',
  'p1FieldOfImaginationSacCount', 'p2FieldOfImaginationSacCount', 'p1TurnCount', 'p2TurnCount', 'seq',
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

const isU32 = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 2 ** 32;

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
}

function player(v: unknown, path: string, uid: string, ids: IdBook): void {
  const p = obj(v, path);
  if (p.uid !== uid) fail(`${path}.uid`, `not ${JSON.stringify(uid)}`);
  num(p.willPower, `${path}.willPower`);
  for (const zone of ZONES) list(p[zone], `${path}.${zone}`).forEach((c, i) => card(c, `${path}.${zone}[${i}]`, ids));
  if (!absent(p.ancient)) card(p.ancient, `${path}.ancient`, ids);
  list(p.attackers, `${path}.attackers`).forEach((a, i) => str(a, `${path}.attackers[${i}]`, true));
  for (const [k, blocked] of Object.entries(obj(p.blockers, `${path}.blockers`))) str(blocked, `${path}.blockers.${k}`, true);
  if (!absent(p.needsNewAncient)) bool(p.needsNewAncient, `${path}.needsNewAncient`);
  list(p.castThisTurn, `${path}.castThisTurn`).forEach((d, i) => cardDef(d, `${path}.castThisTurn[${i}]`));
  int(p.turnsWithoutLandscape, `${path}.turnsWithoutLandscape`);
  int(p.turnsWithoutCast, `${path}.turnsWithoutCast`);
  bool(p.hadLandscape, `${path}.hadLandscape`);
  int(p.landscapesPlayed, `${path}.landscapesPlayed`);
}

/**
 * Null when `state` has the shape the engine expects, otherwise its first problem as
 * "path: problem": field types, known phases and cards, players where uids belong, no id
 * twice, a well-formed `rng`, and a `nextId` above every `c<n>` id. Optional fields may be
 * missing or null; fields it doesn't know are allowed. Never throws.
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
    int(e.paid, `${path}.paid`);
    if (!absent(e.target)) str(e.target, `${path}.target`, true);
    if (!absent(e.studied) && e.studied !== true) fail(`${path}.studied`, 'neither absent nor true');
  });
  list(s.log, 'log').forEach((line, i) => str(line, `log[${i}]`));
  list(s.stackHistoryPlays, 'stackHistoryPlays').forEach((v, i) => {
    const path = `stackHistoryPlays[${i}]`;
    const h = obj(v, path);
    str(h.id, `${path}.id`, true);
    cardDef(h.defId, `${path}.defId`);
    isPlayer(h.playerId, `${path}.playerId`);
    int(h.paid, `${path}.paid`);
    for (const key of ['target', 'takenBy'] as const) if (!absent(h[key])) str(h[key], `${path}.${key}`, true);
    if (!absent(h.asked) && h.asked !== true) fail(`${path}.asked`, 'neither absent nor true');
  });

  if (!absent(s.winner)) isPlayer(s.winner, 'winner');
  if (!absent(s.stackWarPlayer)) isPlayer(s.stackWarPlayer, 'stackWarPlayer');
  if (!absent(s.mistTurn)) int(s.mistTurn, 'mistTurn', 1);
  if (!absent(s.pendingRitualPopup)) str(s.pendingRitualPopup, 'pendingRitualPopup');
  if (!absent(s.pendingRitualTarget)) {
    const t = obj(s.pendingRitualTarget, 'pendingRitualTarget');
    str(t.ritualName, 'pendingRitualTarget.ritualName', true);
    isPlayer(t.uid, 'pendingRitualTarget.uid');
    if (!absent(t.igniteBoost)) num(t.igniteBoost, 'pendingRitualTarget.igniteBoost');
  }
  if (!absent(s.pendingRecycle)) isPlayer(obj(s.pendingRecycle, 'pendingRecycle').uid, 'pendingRecycle.uid');
  if (!absent(s.passedBy)) isPlayer(s.passedBy, 'passedBy');
  if (!absent(s.pendingDamageChoice)) bool(s.pendingDamageChoice, 'pendingDamageChoice');
  if (!absent(s.damageMode) && s.damageMode !== 'additive' && s.damageMode !== 'multiplicative') fail('damageMode', `unknown mode ${JSON.stringify(s.damageMode)}`);
  if (!absent(s.finalBlow)) {
    const f = obj(s.finalBlow, 'finalBlow');
    isPlayer(f.uid, 'finalBlow.uid');
    bool(f.both, 'finalBlow.both');
  }

  const rng = list(s.rng, 'rng');
  if (rng.length !== 4 || !rng.every(isU32)) fail('rng', 'not four unsigned 32-bit integers');
  const n = int(s.nextId, 'nextId');
  if (n < ids.floor) fail('nextId', `${n} would reuse an id (the highest is c${ids.floor - 1})`);
  if (!absent(s.started)) bool(s.started, 'started');
  if (!absent(s.deadline)) {
    const d = obj(s.deadline, 'deadline');
    list(d.actors, 'deadline.actors').forEach((a, i) => isPlayer(a, `deadline.actors[${i}]`));
    if (!has(PENDING_KINDS, d.kind)) fail('deadline.kind', `unknown kind ${JSON.stringify(d.kind)}`);
    num(d.at, 'deadline.at');
    for (const key of ['since', 'from'] as const) if (!absent(d[key])) num(d[key], `deadline.${key}`);
  }
  if (!absent(s.clocks)) {
    const clocks = obj(s.clocks, 'clocks');
    for (const uid of Object.keys(clocks)) isPlayer(uid, `clocks.${uid}`);
    for (const uid of [p1, p2]) {
      const path = `clocks.${uid}`;
      const c = obj(clocks[uid], path);
      for (const key of ['used', 'length', 'game', 'idle'] as const) num(c[key], `${path}.${key}`, 0);
      if ((c.used as number) > (c.length as number)) fail(`${path}.used`, 'more than the length');
      bool(c.rope, `${path}.rope`);
      for (const key of ['quick', 'extra'] as const) int(c[key], `${path}.${key}`);
    }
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
    num(c.pregameMs, 'cfg.pregameMs', 0);
    const clock = obj(c.clock, 'cfg.clock');
    for (const key of Object.keys(CLOCK_CONFIG)) num(clock[key], `cfg.clock.${key}`, 0);
  }
}
