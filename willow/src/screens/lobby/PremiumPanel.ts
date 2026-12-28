// The lobby's Premium tab: whether the player has premium, what it gives (writing to the opponent in a match)
// and how to get it, in the words of ui/premium.ts. It follows the player's own premium/{me} from the first time
// it is on screen, so a gift from an admin shows at once; a membership ends by itself, and the tab says so then.

import { premiumRuns, watchPremium, type Premium } from '../../net/premium';
import { SANCTION_FOREVER } from '../../net/social-contract';
import { el } from '../../ui/dom';
import { iconEl } from '../../ui/icons';
import { PREMIUM_TEXT, premiumInfo } from '../../ui/premium';
import type { LobbyPanel, LobbyPanelContext } from './panels';

/** setTimeout's longest wait; a longer one would come at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export const premiumPanel: LobbyPanel = {
  id: 'premium',
  place: 'premium',
  order: 10,
  mount(ctx: LobbyPanelContext) {
    const body = el('div', { class: 'premium-body' });
    const panel = el('section', { class: 'premium-page', attrs: { id: 'lobby-premium', 'aria-labelledby': 'lobby-premium-heading' } },
      el('h2', { class: 'premium-title', attrs: { id: 'lobby-premium-heading' } }, iconEl('crown'), ' ', PREMIUM_TEXT.title),
      body);
    /** The row as last read; undefined before the first answer. */
    let premium: Premium | null | undefined;
    let off: (() => void) | null = null;
    let ends: ReturnType<typeof setTimeout> | undefined;
    const draw = (): void => {
      const now = ctx.serverNow();
      body.replaceChildren(premiumInfo('lobby-premium-info', premium, now));
      clearTimeout(ends);
      if (premium && premiumRuns(premium, now) && premium.until < SANCTION_FOREVER) ends = setTimeout(draw, Math.min(premium.until - now + 1_000, MAX_TIMER_MS));
    };
    // Read from the first time the tab is on screen: most players never open it.
    const update = () => {
      if (!ctx.visible) return;
      off ??= watchPremium(ctx, (now) => {
        premium = now;
        draw();
      });
      draw();
    };
    update();
    return {
      el: panel,
      update,
      dispose: () => {
        off?.();
        clearTimeout(ends);
      },
    };
  },
};
