// What premium is, in the player's words (SOCIAL.md §4.12). The lobby's Premium tab (screens/lobby/PremiumPanel.ts)
// and the lock in a match's chat (ui/MatchChat.ts) both show it. With premium a player writes words to its
// opponent in a match; the emotes are everyone's. Players can't buy it yet: the Scape team gives it.

import '../styles/premium.css';
import { timeText } from '../net/rate';
import { premiumRuns, type Premium } from '../net/premium';
import { SANCTION_FOREVER } from '../net/social-contract';
import { el } from './dom';
import { iconEl } from './icons';

/** Every sentence about premium that a player reads. */
export const PREMIUM_TEXT = {
  title: 'Premium',
  gives: 'Premium members can write to their opponent in a match. Everyone can send the emotes: Good game, Good luck and the others.',
  how: "Premium can't be bought yet. For now the Scape team gives it to players.",
  yours: (premium: Pick<Premium, 'until'>, now: number) =>
    (premium.until >= SANCTION_FOREVER ? 'You have premium for good.' : `You have premium until ${timeText(premium.until, now)}.`),
  none: "You don't have premium.",
  reading: 'One moment…',
  /** Beside the emotes, where a player without premium would type. */
  lock: 'Premium members can write to their opponent. Everyone can send these emotes.',
  /** The same where there is room for a line only. */
  lockShort: 'Your own words:',
  button: 'Premium',
} as const;

/**
 * What premium gives and how to get it, with the player's own state when it is known: `premium` is the row as
 * last read, undefined before the first answer. `id` names the parts for the browser suites.
 */
export function premiumInfo(id: string, premium: Premium | null | undefined, now: number): HTMLElement {
  const runs = premiumRuns(premium, now);
  const state = premium === undefined ? PREMIUM_TEXT.reading : runs ? PREMIUM_TEXT.yours(premium!, now) : PREMIUM_TEXT.none;
  return el('div', { class: ['premium-info', runs && 'is-member'], attrs: { id } },
    el('p', { class: 'premium-state', attrs: { id: `${id}-state`, role: 'status' } }, runs && iconEl('crown', { label: 'Premium' }), runs && ' ', state),
    el('p', { class: 'premium-gives' }, iconEl('chat'), ' ', PREMIUM_TEXT.gives),
    el('p', { class: 'premium-how' }, iconEl('info'), ' ', PREMIUM_TEXT.how));
}
