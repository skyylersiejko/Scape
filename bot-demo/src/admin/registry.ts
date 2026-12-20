// Admin tabs: the features of the staff screen (#/admin, screens/AdminScreen.ts): reports,
// mutes, disputes, ... Each is a tab in its own module, listed on one line of tab-items.ts.
// Only AdminScreen imports that list, and the router loads AdminScreen on demand, so other
// players never download the tabs.
//
// What staff may see and do is decided by the database rules. The role read here only chooses
// what the screen offers.

import type { ShellContext } from '../main';
import type { MountedItem } from '../screens/match/chrome';

export type StaffRole = 'mod' | 'admin';

export interface AdminTabContext extends ShellContext {
  /** The viewer's role. */
  readonly role: StaffRole;
}

/** One tab of the staff screen, listed in tab-items.ts. */
export interface AdminTab {
  /** Unique among the tabs, kebab-case. */
  readonly id: string;
  /** The text of the tab's button. */
  readonly label: string;
  /** Position among the tabs, lowest first. */
  readonly order: number;
  /** The least role that gets the tab: 'mod' for moderators and admins, 'admin' for admins only. */
  readonly minRole: StaffRole;
  /** Called each time the tab opens; disposed when another tab opens or the player leaves. */
  mount(ctx: AdminTabContext): MountedItem;
}

/** The tabs this role gets. */
export function tabsFor(role: StaffRole | null, tabs: readonly AdminTab[]): AdminTab[] {
  return tabs.filter((tab) => role === 'admin' || (role === 'mod' && tab.minRole === 'mod'));
}

/**
 * The signed-in player's staff role: admins/{uid} or mods/{uid} is true (set from the console
 * only). Null for everyone else, and when neither can be read. Never rejects.
 */
export async function readStaffRole({ client, uid }: Pick<ShellContext, 'client' | 'uid'>): Promise<StaffRole | null> {
  const listed = async (list: 'admins' | 'mods'): Promise<boolean> => {
    const { get, ref } = client.sdk.database;
    return (await get(ref(client.db, `${list}/${uid}`))).val() === true;
  };
  const [admin, mod] = await Promise.allSettled([listed('admins'), listed('mods')]);
  if (admin.status === 'fulfilled' && admin.value) return 'admin';
  return mod.status === 'fulfilled' && mod.value ? 'mod' : null;
}
