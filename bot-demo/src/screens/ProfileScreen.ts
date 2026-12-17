// #/profile and #/profile/<uid>: a placeholder until profiles exist. The profile feature takes
// this file over; the router (main.ts) loads it on demand and needs only the class and its
// constructor.

import type { AppScreen, ShellContext } from '../main';
import { el } from '../ui/dom';

export class ProfileScreen implements AppScreen {
  private readonly root: HTMLElement;

  /** `uid` is the player to show; the viewer's own (ctx.uid) on #/profile. */
  constructor(ctx: ShellContext, uid: string) {
    this.root = el('div', { class: 'auth-screen', attrs: { id: 'profile-screen', 'data-uid': uid } },
      el('div', { class: 'auth-card', attrs: { style: 'width:min(400px,90vw);text-align:center' } },
        el('div', { class: 'auth-form' },
          el('h1', null, 'Profile'),
          el('p', null, "Profiles aren't available yet."),
          el('button', {
            attrs: { id: 'btn-profile-back', type: 'button' },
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
