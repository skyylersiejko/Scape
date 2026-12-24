// A player's lineage: what Willow has learned from them, one lesson to a situation, in numbered slots (e000 …) so
// that the database is written a slot at a time (net/lineageRows.ts; CONTRACT §4.19). Pure functions: each change
// gives a new lineage and the slots it changed.
//
// The owner, 24 Dec 2026: "holding a copy of all learned decisions from the player. call this a lineage", at most
// 250 of them ("i would say 250"). When it is full a new lesson takes the place of the weakest, if it is stronger.

import { LINEAGE_GAIN_MAX, LINEAGE_MAX, LINEAGE_N_MAX, LINEAGE_USES_MAX, lineageSlot } from '../../net/contract';

export interface Lesson {
  /** The situation (situation.ts) and the move (gist.ts). */
  readonly k: string;
  readonly m: string;
  /** How often it was confirmed, 1-999. */
  readonly n: number;
  /** Its average gain, in Willow's Will-Power measure, 0-1000. */
  readonly g: number;
  /** How often Willow played it, 0-99,999. */
  readonly u: number;
  /** When it last changed (ms). */
  readonly at: number;
}

/** The lessons by slot. */
export type Lineage = Readonly<Record<string, Lesson>>;

// The limits are the contract's, which the database rules hold every lesson to.
export { LINEAGE_MAX };
export const N_MAX = LINEAGE_N_MAX;
export const GAIN_MAX = LINEAGE_GAIN_MAX;
export const USES_MAX = LINEAGE_USES_MAX;

export const slotName = lineageSlot;
export const SLOTS: readonly string[] = Array.from({ length: LINEAGE_MAX }, (_, i) => slotName(i));

export interface Changed {
  readonly lineage: Lineage;
  /** The slots written or emptied. */
  readonly slots: readonly string[];
}

const unchanged = (lineage: Lineage): Changed => ({ lineage, slots: [] });
const clampGain = (g: number): number => Math.min(GAIN_MAX, Math.max(0, Math.round(g * 100) / 100));

/** The lesson for this situation, and its slot. */
export function lessonFor(lineage: Lineage, k: string): { slot: string; lesson: Lesson } | null {
  for (const slot of SLOTS) {
    const lesson = lineage[slot];
    if (lesson?.k === k) return { slot, lesson };
  }
  return null;
}

export const lessonCount = (lineage: Lineage): number => SLOTS.reduce((n, slot) => n + (lineage[slot] ? 1 : 0), 0);

/** The weakest lesson: the least confirmed gain, then the oldest. */
function weakest(lineage: Lineage): { slot: string; lesson: Lesson } | null {
  let worst: { slot: string; lesson: Lesson } | null = null;
  for (const slot of SLOTS) {
    const lesson = lineage[slot];
    if (!lesson) continue;
    if (!worst || lesson.n * lesson.g < worst.lesson.n * worst.lesson.g
      || (lesson.n * lesson.g === worst.lesson.n * worst.lesson.g && lesson.at < worst.lesson.at)) worst = { slot, lesson };
  }
  return worst;
}

const put = (lineage: Lineage, slot: string, lesson: Lesson | null): Changed => {
  const next = { ...lineage };
  if (lesson) next[slot] = lesson;
  else delete next[slot];
  return { lineage: next, slots: [slot] };
};

/**
 * A move found better in a situation, by `gain`. The same move again is confirmed once more (its gain the average);
 * another move takes the situation's place if it gains more; a new situation takes a free slot, or the weakest
 * lesson's if it is stronger than that one.
 */
export function learn(lineage: Lineage, k: string, m: string, gain: number, at: number): Changed {
  const g = clampGain(gain);
  const fresh: Lesson = { k, m, n: 1, g, u: 0, at };
  const known = lessonFor(lineage, k);
  if (known) {
    const { slot, lesson } = known;
    if (lesson.m === m) {
      const n = Math.min(N_MAX, lesson.n + 1);
      return put(lineage, slot, { ...lesson, n, g: clampGain((lesson.g * lesson.n + g) / (lesson.n + 1)), at });
    }
    return g > lesson.g ? put(lineage, slot, fresh) : unchanged(lineage);
  }
  const free = SLOTS.find(slot => !lineage[slot]);
  if (free) return put(lineage, free, fresh);
  const worst = weakest(lineage);
  return worst && g > worst.lesson.n * worst.lesson.g ? put(lineage, worst.slot, fresh) : unchanged(lineage);
}

/** Willow played the lesson of this situation. */
export function used(lineage: Lineage, k: string, at: number): Changed {
  const known = lessonFor(lineage, k);
  if (!known) return unchanged(lineage);
  return put(lineage, known.slot, { ...known.lesson, u: Math.min(USES_MAX, known.lesson.u + 1), at });
}

/** The lesson of this situation with this move proved better (+1) or worse (-1) where Willow played it; at 0 it goes. */
export function confirm(lineage: Lineage, k: string, m: string, by: 1 | -1, at: number): Changed {
  const known = lessonFor(lineage, k);
  if (!known || known.lesson.m !== m) return unchanged(lineage);
  const n = Math.min(N_MAX, known.lesson.n + by);
  return put(lineage, known.slot, n > 0 ? { ...known.lesson, n, at } : null);
}

/** Several changes one after another, with every slot that any of them changed. */
export function chain(lineage: Lineage, steps: ReadonlyArray<(l: Lineage) => Changed>): Changed {
  const slots = new Set<string>();
  let at = lineage;
  for (const step of steps) {
    const changed = step(at);
    at = changed.lineage;
    for (const slot of changed.slots) slots.add(slot);
  }
  return { lineage: at, slots: [...slots] };
}

/**
 * Two copies of one player's lineage, as two devices have them: `theirs` as it was written, with what `ours` changed
 * since (`slots`) brought in, a situation at a time. Of two lessons for one situation the more confirmed gain stays;
 * the same move keeps the higher count and uses.
 */
export function merge(theirs: Lineage, ours: Lineage, slots: readonly string[]): Changed {
  let at = theirs;
  const changed = new Set<string>();
  for (const slot of slots) {
    const lesson = ours[slot];
    if (!lesson) continue;
    const known = lessonFor(at, lesson.k);
    let step: Changed;
    if (known) {
      const { lesson: other } = known;
      const mine = other.m === lesson.m
        ? { ...other, n: Math.max(other.n, lesson.n), u: Math.max(other.u, lesson.u), g: Math.max(other.g, lesson.g), at: Math.max(other.at, lesson.at) }
        : lesson.n * lesson.g > other.n * other.g ? lesson : other;
      step = mine === other ? unchanged(at) : put(at, known.slot, mine);
    } else {
      const free = SLOTS.find(s => !at[s]);
      const worst = free ? null : weakest(at);
      step = free ? put(at, free, lesson)
        : worst && lesson.n * lesson.g > worst.lesson.n * worst.lesson.g ? put(at, worst.slot, lesson) : unchanged(at);
    }
    at = step.lineage;
    for (const s of step.slots) changed.add(s);
  }
  return { lineage: at, slots: [...changed] };
}
