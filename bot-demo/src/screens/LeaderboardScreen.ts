// #/leaderboard: the season's top 100 (net/leaderboard.ts). The board is read when the screen
// opens, unless this page read it less than a minute ago, and never followed; Refresh reads it
// again once that minute is over. Each row: place, name (a link to the player's profile,
// #/profile/<uid>), title and rating, and the player's own row stands out. Below the board: where
// the top 100 starts, or what it takes to get on it. A place below the top 100 is never shown,
// because nobody can know it. Names are other players' text: text nodes only, inside <bdi>.

import '../styles/leaderboard.css';
import type { AppScreen, ShellContext } from '../main';
import { configOf } from '../net/config';
import { leaderboardOf, topStartsAt, type Board, type BoardRow, type Leaderboard } from '../net/leaderboard';
import { timeText } from '../net/rate';
import { el } from '../ui/dom';
import { displayText } from '../ui/sanitize';
import { titleOf } from '../ui/titles';

/** Every sentence of the screen. */
export const LB_TEXT = {
  title: 'Leaderboard',
  loading: 'Loading the board…',
  closed: 'The leaderboard is unavailable right now.',
  failed: "The board couldn't be loaded. Check your connection and try again.",
  notRefreshed: "The board couldn't be refreshed. Check your connection and try again.",
  empty: 'Nobody is on the board yet.',
  asOf: (time: string) => `As of ${time}`,
  refresh: 'Refresh',
  refreshing: 'Refreshing…',
  retry: 'Try again',
  once: 'The board can be refreshed once a minute.',
  startsAt: (rating: number) => `Top 100 starts at ${rating}.`,
  joinAfter: (games: number) => `Players appear here once they have played ${games} ranked ${games === 1 ? 'game' : 'games'}.`,
  join: 'Players appear here once their placement games are over.',
  you: 'You',
  back: 'Back to Lobby',
} as const;

export class LeaderboardScreen implements AppScreen {
  private readonly root: HTMLElement;
  private readonly season = el('p', { class: 'lb-season', attrs: { id: 'lb-season' } });
  private readonly asOf = el('p', { class: 'lb-as-of', attrs: { id: 'lb-as-of' } });
  private readonly refresh = el('button', {
    class: 'lb-refresh',
    attrs: { id: 'btn-lb-refresh', type: 'button' },
    on: { click: () => this.load() },
  }, LB_TEXT.refresh);
  private readonly status = el('p', { class: 'lb-status', attrs: { id: 'lb-status', role: 'status' } });
  private readonly rows = el('tbody', { attrs: { id: 'lb-rows' } });
  private readonly table = el('table', { class: 'lb-table', attrs: { id: 'lb-table', hidden: true } },
    el('thead', null, el('tr', null,
      el('th', { class: 'lb-place', attrs: { scope: 'col' } }, '#'),
      el('th', { attrs: { scope: 'col' } }, 'Player'),
      el('th', { attrs: { scope: 'col' } }, 'Title'),
      el('th', { class: 'lb-rating', attrs: { scope: 'col' } }, 'Rating'))),
    this.rows);
  private readonly foot = el('p', { class: 'lb-foot', attrs: { id: 'lb-foot' } });
  private readonly board: Leaderboard;
  /** The board on screen; null before the first one arrives. */
  private shown: Board | null = null;
  private reading = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  constructor(private readonly ctx: ShellContext) {
    this.board = leaderboardOf(ctx.client);
    this.root = el('div', { class: 'lb-screen', attrs: { id: 'leaderboard-screen' } },
      el('main', { class: 'lb-card', attrs: { 'aria-labelledby': 'lb-title' } },
        el('header', { class: 'lb-head' },
          el('h1', { class: 'lb-title', attrs: { id: 'lb-title' } }, LB_TEXT.title),
          this.season),
        el('div', { class: 'lb-bar' }, this.asOf, this.refresh),
        this.status,
        el('div', { class: 'lb-table-wrap' }, this.table),
        this.foot,
        el('button', {
          class: 'lb-back',
          attrs: { id: 'btn-leaderboard-back', type: 'button' },
          on: { click: () => ctx.navigate({ name: 'lobby' }, { replace: true }) },
        }, LB_TEXT.back),
      ),
    );
    this.load();
  }

  getElement(): HTMLElement {
    return this.root;
  }

  destroy(): void {
    this.destroyed = true;
    this.clearTimer();
  }

  /** The page's copy, or one read once the copy is a minute old (net/leaderboard.ts decides). */
  private load(): void {
    this.reading = true;
    this.clearTimer();
    if (this.shown === null) this.say(LB_TEXT.loading);
    this.showRefresh();
    void this.board.load().then((result) => {
      if (this.destroyed) return;
      this.reading = false;
      if (result.ok) this.show(result.board);
      else if (result.why === 'closed') this.say(LB_TEXT.closed);
      else this.say(this.shown === null ? LB_TEXT.failed : LB_TEXT.notRefreshed);
      this.showRefresh(result.ok ? null : LB_TEXT.retry);
    });
  }

  private say(text: string): void {
    this.status.textContent = text;
  }

  private show(board: Board): void {
    const config = configOf(this.ctx.client).value;
    this.season.textContent = config.season?.k === board.season ? config.season.name : '';
    this.asOf.textContent = LB_TEXT.asOf(timeText(board.at, Date.now()));
    this.say(board.rows.length === 0 ? LB_TEXT.empty : '');
    if (board !== this.shown) this.rows.replaceChildren(...board.rows.map((row) => this.row(row, titleOf(config, { r: row.rating }).text)));
    this.table.hidden = board.rows.length === 0;
    const start = topStartsAt(board);
    const place = config.elo?.place;
    this.foot.textContent = start !== null ? LB_TEXT.startsAt(start) : place !== undefined ? LB_TEXT.joinAfter(place) : LB_TEXT.join;
    this.shown = board;
  }

  private row(row: BoardRow, title: string): HTMLElement {
    const me = row.uid === this.ctx.uid;
    const name = el('a', {
      class: 'lb-name',
      attrs: { href: `#/profile/${row.uid}` },
      on: {
        click: (event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; // a new tab or window
          event.preventDefault();
          this.ctx.navigate({ name: 'profile', uid: row.uid });
        },
      },
    }, el('bdi', { attrs: { 'data-name-of': row.uid } }, displayText(row.name)));
    return el('tr', { class: ['lb-row', me && 'is-me'], attrs: { 'data-uid': row.uid, 'aria-current': me ? 'true' : null } },
      el('td', { class: 'lb-place' }, row.place),
      el('td', { class: 'lb-player' }, el('span', { class: 'lb-player-in' }, name, me && el('span', { class: 'lb-you' }, LB_TEXT.you))),
      el('td', { class: 'lb-rank' }, title),
      el('td', { class: 'lb-rating' }, row.rating));
  }

  /**
   * Refresh is there while a read is allowed: not during one, and not before the board on screen
   * is a minute old. `label` replaces its text, for Try again.
   */
  private showRefresh(label: string | null = null): void {
    const waitMs = this.board.nextReadAt - Date.now();
    const young = this.shown !== null && this.board.board === this.shown && waitMs > 0;
    this.refresh.textContent = this.reading && this.shown !== null ? LB_TEXT.refreshing : label ?? LB_TEXT.refresh;
    this.refresh.hidden = this.reading && this.shown === null;
    this.refresh.disabled = this.reading || (young && label === null);
    this.refresh.title = young && label === null ? LB_TEXT.once : '';
    if (!this.reading && young && label === null) {
      this.clearTimer();
      this.timer = setTimeout(() => {
        this.timer = null;
        if (!this.destroyed) this.showRefresh();
      }, waitMs);
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
