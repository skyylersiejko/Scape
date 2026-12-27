// Text that players write, on its way to the screen and from the keyboard.
//
// Markup is no danger as long as a text goes into a text node (ui/dom.ts); displayText() is about
// what a text node can still do: turn the line around it, stand on top of it, or look like nothing.
// Both functions are pure. A report quotes the stored text, never what displayText() made of it.

import { TEXT_NEVER_RANGES } from '../net/social-contract';

/** Stands for a text with nothing to see in it. */
export const EMPTY_TEXT = '(empty)';

// An emoji keeps the invisible characters that make it one picture: the family, the keycap.
const EMOJI = String.raw`\p{Extended_Pictographic}[\ufe0e\ufe0f]?\p{Emoji_Modifier}?`;
const EMOJI_SEQUENCE = String.raw`${EMOJI}(?:\u200d${EMOJI})*|[0-9#*]\ufe0f?\u20e3`;
// Controls, line and paragraph separators, all that Unicode says draws nothing (direction marks and
// overrides, zero-width characters, soft hyphens, filler letters), and halves of characters.
const UNSEEN = String.raw`[\p{Cc}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029\ufff9-\ufffb]`;
const EMOJI_OR_UNSEEN = new RegExp(`(${EMOJI_SEQUENCE})|${UNSEEN}`, 'gu');
const MARK_PILE = /([\p{Mn}\p{Me}]{2})[\p{Mn}\p{Me}]+/gu;
/** Anything but spaces and the two characters that take room and show nothing. */
const SEEN = /[^\s\u2800\ufffc]/u;

/**
 * Another player's text (a message, a name, a note) as it may be shown: without invisible
 * characters, and with at most two marks on top of each other. "(empty)" when nothing is left to
 * see. Put it into a text node inside <bdi>, or a block with dir="auto", so that a text that runs
 * from right to left moves nothing around it.
 */
export function displayText(text: string): string {
  const shown = text
    .replace(EMOJI_OR_UNSEEN, (_, emoji: string | undefined) => emoji ?? '')
    .replace(MARK_PILE, '$1');
  return SEEN.test(shown) ? shown : EMPTY_TEXT;
}

const hex = (unit: number): string => `\\u${unit.toString(16).padStart(4, '0')}`;
const NEVER_SENT = new RegExp(`[${TEXT_NEVER_RANGES.map(([first, last]) => `${hex(first)}-${hex(last)}`).join('')}]`, 'g');

/**
 * What the player typed or pasted, as it can be sent: one line with plain spaces, and nothing at
 * its ends. A time copied from a browser ("3:45 PM") holds a U+202F, which the rules refuse.
 * Check the result with isMessageText() and the limit of the chat.
 */
export function sendableText(typed: string): string {
  return typed.replace(/[\t-\r\u0085\u2028\u2029\u202f]/g, ' ').replace(NEVER_SENT, '').trim();
}
