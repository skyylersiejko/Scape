// The online match that this browser has left and not seen the result of. It is known without going online, so the
// start screen can offer the way back (screens/StartScreen.ts), and an app that is too old for the servers too
// (budget.ts).

import { LIMITS, SECRET_STORAGE_PREFIX, isMatchId, type MatchId } from './contract';
import { pushIdTime } from './pushId';
import { browserStore, type KeyValueStore } from './store';

/**
 * The match that this browser has started and not yet seen the result of, or null. Its secret is
 * stored at the start and deleted with the result (match/online/storage.ts). A match older than a day
 * is over in any case. Ids sort by time.
 */
export function waitingMatch(store: Pick<KeyValueStore, 'keys'> | null = browserStore(), now = Date.now()): MatchId | null {
  const mids = (store?.keys() ?? [])
    .filter((key) => key.startsWith(SECRET_STORAGE_PREFIX))
    .map((key) => key.slice(SECRET_STORAGE_PREFIX.length))
    .filter((mid) => isMatchId(mid) && now - pushIdTime(mid) < LIMITS.staleMatchMs);
  return mids.sort().at(-1) ?? null;
}
