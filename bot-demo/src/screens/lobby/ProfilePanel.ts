// The lobby's Profile tab: the player's own card (ui/ProfileCard.ts). It is made, and reads, when the
// tab opens for the first time; opened again, it reads what is older than a minute.

import { el } from '../../ui/dom';
import { ProfileCard } from '../../ui/ProfileCard';
import type { LobbyPanel, LobbyPanelContext } from './panels';

export const profilePanel: LobbyPanel = {
  id: 'profile',
  place: 'profile',
  order: 10,
  mount(ctx: LobbyPanelContext) {
    const panel = el('div', { attrs: { id: 'lobby-profile' } });
    let card: ProfileCard | null = null;
    let visible = false;
    const update = () => {
      const opened = ctx.visible && !visible;
      visible = ctx.visible;
      if (!opened) return;
      if (card) {
        card.refresh();
      } else {
        card = new ProfileCard(ctx, ctx.uid, 'h2', () => ctx.openTab('achievements'));
        panel.append(card.el);
      }
    };
    update();
    return { el: panel, update, dispose: () => card?.dispose() };
  },
};
