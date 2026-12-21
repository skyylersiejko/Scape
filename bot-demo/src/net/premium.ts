// Premium membership as the player has it (SOCIAL.md §4.12). With it a player writes words to its opponent in a
// match; the emotes are everyone's. Admins give it and end it in the staff screen's Premium tab (net/staff.ts).
// Only the player and admins can read premium/{uid}. Typed match messages ask net/account.ts's gate, which
// reads the same row.

import type { OnlineContext } from '../main';
import { numberAt, textAt } from './rows';
import { premiumPath } from './social-contract';

/** premium/{uid} as it is read. The console can write one with nothing but its end, so the rest may be null. */
export interface Premium {
  /** When it ends; SANCTION_FOREVER for good. Ended early, it ends at the moment it was ended. */
  readonly until: number;
  readonly why: string | null;
  /** The admin who gave it or ended it. */
  readonly by: string | null;
  readonly at: number | null;
}

/** A row of premium. It counts by its end alone, for the rules too: a row without one is none. */
export function premiumOf(row: unknown): Premium | null {
  const until = numberAt(row, 'until');
  return until === null ? null : { until, why: textAt(row, 'why'), by: textAt(row, 'by'), at: numberAt(row, 'at') };
}

/** It lets the player write to its opponent now: it ends after `now`. */
export function premiumRuns(premium: Pick<Premium, 'until'> | null | undefined, now: number): boolean {
  return premium !== null && premium !== undefined && premium.until > now;
}

/**
 * Follows the player's own premium/{me}: `listener` hears the row at its first answer and at every change, null
 * for none. A row that can't be read counts as none: the rules have the last word anyway. Returns the function
 * that stops it.
 */
export function watchPremium(ctx: Pick<OnlineContext, 'client' | 'uid'>, listener: (premium: Premium | null) => void): () => void {
  const { onValue, ref } = ctx.client.sdk.database;
  return onValue(ref(ctx.client.db, premiumPath(ctx.uid)), (snap) => listener(premiumOf(snap.val())), (error) => {
    console.warn('[scape] premium could not be read:', error);
    listener(null);
  });
}
