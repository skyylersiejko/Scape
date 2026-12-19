// Staff in the lobby: the way to the staff screen (#/admin, screens/AdminScreen.ts), which nothing
// else links to. Only moderators and admins see it: it follows the player's own role as the staff
// tabs do (watchRole, net/mod.ts), so it comes and goes with the role. Nobody else ever sees it.

import type { StaffRole } from '../../admin/registry';
import { watchRole } from '../../net/mod';
import { el } from '../../ui/dom';
import { tile } from './boxes';
import type { LobbyPanel, LobbyPanelContext } from './panels';

export const STAFF_TEXT = {
  heading: 'Staff',
  admin: "You're an admin: reports, disputes, the news and the switches wait on the staff page.",
  mod: "You're a moderator: reports and mutes wait on the staff page.",
  searching: 'Going there ends your search.',
  button: 'Staff page',
} as const;

export const staffPanel: LobbyPanel = {
  id: 'staff',
  place: 'play',
  order: 60,
  mount(ctx: LobbyPanelContext) {
    const text = el('p', { attrs: { id: 'lobby-staff-text' } });
    const open = el('button', {
      attrs: { id: 'btn-lobby-staff', type: 'button' },
      on: { click: () => ctx.navigate({ name: 'admin' }) },
    }, STAFF_TEXT.button);
    const panel = tile({ id: 'lobby-staff', emblem: 'eye', heading: STAFF_TEXT.heading, text, button: open });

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
