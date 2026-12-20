// The staff screen's Top 100 tab (#/admin, admins only). The board as players see it, and, for one
// row at a time that an admin opens, what could show farming (PLAN §6.2, ranked draft §8): the
// player's last 50 ranked games with the plan's two warnings, and the ranked ban of SOCIAL.md §4.8
// (until a date with a reason, or lifted again; each with its mod/log entry). The games of a row are
// read when it is opened, never those of all 100.
//
// The role can be taken away while the tab is open, and staff reads then go silent without an
// error (SOCIAL.md §6.3). So the tab listens to admins/{me} and closes as soon as that is no longer
// true. The rules decide what is allowed; this only decides what is offered.

import '../../styles/leaderboard.css';
import { configOf } from '../../net/config';
import type { HistoryWhy } from '../../net/contract';
import {
  FEW_OPPONENTS,
  NEW_PLAYER_GAMES,
  banFromRanked,
  banRuns,
  farmingSigns,
  leaderboardOf,
  liftRankedBan,
  readGames,
  readGamesPlayed,
  readRankedBan,
  type Board,
  type BoardRow,
  type FarmingSigns,
  type Game,
  type Leaderboard,
  type RankedBan,
  type StaffResult,
} from '../../net/leaderboard';
import { timeText } from '../../net/rate';
import { NOTE_MAX_LEN, SANCTION_FOREVER, adminPath } from '../../net/social-contract';
import type { MountedItem } from '../../screens/match/chrome';
import { el } from '../../ui/dom';
import { EMPTY_TEXT, displayText, sendableText } from '../../ui/sanitize';
import { titleOf } from '../../ui/titles';
import type { AdminTab, AdminTabContext } from '../registry';

/** A new ban lasts this long unless the admin picks another end. */
export const DEFAULT_BAN_MS = 7 * 86_400_000;

/**
 * timeText() of net/rate.ts with the year when it isn't the current one: a ban until next December
 * must not read like one until this December, nor a game of last year like one of this year. The
 * chats keep timeText(), which never needs a year.
 */
export function whenText(ms: number, now: number): string {
  if (new Date(ms).getFullYear() === new Date(now).getFullYear()) return timeText(ms, now);
  const text = new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  return text.replaceAll('\u202f', ' '); // as timeText(): browsers put one before PM
}

/** How each way a game can end reads in the list of games. */
export const HOW: Readonly<Record<HistoryWhy, string>> = {
  game: 'played out',
  concede: 'conceded',
  afk: 'timed out',
  abandon: 'left the match',
  noreveal: 'setup not finished',
  noancient: 'no Ancient picked',
  ruled: 'ruled by an admin',
};

export const T100_TEXT = {
  notAdmin: 'This tab is for admins, and your admin role has been taken away.',
  loading: 'Loading the board…',
  closed: 'The leaderboard is unavailable right now.',
  failed: "The board couldn't be loaded. Try again.",
  empty: 'Nobody is on the board yet.',
  intro: 'Open a row to see the player\'s last 50 ranked games, the warnings, and the ranked ban.',
  review: 'Review',
  back: 'Back to the list',
  profile: 'Open the profile',
  reading: 'Reading the last 50 games…',
  unreadable: "The games couldn't be read. Try again.",
  retry: 'Try again',
  noGames: 'No ranked games on record.',
  noWarning: (games: number) => `No warning in the last ${games} games.`,
  few: (s: FarmingSigns) => `More than half of the wins come from ${FEW_OPPONENTS} or fewer opponents: ${s.fromFew} of ${s.wins}.`,
  fresh: (s: FarmingSigns) => `More than half of the wins come from opponents with fewer than ${NEW_PLAYER_GAMES} ranked games: ${s.fromNew} of ${s.wins}.`,
  notBanned: 'Not banned from ranked.',
  // `why` as shownReason() gives it: '' for none.
  bannedUntil: (until: string, why: string) => `Banned from ranked until ${until}.${why === '' ? '' : ` Reason: ${why}`}`,
  bannedForGood: (why: string) => `Banned from ranked for good.${why === '' ? '' : ` Reason: ${why}`}`,
  banEnded: (at: string, why: string) => `An earlier ranked ban ended ${at}${why === '' ? '.' : `. Reason: ${why}`}`,
  self: "You can't ban yourself from ranked.",
  boardStays: 'A ban keeps the player out of ranked. Their row stays on the board: no client can delete it, only the console.',
  banned: 'Banned from ranked.',
  lifted: 'The ban is lifted.',
} as const;

const minus = (n: number): string => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');

/**
 * A ban's stored reason as it may be shown: through displayText(), as every stored text (SOCIAL.md
 * §6.5), since the rules take any string there. '' when nothing is left to see.
 */
export function shownReason(why: string): string {
  const shown = displayText(why).trim();
  return shown === EMPTY_TEXT ? '' : shown;
}

/** A datetime-local value for `ms`, in the admin's own zone. */
export function localInput(ms: number): string {
  const at = new Date(ms);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}`;
}

/** The moment a datetime-local value names, in the admin's own zone; NaN for anything else. */
export function fromLocalInput(value: string): number {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!parts) return Number.NaN;
  const [y, m, d, h, min] = parts.slice(1).map(Number);
  const at = new Date(y, m - 1, d, h, min);
  return at.getMonth() === m - 1 && at.getDate() === d ? at.getTime() : Number.NaN;
}

class Top100View {
  readonly root = el('section', { class: 't100', attrs: { id: 't100', 'aria-labelledby': 't100-title' } });
  private readonly board: Leaderboard;
  private admin = true;
  private disposed = false;
  /** Bumped by every new view: answers for an older one are dropped. */
  private view = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly offRole: () => void;

  constructor(private readonly ctx: AdminTabContext) {
    this.board = leaderboardOf(ctx.client);
    const { onValue, ref } = ctx.client.sdk.database;
    this.showList();
    this.offRole = onValue(ref(ctx.client.db, adminPath(ctx.uid)), (snap) => this.setAdmin(snap.val() === true), () => this.setAdmin(false));
  }

  dispose(): void {
    this.disposed = true;
    this.view += 1;
    this.clearTimer();
    this.offRole();
  }

  private setAdmin(admin: boolean): void {
    if (this.disposed || admin === this.admin) return;
    this.admin = admin;
    if (admin) this.showList();
    else {
      this.view += 1;
      this.clearTimer();
      this.root.replaceChildren(el('p', { class: 't100-status', attrs: { id: 't100-status', role: 'status' } }, T100_TEXT.notAdmin));
    }
  }

  /** Starts a new view; `current()` says whether it is still the one on screen (losing the role ends it too). */
  private next(): () => boolean {
    const mine = ++this.view;
    this.clearTimer();
    return () => !this.disposed && this.view === mine;
  }

  // ── The list ──

  private showList(): void {
    const current = this.next();
    const status = el('p', { class: 't100-status', attrs: { id: 't100-status', role: 'status' } }, T100_TEXT.loading);
    const asOf = el('p', { class: 't100-as-of', attrs: { id: 't100-as-of' } });
    const refresh = el('button', { attrs: { id: 'btn-t100-refresh', type: 'button', hidden: true }, on: { click: () => this.showList() } }, 'Refresh');
    const list = el('div', { class: 't100-list', attrs: { id: 't100-list' } });
    this.root.replaceChildren(
      el('div', { class: 't100-head' }, el('h2', { attrs: { id: 't100-title' } }, 'Top 100'), asOf, refresh),
      el('p', { class: 't100-intro' }, T100_TEXT.intro),
      status,
      list,
    );
    void this.board.load().then((result) => {
      if (!current()) return;
      refresh.hidden = false;
      if (!result.ok) {
        status.textContent = result.why === 'closed' ? T100_TEXT.closed : T100_TEXT.failed;
        return;
      }
      const { board } = result;
      status.textContent = board.rows.length === 0 ? T100_TEXT.empty : '';
      asOf.textContent = `As of ${timeText(board.at, Date.now())}`;
      list.replaceChildren(this.table(board));
      const waitMs = this.board.nextReadAt - Date.now();
      if (waitMs > 0) {
        refresh.disabled = true;
        refresh.title = 'The board can be refreshed once a minute.';
        this.timer = setTimeout(() => {
          this.timer = null;
          if (current()) Object.assign(refresh, { disabled: false, title: '' });
        }, waitMs);
      }
    });
  }

  private table(board: Board): HTMLElement {
    const config = configOf(this.ctx.client).value;
    return el('table', { class: 't100-table' },
      el('thead', null, el('tr', null,
        el('th', { class: 't100-num', attrs: { scope: 'col' } }, '#'),
        el('th', { attrs: { scope: 'col' } }, 'Player'),
        el('th', { attrs: { scope: 'col' } }, 'Title'),
        el('th', { class: 't100-num', attrs: { scope: 'col' } }, 'Rating'),
        el('th', { attrs: { scope: 'col' } }, el('span', { class: 't100-hidden' }, 'Review')))),
      el('tbody', null, board.rows.map((row) => el('tr', { attrs: { 'data-uid': row.uid } },
        el('td', { class: 't100-num' }, row.place),
        el('td', { class: 't100-player' }, el('bdi', null, displayText(row.name))),
        el('td', null, titleOf(config, { r: row.rating }).text),
        el('td', { class: 't100-num' }, row.rating),
        el('td', null, el('button', {
          class: 't100-open',
          attrs: { type: 'button', 'aria-label': `${T100_TEXT.review} ${displayText(row.name)}` },
          on: { click: () => this.showRow(row) },
        }, T100_TEXT.review))))));
  }

  // ── One row ──

  private showRow(row: BoardRow): void {
    const current = this.next();
    const status = el('p', { class: 't100-status', attrs: { id: 't100-status', role: 'status' } }, T100_TEXT.reading);
    const ban = el('div', { class: 't100-ban', attrs: { id: 't100-ban' } });
    const body = el('div', { class: 't100-body', attrs: { id: 't100-body' } });
    const title = titleOf(configOf(this.ctx.client).value, { r: row.rating }).text;
    this.root.replaceChildren(
      el('button', { class: 't100-back', attrs: { id: 'btn-t100-back', type: 'button' }, on: { click: () => this.showList() } }, T100_TEXT.back),
      el('div', { class: 't100-who' },
        el('h2', { attrs: { id: 't100-title' } }, `${row.place}. `, el('bdi', null, displayText(row.name))),
        el('p', { class: 't100-line' }, `${row.rating}, ${title}`),
        el('a', {
          class: 't100-link',
          attrs: { id: 't100-profile', href: `#/profile/${row.uid}` },
          on: { click: (event) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            this.ctx.navigate({ name: 'profile', uid: row.uid });
          } },
        }, T100_TEXT.profile)),
      ban,
      status,
      body,
    );
    void this.readBan(row, ban, current);
    void this.readGames(row, status, body, current);
  }

  private async readGames(row: BoardRow, status: HTMLElement, body: HTMLElement, current: () => boolean): Promise<void> {
    let games: Game[];
    let played: Map<string, number>;
    try {
      games = await readGames(this.ctx.client, row.uid);
      played = await readGamesPlayed(this.ctx.client, games.filter((game) => game.won).map((game) => game.opponent));
    } catch (error) {
      if (!current()) return;
      console.warn('[scape] the games of a row could not be read:', error);
      status.textContent = T100_TEXT.unreadable;
      body.replaceChildren(el('button', { attrs: { id: 'btn-t100-retry', type: 'button' }, on: { click: () => this.showRow(row) } }, T100_TEXT.retry));
      return;
    }
    if (!current()) return;
    const signs = farmingSigns(games, played);
    status.textContent = '';
    body.replaceChildren(...[
      this.warnings(signs),
      signs.opponents.length === 0 ? null : el('section', { class: 't100-part' },
        el('h3', null, 'Wins by opponent'),
        el('ul', { class: 't100-opponents', attrs: { id: 't100-opponents' } }, signs.opponents.map((o) => el('li', null,
          el('bdi', null, displayText(o.name)), `: ${o.wins} ${o.wins === 1 ? 'win' : 'wins'}`,
          el('span', { class: 't100-dim' }, o.games === null ? '' : `, ${o.games} ranked ${o.games === 1 ? 'game' : 'games'}`))))),
      el('section', { class: 't100-part' },
        el('h3', null, games.length === 0 ? T100_TEXT.noGames : `The last ${games.length} games`),
        games.length === 0 ? null : this.gamesTable(games, played)),
    ].filter((part) => part !== null));
  }

  private warnings(signs: FarmingSigns): HTMLElement {
    const lines = [signs.fewOpponents && T100_TEXT.few(signs), signs.newOpponents && T100_TEXT.fresh(signs)].filter((line): line is string => typeof line === 'string');
    return el('section', { class: 't100-part', attrs: { id: 't100-warnings' } },
      el('h3', null, 'Warnings'),
      lines.length === 0
        ? el('p', { class: 't100-ok' }, signs.games === 0 ? T100_TEXT.noGames : T100_TEXT.noWarning(signs.games))
        : lines.map((line) => el('p', { class: 't100-warn', attrs: { role: 'note' } }, line)));
  }

  private gamesTable(games: readonly Game[], played: ReadonlyMap<string, number>): HTMLElement {
    const now = Date.now();
    return el('div', { class: 't100-scroll' }, el('table', { class: 't100-table t100-games', attrs: { id: 't100-games' } },
      el('thead', null, el('tr', null, ['When', 'Opponent', 'Result', 'Change', 'Rating', 'How'].map((head, i) =>
        el('th', { class: [(i === 3 || i === 4) && 't100-num'], attrs: { scope: 'col' } }, head)))),
      el('tbody', null, games.map((game) => {
        const count = played.get(game.opponent);
        return el('tr', { class: game.won ? 't100-won' : 't100-lost', attrs: { 'data-mid': game.mid } },
          el('td', { class: 't100-when' }, whenText(game.at, now)),
          el('td', { class: 't100-player' }, el('bdi', null, displayText(game.name)), count === undefined ? null : el('span', { class: 't100-dim' }, ` (${count})`)),
          el('td', null, game.won ? 'Won' : 'Lost'),
          el('td', { class: 't100-num' }, minus(game.change)),
          el('td', { class: 't100-num' }, game.rating),
          el('td', null, HOW[game.why]));
      }))));
  }

  // ── The ranked ban ──

  private async readBan(row: BoardRow, part: HTMLElement, current: () => boolean): Promise<void> {
    part.replaceChildren(el('h3', null, 'Ranked ban'), el('p', { class: 't100-dim' }, 'One moment…'));
    let ban: RankedBan | null;
    try {
      ban = await readRankedBan(this.ctx.client, row.uid);
    } catch (error) {
      if (!current()) return;
      console.warn('[scape] a ranked ban could not be read:', error);
      part.replaceChildren(el('h3', null, 'Ranked ban'), el('p', { attrs: { id: 't100-ban-state' } }, "The ban couldn't be read."),
        el('button', { attrs: { id: 'btn-t100-ban-retry', type: 'button' }, on: { click: () => void this.readBan(row, part, current) } }, T100_TEXT.retry));
      return;
    }
    if (current()) this.showBan(row, part, ban, current);
  }

  private showBan(row: BoardRow, part: HTMLElement, ban: RankedBan | null, current: () => boolean, said = ''): void {
    const now = this.ctx.serverNow();
    const runs = banRuns(ban, now);
    const reason = ban === null ? '' : shownReason(ban.why);
    const state = ban === null ? T100_TEXT.notBanned
      : runs ? (ban.until >= SANCTION_FOREVER ? T100_TEXT.bannedForGood(reason) : T100_TEXT.bannedUntil(whenText(ban.until, Date.now()), reason))
      : T100_TEXT.banEnded(whenText(ban.until, Date.now()), reason);
    const result = el('p', { class: 't100-result', attrs: { id: 't100-ban-result', role: 'status' } }, said);
    const why = el('input', {
      class: 't100-input',
      attrs: { id: 't100-why', type: 'text', maxlength: NOTE_MAX_LEN, autocomplete: 'off', spellcheck: 'true' },
    });
    /** Writes the act; the form stays as it is while it runs, and shows the answer. */
    const act = async (button: HTMLButtonElement, run: () => Promise<StaffResult>, done: string): Promise<void> => {
      for (const control of part.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) control.disabled = true;
      result.textContent = 'One moment…';
      const answer = await run();
      if (!current()) return;
      if (!answer.ok) {
        for (const control of part.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) control.disabled = false;
        if (forGood.checked) until.disabled = true;
        result.textContent = answer.text;
        button.focus();
        return;
      }
      let fresh: RankedBan | null = ban;
      try {
        fresh = await readRankedBan(this.ctx.client, row.uid);
      } catch {
        // The write went through; the state shown may be a moment old.
      }
      if (current()) this.showBan(row, part, fresh, current, done);
    };

    const until = el('input', { class: 't100-input', attrs: { id: 't100-until', type: 'datetime-local', value: localInput(now + DEFAULT_BAN_MS), min: localInput(now) } });
    const forGood = el('input', { attrs: { id: 't100-for-good', type: 'checkbox' }, on: { change: () => { until.disabled = forGood.checked; } } });
    const banButton: HTMLButtonElement = el('button', {
      class: 'btn-danger',
      attrs: { id: 'btn-t100-ban', type: 'button' },
      on: { click: () => void act(banButton, () => banFromRanked(this.ctx, row.uid, forGood.checked ? SANCTION_FOREVER : fromLocalInput(until.value), sendableText(why.value)), T100_TEXT.banned) },
    }, 'Ban from ranked');
    const liftButton: HTMLButtonElement = el('button', {
      attrs: { id: 'btn-t100-lift', type: 'button' },
      on: { click: () => void act(liftButton, () => liftRankedBan(this.ctx, row.uid, sendableText(why.value)), T100_TEXT.lifted) },
    }, 'Lift the ban');

    const field = (label: string, input: HTMLElement, id: string) =>
      el('div', { class: 't100-field' }, el('label', { class: 't100-label', attrs: { for: id } }, label), input);
    const form = row.uid === this.ctx.uid ? [el('p', { class: 't100-dim' }, T100_TEXT.self)]
      : runs ? [field('Why it is lifted (optional)', why, 't100-why'), liftButton]
        : [
          field('Banned from ranked until', until, 't100-until'),
          el('label', { class: 't100-check' }, forGood, 'For good'),
          field(`Reason, which the player reads (at most ${NOTE_MAX_LEN} characters)`, why, 't100-why'),
          banButton,
          el('p', { class: 't100-dim' }, T100_TEXT.boardStays),
        ];
    part.replaceChildren(
      el('h3', null, 'Ranked ban'),
      el('p', { class: [runs && 't100-warn'], attrs: { id: 't100-ban-state' } }, state),
      el('div', { class: 't100-form' }, form),
      result,
    );
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}

export const top100Tab: AdminTab = {
  id: 'top-100',
  label: 'Top 100',
  order: 30,
  minRole: 'admin',
  mount(ctx): MountedItem {
    const view = new Top100View(ctx);
    return { el: view.root, dispose: () => view.dispose() };
  },
};
