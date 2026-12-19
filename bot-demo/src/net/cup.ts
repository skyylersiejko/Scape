// The Saturday Cup (docs/multiplayer/CONTRACT.md §4.17) as this page knows it: which cup is on, the
// player's own points, and who won the last one. One per page; it lives as long as the page.
//
// It also hands in the player's games. Every ranked game that was paired in a cup's hours counts, and
// the page finds it in the own rating, whoever applied it: right after the game, or when the page is
// opened again before the cup's end. The server takes a game once, so two pages of one player do no harm.

import type { OnlineContext } from '../main';
import { accountOf } from './account';
import { configOf, type Cup } from './config';
import {
  cupRowPath,
  cupScoreUpdate,
  cupTopPath,
  historyRowPath,
  isMatchId,
  metaPath,
  ratingPath,
  type CupRow,
  type CupTop,
  type MatchId,
  type RatingRow,
} from './contract';
import { serverNow } from './serverTime';

/** What the calendar says at one moment. */
export interface CupsNow {
  /** The cup that began last, on or over: its table is the one to show. */
  readonly begun: Cup | null;
  /** The next one to begin. */
  readonly next: Cup | null;
  /** The last one whose results are all in. */
  readonly over: Cup | null;
  /** When any of this changes, or the hours of the one that is on are over; null: the calendar has nothing more. */
  readonly until: number | null;
}

export function cupsAt(calendar: readonly Cup[], now: number): CupsNow {
  const last = (is: (cup: Cup) => boolean) => calendar.filter(is).at(-1) ?? null;
  const changes = calendar.flatMap(({ from, to, end }) => [from, to, end + 1]).filter((at) => at > now);
  return {
    begun: last(({ from }) => from <= now),
    next: calendar.find(({ from }) => from > now) ?? null,
    over: last(({ end }) => end < now),
    until: changes.length > 0 ? Math.min(...changes) : null,
  };
}

const field = (row: unknown, key: string): unknown =>
  row !== null && typeof row === 'object' && Object.hasOwn(row, key) ? (row as Record<string, unknown>)[key] : undefined;
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** cup/{k}/s/{uid} as it is read; null for anything that is no row of it. */
export function cupRowOf(raw: unknown): CupRow | null {
  const n = field(raw, 'n');
  const numbers = ['p', 'w', 'l', 'g', 'at'].map((key) => field(raw, key));
  if (typeof n !== 'string' || !numbers.every(isNumber)) return null;
  const [p, w, l, g, at] = numbers;
  return { n, p, w, l, g, at };
}

function cupTopOf(raw: unknown): CupTop | null {
  const [u, n, p] = [field(raw, 'u'), field(raw, 'n'), field(raw, 'p')];
  return typeof u === 'string' && typeof n === 'string' && isNumber(p) ? { u, n, p } : null;
}

/** The player's last ranked game, as the own rating has it. */
type LastGame = Pick<RatingRow, 'g' | 'st' | 'at'> & { readonly m: MatchId };
function lastGameOf(raw: unknown): LastGame | null {
  const [g, st, at, m] = [field(raw, 'g'), field(raw, 'st'), field(raw, 'at'), field(raw, 'm')];
  return isNumber(g) && isNumber(st) && isNumber(at) && isMatchId(m) ? { g, st, at, m } : null;
}

/** Hands in a game this often before it gives up: each time another player took the first place in between. */
export const CUP_TRIES = 5;
/** Before it tries again, at most: two pages that were refused together should not meet again. */
const PAUSE_MS = 1_000;
/** setTimeout can't wait longer than 24 days: look again after one. */
const LONGEST_WAIT_MS = 86_400_000;

export interface PageCup {
  readonly now: CupsNow;
  /** The player's row in the cup that began last; null without one, undefined while it is not known and for a guest. */
  readonly mine: CupRow | null | undefined;
  /** First place of the last cup that is over, and who it is. */
  readonly winner: CupTop | null;
  /** Calls `listener` on every change. Returns the function that stops it. */
  subscribe(listener: () => void): () => void;
  /** For tests; a page keeps it. */
  stop(): void;
}

const pages = new WeakMap<OnlineContext['client'], PageCup>();

/** This page's one, for all its screens. Made on the first call. */
export function cupOf(ctx: Pick<OnlineContext, 'client' | 'uid'>): PageCup {
  let cup = pages.get(ctx.client);
  if (!cup) pages.set(ctx.client, (cup = openCup(ctx)));
  return cup;
}

function openCup({ client, uid }: Pick<OnlineContext, 'client' | 'uid'>): PageCup {
  const { get, onValue, ref, serverTimestamp, update } = client.sdk.database;
  const config = configOf(client);
  const account = accountOf({ client, uid });
  const listeners = new Set<() => void>();
  const offs: Array<() => void> = [];
  let now = cupsAt([], 0);
  let mine: CupRow | null | undefined;
  let winner: CupTop | null = null;
  let game: LastGame | null = null;
  /** The last game that doesn't count, or that the server wouldn't take: not looked at again. */
  let done: MatchId | null = null;
  let hasAccount = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let offRow = () => {};
  let working = false;
  let again = false;

  const warn = (what: string) => (error: unknown) => console.warn(`[scape] cup: ${what}:`, error);
  const tell = () => {
    for (const listener of [...listeners]) listener();
  };
  const one = async (path: string): Promise<unknown> => (await get(ref(client.db, path))).val();

  /** The calendar is another one, or a time in it has come. */
  function look(): void {
    const before = now;
    const at = serverNow();
    now = cupsAt(config.value.cups?.calendar ?? [], at);
    clearTimeout(timer);
    if (now.until !== null) timer = setTimeout(look, Math.min(now.until - at, LONGEST_WAIT_MS));
    if (now.begun?.k !== before.begun?.k) followRow();
    if (now.over?.k !== before.over?.k) void readWinner(now.over);
    tell();
  }

  function followRow(): void {
    offRow();
    offRow = () => {};
    mine = undefined;
    if (!hasAccount || now.begun === null) return;
    const path = cupRowPath(now.begun.k, uid);
    offRow = onValue(ref(client.db, path), (snap) => {
      mine = cupRowOf(snap.val());
      tell();
      void handIn();
    }, warn(`${path} could not be read`));
  }

  async function readWinner(cup: Cup | null): Promise<void> {
    winner = null;
    if (cup === null) return;
    try {
      winner = cupTopOf(await one(cupTopPath(cup.k)));
      tell();
    } catch (error) {
      warn('the last winner could not be read')(error);
    }
  }

  /** One at a time; what changes meanwhile is looked at afterwards. */
  async function handIn(): Promise<void> {
    again = true;
    if (working) return;
    working = true;
    while (again) {
      again = false;
      await score().catch(warn('your last game could not be handed in'));
    }
    working = false;
  }

  /** Hands in the player's last game, if it belongs to the cup that is on and is not in yet. */
  async function score(): Promise<void> {
    const { begun: cup } = now;
    const points = config.value.cups?.points;
    const name = account.state.username;
    const last = game;
    if (!cup || !points || name === null || last === null || mine === undefined) return;
    if (last.m === done || last.at < cup.from || last.g <= (mine?.g ?? 0) || serverNow() > cup.end) return;
    const pairedAt = Number(await one(`${metaPath(last.m)}/at`));
    const inHours = pairedAt >= cup.from && pairedAt < cup.to;
    // The page's own write of a result shows before the server has taken it, and a refused one is taken back.
    // It may be written again a moment later: don't give it up meanwhile.
    const isLast = () => game?.m === last.m;
    // A loss counts only when the game was played to its end.
    if (!inHours || (last.st < 0 && (await one(`${historyRowPath(uid, last.m)}/why`)) !== 'game')) {
      if (isLast()) done = last.m;
      return;
    }
    for (let left = CUP_TRIES - 1; ; left -= 1) {
      const [row, top] = await Promise.all([one(cupRowPath(cup.k, uid)), one(cupTopPath(cup.k))]);
      const before = cupRowOf(row);
      if (before !== null && before.g >= last.g) return; // another page of the player was faster
      try {
        await update(ref(client.db), cupScoreUpdate({ k: cup.k, uid, name, row: before, top: cupTopOf(top), rating: last, points }, serverTimestamp()));
        return;
      } catch (error) {
        if (!isLast()) return;
        if (left === 0) {
          done = last.m;
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.random() * PAUSE_MS));
      }
    }
  }

  offs.push(
    config.subscribe(look),
    account.subscribe(({ step }) => {
      if (!hasAccount && step !== 'loading' && step !== 'guest') {
        hasAccount = true;
        offs.push(onValue(ref(client.db, ratingPath(uid)), (snap) => {
          game = lastGameOf(snap.val());
          void handIn();
        }, warn('your rating could not be read')));
        followRow();
      }
      void handIn();
    }),
  );

  return {
    get now() { return now; },
    get mine() { return mine; },
    get winner() { return winner; },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    stop() {
      clearTimeout(timer);
      offRow();
      for (const off of offs.splice(0)) off();
    },
  };
}
