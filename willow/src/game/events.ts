// Events the reducer emits alongside the new state.
// One accepted action emits them in this order: log, popup(s), timeout(s), gameOver.
// Both peers derive the same events from the same action, so each can be shown
// once per seq.
import type { PendingKind } from '../types';

export type GameEvent =
  // The log lines this action appended, oldest first (including those of a
  // claimed timeout's default).
  | { k: 'log'; lines: string[] }
  // One per message this action raised (`pendingRitualPopup`, engine.ts ritualMessages), in
  // order. The reducer clears the previous ones before applying, so these are always new.
  | { k: 'popup'; message: string }
  // One per idle player whose timeout was claimed; `kind` is the wait whose
  // default was applied.
  | { k: 'timeout'; uid: string; kind: PendingKind }
  // The game ended with this action. `winner` is null for an abort; `why` is the
  // state's endReason (CONTRACT.md END_REASONS: 'life', 'landscapes', 'imagination',
  // 'everyKind', 'deck', 'noLandscapes', 'finalBlow', 'concede', 'time', 'afk', 'abandon', or
  // 'noancient' for the pregame abort).
  | { k: 'gameOver'; winner: string | null; why: string };
