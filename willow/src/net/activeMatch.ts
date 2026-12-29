// The player's match that goes on (active/{me}), for whoever only has to know that there is one: the keys that challenge
// a friend (ui/ChallengeKey.ts). One listener for the page, from the first question on. The lobby and the match look
// after the lock itself (match/online/rejoin.ts).

import type { Uid } from '../game/actions/types';
import { activePath, isMatchId, type MatchId } from './contract';
import type { FirebaseClient } from './firebase';
import { Listeners } from './listeners';

export interface ActiveMatch {
  /** Null while there is none, and until it is known. */
  readonly mid: MatchId | null;
  /** The servers have said it. */
  readonly known: boolean;
  subscribe(listener: () => void): () => void;
}

const pages = new WeakMap<FirebaseClient, ActiveMatch>();

export function activeMatchOf({ client, uid }: { readonly client: FirebaseClient; readonly uid: Uid }): ActiveMatch {
  const known = pages.get(client);
  if (known) return known;
  let mid: MatchId | null = null;
  let read = false;
  const listeners = new Listeners('the running match');
  const { onValue, ref } = client.sdk.database;
  onValue(ref(client.db, activePath(uid)), (snap) => {
    const value: unknown = snap.val();
    mid = isMatchId(value) ? value : null;
    read = true;
    listeners.tell();
  }, (error) => console.warn('[scape] your running match could not be read:', error));
  const page: ActiveMatch = { get mid() { return mid; }, get known() { return read; }, subscribe: (listener) => listeners.add(listener) };
  pages.set(client, page);
  return page;
}
