// The time on the board: the countdown of the player whom the game waits for, and in an online game (game/clock.ts) the
// rope and both players' game clocks with the extra times they have left. The boards only have a place for each
// (view.ts): what it shows changes between two drawings, so this alone writes into them.
import { clockView, type ClockView } from '../../game/clock';
import { opponentOf } from '../../game/pending';
import type { GameDeadline, GameState } from '../../types';
import { clockText } from '../../ui/clockText';
import { say } from '../../ui/dom';
import { icon } from '../../ui/icons';
import type { Seat } from './words';

export type Side = 'mine' | 'theirs';

/** The places, as markup. */
export const countdownPlace = (): string =>
  `<span id="priority-timer" class="priority-timer" hidden>${icon('timer')}<span class="priority-timer-text"></span></span>`;
/** In the window for a new Ancient: on a phone it covers the countdown and the rope. */
export const windowTimePlace = (): string => `<p class="dialog-time" aria-hidden="true" hidden>${icon('timer')}<span></span></p>`;
/** Along the line between the two sides: at the edge of the player whose time it is. */
export const ropePlace = (): string => '<div id="rope" class="rope" aria-hidden="true" hidden><i></i></div>';
export const gameClockPlace = (side: Side): string =>
  `<span class="game-clock" data-clock="${side}" role="timer" hidden>${icon('clock')}<span class="game-clock-text"></span><span class="game-clock-extra"></span></span>`;

/** The countdown turns red here. */
const URGENT_MS = 5_000;

export interface Time {
  readonly gs: GameState;
  readonly seat: Seat;
  /** The clock that the game runs on: online the server's. */
  readonly now: number;
  /** What the countdown counts to. Null: nobody is timed, or it isn't shown now. */
  readonly deadline: Pick<GameDeadline, 'actors' | 'kind' | 'at'> | null;
}

/** Writes the time into a board that is drawn. Whether the player's own rope burns and something is left of it; null while the game doesn't wait for them. */
export function showTime(board: ParentNode, time: Time): boolean | null {
  const { gs, seat, now, deadline } = time;
  const mine = clockView(gs, seat.uid, now);
  const theirs = clockView(gs, opponentOf(gs, seat.uid), now);
  const asked = deadline && [mine, theirs].find((view) => view?.asked);
  showCountdown(board, time, asked ?? null);
  showGameClock(board, 'mine', mine, 'You have');
  showGameClock(board, 'theirs', theirs, `${seat.opponent} has`);
  const rope = asked ? asked.rope : null;
  showRope(board, rope, asked === mine ? 'mine' : 'theirs');
  return asked && asked === mine ? rope !== null && rope > 0 : null;
}

function showCountdown(board: ParentNode, { seat, now, deadline }: Time, asked: ClockView | null): void {
  const place = board.querySelector<HTMLElement>('#priority-timer');
  const words = place?.querySelector<HTMLElement>('.priority-timer-text');
  if (!place || !words) return;
  place.hidden = !deadline;
  if (!deadline) {
    showInWindow(board, null);
    return say(words, '');
  }
  // Of a turn clock its own time is shown, until the extra time runs: that is shown for itself, and so is what is left of the game clock.
  const left = Math.max(0, asked ? Math.min(asked.turn, asked.game) : deadline.at - now);
  const mine = deadline.actors.includes(seat.uid);
  // A final-blow window on its empty stack: the striker's clock, whose timeout declines.
  const label = deadline.kind === 'finalBlow' ? (mine ? 'your final blow' : `${seat.opponent}'s final blow`)
    : !mine ? seat.opponent : deadline.kind === 'blocks' ? 'blocks' : 'you';
  say(words, `${Math.ceil(left / 1000)}s · ${label}`);
  place.classList.toggle('is-urgent', left <= URGENT_MS);
  showInWindow(board, mine ? left : null);
}

function showInWindow(board: ParentNode, left: number | null): void {
  const line = board.querySelector<HTMLElement>('.dialog-time');
  const words = line?.querySelector('span');
  if (!line || !words) return;
  line.hidden = left === null;
  if (left === null) return;
  say(words, `${Math.ceil(left / 1000)} s left`);
  line.classList.toggle('is-urgent', left <= URGENT_MS);
}

function showRope(board: ParentNode, left: number | null, side: Side): void {
  const rope = board.querySelector<HTMLElement>('#rope');
  const cord = rope?.querySelector<HTMLElement>('i');
  if (!rope || !cord) return;
  rope.hidden = left === null;
  if (left === null) return;
  rope.dataset.side = side;
  cord.style.transform = `translateX(${((left - 1) * 100).toFixed(2)}%)`;
}

function showGameClock(board: ParentNode, side: Side, view: ClockView | null, whose: string): void {
  const place = board.querySelector<HTMLElement>(`.game-clock[data-clock="${side}"]`);
  const words = place?.querySelector<HTMLElement>('.game-clock-text');
  const extra = place?.querySelector<HTMLElement>('.game-clock-extra');
  if (!place || !words || !extra) return;
  place.hidden = !view;
  if (!view) return;
  const left = clockText(view.game);
  say(words, left);
  place.classList.toggle('is-running', view.asked);
  place.classList.toggle('is-low', view.low);
  if (extra.childElementCount !== view.extra) extra.innerHTML = icon('timer').repeat(view.extra);
  const title = `${whose} ${left} left on the game clock${view.extra > 0 ? ` and ${view.extra} extra ${view.extra === 1 ? 'time' : 'times'}` : ''}`;
  if (place.title === title) return;
  place.title = title;
  place.setAttribute('aria-label', title);
}
