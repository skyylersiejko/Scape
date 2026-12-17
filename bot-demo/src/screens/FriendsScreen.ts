// #/friends: a placeholder until friends exist. The friends feature takes this file over; the
// router (main.ts) loads it on demand and needs only the class and its constructor.

import type { AppScreen, ShellContext } from '../main';
import { el } from '../ui/dom';

export class FriendsScreen implements AppScreen {
  private readonly root: HTMLElement;

  constructor(ctx: ShellContext) {
    this.root = el('div', { class: 'auth-screen', attrs: { id: 'friends-screen' } },
      el('div', { class: 'auth-card', attrs: { style: 'width:min(400px,90vw);text-align:center' } },
        el('div', { class: 'auth-form' },
          el('h1', null, 'Friends'),
          el('p', null, "Friends aren't available yet."),
          el('button', {
            attrs: { id: 'btn-friends-back', type: 'button' },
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
