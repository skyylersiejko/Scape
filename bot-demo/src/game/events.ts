// Events the reducer emits alongside the new state (design D3 §2.5 step 5).
// Owner during Phase 0: `reduce-a` (may add kinds; tell the main session).
// One accepted action emits them in this order: log, popup, timeout(s), gameOver.
// Both peers derive the same events from the same action, so each can be shown
// once per seq.
import type { PendingKind } from '../types';

export type GameEvent =
  // The log lines this action appended, oldest first (including those of a
  // claimed timeout's default).
  | { k: 'log'; lines: string[] }
  // The ritual popup this action raised (`pendingRitualPopup`). The reducer clears
  // the previous popup before applying, so this is always new.
  | { k: 'popup'; message: string }
  // One per idle player whose timeout was claimed; `kind` is the wait whose
  // default was applied.
  | { k: 'timeout'; uid: string; kind: PendingKind }
  // The game ended with this action. `winner` is null for an abort; `why` is the
  // state's endReason ('life', 'landscapes', 'imagination', 'finalBlow', 'win' when
  // none of those matched, 'concede', 'afk', 'abandon', or 'noancient' for the
  // pregame abort).
  | { k: 'gameOver'; winner: string | null; why: string };
