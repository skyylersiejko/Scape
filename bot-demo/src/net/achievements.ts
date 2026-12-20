// What the player of this browser has unlocked (docs/multiplayer/CONTRACT.md §4.15). Whoever shows
// achievements reads them here: on the start screen, against Willow and online alike. It needs no
// connection and loads nothing.
//
// For a guest this record is all there is. An account has its rows in the database; achievementRows.ts
// copies them in here, and hands in what the record has and the database lacks.

import type { Uid } from '../game/actions/types';
import type { MatchController } from '../match/MatchController';
import { watchGame } from '../match/observe';
import { browserStore, memoryStore, type KeyValueStore } from '../match/online/storage';
import { ACHIEVEMENT_IDS, isCupKey, isMatchId, type AchievementId } from './contract';

/** Beating Willow this often is `teacher`. */
export const WILLOW_LESSONS = 25;

/** What proves an achievement: the time it was unlocked, or the match or the cup that shows it, by its key. */
export type Proof = number | string;
export function isProof(v: unknown): v is Proof {
  return isCount(v) || isMatchId(v) || isCupKey(v);
}

/** In localStorage, as JSON. */
export const DEVICE_ACHIEVEMENTS_KEY = 'scape_achievements_v1';
export interface AchievementRecord {
  /** The account it belongs to; null while only guests have played here. */
  readonly of: Uid | null;
  readonly got: Readonly<Partial<Record<AchievementId, Proof>>>;
  /** Games won against Willow. */
  readonly willow: number;
  /** The most damage in one combat. */
  readonly combat: number;
}

const EMPTY: AchievementRecord = { of: null, got: {}, willow: 0, combat: 0 };

/** Hears of every change, with what was unlocked by it: nothing when the record was only put right. */
export type AchievementsListener = (fresh: readonly AchievementId[]) => void;

export class Achievements {
  private readonly listeners = new Set<AchievementsListener>();

  constructor(private store: KeyValueStore) {}

  get record(): AchievementRecord {
    return readRecord(this.store);
  }

  /** Unlocks `id`, unless it is already. */
  unlock(id: AchievementId, proof: Proof = Date.now()): void {
    const { record } = this;
    if (record.got[id] === undefined) this.write({ ...record, got: { ...record.got, [id]: proof } }, [id]);
  }

  /** One more game won against Willow. */
  beatWillow(): void {
    const willow = this.record.willow + 1;
    this.write({ ...this.record, willow }, []);
    this.unlock('willow');
    if (willow >= WILLOW_LESSONS) this.unlock('teacher');
  }

  /** The damage of one combat. */
  dealt(damage: number): void {
    if (damage > this.record.combat) this.write({ ...this.record, combat: damage }, []);
  }

  /** The player is this account, and these are its rows. What another account left here goes. */
  belongTo(uid: Uid, rows: AchievementRecord['got']): void {
    const { record } = this;
    const own = record.of === null || record.of === uid ? record : EMPTY;
    this.write({ ...own, of: uid, got: { ...own.got, ...rows } }, []);
  }

  /** Takes back what the database doesn't accept. */
  drop(id: AchievementId): void {
    const { [id]: gone, ...got } = this.record.got;
    if (gone !== undefined) this.write({ ...this.record, got }, []);
  }

  /** For the next player of this browser. */
  clear(): void {
    this.write(EMPTY, []);
  }

  subscribe(listener: AchievementsListener): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Another tab changed the record. It has told its own player what was new. */
  reread(): void {
    this.tell([]);
  }

  private write(record: AchievementRecord, fresh: readonly AchievementId[]): void {
    const text = JSON.stringify(record);
    try {
      this.store.setItem(DEVICE_ACHIEVEMENTS_KEY, text);
    } catch {
      this.store = memoryStore({ [DEVICE_ACHIEVEMENTS_KEY]: text }); // full or blocked: it holds for this page
    }
    this.tell(fresh);
  }

  private tell(fresh: readonly AchievementId[]): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(fresh);
      } catch (error) {
        console.error('[scape] achievements: a listener failed:', error);
      }
    }
  }
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** The record as it is stored; whatever is not one counts as nothing. */
function readRecord(store: KeyValueStore): AchievementRecord {
  let saved: unknown;
  try {
    saved = JSON.parse(store.getItem(DEVICE_ACHIEVEMENTS_KEY) ?? 'null');
  } catch {
    return EMPTY;
  }
  if (typeof saved !== 'object' || saved === null) return EMPTY;
  const { of, got, willow, combat } = saved as Record<string, unknown>;
  const rows = typeof got === 'object' && got !== null ? (got as Record<string, unknown>) : {};
  const proofs = ACHIEVEMENT_IDS.flatMap((id) => {
    const proof = rows[id];
    return isProof(proof) ? [[id, proof] as const] : [];
  });
  return {
    of: typeof of === 'string' ? of : null,
    got: Object.fromEntries(proofs),
    willow: isCount(willow) ? willow : 0,
    combat: isCount(combat) ? combat : 0,
  };
}

let ofPage: Achievements | null = null;

/** The page's one record, shared by everything on it. */
export function achievementsOfPage(): Achievements {
  if (ofPage) return ofPage;
  const page = (ofPage = new Achievements(browserStore() ?? memoryStore()));
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (event) => {
      if (event.key === DEVICE_ACHIEVEMENTS_KEY || event.key === null) page.reread();
    });
  }
  return page;
}

/**
 * Follows one match for the page's player and puts into the record what they do in it. Returns the
 * end of it. An error in here never reaches the match.
 */
export function recordFeats(controller: MatchController, achievements: Achievements = achievementsOfPage()): () => void {
  const me = controller.viewerUid;
  const watch = watchGame(me, controller.state);
  const stop = controller.subscribe((update) => {
    try {
      for (const feat of watch.hear(update)) achievements.unlock(feat);
      achievements.dealt(watch.combat);
      if (controller.kind === 'local' && update.events.some((e) => e.k === 'gameOver' && e.winner === me)) achievements.beatWillow();
    } catch (error) {
      console.error('[scape] achievements: this match is not followed any further:', error);
      stop();
    }
  });
  return stop;
}
