// The lobby's past games (docs/multiplayer/CONTRACT.md §4.18): the player's last 20 games of every
// kind, newest first, under four numbers: games, wins, the share of wins and the streak. Beside the
// tabs on a wide window; on a narrow one the lobby shows it in the Profile tab (layout.ts).
//
// The online games are read once each time the lobby opens, when the list is first on screen (about
// 3 KB); those against Willow are this device's (net/achievements.ts). Opponents' names are other
// players' words: they only ever go into text nodes, through displayText().

import type { AncientId } from '../../game/actions/types';
import { CARD_DEFS } from '../../game/constants';
import { achievementsOfPage } from '../../net/achievements';
import { lastGames, pastStats, readPast, type PastGame, type PastKind } from '../../net/pastGames';
import type { PastRow } from '../../net/contract';
import { el, setText } from '../../ui/dom';
import { displayText } from '../../ui/sanitize';
import type { MountedItem } from '../match/chrome';
import type { LobbyPanel, LobbyPanelContext } from './panels';

export const pastGamesPanel: LobbyPanel = {
  id: 'past-games',
  place: 'past',
  order: 10,
  mount: (ctx) => mountPastGames(ctx),
};

/** Every word of the list. */
export const PAST_TEXT = {
  heading: 'Past games',
  last: 'last 20',
  loading: 'Loading your games…',
  failed: "Your online games couldn't be loaded",
  empty: 'No games yet. Your last 20 games show here, online and against Willow.',
  kinds: { ranked: 'Ranked', quick: 'Quick play', cup: 'Ranked · Cup', willow: null } satisfies Record<PastKind, string | null>,
  marks: { won: ['W', 'Won'], lost: ['L', 'Lost'], none: ['–', 'No contest'] },
  stats: ['played', 'won', 'wins', 'streak'],
} as const;

type Reading = 'waiting' | 'loading' | 'open' | 'failed';

export function mountPastGames(ctx: LobbyPanelContext): MountedItem {
  const record = achievementsOfPage();
  let reading: Reading = 'waiting';
  let online: readonly PastRow[] = [];
  let disposed = false;

  const numbers = PAST_TEXT.stats.map((label) => {
    const value = el('b', { class: 'past-number' });
    return { value, el: el('div', { class: 'past-stat' }, value, el('span', null, label)) };
  });
  const status = el('p', { class: 'past-status', attrs: { id: 'lobby-past-status', role: 'status' } });
  const retry = el('button', { attrs: { id: 'btn-lobby-past-retry', type: 'button' }, on: { click: () => read() } }, 'Try again');
  const list = el('ol', { class: 'past-list', attrs: { id: 'lobby-past-list', 'aria-label': 'Your last games, newest first' } });
  const empty = el('p', { class: 'past-empty lobby-empty', attrs: { id: 'lobby-past-empty' } }, PAST_TEXT.empty);
  const root = el('section', { class: 'lobby-panel past-panel', attrs: { id: 'lobby-past', 'aria-labelledby': 'lobby-past-heading' } },
    el('h2', { class: 'lobby-panel-header', attrs: { id: 'lobby-past-heading' } }, PAST_TEXT.heading, el('small', { class: 'past-last' }, PAST_TEXT.last)),
    el('div', { class: 'lobby-panel-content past-content' },
      el('div', { class: 'past-stats', attrs: { id: 'lobby-past-stats' } }, numbers.map(({ el: box }) => box)),
      el('div', { class: 'past-state' }, status, retry),
      list, empty));

  function read(): void {
    reading = 'loading';
    render();
    readPast(ctx).then((rows) => {
      online = rows;
      reading = 'open';
    }, (error: unknown) => {
      console.warn('[scape] past games: the list could not be read:', error);
      reading = 'failed';
    }).finally(() => {
      if (!disposed) render();
    });
  }

  function render(): void {
    const games = lastGames(online, record.record.willowPast);
    const { games: played, wins, share, streak } = pastStats(games);
    const values = [String(played), String(wins), share === null ? '–' : `${Math.round(share * 100)}%`, streak ? `${streak.result === 'won' ? 'W' : 'L'}${streak.n}` : '–'];
    numbers.forEach(({ value }, i) => setText(value, values[i]!));
    setText(status, reading === 'loading' ? PAST_TEXT.loading : reading === 'failed' ? PAST_TEXT.failed : null);
    retry.hidden = reading !== 'failed';
    const now = new Date(ctx.serverNow());
    list.replaceChildren(...games.map((game) => pastRow(game, now)));
    empty.hidden = games.length > 0 || reading === 'loading';
  }

  const off = record.subscribe(() => render());
  render();
  return {
    el: root,
    update() {
      if (ctx.visible && reading === 'waiting') read();
    },
    dispose() {
      disposed = true;
      off();
    },
  };
}

/** One game: the result's letter, who and what kind, the rating change, the Ancients, turns, length and day. */
export function pastRow(game: PastGame, now: Date): HTMLElement {
  const [letter, word] = PAST_TEXT.marks[game.result];
  const kind = PAST_TEXT.kinds[game.kind];
  const change = game.change === null ? '' : game.change > 0 ? `+${game.change}` : game.change < 0 ? `−${-game.change}` : '±0';
  return el('li', { class: ['past-row', `is-${game.result}`], attrs: { 'data-kind': game.kind } },
    el('span', { class: 'past-mark', attrs: { title: word } }, el('span', { attrs: { 'aria-hidden': 'true' } }, letter), el('span', { class: 'lobby-unseen' }, `${word}, `)),
    el('span', { class: 'past-who' }, 'vs ', el('bdi', null, displayText(game.opponent ?? 'a player')), kind && ` · ${kind}`),
    el('span', { class: ['past-change', game.change !== null && (game.change > 0 ? 'is-up' : game.change < 0 ? 'is-down' : null)] }, change),
    el('span', { class: 'past-detail' }, detailText(game)),
    el('time', { class: 'past-day', attrs: { datetime: new Date(game.at).toISOString() } }, dayText(game.at, now)));
}

function ancientName(id: AncientId | null): string | null {
  return id === null ? null : CARD_DEFS[id]?.name ?? id;
}

/** "Nest of Swarm vs Misty Isle · 18 turns · 12 min". */
export function detailText({ mine, theirs, turns, seconds }: Pick<PastGame, 'mine' | 'theirs' | 'turns' | 'seconds'>): string {
  const [a, b] = [ancientName(mine), ancientName(theirs)];
  const ancients = a && b ? `${a} vs ${b}` : a ?? b;
  const length = seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
  return [ancients, `${turns} ${turns === 1 ? 'turn' : 'turns'}`, length].filter(Boolean).join(' · ');
}

/** "today", "yesterday", "Sat" in the last week, else "12 Dec". */
export function dayText(at: number, now: Date): string {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const then = new Date(at);
  const days = Math.round((day(now) - day(then)) / 86_400_000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return then.toLocaleDateString(undefined, { weekday: 'short' });
  return then.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
