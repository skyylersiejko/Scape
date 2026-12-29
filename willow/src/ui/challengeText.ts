// What the game says about challenges between friends, for all the places that do: the popup (ChallengePopup.ts), the
// lobby's line (screens/LobbyScreen.ts), the key at a friend (ChallengeKey.ts) and the chat dock's panel
// (ChallengePanel.ts). Names are other players' words: all of this is plain text, for text nodes only.

import type { ChallengePlayer, ChallengeState, Obstacle, ObstacleFacts } from '../net/challenge';
import { displayText } from './sanitize';

/** A press that the servers didn't take. */
export const DIDNT_WORK = "That didn't work. Try again.";

export const nameOfFriend = ({ name }: Pick<ChallengePlayer, 'name'>): string => displayText(name ?? 'Your friend');

/** What came of a challenge. */
export function endedText({ with: friend, why, mine, text }: Extract<ChallengeState, { readonly phase: 'ended' }>): string {
  if (text) return text; // the module knows more than the reason
  const name = nameOfFriend(friend);
  switch (why) {
    case 'declined': return `${name} declined.`;
    case 'expired': return mine ? `${name} didn't answer.` : 'Too late: the time was up.';
    case 'takenBack': return `${name} took the challenge back.`; // about the player's own nothing is said
    case 'busy': return `${name} is in a match now, or searching for one.`;
    case 'gone': return `${name} has gone offline.`;
    case 'failed': return "The challenge didn't get through. Try again.";
  }
}

/** Why `friend` can't be challenged now, and what the player can do about it. */
export function obstacleText(why: Obstacle, friend: string, { state, readyAt, now }: Pick<ObstacleFacts, 'state' | 'readyAt' | 'now'>): string {
  switch (why) {
    case 'youSearch': return "You're searching for a match. Stop the search to challenge a friend.";
    case 'youPlay': return 'Finish your match first.';
    case 'youWait': return state.phase === 'waiting' ? `Your challenge to ${nameOfFriend(state.to)} is still open. Take it back first.` : 'One challenge at a time.';
    case 'tooSoon': return `You can challenge ${friend} again in ${Math.max(1, Math.ceil((readyAt - now) / 1000))} s.`;
    case 'inMatch': return `${friend} is in a match.`;
    case 'searching': return `${friend} is searching for a match.`;
    case 'offline': return `${friend} is offline.`;
    case 'notAFriend': return 'Only friends can challenge each other.';
    case 'closed': return "Challenges aren't open right now.";
  }
}
