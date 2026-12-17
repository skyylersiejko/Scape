// #/leaderboard: a placeholder until the leaderboard exists. The leaderboard feature takes this
// file over; the router (main.ts) loads it on demand and needs only the class and its
// constructor.

import type { AppScreen, ShellContext } from '../main';
import { el } from '../ui/dom';

export class LeaderboardScreen implements AppScreen {
  private readonly root: HTMLElement;

  constructor(ctx: ShellContext) {
    this.root = el('div', { class: 'auth-screen', attrs: { id: 'leaderboard-screen' } },
      el('div', { class: 'auth-card', attrs: { style: 'width:min(400px,90vw);text-align:center' } },
        el('div', { class: 'auth-form' },
          el('h1', null, 'Leaderboard'),
          el('p', null, "The leaderboard isn't available yet."),
          el('button', {
            attrs: { id: 'btn-leaderboard-back', type: 'button' },
            on: { click: () => ctx.navigate({ name: 'lobby' }, { replace: true }) },
          }, 'Back to Lobby'),
        ),
      ),
    );
  }

  getElement(): HTMLElement {
    return this.root;
  }

  destroy(): void {}
}
