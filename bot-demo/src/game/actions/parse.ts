// Validates an action that arrived from the network or the UI.
// PLACEHOLDER (owner: `contract`): a structural check only. The contract agent
// replaces the body with strict validation (allowed keys and types, id and uid
// patterns, Ancient ids, array lengths of 52 or fewer, 512 characters or fewer
// as JSON) and keeps this signature.
import type { GameAction } from './types';

export type ParseResult = { ok: true; action: GameAction } | { ok: false; reason: string };

export function parseAction(raw: unknown): ParseResult {
  if (raw === null || typeof raw !== 'object' || typeof (raw as { t?: unknown }).t !== 'string') {
    return { ok: false, reason: 'not an action' };
  }
  return { ok: true, action: raw as GameAction };
}
