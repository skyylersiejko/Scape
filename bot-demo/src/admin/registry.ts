// Admin tabs: the features of the staff screen (#/admin, screens/AdminScreen.ts): reports,
// mutes, disputes, ... Each is a tab in its own module, listed on one line of tab-items.ts.
// Only AdminScreen imports that list, and the router loads AdminScreen on demand, so other
// players never download the tabs.
//
// What staff may see and do is decided by the database rules. The role read here only chooses
// what the screen offers.

import type { ShellContext } from '../main';
import type { StaffRole } from '../net/mod';
import { roleAllows } from '../net/staff';
import type { MountedItem } from '../screens/match/chrome';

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
  return tabs.filter((tab) => roleAllows(role, tab.minRole));
}
