// Willow learns from the player (N20.9; the owner, 24 Dec 2026: "if the opponent did a better job at any decision it
// would add that state to its understanding and keep it for later games"), and never while they play ("just make sure
// teaching doesnt intterupt gameplay flow"; "teaching should be done after the game").
//
// While learning is on for the account that plays here, Willow plays what she has learned from it, as it was when
// the game began, and the game's decisions are only noted, in memory (GameTape.ts). Once the game is over and its
// window is up, she goes over them off the page (studyRunner.ts) and keeps what beat her own moves
// (lineageRecord.ts): her lessons change between games, never during one. A game left before its end is not
// studied, and a new game stops the study of the one before, so that nothing of it competes with play.
import type { Uid } from '../../game/actions/types';
import { lessonCount, merge, type Lineage } from '../../game/lineage/store';
import type { StudyResult } from '../../game/lineage/study';
import { activeLineage, readLineage, writeLineage, type LineageRecord } from '../../net/lineageRecord';
import { Listeners } from '../../net/listeners';
import { browserStore, type KeyValueStore } from '../../net/store';
import type { LocalBotController } from '../LocalBotController';
import { GameTape } from './GameTape';
import { runStudy, type RunOptions } from './studyRunner';
import type { WillowLessons } from './WillowDriver';

/** From the end of a game to the start of its study: the game's window is drawn and has come in first. */
export const STUDY_AFTER_MS = 500;

/** What the notice tells (ui/WillowNotice.ts). */
export type LearningNews =
  | { readonly phase: 'studying' }
  | { readonly phase: 'learned'; readonly learned: number; readonly total: number }
  | { readonly phase: 'nothing' }
  /** A new game began, or the study was given up: nothing to show. */
  | { readonly phase: 'quiet' };

const news = new Listeners<[LearningNews]>('what Willow learns');
export function onLearning(listener: (news: LearningNews) => void): () => void {
  return news.add(listener);
}

/**
 * A study's lessons kept for `of`, with its changed slots to be written; nothing when the record is somebody else's
 * or off. `from` is the lineage the study began with: where the record changed since (another device's lessons came
 * in), the study's lessons are merged into it instead of taking its place.
 */
export function keepStudy(store: KeyValueStore | null, of: Uid, result: StudyResult, from?: Lineage): LineageRecord | null {
  const record = readLineage(store);
  if (!record.on || record.of !== of) return null;
  const moved = from !== undefined && JSON.stringify(record.e) !== JSON.stringify(from);
  const kept = moved ? merge(record.e, result.lineage, result.slots) : { lineage: result.lineage, slots: result.slots };
  const next: LineageRecord = { ...record, e: kept.lineage, dirty: [...new Set([...record.dirty, ...kept.slots])] };
  writeLineage(store, next);
  return next;
}

/** The newest game against Willow on this page. */
let newest = 0;

export interface WillowLearning {
  /** What Willow plays in this game. */
  readonly lessons: WillowLessons;
  /** Notes this game's decisions, and studies them once it is over. */
  follow(controller: LocalBotController): void;
}

/**
 * A new game against Willow begins: it stops the study of the one before. What she plays in it and learns from it,
 * while learning is on for the account that plays here; null otherwise (she plays as she always has).
 */
export function willowLearning(player: Uid, store: KeyValueStore | null = browserStore(), run: RunOptions = {}): WillowLearning | null {
  const game = ++newest;
  news.tell({ phase: 'quiet' });
  const active = activeLineage(store);
  if (!active) return null;
  let tape: GameTape | null = null;
  return {
    lessons: { lineage: active.lineage, played: (before, by, moves, lesson) => tape?.lessonPlayed(before, by, moves, lesson) },
    follow(controller) {
      if (tape) return;
      const taped = (tape = new GameTape(controller, player));
      const off = controller.subscribe((update) => {
        if (!update.events.some((e) => e.k === 'gameOver')) return;
        off();
        taped.stop();
        setTimeout(() => void study(taped, active.of, player, game, store, run), STUDY_AFTER_MS);
      });
    },
  };
}

async function study(tape: GameTape, of: Uid, player: Uid, game: number, store: KeyValueStore | null, run: RunOptions): Promise<void> {
  const stopped = (): boolean => newest !== game || (run.stopped?.() ?? false);
  // Learning turned off, or another account, since the game began: nothing is studied.
  const now = activeLineage(store);
  if (stopped() || !now || now.of !== of) return;
  news.tell({ phase: 'studying' });
  try {
    const result = await runStudy({ decisions: tape.decisions, player, lineage: now.lineage, seed: player, at: Date.now() }, { ...run, stopped });
    const kept = result && !stopped() ? keepStudy(store, of, result, now.lineage) : null;
    if (!result || !kept) {
      if (!stopped()) news.tell({ phase: 'quiet' });
      return;
    }
    news.tell(result.learned > 0 ? { phase: 'learned', learned: result.learned, total: lessonCount(kept.e) } : { phase: 'nothing' });
  } catch (error) {
    console.warn('[scape] Willow could not go over the game:', error);
    if (!stopped()) news.tell({ phase: 'quiet' });
  }
}
