// The rule book as the kit prints it: the website's (src/rulebook.json), word for word, but for what it says of games
// online. The kit is for a table without a computer, where no clock runs. content.mjs takes the rule book from here, and
// fingerprint.mjs counts what is printed of it: a change to a part that is left out doesn't make the kit wrong.
import website from '../../../../src/rulebook.json' with { type: 'json' };

/** The parts of the rule book that the kit leaves out. */
export const NOT_PRINTED = ['TIME_IN_ONLINE_GAMES'];

/** `book` without them. */
export const printed = (book) => Object.fromEntries(Object.entries(book).filter(([section]) => !NOT_PRINTED.includes(section)));

export default printed(website);
