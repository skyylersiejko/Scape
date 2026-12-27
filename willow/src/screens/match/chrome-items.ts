// The match screen's items (chrome.ts), one per line: re-export the item from its own module,
// under its feature's comment, e.g.
//   export { matchChat } from '../../ui/MatchChat';
// The comments keep lines added by different people apart, so they merge without conflicts.
// Export nothing else here. Position comes from each item's slot and order, not from this list.

// Own connection, the opponent's status, the result's status, the turn window's notice
export { connectionBanner } from '../../ui/match/ConnectionBanner';
export { opponentStatus } from '../../ui/match/OpponentStatus';
export { resultStatus } from '../../ui/match/ResultStatus';
export { turnWindowItem } from '../../ui/match/TurnWindowNotice';
export { tabTitle } from '../../ui/tabTitle';

// Achievements
export { matchFeats } from './feats';

// Auto-pass
export { autoPassChip } from '../../ui/match/AutoPassChip';

// In-match chat
export { matchChat, matchChatOver } from '../../ui/MatchChat';

// Ranked: the stakes line
export { stakesLine } from '../../ui/match/StakesLine';

// Disputes: export the debug log
export { exportDebugLog } from '../../ui/match/ExportDebugLog';

// Moderation: report the opponent after the match
export { reportOpponent } from '../../ui/ReportDialog';

// Past games
export { matchPast } from './past';

export {};
