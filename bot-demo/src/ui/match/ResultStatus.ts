// The result of the match, over the Victory, Defeat and No Contest dialogs: who wins and why (how
// a game played to its end was won, when it wasn't by life), how long the result can still be
// disputed, and what a ranked match did to the rating, the SP and the points in the Saturday Cup.
//
// The session settles all of that by itself (CONTRACT.md §4.9 FINAL): a concede or a forfeit is
// final at once, and so is a result that the opponent's game agrees with; any other is final
// disputeWindowMs after it was claimed. Nobody has to stay for it, and the words say so.
//
// Rating and SP come once the result has been counted (result/applied): the change and the new
// rating from history/{me}/{mid}, the SP from the wallet as it was before and as it is then, less
// what the player has spent (shop/{me}). A ranked match goes by the session's rankedResult
// (CONTRACT.md §6.12): it knows a ruling that names a winner, and an apply this page gave up on for
// now ('later'). A moment later the page has handed the game in to the cup (net/cup.ts), if it belongs
// to one, and the player's row there has the points.
import { WIN_CONDITION_LANDSCAPES } from '../../game/constants';
import { nextFinalityAt, type RankedResult } from '../../match/online/result';
import {
  historyRowPath,
  isRankedMeta,
  shopPath,
  utcDay,
  walletPath,
  type ClaimWhy,
  type HistoryRow,
  type Limits,
  type Outcome,
  type WalletRow,
} from '../../net/contract';
import { cupOf } from '../../net/cup';
import { leftOf, shopRowsOf } from '../../net/shop';
import type { MatchChromeContext, MatchChromeItem, MountedItem } from '../../screens/match/chrome';
import '../../styles/match-status.css';
import { el } from '../dom';
import { clockText, say } from './ConnectionBanner';

export const resultStatus: MatchChromeItem = { id: 'result-status', slot: 'result', order: 20, mount: mountResultStatus };

/** What a counted ranked match gave this player. `sp` is null when the wallet before it is not known. */
interface Gains {
  readonly rating: number;
  readonly change: number;
  readonly total: number;
  readonly sp: number | null;
  readonly firstWin: boolean;
}

export function mountResultStatus({ session, client, viewerUid }: Pick<MatchChromeContext, 'session' | 'client' | 'viewerUid'>): MountedItem {
  const db = client.sdk.database;
  const read = async <T>(path: string): Promise<T | null> => (await db.get(db.ref(client.db, path))).val() as T | null;

  /** The wallet before this match; undefined when it is not known. */
  let before: WalletRow | null | undefined;
  let gains: Gains | null = null;
  /** Ends following the wallet; null until the result has been counted. */
  let offWallet: (() => void) | null = null;
  let disposed = false;
  let tickTimer: ReturnType<typeof setInterval> | null = null;

  const headline = el('span');
  const countdown = el('span', { class: 'match-clock', attrs: { 'aria-live': 'off' } });
  const why = el('p', { attrs: { id: 'match-result-why' } });
  const rating = el('p', { attrs: { id: 'match-result-rating' } });
  const sp = el('p', { attrs: { id: 'match-result-sp' } });
  const cupLine = el('p', { attrs: { id: 'match-result-cup' } });
  const box = el('div', { class: 'match-notice', attrs: { id: 'match-result', hidden: true } },
    el('strong', null, headline, countdown), why, rating, sp, cupLine);

  const isRanked = isRankedMeta(session.meta());
  const cup = isRanked ? cupOf({ client, uid: viewerUid }) : null;
  /** The player's row in the cup now, and the one before its last game. */
  let cupRow = cup?.mine;
  let cupBefore = cupRow;
  const offCup = cup?.subscribe(() => {
    if (cup.mine?.g !== cupRow?.g) cupBefore = cupRow;
    cupRow = cup.mine;
    draw();
  });

  if (isRanked) {
    read<WalletRow>(walletPath(viewerUid)).then(
      (row) => {
        if (row?.m !== session.mid) before = row;
      },
      (error: unknown) => console.warn('[scape] your SP could not be read:', error),
    );
  }

  /**
   * The wallet and the history row are written together with result/applied, but this page can hear of
   * the result a moment before it hears of the wallet, and a single read would answer with what the page
   * has. So the wallet is followed until it is the one after this match; by then the history row is there.
   */
  function followGains(at: number): void {
    offWallet = () => {}; // what the page knows already comes before onValue() returns
    offWallet = db.onValue(db.ref(client.db, walletPath(viewerUid)), (snap) => {
      const wallet = snap.val() as WalletRow | null;
      if (wallet?.m === session.mid && !gains) void readGains(at, wallet);
    }, failed);
  }

  const failed = (error: unknown) => console.warn('[scape] your rating could not be read:', error);

  async function readGains(at: number, wallet: WalletRow): Promise<void> {
    try {
      const [game, bought] = await Promise.all([read<HistoryRow>(historyRowPath(viewerUid, session.mid)), read<unknown>(shopPath(viewerUid))]);
      if (!game || disposed) return;
      gains = {
        rating: game.r,
        change: game.d,
        total: leftOf(wallet, shopRowsOf(bought)),
        sp: before === undefined ? null : wallet.sp - (before?.sp ?? 0),
        firstWin: before !== undefined && game.w && before?.fw !== utcDay(at),
      };
      draw();
    } catch (error) {
      failed(error);
    }
  }

  function draw(): void {
    const outcome = session.outcome;
    box.hidden = outcome.kind === 'open';
    if (outcome.kind === 'open') return;
    const ranked = isRankedMeta(session.meta());
    const rr = session.rankedResult;
    // An admin's ruling that names a winner: the outcome stays a no contest (matchOutcome() knows no rulings).
    const ruled = (rr.kind === 'counting' || rr.kind === 'applied') && rr.why === 'ruled' ? rr.w : null;
    const won = ruled !== null ? ruled === viewerUid : outcome.kind !== 'nocontest' && outcome.w === viewerUid;
    box.classList.toggle('is-good', won);
    box.classList.toggle('is-info', !won);
    say(headline, ruled !== null ? `${won ? 'You win' : 'Your opponent wins'}: decided by review` : headlineOf(outcome, won, ranked));
    say(countdown, outcome.kind === 'claimed' ? ` (can be disputed for ${clockText(untilFinal())})` : '');
    tell(why, ruled !== null ? 'An admin reviewed the game and named the winner.' : whyOf(outcome, won, session.limits, endReasonOf(outcome)));
    tell(rating, ranked ? ratingOf(rr, gains) : '');
    tell(sp, gains ? spOf(gains) : '');
    tell(cupLine, rr.kind === 'applied' ? cupText(rr.at) : '');

    if (outcome.kind === 'claimed') tickTimer ??= setInterval(draw, 1000);
    else stopTicking();
  }

  /** The game's own reason (GameState.endReason) once this page's game has the claim's winner too. */
  function endReasonOf(outcome: Outcome): string | undefined {
    const state = session.state();
    return outcome.kind !== 'open' && outcome.kind !== 'nocontest' && state?.winner === outcome.w ? state.endReason : undefined;
  }

  function untilFinal(): number {
    const now = session.serverNow();
    return (nextFinalityAt(session.meta()!, session.result(), session.presence(), now, session.limits) ?? now) - now;
  }

  function ratingOf(rr: RankedResult, counted: Gains | null): string {
    const meta = session.meta();
    const placement = isRankedMeta(meta) && meta.pl;
    switch (rr.kind) {
      case 'unranked':
      case 'open':
        return '';
      case 'review':
        return 'Your rating stays as it is, unless the review names a winner.';
      case 'nocontest':
        return 'Your rating stays as it is.';
      case 'confirming':
        return placement ? 'Placement game: your rating stays as it is.' : 'Your rating changes once the result is confirmed.';
      case 'counting':
        if (placement) return 'Placement game: your rating stays as it is.';
        return rr.later ? 'Your rating could not be saved just now: it changes the next time you open the game.' : 'Your rating changes in a moment.';
      case 'applied':
        if (counted) {
          if (placement) return `Placement game: your rating stays at ${counted.rating}.`;
          return `Rating ${counted.rating} (${counted.change === 0 ? 'no change' : signed(counted.change)})`;
        }
        return placement ? 'Placement game: your rating stays as it is.' : 'Your rating changes in a moment.';
    }
  }

  /** The points of this match: its row comes after the apply `at`. A row that came before is another game's. */
  function cupText(at: number): string {
    if (!cupRow || cupBefore === undefined || cupRow.at < at) return '';
    const points = cupRow.p - (cupBefore?.p ?? 0);
    return `Saturday Cup: +${points} ${points === 1 ? 'point' : 'points'}, ${cupRow.p} so far.`;
  }

  function stopTicking(): void {
    if (tickTimer !== null) clearInterval(tickTimer);
    tickTimer = null;
  }

  function update(): void {
    draw();
    const rr = session.rankedResult;
    if (rr.kind === 'applied' && offWallet === null) followGains(rr.at);
  }
  // A ranked result also changes without a new snapshot: the window ends, this page's apply gives up.
  const offRanked = session.onRankedResult(() => {
    if (!disposed) update();
  });

  return {
    el: el('div', { class: 'match-notices', attrs: { role: 'status' } }, box),
    update,
    dispose() {
      disposed = true;
      offRanked();
      offWallet?.();
      offCup?.();
      stopTicking();
    },
  };
}

// ── Words ─────────────────────────────────────────────────────────────────────

function headlineOf(outcome: Outcome, won: boolean, ranked: boolean): string {
  if (outcome.kind === 'nocontest') {
    // A ranked dispute waits for an admin's decision (CONTRACT.md §4.13).
    return ranked && outcome.why === 'dispute' ? 'No contest: recorded for review' : 'No contest: nobody wins';
  }
  return `${won ? 'You win' : 'Your opponent wins'}: ${outcome.kind === 'final' ? 'confirmed' : 'confirming'}`;
}

function whyOf(outcome: Outcome, won: boolean, limits: Pick<Limits, 'abandonMs' | 'afkLimit'>, endReason: string | undefined): string {
  if (outcome.kind === 'open') return '';
  const text = outcome.kind === 'nocontest' ? noContestReason(outcome.why)
    : outcome.why === 'game' ? wonHow(endReason, won) : claimReason(outcome.why, won, limits);
  const sentence = text === '' ? '' : `${text[0].toUpperCase()}${text.slice(1)}.`;
  return outcome.kind === 'claimed' ? `${sentence} You don't have to wait here.`.trim() : sentence;
}

/** Why a player won or lost, to go on after "You win: "; empty when the game was played to its end. */
export function claimReason(why: ClaimWhy, won: boolean, limits: Pick<Limits, 'abandonMs' | 'afkLimit'>): string {
  const who = won ? 'your opponent' : 'you';
  switch (why) {
    case 'game':
      return '';
    case 'concede':
      return `${who} conceded`;
    case 'afk':
      return `${who} let the turn clock run out ${limits.afkLimit} times in a row`;
    case 'abandon':
      return `${won ? 'your opponent was' : 'you were'} away for more than ${clockText(limits.abandonMs)}`;
    case 'noreveal':
      return `${won ? 'your opponent' : 'this device'} did not finish connecting`;
    case 'noancient':
      return `${who} did not choose an Ancient in time`;
  }
}

/**
 * How a game played to its end was won, from the game's endReason (CONTRACT.md END_REASONS), as a
 * sentence without its full stop; empty for a win by life, and for a reason not known (yet).
 */
export function wonHow(endReason: string | undefined, won: boolean): string {
  const who = won ? 'you' : 'your opponent';
  switch (endReason) {
    case 'imagination':
      return `${who} won by Imagination`;
    case 'finalBlow':
      return `${who} won by a final blow`;
    case 'landscapes':
      return `${who} won with ${WIN_CONDITION_LANDSCAPES} landscapes`;
    default:
      return '';
  }
}

/** Why a match has no winner, to go on after "No contest: ". */
export function noContestReason(why: Extract<Outcome, { kind: 'nocontest' }>['why']): string {
  switch (why) {
    case 'noshow':
      return 'a player did not connect in time';
    case 'noancient':
      return 'an Ancient was not chosen in time';
    case 'stale':
      return 'the match was not finished within a day';
    case 'maxseq':
      return 'the match reached the most moves a match can have';
    case 'dispute':
      return 'the two devices did not agree on what happened in the game';
  }
}

function spOf({ total, sp, firstWin }: Gains): string {
  return sp === null ? `SP ${total}` : `SP ${total} (${signed(sp)}${firstWin ? ', first win of the day' : ''})`;
}

const signed = (n: number): string => (n < 0 ? `−${-n}` : `+${n}`);

/** A line of the box, gone when it has nothing to say. */
function tell(line: HTMLElement, text: string): void {
  say(line, text);
  line.hidden = text === '';
}
