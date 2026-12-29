// Ranked in the lobby (CONTRACT.md §6.12): the way into a ranked game, and the player's rating.
//
// The button names the first thing that is still missing (net/account.ts watchMissing) and goes
// where the player can do something about it; once nothing is missing, it starts a ranked search.
// The search is the matchmaker's, and the lobby shows it as it shows a casual one, with Cancel and
// Willow while you wait. This panel adds what is ranked about it: the rating gap, and what is at
// stake once an opponent is found. An error of a ranked search is shown here, not by the lobby,
// whose Try again would start a casual search.
//
// The card follows ratings/{me}: rating, title, games, streak and placement. It reads nothing
// else. Reasons that staff gave for a ban are text, never markup (ui/dom.ts).

import '../../styles/ranked.css';
import type { Route } from '../../main';
import { watchActiveMatch } from '../../match/online/rejoin';
import { watchMissing, type Missing } from '../../net/account';
import { isUnderWay } from '../../net/challenge';
import { configOf } from '../../net/config';
import { ratingPath, type RatingRow } from '../../net/contract';
import { stakesOf, type RankedTerms } from '../../net/elo';
import { ENDS_SEARCH, isSearching } from '../../net/matchmaking';
import { numbersAt } from '../../net/rows';
import { el } from '../../ui/dom';
import { titleOf } from '../../ui/titles';
import { playCard } from './boxes';
import type { LobbyPanel, LobbyPanelContext } from './panels';

/** What the card shows of ratings/{me}. */
type Rating = Pick<RatingRow, 'r' | 'g' | 'w' | 'l' | 'st'>;

const PLAY = 'Play Ranked';

/** What the lobby says the moment a ranked opponent is found. */
export function stakesText(terms: RankedTerms): string {
  return terms.placement ? stakesOf(terms) : `Opponent found: ${stakesOf(terms)}`;
}

/** "3 wins in a row", "Lost the last game"; '' before the first game. */
export function streakText(st: number): string {
  if (st >= 2) return `${st} wins in a row`;
  if (st === 1) return 'Won the last game';
  if (st === -1) return 'Lost the last game';
  return st <= -2 ? `${-st} losses in a row` : '';
}

/** "5 games: 2 won, 1 lost, 2 against Willow". Every game against a player is a win or a loss; the rest were placement games against Willow (N20.10). */
export function gamesText({ g, w, l }: Pick<Rating, 'g' | 'w' | 'l'>): string {
  if (g === 0) return 'No ranked games yet';
  const willow = g - w - l;
  return `${g} ${g === 1 ? 'game' : 'games'}: ${w} won, ${l} lost${willow > 0 ? `, ${willow} against Willow` : ''}`;
}

export const rankedPanel: LobbyPanel = {
  id: 'ranked',
  place: 'card',
  order: 10,
  mount(ctx: LobbyPanelContext) {
    const db = ctx.client.sdk.database;
    const config = configOf(ctx.client);
    /** undefined until the first answer. */
    let missing: Missing | null | undefined;
    /** ratings/{me}: undefined until read, null when there is none, 'unreadable' after a refusal. */
    let row: Rating | null | undefined | 'unreadable';
    const own = (): Rating | null => (typeof row === 'object' ? row : null);
    let activeMid: string | null = null;
    /** The message of a ranked search that ended in an error, until the next search. */
    let failure: string | null = null;
    let disposed = false;

    const rating = el('span', { class: 'ranked-rating', attrs: { id: 'lobby-ranked-rating' } }, '…');
    const title = el('span', { class: 'ranked-title', attrs: { id: 'lobby-ranked-title' } });
    const games = el('p', { class: 'ranked-line', attrs: { id: 'lobby-ranked-games' } });
    const streak = el('p', { class: 'ranked-line', attrs: { id: 'lobby-ranked-streak' } });
    const placement = el('p', { class: 'ranked-line ranked-placement', attrs: { id: 'lobby-ranked-placement' } });
    const button = el('button', {
      class: 'btn-gold lobby-card-button',
      attrs: { id: 'btn-lobby-ranked', type: 'button' },
      on: { click: () => press() },
    }, PLAY);
    const note = el('p', { class: 'ranked-note', attrs: { id: 'lobby-ranked-note', 'aria-live': 'polite' } });
    const error = el('p', { class: 'ranked-error', attrs: { id: 'lobby-ranked-error', role: 'alert' } });
    const panel = playCard({
      id: 'lobby-ranked', heading: 'Ranked', color: 'gold',
      art: el('div', { class: 'ranked-card', attrs: { id: 'lobby-ranked-card' } },
        el('p', { class: 'ranked-card-top' }, rating, title), games, streak, placement),
      text: note, button, after: error,
    });

    /** Where the button goes instead of searching; null: it searches. */
    let route: Route | null = null;

    function press(): void {
      if (route) {
        ctx.navigate(route);
        return;
      }
      const { phase } = ctx.mm.state();
      if (phase !== 'idle' && phase !== 'error') return;
      ctx.mm.join('ranked').catch(() => {}); // what went wrong comes as the matchmaker's 'error'
      update();
    }

    function show(text: string, enabled: boolean, to: Route | null = null): void {
      button.textContent = text;
      button.classList.toggle('is-sentence', text.length > PLAY.length);
      button.disabled = !enabled;
      route = to;
    }

    function renderCard(): void {
      const values = config.value;
      const known = own() ?? (row === null && values.elo ? { r: values.elo.start, g: 0, w: 0, l: 0, st: 0 } : null);
      rating.textContent = known ? String(known.r) : row === undefined ? '…' : '—';
      const named = known ? titleOf(values, known) : null;
      title.textContent = named?.name ?? '';
      games.textContent = known ? gamesText(known) : row === 'unreadable' ? "Your rating can't be read right now." : '';
      streak.textContent = known ? streakText(known.st) : '';
      placement.textContent = named?.placement ? `Placement ${named.placement.played}/${named.placement.of}` : '';
      for (const line of [games, streak, placement]) line.hidden = line.textContent === '';
    }

    /** One sentence about ranked play for a player who may start it. */
    function about(): string {
      const values = config.value;
      const { elo } = values;
      const mine = own();
      if (elo && (!mine || mine.g < elo.place)) {
        return "Ratings don't change while you or your opponent are in placement.";
      }
      const gap = values.limits.maxGap;
      return gap === undefined ? '' : `You meet players within ${gap} points of your rating.`;
    }

    function update(): void {
      if (disposed) return;
      const state = ctx.mm.state();
      if (state.phase === 'error' && state.mode === 'ranked') {
        failure = state.message;
        // After every subscriber has heard of the error: then the lobby shows no casual Try again.
        queueMicrotask(() => {
          if (!disposed && ctx.mm.state() === state) ctx.mm.reset();
        });
      } else if (state.phase !== 'idle' && state.phase !== 'error') {
        failure = null;
      }
      const searching = isSearching(state);
      let say = '';
      if (searching && state.mode === 'ranked') {
        show(state.phase === 'joining' ? 'Joining…' : 'Searching…', false);
        const gap = config.value.limits.maxGap;
        say = gap === undefined ? '' : `Looking for an opponent within ${gap} points of your rating.`;
      } else if (searching) {
        if (missing?.route) {
          show(missing.text, true, missing.route);
          say = ENDS_SEARCH;
        } else {
          show(PLAY, false);
          say = "You're searching for a casual game. Cancel it to play ranked.";
        }
      } else if (state.phase === 'paired') {
        show(PLAY, false);
        say = state.ranked ? stakesText(state.ranked) : '';
      } else if (ctx.challenges && isUnderWay(ctx.challenges.state())) {
        // Before the running match: once both have accepted there is one, and it opens by itself.
        show(PLAY, false);
        const { phase } = ctx.challenges.state();
        say = phase === 'accepting' || phase === 'starting' ? 'Your match is starting.' : 'Your challenge is open. Take it back to play ranked.';
      } else if (activeMid !== null) {
        show(PLAY, false);
        say = 'Return to your match first.';
      } else if (missing === undefined || missing?.what === 'loading') {
        show(missing?.text ?? 'One moment…', false);
      } else if (missing) {
        show(missing.text, missing.route !== null, missing.route);
      } else {
        show(PLAY, true);
        say = about();
      }
      note.textContent = say;
      note.hidden = say === '';
      note.classList.toggle('is-stakes', state.phase === 'paired' && state.ranked !== undefined);
      // A search that ended for a reason the button shows anyway needs no second line.
      error.textContent = failure ?? '';
      error.hidden = failure === null || failure === missing?.text;
      renderCard();
    }

    const offs = [
      watchMissing(ctx, 'ranked', (next) => {
        missing = next;
        update();
      }),
      config.subscribe(update),
      db.onValue(
        db.ref(ctx.client.db, ratingPath(ctx.uid)),
        (snap) => {
          const value: unknown = snap.val();
          row = value === null ? null : numbersAt(value, ['r', 'g', 'w', 'l', 'st']) ?? 'unreadable';
          update();
        },
        (failed) => {
          console.warn('[scape] ranked: your rating could not be read:', failed);
          row = 'unreadable';
          update();
        },
      ),
      watchActiveMatch(ctx, (mid) => {
        activeMid = mid;
        update();
      }, { onError: (failed) => console.warn('[scape] ranked: your active match could not be read:', failed) }),
    ];
    update();
    return {
      el: panel,
      update,
      dispose() {
        disposed = true;
        for (const off of offs.splice(0)) off();
      },
    };
  },
};
