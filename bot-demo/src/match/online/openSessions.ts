// The match sessions that this page has open, by client and match: a match screen's, and one without
// a screen that checks an opponent's claim (resolver.ts).
import { errorText } from '../../net/answers';
import type { MatchId } from '../../net/contract';
import type { FirebaseClient } from '../../net/firebase';
import type { OnlineMatchSession } from './session';

const open = new WeakMap<FirebaseClient, Map<MatchId, Set<OnlineMatchSession>>>();
const watchers = new WeakMap<FirebaseClient, Set<(mid: MatchId) => void>>();

/** True while a started session for this match is open, with a screen or without. */
export function isMatchOpen(client: FirebaseClient, mid: MatchId): boolean {
  return (open.get(client)?.get(mid)?.size ?? 0) > 0;
}

/** The session that a match screen has open on the match, or null. */
export function screenSessionOf(client: FirebaseClient, mid: MatchId): OnlineMatchSession | null {
  for (const s of open.get(client)?.get(mid) ?? []) if (!s.headless) return s;
  return null;
}

/** Calls `listener` with the match whenever a session of the client opens or closes. */
export function onMatchSessions(client: FirebaseClient, listener: (mid: MatchId) => void): () => void {
  let all = watchers.get(client);
  if (!all) watchers.set(client, (all = new Set()));
  const entry = (mid: MatchId) => listener(mid);
  all.add(entry);
  return () => void all.delete(entry);
}

/** A session starts. A screen's does all that one without a screen would, so that one closes. */
export function sessionOpened(client: FirebaseClient, session: OnlineMatchSession): void {
  let all = open.get(client);
  if (!all) open.set(client, (all = new Map()));
  let mine = all.get(session.mid);
  if (!mine) all.set(session.mid, (mine = new Set()));
  if (!session.headless) for (const other of [...mine]) if (other.headless) void other.dispose();
  mine.add(session);
  tell(client, session.mid);
}

export function sessionClosed(client: FirebaseClient, session: OnlineMatchSession): void {
  const mine = open.get(client)?.get(session.mid);
  if (!mine?.delete(session)) return;
  if (mine.size === 0) open.get(client)?.delete(session.mid);
  tell(client, session.mid);
}

function tell(client: FirebaseClient, mid: MatchId): void {
  for (const listener of [...(watchers.get(client) ?? [])]) {
    try {
      listener(mid);
    } catch (e) {
      console.warn('[scape] a session listener threw:', errorText(e));
    }
  }
}
