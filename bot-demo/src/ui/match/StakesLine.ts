// The stakes line on the match screen (PLAN §6.3, CONTRACT.md §6.12): in a ranked match, what
// this player wins or loses, from the meta (the stakes frozen at pairing), in the lobby's words
// (stakesOf()) and with the cap at the rating floor (termsOf()). It goes once the match has a
// result: the result's own line (ResultStatus) says what changed. A casual match shows nothing.
import type { Uid } from '../../game/actions/types';
import type { OnlineMatchSession } from '../../match/online/session';
import { configOf, type ConfigWatch } from '../../net/config';
import type { MatchMeta } from '../../net/contract';
import { termsOf } from '../../net/matchmaking';
import { stakesOf } from '../../screens/lobby/RankedPanel';
import type { MatchChromeContext, MatchChromeItem, MountedItem } from '../../screens/match/chrome';
import { el } from '../dom';

export const stakesLine: MatchChromeItem = {
  id: 'match-stakes',
  slot: 'side',
  order: 10,
  mount: (ctx) => mountStakesLine(ctx),
};

/** At least 11 px of text; it never takes a click from the board. */
const STYLE = 'max-width:min(280px,60vw);padding:4px 10px;font-size:12px;line-height:1.4;color:var(--gold);'
  + 'background:var(--bg2);border:1px solid var(--border-bright);overflow-wrap:anywhere;pointer-events:none';

/**
 * What the line says to `viewer`: "Ranked · win +13 / lose −19", "Ranked · win +19 / lose 0"
 * just above the floor, "Ranked · Placement game: no rating change"; null for a casual match
 * or a meta not read yet.
 */
export function stakesLineText(meta: MatchMeta | null, viewer: Uid, floor: number | undefined): string | null {
  if (!meta) return null;
  const terms = termsOf(meta as unknown as Record<string, unknown>, meta.a === viewer, floor);
  return terms ? `Ranked · ${stakesOf(terms)}` : null;
}

/** The line for one match; `config` gives the rating floor (the page's /config by default). */
export function mountStakesLine(
  ctx: { readonly client: MatchChromeContext['client']; readonly session: Pick<OnlineMatchSession, 'meta' | 'phase' | 'viewerUid'> },
  config: Pick<ConfigWatch, 'value' | 'subscribe'> = configOf(ctx.client),
): MountedItem {
  const line = el('div', { attrs: { id: 'match-stakes', role: 'note', style: STYLE } });
  const draw = () => {
    const { session } = ctx;
    const text = session.phase === 'ended' ? null : stakesLineText(session.meta(), session.viewerUid, config.value.elo?.floor);
    line.hidden = text === null;
    if (line.textContent !== (text ?? '')) line.textContent = text ?? '';
  };
  const off = config.subscribe(draw);
  draw();
  return { el: line, update: draw, dispose: off };
}
