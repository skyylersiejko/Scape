// A player's profile (retention draft §2; CONTRACT.md §4.1, §4.11 and §4.12): what the profile
// screen shows, from rows that already exist. Nothing here is stored for the profile itself.
//
//   profiles/{uid}   the username, the picture, when the name was claimed
//   ratings/{uid}    rating, games, wins, losses, streaks, best rating (only the ranked apply writes it)
//   history/{uid}    the last PROFILE_GAMES ranked games, by the server's time
//   ach/{uid}        the achievements; the page's own player has them in its record already
//   presence/{uid}   online now, or when last seen; a guest's picture
//   wallet/{me}      SP, and the day of the last first-win bonus: the page's own player only
//
// Every value is read with one get() and never followed: a listener would send every applied
// ranked game to everybody who once looked. The page keeps what it read for PROFILE_KEEP_MS per
// player, so going back and forth between profiles costs nothing within the minute.
//
// The games are read with orderByChild('at'), the time the server stamped on the row, never by
// key: the match id comes from a client, and a chosen one could pin a row to the top of the list
// or hide it (retention draft §2.2). Only ranked games are recorded (P1).

import type { OnlineContext } from '../main';
import type { Uid } from '../game/actions/types';
import { walletOf, type Wallet } from '../ui/SpPill';
import { achievementRowsOf } from './achievementRows';
import {
  PRESENCE_STATUSES,
  achievementsPath,
  historyPath,
  isPicture,
  presencePath,
  profilePath,
  ratingPath,
  walletPath,
  type AchievementRows,
  type PresenceStatus,
} from './contract';
import type { FirebaseClient } from './firebase';
import { gamesOf, type Game } from './leaderboard';

/** The games a profile shows: the newest ones, by the server's time. */
export const PROFILE_GAMES = 20;
/** How long the page keeps a player's profile before it reads it again. */
export const PROFILE_KEEP_MS = 60_000;
/** A read without an answer for this long counts as failed. */
export const PROFILE_READ_MS = 15_000;
/** The most profiles a page keeps at once; the one read longest ago goes first. */
export const PROFILES_KEPT = 50;

/** profiles/{uid}. */
export interface ProfileName {
  /** The username as stored. Show it with displayText(), as text. */
  readonly name: string;
  /** The picture that was chosen (contract.ts PICTURE_RE), or null. */
  readonly picture: string | null;
  /** When the username was claimed: member since. */
  readonly since: number;
}

/** What the profile shows of ratings/{uid}. */
export interface ProfileRating {
  readonly r: number;
  /** Ranked games. */
  readonly g: number;
  readonly w: number;
  readonly l: number;
  /** The streak now: wins count up from 1, losses down from -1. */
  readonly st: number;
  /** The best winning streak. */
  readonly bs: number;
  /** The best rating. */
  readonly best: number;
}

/** presence/{uid}. */
export interface Seen {
  readonly online: boolean;
  /** The server's time of the row's last write: when last seen, for a player who is offline. */
  readonly at: number | null;
  readonly status: PresenceStatus | null;
  /** The picture in the row: the only one that a guest has. */
  readonly picture: string | null;
}

export interface ProfileData {
  readonly uid: Uid;
  /** null: no username. A guest, nobody, or a username an admin removed. */
  readonly profile: ProfileName | null;
  /** null before the first ranked game. */
  readonly rating: ProfileRating | null;
  /** The last PROFILE_GAMES ranked games, the newest first. */
  readonly games: readonly Game[];
  /** null when the player has never been online (or the row is not one). */
  readonly seen: Seen | null;
  /** ach/{uid}, for another player. The page's own: undefined (net/achievements.ts has them). */
  readonly achievements?: AchievementRows;
  /** The page's own player only: wallet/{me}, null before the first applied ranked game. Others: undefined. */
  readonly wallet?: Wallet | null;
  /** Date.now() when the answers came. */
  readonly at: number;
}

type Row = Record<string, unknown>;
const field = (row: unknown, key: string): unknown =>
  row !== null && typeof row === 'object' && Object.hasOwn(row, key) ? (row as Row)[key] : undefined;
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** profiles/{uid} as the profile shows it; null for anything that is not a profile row. */
export function profileOf(raw: unknown): ProfileName | null {
  const [n, at, i] = [field(raw, 'n'), field(raw, 'at'), field(raw, 'i')];
  if (typeof n !== 'string' || n === '' || !isNumber(at)) return null;
  return { name: n, picture: isPicture(i) ? i : null, since: at };
}

const RATING_KEYS = ['r', 'g', 'w', 'l', 'st', 'bs', 'best'] as const;

/** ratings/{uid} as the profile shows it; null for anything that is not a ratings row. */
export function ratingOf(raw: unknown): ProfileRating | null {
  const values = RATING_KEYS.map((key) => field(raw, key));
  if (!values.every(isNumber)) return null;
  const [r, g, w, l, st, bs, best] = values;
  return { r, g, w, l, st, bs, best };
}

/** presence/{uid}; null for anything that is not a presence row. */
export function seenOf(raw: unknown): Seen | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const [on, at, st, i] = [field(raw, 'on'), field(raw, 'at'), field(raw, 'st'), field(raw, 'i')];
  return {
    online: on === true,
    at: isNumber(at) ? at : null,
    status: (PRESENCE_STATUSES as readonly unknown[]).includes(st) ? (st as PresenceStatus) : null,
    picture: isPicture(i) ? i : null,
  };
}

/** The children of a snapshot in the server's order, keys included. */
function childrenOf(snap: { forEach(action: (child: { key: string | null; val(): unknown }) => boolean | void): boolean }): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  snap.forEach((child) => {
    if (child.key !== null) out.push([child.key, child.val()]);
  });
  return out;
}

/** Rejects after `ms` if `promise` hasn't settled by then. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the profile: no answer in ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * One player's profile, read now: five single reads, all at once; the fifth is the wallet with `own`,
 * and the achievements without. The games are the query the rules allow, orderByChild('at').limitToLast(n), and
 * come back the newest first. Rejects when a read fails, and after PROFILE_READ_MS without every
 * answer. A get() waits for the connection while there is none, so check it first.
 */
export async function readProfile(client: FirebaseClient, uid: Uid, own: boolean): Promise<ProfileData> {
  const { get, limitToLast, orderByChild, query, ref } = client.sdk.database;
  const one = async (path: string): Promise<unknown> => (await get(ref(client.db, path))).val();
  const [profile, rating, history, seen, fifth] = await within(Promise.all([
    one(profilePath(uid)),
    one(ratingPath(uid)),
    get(query(ref(client.db, historyPath(uid)), orderByChild('at'), limitToLast(PROFILE_GAMES))),
    one(presencePath(uid)),
    one(own ? walletPath(uid) : achievementsPath(uid)),
  ]), PROFILE_READ_MS);
  return {
    uid,
    profile: profileOf(profile),
    rating: ratingOf(rating),
    games: gamesOf(childrenOf(history)).slice(0, PROFILE_GAMES),
    seen: seenOf(seen),
    ...(own ? { wallet: walletOf(fifth) } : { achievements: achievementRowsOf(fifth) }),
    at: Date.now(),
  };
}

export type ProfileLoad = { readonly ok: true; readonly data: ProfileData } | { readonly ok: false };

/** The page's profiles: each player's read at most once in PROFILE_KEEP_MS. */
export interface Profiles {
  /** The page's copy of this player's profile, of any age; null when it has none. */
  peek(uid: Uid): ProfileData | null;
  /**
   * The page's copy while it is younger than PROFILE_KEEP_MS, else one new read; calls for the
   * same player while it runs share it. The wallet is read for the page's own player only.
   * Never rejects: a failed read keeps no copy, so the next call reads again.
   */
  load(uid: Uid): Promise<ProfileLoad>;
}

class PageProfiles implements Profiles {
  /** By uid; a Map keeps its order of insertion, so the first entry is the oldest copy. */
  private readonly kept = new Map<Uid, ProfileData>();
  private readonly reading = new Map<Uid, Promise<ProfileLoad>>();

  constructor(private readonly client: FirebaseClient, private readonly me: Uid) {}

  peek(uid: Uid): ProfileData | null {
    return this.kept.get(uid) ?? null;
  }

  load(uid: Uid): Promise<ProfileLoad> {
    const copy = this.kept.get(uid);
    if (copy && Date.now() < copy.at + PROFILE_KEEP_MS) return Promise.resolve({ ok: true, data: copy });
    let pending = this.reading.get(uid);
    if (!pending) {
      pending = this.read(uid).finally(() => this.reading.delete(uid));
      this.reading.set(uid, pending);
    }
    return pending;
  }

  private async read(uid: Uid): Promise<ProfileLoad> {
    try {
      const data = await readProfile(this.client, uid, uid === this.me);
      this.kept.delete(uid);
      this.kept.set(uid, data);
      for (const old of this.kept.keys()) {
        if (this.kept.size <= PROFILES_KEPT) break;
        this.kept.delete(old);
      }
      return { ok: true, data };
    } catch (error) {
      console.warn('[scape] a profile could not be read:', error);
      return { ok: false };
    }
  }
}

const pages = new WeakMap<FirebaseClient, Profiles>();

/** The page's profiles: every screen with the same client shares their copies. */
export function profilesOf(ctx: Pick<OnlineContext, 'client' | 'uid'>): Profiles {
  let profiles = pages.get(ctx.client);
  if (!profiles) pages.set(ctx.client, (profiles = new PageProfiles(ctx.client, ctx.uid)));
  return profiles;
}
