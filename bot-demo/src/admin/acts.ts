// What the tabs share in which staff do something: a tab that is there for admins only, and the way
// an act runs. A tab that the role no longer allows closes with a sentence, and nobody acts twice
// because the first answer takes its time. The rules decide what is allowed (net/mod.ts).

import { watchRole, type ModResult } from '../net/mod';
import type { MountedItem } from '../screens/match/chrome';
import { append, el } from '../ui/dom';
import type { AdminTabContext } from './registry';

export const ACT_TEXT = {
  adminGone: 'This tab is for admins, and your admin role has been taken away.',
  sending: 'One moment…',
} as const;

/**
 * What `mount` makes, for as long as the player is an admin. When the role is taken away it is
 * disposed, and the tab says so; when the role comes back, it is made anew.
 */
export function forAdmins(ctx: AdminTabContext, mount: () => MountedItem): MountedItem {
  const root = el('div');
  let item: MountedItem | null = null;
  const show = (admin: boolean): void => {
    if (admin === (item !== null)) return;
    item?.dispose();
    item = admin ? mount() : null;
    root.replaceChildren();
    append(root, [item ? item.el : el('p', { class: 'mod-tab-status', attrs: { id: 'admin-gone', role: 'status' } }, ACT_TEXT.adminGone)]);
  };
  show(true);
  const watch = watchRole(ctx, (role) => show(role === 'admin'));
  return {
    el: root,
    dispose() {
      watch.stop();
      item?.dispose();
    },
  };
}

/**
 * Runs `run` with the controls of `part` off. Those that were on are on again after it, and the one
 * that had the focus has it back, unless it has gone somewhere else meanwhile.
 */
export async function controlsOff<T>(part: HTMLElement, run: () => Promise<T>): Promise<T> {
  const controls = [...part.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('button, input, select, textarea')]
    .filter((control) => !control.disabled);
  const focused = controls.find((control) => control === document.activeElement);
  for (const control of controls) control.disabled = true;
  try {
    return await run();
  } finally {
    for (const control of controls) control.disabled = false;
    if (document.activeElement === null || document.activeElement === document.body) focused?.focus();
  }
}

/** Runs an act from `part` with its controls off. `out` says that it is under way, and then how it ended. */
export async function runAct(part: HTMLElement, out: HTMLElement, run: () => Promise<ModResult>): Promise<ModResult> {
  out.textContent = ACT_TEXT.sending;
  const answer = await controlsOff(part, run);
  out.textContent = answer.text;
  return answer;
}
