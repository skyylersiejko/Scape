// An account's achievements in the database, ach/{uid} (docs/multiplayer/CONTRACT.md §4.15), kept in
// step with what the player has done. One per page; it lives as long as the page.
//
// It reads the rows once, when the player turns out to have an account, and copies them into this
// browser's record (achievements.ts), which every screen shows. From then on it follows the player's
// own rating, wallet and points in the Saturday Cup (cup.ts) and writes the rows that these prove. What
// a single ranked win proves it looks up in that match, and only while one of those is left to unlock.
// What the record has and the database lacks, from games against Willow or as a guest, it hands in, and
// after it the guest's card back, whose parts ask for these rows. One set() per row, so that a refusal
// holds up nothing else, and one try per row and page.

import type { OnlineContext } from '../main';
import type { Uid } from '../game/actions/types';
import { accountOf, type PageAccount } from './account';
import { achievementsOfPage, isProof, type Achievements } from './achievements';
import { configOf } from './config';
import {
  ACHIEVEMENT_IDS,
  ANCIENT_IDS,
  CUP_BADGES,
  CUP_CROWN_MIN,
  GIANT_GAIN,
  NIGHTS_NEEDED,
  RATED_ACHIEVEMENTS,
  REPORTED_ACHIEVEMENTS,
  achievementPath,
  achievementsPath,
  actionPath,
  claimPath,
  historyRowPath,
  isMatchId,
  metaPath,
  pickPath,
  ratingPath,
  walletPath,
  winDaysPath,
  type AchievementId,
  type AchievementRows,
  type MatchId,
  type RatedAchievement,
  type RatingRow,
} from './contract';
import { cupOf, type PageCup } from './cup';
import type { FirebaseClient } from './firebase';
import { gamesOf } from './leaderboard';
import { serverNow } from './serverTime';

/** The player's own numbers that achievements count. */
export interface AchievementCounts {
  /** From ratings/{me}; null before the first ranked game. */
  readonly rating: Pick<RatingRow, 'r' | 'g' | 'w' | 'st'> | null;
  /** UTC days with a ranked win. */
  readonly nights: number;
  /** Points in the Saturday Cup, until it is over: the next one begins at 0. */
  readonly cup: number;
}

/**
 * From a change to the work on it. The page's own write of a result shows here before the server has
 * taken it; a refused one is gone again by then.
 */
export const SETTLE_MS = 1_000;

const field = (row: unknown, key: string): unknown =>
  row !== null && typeof row === 'object' && Object.hasOwn(row, key) ? (row as Record<string, unknown>)[key] : undefined;
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** ach/{uid} as it is read; what is no row of it is left out. */
export function achievementRowsOf(raw: unknown): AchievementRows {
  const rows: AchievementRows = {};
  for (const id of ACHIEVEMENT_IDS) {
    const proof = field(raw, id);
    if (isProof(proof)) rows[id] = proof;
  }
  const days = field(raw, 'days');
  const [n, d] = [field(days, 'n'), field(days, 'd')];
  return isNumber(n) && isNumber(d) ? { ...rows, days: { n, d } } : rows;
}

type OwnRating = Pick<RatingRow, 'r' | 'g' | 'w' | 'st' | 'bs' | 'best' | 'm'>;

function ownRating(raw: unknown): OwnRating | null {
  const numbers = ['r', 'g', 'w', 'st', 'bs', 'best'].map((key) => field(raw, key));
  if (!numbers.every(isNumber)) return null;
  const [r, g, w, st, bs, best] = numbers;
  const m = field(raw, 'm');
  return { r, g, w, st, bs, best, ...(isMatchId(m) ? { m } : {}) };
}

export class AccountAchievements {
  private rows: AchievementRows | null = null;
  /** The rows were not what this page thought: read them again. */
  private stale = false;
  private rating: OwnRating | null = null;
  /** wallet/{me}/fw: the UTC day of the last ranked win. */
  private lastWinDay = 0;
  /** The last match whose proofs were looked up. */
  private looked: MatchId | null = null;
  private readonly tried = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly offs: Array<() => void> = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private working = false;
  /** Something changed while it was working. */
  private again = false;
  private following = false;
  private stopped = false;

  private readonly account: PageAccount;
  private readonly cup: PageCup;

  constructor(private readonly client: FirebaseClient, private readonly uid: Uid, private readonly record: Achievements) {
    this.account = accountOf({ client, uid });
    this.cup = cupOf({ client, uid });
    this.offs.push(this.account.subscribe(({ step }) => {
      if (step === 'loading' || step === 'guest') return;
      this.follow();
      this.soon();
    }));
  }

  get counts(): AchievementCounts {
    const { now, mine } = this.cup;
    return { rating: this.rating, nights: this.rows?.days?.n ?? 0, cup: mine && now.begun !== now.over ? mine.p : 0 };
  }

  /** Calls `listener` whenever the counts change. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.listeners.clear();
    for (const off of this.offs.splice(0)) off();
  }

  /** From here on the player has an account. */
  private follow(): void {
    if (this.following || this.stopped) return;
    this.following = true;
    const { onValue, ref } = this.client.sdk.database;
    const value = (path: string, take: (raw: unknown) => void) => onValue(ref(this.client.db, path), (snap) => {
      take(snap.val());
      this.changed();
      this.soon();
    }, (error) => console.warn(`[scape] achievements: ${path} could not be read:`, error));
    this.offs.push(
      value(ratingPath(this.uid), (raw) => { this.rating = ownRating(raw); }),
      value(walletPath(this.uid), (raw) => {
        const day = field(raw, 'fw');
        this.lastWinDay = isNumber(day) ? day : 0;
      }),
      configOf(this.client).subscribe(() => this.soon()),
      this.record.subscribe(() => this.soon()),
      this.cup.subscribe(() => {
        this.changed();
        this.soon();
      }),
    );
    void this.settle(); // the rows are wanted at once
  }

  private soon(): void {
    this.again = true;
    clearTimeout(this.timer);
    if (!this.working) this.timer = setTimeout(() => void this.settle(), SETTLE_MS);
  }

  private async settle(): Promise<void> {
    clearTimeout(this.timer);
    this.working = true;
    this.again = false;
    try {
      await this.work();
    } catch (error) {
      console.warn('[scape] achievements:', error);
    }
    this.working = false;
    if (this.again) this.soon();
  }

  /** Writes what is proven and not there. */
  private async work(): Promise<void> {
    const rows = this.rows && !this.stale ? this.rows : await this.read();
    const day = this.lastWinDay;
    if (day > (rows.days?.d ?? 0) && !this.tried.has(`days ${day}`)) {
      const days = { n: (rows.days?.n ?? 0) + 1, d: day };
      if (await this.put(`days ${day}`, winDaysPath(this.uid), days)) {
        rows.days = days;
        this.changed();
      }
    }
    for (const [id, proof] of this.proven(rows)) await this.add(rows, id, proof);
    const { m } = this.rating ?? {};
    if (m !== undefined && m !== this.looked) {
      for (const id of await this.provenBy(m, rows)) await this.add(rows, id, m);
      this.looked = m;
    }
    await this.account.handInSkin(rows);
  }

  /** Adds one row, unless it is there or was tried. `proof` is a match or a cup; null: the server's time. */
  private async add(rows: AchievementRows, id: AchievementId, proof: string | null): Promise<void> {
    if (!this.isOpen(rows, id)) return;
    const { serverTimestamp } = this.client.sdk.database;
    if (await this.put(id, achievementPath(this.uid, id), proof ?? serverTimestamp())) {
      rows[id] = proof ?? Math.round(serverNow());
      this.record.unlock(id, rows[id]);
    } else if (proof !== null && REPORTED.has(id)) {
      this.record.drop(id); // the database doesn't know this match
    }
  }

  private async read(): Promise<AchievementRows> {
    const rows = achievementRowsOf(await this.one(achievementsPath(this.uid)));
    this.rows = rows;
    this.stale = false;
    const { days: _days, ...got } = rows;
    this.record.belongTo(this.uid, got);
    this.changed();
    return rows;
  }

  private isOpen(rows: AchievementRows, id: AchievementId): boolean {
    return rows[id] === undefined && !this.tried.has(id);
  }

  /** What the rating, the count of days, the cup and this browser's record prove, with the match or the cup where one does. */
  private proven(rows: AchievementRows): Array<[AchievementId, string | null]> {
    const proven: Array<[AchievementId, string | null]> = [];
    const place = configOf(this.client).value.elo?.place;
    for (const id of Object.keys(RATED_ACHIEVEMENTS) as RatedAchievement[]) {
      const { f, min } = RATED_ACHIEVEMENTS[id];
      const needed = min === 'place' ? place : min;
      if (this.rating && needed !== undefined && this.rating[f] >= needed) proven.push([id, null]);
    }
    if ((rows.days?.n ?? 0) >= NIGHTS_NEEDED) proven.push(['nights', null]);
    const { now, mine, winner } = this.cup;
    for (const id of Object.keys(CUP_BADGES) as Array<keyof typeof CUP_BADGES>) {
      if (now.begun && mine && mine.p >= CUP_BADGES[id]) proven.push([id, now.begun.k]);
    }
    if (now.over && winner?.u === this.uid && winner.p >= CUP_CROWN_MIN) proven.push(['champion', now.over.k]);
    const { got } = this.record.record;
    for (const id of REPORTED) {
      const proof = got[id];
      if (proof !== undefined) proven.push([id, typeof proof === 'string' ? proof : null]);
    }
    return proven;
  }

  /** What one applied ranked game proves, if it was won. */
  private async provenBy(mid: MatchId, rows: AchievementRows): Promise<AchievementId[]> {
    const open = (['giant', 'imagine', ...ANCIENT_IDS] as const).filter((id) => this.isOpen(rows, id));
    if (open.length === 0) return [];
    const [game] = gamesOf([[mid, await this.one(historyRowPath(this.uid, mid))]]);
    if (!game?.won) return [];
    const ancient = await this.one(`${pickPath(mid, this.uid)}/d`);
    // Its fifth use ends the game, in the same move. As in the database's rule, the player has made it.
    const byImagination = async () => {
      if (ancient !== 'field_of_imagination' || game.why !== 'game') return false;
      const seq = await this.one(`${claimPath(mid)}/seq`);
      const last = isNumber(seq) && seq >= 1 ? await this.one(actionPath(mid, seq)) : null;
      const [seat, action] = [field(last, 'by'), field(last, 'a')];
      return (seat === 'a' || seat === 'b') && typeof action === 'string' && action.startsWith('{"t":"useAncient"')
        && await this.one(`${metaPath(mid)}/${seat}`) === this.uid;
    };
    const proven: AchievementId[] = [];
    for (const id of open) {
      if (id === 'giant' ? game.change >= GIANT_GAIN : id === 'imagine' ? await byImagination() : id === ancient) proven.push(id);
    }
    return proven;
  }

  private async one(path: string): Promise<unknown> {
    const { get, ref } = this.client.sdk.database;
    return (await get(ref(this.client.db, path))).val();
  }

  /** Writes one row. Whether it is there now. */
  private async put(what: string, path: string, value: unknown): Promise<boolean> {
    if (this.stopped) return false;
    this.tried.add(what);
    const { ref, set } = this.client.sdk.database;
    try {
      await set(ref(this.client.db, path), value);
      return true;
    } catch (error) {
      console.warn(`[scape] achievements: ${path} was refused:`, error);
      this.stale = true; // perhaps another device of the player was first
      return false;
    }
  }

  private changed(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        console.error('[scape] achievements: a listener failed:', error);
      }
    }
  }
}

/** What this browser's record can have before the database: the player's own word, and a match played as a guest. */
const REPORTED: ReadonlySet<AchievementId> = new Set<AchievementId>([...REPORTED_ACHIEVEMENTS, 'first']);

const pages = new WeakMap<FirebaseClient, AccountAchievements>();

/** This page's one, for all its screens. Made on the first call. */
export function accountAchievementsOf({ client, uid }: Pick<OnlineContext, 'client' | 'uid'>): AccountAchievements {
  let page = pages.get(client);
  if (!page) pages.set(client, (page = new AccountAchievements(client, uid, achievementsOfPage())));
  return page;
}
