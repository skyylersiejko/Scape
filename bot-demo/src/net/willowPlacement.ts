// Placement games against Willow, the online half (N20.10; the owner, 24 Dec 2026: "you may play willow for your first
// 10 ranking matches if no opponents are available"; CONTRACT.md §4.12, §6.12). The game itself is local
// (parts/willow.ts, the route #/willow/placement): the database sees its ticket and its count, nothing of the play.
//
//   watchPlacement()  where the player stands: the next placement game and how many there are (ratings/{me}/g and
//                     config/elo/place), for the lobby's offer.
//   startPlacement()  the offer is taken: the ranked search ends and the ticket rk/wt/{me} is made, in one update
//                     (Matchmaker.leaveWith); its time is read back and the game is noted on this device
//                     (placementRecord.ts).
//   settlePlacement() as a lobby opens: a game this device played to its end, won or lost, is counted
//                     (willowPlacementUpdate: one game more, nothing else, and the board row when it places). The
//                     ticket of a game that was left, conceded or never begun goes, and so does a ticket this device
//                     knows nothing of. A game still being played, in another tab, is left alone: the next ranked
//                     join deletes its ticket if it never comes back.
//
// startPlacement() and settlePlacement() take turns on the page, so that a settle never takes the ticket that is
// being made for one left over.
//
// The SDK is reached through client.sdk.database only: no value imports from 'firebase/*'.
import type { Uid } from '../game/actions/types';
import { isPermissionDenied } from './answers';
import { configOf } from './config';
import { profilePath, ratingPath, rkWtPath, utcDay, willowPlacementUpdate, willowTicketUpdate } from './contract';
import type { FirebaseClient } from './firebase';
import type { Matchmaker } from './matchmaking';
import { clearPlacement, notePlacement, placementCounts, readPlacement } from './placementRecord';
import { numberAt, numbersAt } from './rows';
import { browserStore, type KeyValueStore } from './store';

/** A placement game: the `game`th of `of`. */
export interface PlacementGame {
  readonly game: number;
  readonly of: number;
}

/** How startPlacement() went. */
export type PlacementStart =
  /** The search is over, the ticket made and the game noted: the Willow route may open it. */
  | 'started'
  /** Not taken: a pairing came first (the matchmaker follows the match), or the rules said no. The search is as it was. */
  | 'refused'
  /** The search is over, but the game could not be noted: there is nothing to play. */
  | 'failed';

export interface PlacementContext {
  readonly client: FirebaseClient;
  readonly uid: Uid;
  readonly serverNow: () => number;
}

/** What the lobby is given (LobbyScreen's `placement`). */
export interface LobbyPlacement {
  watch(listener: (next: PlacementGame | null) => void): () => void;
  settle(): Promise<PlacementGame | null>;
  start(): Promise<PlacementStart>;
}

/** The lobby's placement games, for the page's matchmaker. */
export function lobbyPlacement(ctx: PlacementContext, mm: Matchmaker, store: KeyValueStore | null = browserStore()): LobbyPlacement {
  return {
    watch: (listener) => watchPlacement(ctx, listener),
    settle: () => settlePlacement(ctx, store),
    start: () => startPlacement(ctx, mm, store),
  };
}

/** The page's turns: one start or settle at a time. */
let turns: Promise<unknown> = Promise.resolve();
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const run = turns.then(job, job);
  turns = run.catch(() => {});
  return run;
}

/**
 * Calls `listener` with the next placement game, and again whenever it changes: null when the player is placed, or
 * while that can't be told (no rating yet, no /config). Returns the function that stops it.
 */
export function watchPlacement(ctx: PlacementContext, listener: (next: PlacementGame | null) => void): () => void {
  const db = ctx.client.sdk.database;
  const config = configOf(ctx.client);
  let played: number | null = null;
  let told: string | undefined;
  const tell = () => {
    const place = config.value.elo?.place;
    const next = played !== null && place !== undefined && played < place ? { game: played + 1, of: place } : null;
    const key = JSON.stringify(next);
    if (key === told) return;
    told = key;
    listener(next);
  };
  const offs = [
    config.subscribe(tell),
    db.onValue(
      db.ref(ctx.client.db, ratingPath(ctx.uid)),
      (snap) => {
        played = numberAt(snap.val(), 'g');
        tell();
      },
      (error) => {
        console.warn('[scape] placement: your rating could not be read:', error);
        played = null;
        tell();
      },
    ),
  ];
  return () => {
    for (const off of offs.splice(0)) off();
  };
}

/** The offer is taken. Never rejects. */
export function startPlacement(ctx: PlacementContext, mm: Matchmaker, store: KeyValueStore | null = browserStore()): Promise<PlacementStart> {
  return inTurn(async () => {
    const db = ctx.client.sdk.database;
    const ticket = db.ref(ctx.client.db, rkWtPath(ctx.uid));
    if (!(await mm.leaveWith(willowTicketUpdate(ctx.uid, db.serverTimestamp())))) return 'refused';
    let at: number | null = null;
    try {
      at = numberAt((await db.get(ticket)).val(), 'at');
    } catch (error) {
      console.warn('[scape] placement: the ticket could not be read:', error);
    }
    if (at === null) {
      // Without its time the game could never be counted: the ticket goes, and the player searches again.
      db.remove(ticket).catch(() => {}); // or the next ranked join takes it
      return 'failed';
    }
    notePlacement(store, ctx.uid, at);
    return 'started';
  }).catch((error: unknown) => {
    console.warn('[scape] placement: the game could not be started:', error);
    return 'refused' as const;
  });
}

/** What this device played since, counted or dropped: the game that was counted, or null. Rejects when a read fails. */
export function settlePlacement(ctx: PlacementContext, store: KeyValueStore | null = browserStore()): Promise<PlacementGame | null> {
  return inTurn(async () => {
    const db = ctx.client.sdk.database;
    const me = ctx.uid;
    const read = async (path: string): Promise<unknown> => (await db.get(db.ref(ctx.client.db, path))).val();
    const ticket = db.ref(ctx.client.db, rkWtPath(me));
    const record = readPlacement(store);
    const own = record !== null && record.of === me ? record : null;
    const at = numberAt(await read(rkWtPath(me)), 'at');
    if (at === null) {
      if (own) clearPlacement(store); // its ticket is gone: it can never count
      return null;
    }
    const game = own !== null && own.at === at ? own : null;
    if (game !== null && game.start !== null && game.end === null) return null; // being played, in another tab perhaps
    if (game === null || !placementCounts(game)) {
      await db.remove(ticket);
      if (own) clearPlacement(store); // another ticket's, or a game that doesn't count
      return null;
    }
    const counted = await count(ctx, read);
    if (counted === null) await db.remove(ticket); // it can't count: the ticket goes
    clearPlacement(store);
    return counted;
  });
}

/**
 * One placement game more, as the rules check it. The first two tries put the player on the board when it places; a
 * refusal of both may be the board row's (a username or a season that changed meanwhile), so the last goes without
 * it. Null when it can't count: the player is placed, banned, or the row is gone.
 */
async function count(ctx: PlacementContext, read: (path: string) => Promise<unknown>): Promise<PlacementGame | null> {
  const db = ctx.client.sdk.database;
  const me = ctx.uid;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const [row, name, config] = await Promise.all([read(ratingPath(me)), read(`${profilePath(me)}/n`), configOf(ctx.client).first()]);
    const old = numbersAt(row, ['r', 'g', 'w', 'l', 'st', 'bs', 'best', 'dd', 'dn'] as const);
    const place = config.elo?.place;
    if (old === null || place === undefined || old.g >= place) return null;
    const board = attempt < 2 && config.season && typeof name === 'string' ? { season: config.season.k, name } : null;
    try {
      await db.update(db.ref(ctx.client.db), willowPlacementUpdate(me, old, utcDay(ctx.serverNow()), db.serverTimestamp(), { place, board }));
      return { game: old.g + 1, of: place };
    } catch (error) {
      if (!isPermissionDenied(error)) throw error;
    }
  }
  return null;
}
