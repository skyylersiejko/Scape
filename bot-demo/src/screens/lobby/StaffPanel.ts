// Staff in the lobby: the way to the staff screen (#/admin, screens/AdminScreen.ts), which nothing
// else links to. Only moderators and admins see it: it follows the player's own role as the staff
// tabs do (watchRole, net/mod.ts), so it comes and goes with the role. Nobody else ever sees it.

import '../../styles/staff-panel.css';
import type { StaffRole } from '../../admin/registry';
import { watchRole } from '../../net/mod';
import { el } from '../../ui/dom';
import type { LobbyPanel, LobbyPanelContext } from './panels';

export const STAFF_TEXT = {
  heading: 'Staff',
  admin: "You're an admin: reports, disputes and the switches wait on the staff page.",
  mod: "You're a moderator: reports and mutes wait on the staff page.",
  searching: 'Going there ends your search.',
  button: 'Staff page',
} as const;

export const staffPanel: LobbyPanel = {
  id: 'staff',
  tab: 'play',
  order: 60,
  mount(ctx: LobbyPanelContext) {
    const text = el('p', { class: 'staff-panel-text', attrs: { id: 'lobby-staff-text' } });
    const open = el('button', {
      attrs: { id: 'btn-lobby-staff', type: 'button' },
      on: { click: () => ctx.navigate({ name: 'admin' }) },
    }, STAFF_TEXT.button);
    const panel = el('section', { class: 'lobby-panel staff-panel', attrs: { 'aria-labelledby': 'lobby-staff-heading', hidden: true } },
      el('h2', { class: 'lobby-panel-header', attrs: { id: 'lobby-staff-heading' } }, STAFF_TEXT.heading),
      el('div', { class: 'lobby-panel-content' }, text, open));

    let role: StaffRole | null = null;
    const update = () => {
      panel.hidden = role === null;
      if (role === null) return;
      const { phase } = ctx.mm.state();
      const searching = phase === 'joining' || phase === 'searching';
      text.textContent = searching ? `${STAFF_TEXT[role]} ${STAFF_TEXT.searching}` : STAFF_TEXT[role];
    };
    const watch = watchRole(ctx, (now) => {
      role = now;
      update();
    });
    return { el: panel, update, dispose: () => watch.stop() };
  },
};
