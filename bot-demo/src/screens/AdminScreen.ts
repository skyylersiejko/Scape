// #/admin, the staff screen: the tabs of admin/registry.ts that the player's role gets, one
// open at a time. Everyone else reads that nothing is available here, and so does staff while
// no tab exists; with no tabs the role is not even read. This file, and with it the tabs, is fetched
// when its route opens (parts/online.ts).

import { readStaffRole, tabsFor, type AdminTab, type AdminTabContext, type StaffRole } from '../admin/registry';
import * as tabItems from '../admin/tab-items';
import type { AppScreen, ShellContext } from '../main';
import { el } from '../ui/dom';
import { ItemGroup, inOrder } from './match/chrome';

const ADMIN_TABS: readonly AdminTab[] = Object.values(tabItems);
const NOTHING_TEXT = 'Nothing is available here.';

export class AdminScreen implements AppScreen {
  private readonly root = el('div', { attrs: { id: 'admin-screen', style: 'display:contents' } });
  /** The open tab. */
  private open: ItemGroup | null = null;
  private destroyed = false;

  constructor(private readonly ctx: ShellContext, tabs: readonly AdminTab[] = ADMIN_TABS) {
    if (tabs.length === 0) {
      this.showMessage(NOTHING_TEXT);
      return;
    }
    this.showMessage('Loading…');
    void readStaffRole(ctx).then((role) => {
      if (this.destroyed) return;
      const mine = inOrder(tabsFor(role, tabs));
      if (role === null || mine.length === 0) this.showMessage(NOTHING_TEXT);
      else this.showTabs(role, mine);
    });
  }

  getElement(): HTMLElement {
    return this.root;
  }

  destroy(): void {
    this.destroyed = true;
    this.open?.dispose();
    this.open = null;
  }

  private showMessage(text: string): void {
    this.root.replaceChildren(
      el('div', { class: 'auth-screen' },
        el('div', { class: 'auth-card', attrs: { style: 'width:min(400px,90vw);text-align:center' } },
          el('div', { class: 'auth-form' },
            el('p', { attrs: { id: 'admin-message', role: 'status' } }, text),
            this.backButton('Back to Lobby'),
          ),
        ),
      ),
    );
  }

  private showTabs(role: StaffRole, tabs: readonly AdminTab[]): void {
    const ctx: AdminTabContext = { ...this.ctx, role };
    const content = el('main', { attrs: { id: 'admin-tab', style: 'flex:1;min-height:0;overflow:auto;padding:12px 16px' } });
    const buttons = tabs.map((tab) => el('button', {
      class: 'auth-tab',
      attrs: { type: 'button', 'data-tab': tab.id, style: 'flex:none' },
      on: { click: () => select(tab) },
    }, tab.label));
    const select = (tab: AdminTab): void => {
      this.open?.dispose();
      this.open = new ItemGroup('admin tab');
      const shown = this.open.mount(tab.id, () => tab.mount(ctx));
      content.replaceChildren(shown ?? el('p', null, 'This tab could not be opened.'));
      for (const button of buttons) {
        const open = button.dataset.tab === tab.id;
        button.classList.toggle('active', open);
        button.setAttribute('aria-current', String(open));
      }
    };
    this.root.replaceChildren(
      el('div', { class: 'lobby-screen' },
        el('nav', { class: 'navbar' }, this.backButton('Back'), el('h1', { class: 'navbar-brand' }, 'Admin'), buttons),
        content,
      ),
    );
    select(tabs[0]);
  }

  private backButton(label: string): HTMLElement {
    return el('button', {
      class: 'navbar-btn',
      attrs: { id: 'btn-admin-back', type: 'button' },
      on: { click: () => this.ctx.navigate({ name: 'lobby' }, { replace: true }) },
    }, label);
  }
}
