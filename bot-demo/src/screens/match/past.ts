// The game for the player's list of past games (net/pastGames.ts), written once its result is
// settled. A ranked game waits for the apply, which gives its rating change. A player who leaves the
// result screen before that still gets the game: without the change, or, while the opponent may still
// dispute the claim, once nobody can. Draws nothing; it is an item so that it follows the match exactly
// as long as that is on screen.

import { configOf } from '../../net/config';
import { finalAt, type MatchResult } from '../../net/contract';
import { pastEntryOf, readChange, readResult, writePast, type PastEntry, type PlayedMatch } from '../../net/pastGames';
import type { MatchChromeItem } from './chrome';

/** A claim is read again this long after its dispute window: the server's clock is past it too by then. */
export const PAST_SETTLE_MS = 2_000;

export const matchPast: MatchChromeItem = {
  id: 'past',
  slot: 'top',
  order: 92,
  mount(ctx) {
    const { session } = ctx;
    let done = false;
    const played = (): PlayedMatch | null => {
      const meta = session.meta();
      if (!meta || (meta.a !== ctx.viewerUid && meta.b !== ctx.viewerUid)) return null; // an admin who watches plays none
      return { mid: session.mid, me: ctx.viewerUid, meta, setup: session.setup(), turns: session.state()?.turnNumber ?? 0, opponentName: session.opponent.name };
    };
    const entry = (match: PlayedMatch, result: MatchResult | null, d: number | null = null) =>
      pastEntryOf(match, result, ctx.serverNow(), configOf(ctx.client).value.cups?.calendar ?? [], session.limits, d);
    const write = (found: PastEntry) => {
      done = true;
      writePast(ctx, found).catch((error: unknown) => console.warn('[scape] past games: this game could not be kept:', error));
    };

    return {
      update() {
        if (done) return;
        const [match, result] = [played(), session.result()];
        const found = match && entry(match, result);
        if (!match || !found) return;
        if (match.meta.mode === 'ranked' && result?.applied) {
          done = true;
          void readChange(ctx, session.mid).catch(() => null).then((d) => write(entry(match, result, d) ?? found));
        } else if (match.meta.mode !== 'ranked' || found.r === 'none') {
          write(found);
        } // else the apply comes in a moment, with the rating change
      },
      dispose() {
        if (done) return;
        const [match, result] = [played(), session.result()];
        const found = match && entry(match, result);
        if (found) {
          write(found);
          return;
        }
        const claim = result?.claim;
        if (!match || !claim) return;
        done = true;
        setTimeout(() => {
          readResult(ctx, session.mid).then((later) => {
            const settled = entry(match, later);
            if (settled) write(settled);
          }, (error: unknown) => console.warn('[scape] past games: the result could not be read again:', error));
        }, Math.max(0, finalAt(claim, session.limits) - ctx.serverNow()) + PAST_SETTLE_MS);
      },
    };
  },
};
