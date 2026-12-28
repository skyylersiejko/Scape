// Strict validation and canonical JSON for GameAction values.
// Spec: docs/multiplayer/CONTRACT.md, "Action vocabulary and encoding".
//
// parseAction accepts exactly the action shapes of ./types: the allowed
// keys and nothing else, value types, card id and uid formats, Ancient ids,
// enums, id lists of 1 to ACTION_MAX_IDS distinct ids, and a canonical
// encoding of at most LIMITS.actionMaxLen characters. It returns a fresh,
// normalised copy (keys in canonical order, optional keys that were undefined
// dropped) and never throws. Game legality is the reducer's job, not this one.
import type { ActionType, GameAction } from './types';
import { ANCIENTS } from '../constants';
import {
  ACTION_MAX_IDS,
  CARD_ID_RE,
  EVOLVE_MAX_WP,
  LEGACY_CARD_ID_RE,
  LIMITS,
  UID_RE,
} from '../../net/contract';

export type ParseResult = { ok: true; action: GameAction } | { ok: false; reason: string };

type Checked = { ok: true; value: unknown } | { ok: false; reason: string };
type Check = (value: unknown, key: string) => Checked;
interface Shape {
  readonly req: Readonly<Record<string, Check>>;
  readonly opt: Readonly<Record<string, Check>>;
}

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const pass = (value: unknown): Checked => ({ ok: true, value });
const fail = (reason: string): Checked => ({ ok: false, reason });
const clip = (s: string): string => (s.length > 24 ? `${s.slice(0, 24)}…` : s);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** A card instance id: c<n>, or one of the two other forms (LEGACY_CARD_ID_RE). */
export function isCardId(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 64 && (CARD_ID_RE.test(v) || LEGACY_CARD_ID_RE.test(v));
}

/** A target: 'opponent', a player uid or a card id. */
export function isTarget(v: unknown): v is string {
  return typeof v === 'string' && (v === 'opponent' || isCardId(v) || UID_RE.test(v));
}

const ANCIENT_SET: ReadonlySet<string> = new Set(ANCIENTS);

const cardId: Check = (v, k) => (isCardId(v) ? pass(v) : fail(`bad ${k}`));
const target: Check = (v, k) => (isTarget(v) ? pass(v) : fail(`bad ${k}`));
const ancientId: Check = (v, k) => (typeof v === 'string' && ANCIENT_SET.has(v) ? pass(v) : fail(`bad ${k}`));
const bool: Check = (v, k) => (typeof v === 'boolean' ? pass(v) : fail(`bad ${k}`));
const damageMode: Check = (v, k) => (v === 'additive' || v === 'multiplicative' ? pass(v) : fail(`bad ${k}`));
const willPower: Check = (v, k) =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= EVOLVE_MAX_WP ? pass(v === 0 ? 0 : v) : fail(`bad ${k}`);

/** A list of min..max distinct card ids. */
function idList(min: number, max: number): Check {
  return (v, k) => {
    if (!Array.isArray(v)) return fail(`bad ${k}`);
    const n = v.length;
    if (n < min || n > max) return fail(`bad ${k} length`);
    const out: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < n; i++) {
      const id: unknown = v[i];
      if (!isCardId(id)) return fail(`bad ${k}[${i}]`);
      if (seen.has(id)) return fail(`duplicate ${k}[${i}]`);
      seen.add(id);
      out.push(id);
    }
    return pass(out);
  };
}

/** declareBlockers pairs: [blocker, attacker], 1..ACTION_MAX_IDS, each blocker once. */
const blockPairs: Check = (v, k) => {
  if (!Array.isArray(v)) return fail(`bad ${k}`);
  const n = v.length;
  if (n < 1 || n > ACTION_MAX_IDS) return fail(`bad ${k} length`);
  const out: Array<[string, string]> = [];
  const blockers = new Set<string>();
  for (let i = 0; i < n; i++) {
    const pair: unknown = v[i];
    if (!Array.isArray(pair) || pair.length !== 2) return fail(`bad ${k}[${i}]`);
    const blocker: unknown = pair[0];
    const attacker: unknown = pair[1];
    if (!isCardId(blocker) || !isCardId(attacker) || blocker === attacker) return fail(`bad ${k}[${i}]`);
    if (blockers.has(blocker)) return fail(`duplicate ${k}[${i}]`);
    blockers.add(blocker);
    out.push([blocker, attacker]);
  }
  return pass(out);
};

/**
 * Reads an object with exactly the allowed keys. Keys whose value is undefined
 * count as absent (JSON drops them). Returns the present values by key.
 */
function readKeys(
  raw: Record<string, unknown>,
  req: Readonly<Record<string, Check>>,
  opt: Readonly<Record<string, Check>>,
  skip: string,
): { ok: true; values: Record<string, unknown> } | { ok: false; reason: string } {
  const keys = Object.keys(raw);
  if (keys.length > 8) return { ok: false, reason: 'too many keys' };
  const values: Record<string, unknown> = {};
  for (const key of keys) {
    if (key === skip) continue;
    const check = hasOwn(req, key) ? req[key] : hasOwn(opt, key) ? opt[key] : undefined;
    if (!check) return { ok: false, reason: `unexpected key ${clip(key)}` };
    const value = raw[key];
    if (value === undefined) continue;
    const r = check(value, key);
    if (!r.ok) return r;
    values[key] = r.value;
  }
  for (const key of Object.keys(req)) {
    if (!hasOwn(values, key)) return { ok: false, reason: `missing ${key}` };
  }
  return { ok: true, values };
}

/** Wasp's alternate cost: {k:'discard', cardId}, {k:'extraLandscape'} or {k:'sacrificeLandscape'}. */
const waspPay: Check = (v, k) => {
  if (!isPlainObject(v) || !hasOwn(v, 'k')) return fail(`bad ${k}`);
  const kind = v.k;
  if (kind === 'extraLandscape' || kind === 'sacrificeLandscape') {
    const r = readKeys(v, {}, {}, 'k');
    return r.ok ? pass({ k: kind }) : fail(`bad ${k}: ${r.reason}`);
  }
  if (kind === 'discard') {
    const r = readKeys(v, { cardId }, {}, 'k');
    return r.ok ? pass({ cardId: r.values.cardId, k: 'discard' }) : fail(`bad ${k}: ${r.reason}`);
  }
  return fail(`bad ${k}.k`);
};

const EMPTY: Shape = { req: {}, opt: {} };
const ids = idList(1, ACTION_MAX_IDS);

/** Exact shapes, one per action type (the mapped type forces them all). */
const SHAPES: { readonly [K in ActionType]: Shape } = {
  selectAncient: { req: { defId: ancientId }, opt: {} },
  reselectAncient: { req: { defId: ancientId }, opt: {} },
  advancePhase: EMPTY,
  endTurn: EMPTY,
  passPriority: EMPTY,
  playCard: { req: { cardId }, opt: { target, pay: waspPay } },
  declareAttackers: { req: { cardIds: ids, on: bool }, opt: {} },
  declareBlockers: { req: { pairs: blockPairs }, opt: {} },
  withdrawBlockers: { req: { cardIds: ids }, opt: {} },
  finishBlocks: EMPTY,
  chooseDamageMode: { req: { mode: damageMode }, opt: {} },
  useAncient: { req: {}, opt: { target } },
  recycle: { req: { cardId }, opt: {} },
  exileCancel: { req: { cardId }, opt: {} },
  sacrificeLandscape: { req: { cardId }, opt: {} },
  ritualAdd: { req: { cardId }, opt: {} },
  ritualRemove: { req: { cardId }, opt: {} },
  ritualDraw: EMPTY,
  ritualForm: EMPTY,
  resolveRitualTarget: { req: { target }, opt: {} },
  cancelRitualTarget: EMPTY,
  cultivate: { req: { yardBeingId: cardId, sacrificeIds: ids }, opt: {} },
  study: { req: { yardSpellId: cardId, sacrificeIds: ids }, opt: { target } },
  evolve: { req: { wp: willPower, landscapeId: cardId }, opt: {} },
  nourish: { req: { beingId: cardId, yardLandscapeId: cardId }, opt: {} },
  lastBreath: EMPTY,
  sacAncientAndLandscapes: { req: { landscapeIds: idList(2, 2) }, opt: {} },
  discard: { req: { cardId }, opt: {} },
  discardThree: { req: { cardIds: idList(3, 3) }, opt: {} },
  concede: EMPTY,
  claimTimeout: EMPTY,
  claimAbandon: EMPTY,
};

/** Checks across fields that no legal action can violate. */
function crossCheck(t: ActionType, v: Record<string, unknown>): string | null {
  switch (t) {
    case 'playCard': {
      const pay = v.pay as { cardId?: string } | undefined;
      return pay && pay.cardId === v.cardId ? 'pay.cardId is the played card' : null;
    }
    case 'cultivate':
      return (v.sacrificeIds as string[]).includes(v.yardBeingId as string) ? 'yardBeingId is sacrificed' : null;
    case 'study':
      return (v.sacrificeIds as string[]).includes(v.yardSpellId as string) ? 'yardSpellId is sacrificed' : null;
    case 'nourish':
      return v.beingId === v.yardLandscapeId ? 'beingId equals yardLandscapeId' : null;
    default:
      return null;
  }
}

function parseInner(raw: unknown): ParseResult {
  if (!isPlainObject(raw)) return { ok: false, reason: 'not an object' };
  if (!hasOwn(raw, 't')) return { ok: false, reason: 'missing t' };
  const t = raw.t;
  if (typeof t !== 'string' || !hasOwn(SHAPES, t)) return { ok: false, reason: 'unknown action type' };
  const type = t as ActionType;
  const shape = SHAPES[type];
  const r = readKeys(raw, shape.req, shape.opt, 't');
  if (!r.ok) return r;
  const cross = crossCheck(type, r.values);
  if (cross) return { ok: false, reason: cross };
  // Canonical key order: t first, then the rest sorted, so JSON.stringify of
  // the result equals encodeAction of it.
  const out: Record<string, unknown> = { t: type };
  for (const key of Object.keys(r.values).sort()) out[key] = r.values[key];
  const action = out as unknown as GameAction;
  if (encodeAction(action).length > LIMITS.actionMaxLen) return { ok: false, reason: 'too long' };
  return { ok: true, action };
}

/** Validates an action from the network or the UI. Never throws. */
export function parseAction(raw: unknown): ParseResult {
  try {
    return parseInner(raw);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
}

function canon(v: unknown, depth: number): string {
  if (depth > 8) return 'null';
  if (Array.isArray(v)) {
    const parts: string[] = [];
    for (let i = 0; i < v.length; i++) parts.push(v[i] === undefined ? 'null' : canon(v[i], depth + 1));
    return `[${parts.join(',')}]`;
  }
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const parts: string[] = [];
    for (const k of Object.keys(o).sort()) {
      if (o[k] !== undefined) parts.push(`${JSON.stringify(k)}:${canon(o[k], depth + 1)}`);
    }
    return `{${parts.join(',')}}`;
  }
  if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
  return 'null';
}

/**
 * Canonical JSON of an action: no whitespace, `t` first, then the other keys
 * in sorted order (nested objects sorted too), undefined values dropped.
 * Deterministic: equal actions give equal strings. Validate with parseAction
 * first; this only formats. Never throws (returns '' if `a` can't be read).
 */
export function encodeAction(a: GameAction): string {
  try {
    const o = a as unknown as Record<string, unknown>;
    let s = `{"t":${canon(o.t, 1)}`;
    for (const k of Object.keys(o).sort()) {
      if (k === 't' || o[k] === undefined) continue;
      s += `,${JSON.stringify(k)}:${canon(o[k], 1)}`;
    }
    return `${s}}`;
  } catch {
    return '';
  }
}

/**
 * Decodes actions/{key}/a from the database: a string of at most
 * LIMITS.actionMaxLen characters holding the canonical JSON of a valid action
 * (non-canonical spellings are rejected). Never throws.
 */
export function decodeAction(json: unknown): ParseResult {
  if (typeof json !== 'string') return { ok: false, reason: 'not a string' };
  if (json.length > LIMITS.actionMaxLen) return { ok: false, reason: 'too long' };
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false, reason: 'bad JSON' };
  }
  const r = parseAction(raw);
  if (!r.ok) return r;
  if (encodeAction(r.action) !== json) return { ok: false, reason: 'not canonical' };
  return r;
}
