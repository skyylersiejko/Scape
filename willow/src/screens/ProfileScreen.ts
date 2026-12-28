// #/profile (the player's own) and #/profile/<uid> (anybody's): the player's card (ui/ProfileCard.ts)
// as a page. Links lead here, from the leaderboard and from game to game; in the lobby the own card
// is a tab.

import '../styles/page.css';
import type { AppScreen, ShellContext } from '../main';
import { el } from '../ui/dom';
import { ProfileCard } from '../ui/ProfileCard';

export class ProfileScreen implements AppScreen {
  private readonly card: ProfileCard;
  private readonly root: HTMLElement;

  /** `uid` is the player to show; the viewer's own (ctx.uid) on #/profile. */
  constructor(ctx: ShellContext, uid: string) {
    this.card = new ProfileCard(ctx, uid, 'h1');
    this.root = el('div', { class: 'page pf-screen', attrs: { id: 'profile-screen' } },
      el('main', { class: 'page-card pf-page', attrs: { 'aria-labelledby': 'pf-name' } },
        this.card.el,
        el('button', {
          class: 'btn-flat page-back pf-back',
          attrs: { id: 'btn-profile-back', type: 'button' },
          on: { click: () => ctx.navigate({ name: 'lobby' }, { replace: true }) },
        }, 'Back to Lobby')));
  }

  getElement(): HTMLElement {
    return this.root;
  }

  destroy(): void {
    this.card.dispose();
  }
}
