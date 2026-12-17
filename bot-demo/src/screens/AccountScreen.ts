// #/account: a placeholder until accounts exist. The accounts feature takes this file over;
// the router (main.ts) loads it on demand and needs only the class and its constructor.

import type { AppScreen, ShellContext } from '../main';
import { el } from '../ui/dom';

export class AccountScreen implements AppScreen {
  private readonly root: HTMLElement;

  constructor(ctx: ShellContext) {
    this.root = el('div', { class: 'auth-screen', attrs: { id: 'account-screen' } },
      el('div', { class: 'auth-card', attrs: { style: 'width:min(400px,90vw);text-align:center' } },
        el('div', { class: 'auth-form' },
          el('h1', null, 'Account'),
          el('p', null, "Accounts aren't available yet."),
          el('button', {
            attrs: { id: 'btn-account-back', type: 'button' },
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
