// The lobby's panels (panels.ts), one per line: re-export the panel from its own module, under
// its feature's comment, e.g.
//   export { rankedPanel } from './RankedPanel';
// The comments keep lines added by different people apart, so they merge without conflicts.
// Export nothing else here. Position comes from each panel's place and order, not from this list.

// Account
export { accountPanel } from './AccountPanel';

// Ranked, leaderboard
export { rankedPanel } from './RankedPanel';

// Profile and SP
export { profilePanel } from './ProfilePanel';
export { firstWinTile, spPill } from '../../ui/SpPill';

// Achievements
export { achievementsPanel, nextAchievementTile } from './AchievementsPanel';

// Card backs
export { skinsPanel } from './SkinsPanel';

// Premium
export { premiumPanel } from './PremiumPanel';

// Saturday Cup
export { cupPanel, cupTile } from './CupPanel';

// Lobby chat
export { lobbyChatPanel } from '../../ui/ChatPanel';

// Friends
export { friendsPanel } from '../../ui/FriendsPanel';

// Past games
export { pastGamesPanel } from './PastGamesPanel';

// Willow learns from you
export { lineagePanel } from './LineagePanel';

// Staff
export { staffPanel } from './StaffPanel';

export {};
