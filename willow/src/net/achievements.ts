// What the player of this browser has unlocked (docs/multiplayer/CONTRACT.md §4.15), and its games
// against Willow. Whoever shows achievements reads them here: on the start screen, against Willow and
// online alike. It needs no connection and loads nothing. The record as stored is achievementRecord.ts.
//
// For a guest this record is all there is. An account has its rows in the database; achievementRows.ts
// copies them in here, and hands in what the record has and the database lacks.

import type { AncientId, Uid } from '../game/actions/types';
import type { MatchController } from '../match/MatchController';
import { watchGame } from '../match/observe';
import type { GameState } from '../types';
import {
  DEVICE_ACHIEVEMENTS_KEY,
  EMPTY_RECORD as EMPTY,
  readRecord,
  type AchievementRecord,
  type Proof,
  type WillowGame,
} from './achievementRecord';
import { ANCIENT_IDS, PAST_RING, type AchievementId } from './contract';
import { Listeners } from './listeners';
import { browserStore, memoryStore, type KeyValueStore } from './store';

export { DEVICE_ACHIEVEMENTS_KEY, isProof, type AchievementRecord, type Proof, type WillowGame } from './achievementRecord';

/** Beating Willow this often is `teacher`. */
export const WILLOW_LESSONS = 25;

/** Hears of every change, with what was unlocked by it: nothing when the record was only put right. */
export type AchievementsListener = (fresh: readonly AchievementId[]) => void;

export class Achievements {
  private readonly listeners = new Listeners<[readonly AchievementId[]]>('the achievements of this browser');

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

  /** A game against Willow has ended: one more game, kept with the last ones, and a win counted as one. */
  playedWillow(game: WillowGame): void {
    const { record } = this;
    this.write({ ...record, willowGames: record.willowGames + 1, willowPast: [...record.willowPast, game].slice(-PAST_RING) }, []);
    if (game.r === 'won') this.beatWillow();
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
    return this.listeners.add(listener);
  }

  /** Another tab changed the record. It has told its own player what was new. */
  reread(): void {
    this.listeners.tell([]);
  }

  private write(record: AchievementRecord, fresh: readonly AchievementId[]): void {
    const text = JSON.stringify(record);
    try {
      this.store.setItem(DEVICE_ACHIEVEMENTS_KEY, text);
    } catch {
      this.store = memoryStore({ [DEVICE_ACHIEVEMENTS_KEY]: text }); // full or blocked: it holds for this page
    }
    this.listeners.tell(fresh);
  }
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
  let began = ancientsOf(controller.state, me);
  const stop = controller.subscribe((update) => {
    try {
      for (const feat of watch.hear(update)) achievements.unlock(feat);
      achievements.dealt(watch.combat);
      if (controller.kind !== 'local') return;
      if (!began.a || !began.b) began = ancientsOf(update.state, me);
      const over = update.events.find((e) => e.k === 'gameOver');
      if (over?.k === 'gameOver') achievements.playedWillow(willowGame(update.state, me, over.winner, began));
    } catch (error) {
      console.error('[scape] achievements: this match is not followed any further:', error);
      stop();
    }
  });
  return stop;
}

/** The Ancients the player (a) and Willow (b) have now, when they have one. */
function ancientsOf(state: GameState, me: Uid): { readonly a?: AncientId; readonly b?: AncientId } {
  const [mine, theirs] = state.player1 === me ? [state.p1State, state.p2State] : [state.p2State, state.p1State];
  const ancient = (defId: string | undefined) => (ANCIENT_IDS as readonly (string | undefined)[]).includes(defId) ? defId as AncientId : undefined;
  const [a, b] = [ancient(mine.ancient?.defId), ancient(theirs.ancient?.defId)];
  return { ...(a && { a }), ...(b && { b }) };
}

/** The row of a game against Willow that has just ended. */
function willowGame(state: GameState, me: Uid, winner: string | null, began: { readonly a?: AncientId; readonly b?: AncientId }): WillowGame {
  const at = Date.now();
  return {
    r: winner === me ? 'won' : winner === null ? 'none' : 'lost',
    ...began,
    t: state.turnNumber,
    l: Math.max(0, Math.round((at - state.startedAt) / 1000)),
    at,
  };
}
