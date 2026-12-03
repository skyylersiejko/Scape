// Events the reducer emits alongside the new state (design D3 §2.5 step 5).
// Owner during Phase 0: `reduce-a` (may add kinds; tell the main session).
import type { PendingKind } from '../types';

export type GameEvent =
  | { k: 'log'; lines: string[] } // log lines this action appended
  | { k: 'popup'; message: string } // a ritual or global popup raised by this action
  | { k: 'timeout'; uid: string; kind: PendingKind } // a claimed timeout and its default
  | { k: 'gameOver'; winner: string | null; why: string };
