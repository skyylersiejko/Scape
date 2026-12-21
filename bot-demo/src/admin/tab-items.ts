// The staff screen's tabs (registry.ts), one per line: re-export the tab from its own module,
// under its feature's comment, e.g.
//   export { reportsTab } from './tabs/ReportsTab';
// The comments keep lines added by different people apart, so they merge without conflicts.
// Export nothing else here. Position comes from each tab's order, not from this list.

// Moderation: reports, mutes, log, news, switches
export { reportsTab } from './tabs/ReportsTab';
export { mutesTab } from './tabs/MutesTab';
export { logTab } from './tabs/LogTab';
export { newsTab } from './tabs/NewsTab';
export { switchesTab } from './tabs/SwitchesTab';

// Disputes
export { disputesTab } from './disputes/DisputesTab';

// Top 100
export { top100Tab } from './top100/Top100Tab';

// Premium
export { premiumTab } from './tabs/PremiumTab';
