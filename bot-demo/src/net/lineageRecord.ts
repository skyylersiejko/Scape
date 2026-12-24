// Willow's lineage as this device keeps it (docs/multiplayer/CONTRACT.md §9, §4.19): what she has learned from the
// account that plays here, whether learning is on, the version of the database's copy it is in step with, and the
// slots changed since. No Firebase: the Willow route reads and writes it offline, and the online part brings it into
// step with lineage/{uid} at the next visit (lineageRows.ts).
//
// It counts only for the account named by the device's record of achievements (achievementRecord.ts `of`), and only
// while it is on: a guest on the same browser plays baseline Willow. Signing out or staying a guest clears it.
import type { Uid } from '../game/actions/types';
import { GAIN_MAX, N_MAX, SLOTS, USES_MAX, lessonCount, type Lesson, type Lineage } from '../game/lineage/store';
import type { StudyResult } from '../game/lineage/study';
import { readRecord } from './achievementRecord';
import { LINEAGE_CODE_RE, LINEAGE_KEY_MAX, LINEAGE_MOVE_MAX } from './contract';
import { field, isCount, isNumber, isObject, textAt } from './rows';
import type { KeyValueStore } from './store';

/** In localStorage, as JSON. */
export const DEVICE_LINEAGE_KEY = 'scape_lineage_v1';

export interface LineageRecord {
  /** The account it belongs to; null: nobody's. */
  readonly of: Uid | null;
  /** Learning is on: Willow plays it, and studies each game. */
  readonly on: boolean;
  /** The version of lineage/{uid} it was last in step with; 0 before any. */
  readonly v: number;
  readonly e: Lineage;
  /** The slots changed here since then, to be written. */
  readonly dirty: readonly string[];
}

export const EMPTY_LINEAGE: LineageRecord = { of: null, on: false, v: 0, e: {}, dirty: [] };

/** A lesson as the contract allows it; null for anything else. */
export function lessonOf(raw: unknown): Lesson | null {
  if (!isObject(raw)) return null;
  const { k, m, n, g, u, at } = raw;
  if (typeof k !== 'string' || k.length > LINEAGE_KEY_MAX || !LINEAGE_CODE_RE.test(k)) return null;
  if (typeof m !== 'string' || m.length > LINEAGE_MOVE_MAX || !LINEAGE_CODE_RE.test(m)) return null;
  if (!isCount(n) || n < 1 || n > N_MAX || !isNumber(g) || g < 0 || g > GAIN_MAX || !isCount(u) || u > USES_MAX || !isCount(at)) return null;
  return { k, m, n, g, u, at };
}

/** The lessons of a row's `e`: the slots the contract names, each a lesson. */
export function lessonsOf(raw: unknown): Lineage {
  const out: Record<string, Lesson> = {};
  for (const slot of SLOTS) {
    const lesson = lessonOf(field(raw, slot));
    if (lesson) out[slot] = lesson;
  }
  return out;
}

/** The record as it is stored; whatever is not one counts as nothing. */
export function readLineage(store: KeyValueStore | null): LineageRecord {
  let saved: unknown;
  try {
    saved = JSON.parse(store?.getItem(DEVICE_LINEAGE_KEY) ?? 'null');
  } catch {
    return EMPTY_LINEAGE;
  }
  if (!isObject(saved)) return EMPTY_LINEAGE;
  const v = field(saved, 'v');
  const dirty = field(saved, 'dirty');
  return {
    of: textAt(saved, 'of'),
    on: field(saved, 'on') === true,
    v: isCount(v) ? v : 0,
    e: lessonsOf(field(saved, 'e')),
    dirty: Array.isArray(dirty) ? [...new Set(dirty.filter((s): s is string => typeof s === 'string' && SLOTS.includes(s)))] : [],
  };
}

export function writeLineage(store: KeyValueStore | null, record: LineageRecord): void {
  try {
    store?.setItem(DEVICE_LINEAGE_KEY, JSON.stringify(record));
  } catch {
    // A full or closed storage: the lessons of this game are lost, Willow plays on.
  }
}

export function clearLineage(store: KeyValueStore | null): void {
  try {
    store?.removeItem(DEVICE_LINEAGE_KEY);
  } catch {
    // nothing to clear
  }
}

/** The lineage Willow plays with on this device: the account's, while it is on and the account is the one that plays here. */
export function activeLineage(store: KeyValueStore | null): { of: Uid; lineage: Lineage } | null {
  const record = readLineage(store);
  const account = readRecord(store).of;
  return record.on && record.of !== null && record.of === account ? { of: record.of, lineage: record.e } : null;
}

/** How many moves Willow has learned from the account that plays here, while learning is on; null otherwise. */
export function learnedHere(store: KeyValueStore | null): number | null {
  const active = activeLineage(store);
  return active ? lessonCount(active.lineage) : null;
}

/** A study's lessons kept for `of`, with its changed slots to be written; nothing when the record is somebody else's or off. */
export function keepStudy(store: KeyValueStore | null, of: Uid, result: StudyResult): LineageRecord | null {
  const record = readLineage(store);
  if (!record.on || record.of !== of) return null;
  const next: LineageRecord = { ...record, e: result.lineage, dirty: [...new Set([...record.dirty, ...result.slots])] };
  writeLineage(store, next);
  return next;
}
