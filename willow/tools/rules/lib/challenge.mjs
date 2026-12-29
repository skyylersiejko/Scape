// chal/{from}: a player challenges a friend, and the friend's one answer. CONTRACT.md §4.20.
// The match that a yes brings has its rule with the other ways to a match (matches.mjs metaRules).
import { AUTH, BUMPED, CFG, CFGN, IS_NUMBER, IS_STRING, MID, NAME, NEW, NR, OTHER_FALSE, UID, and, elapsed, or, queryFirst } from './expr.mjs';

/** x and y are friends. Both are expressions for a uid. */
export const areFriends = (x, y) => and(`root.child('friends/' + ${x} + '/' + ${y}).exists()`, `root.child('friends/' + ${y} + '/' + ${x}).exists()`);

/** x waits in neither queue. `tree` is where to look: root, or NR(depth) for how it is after the update. */
export const inNoQueue = (tree, x) => and(`!${tree}.child('mm/q/' + ${x}).exists()`, `!${tree}.child('mm/r/' + ${x}).exists()`);

/** x has no challenge out after the update. Whoever joins a queue asks for this, so nobody has both. */
export const noChallenge = (depth, x) => `!${NR(depth)}.child('chal/' + ${x}).exists()`;

/** chal/{from} = {to, n, at, v, r?}: writing the row is the challenger's yes to a casual match with `to`. */
export function challengeRules(p) {
  const TO = NEW('to');
  const last = (f) => `root.child('rate/' + $from + '/chal/${f}').val()`;
  const m = 'newData.val()';
  const meta = (f) => `${NR(3)}.child('matches/' + ${m} + '/meta/${f}').val()`; // from chal/$from/r
  return {
    // Each player reads the challenges to them, and their own row.
    '.read': and(AUTH, queryFirst('to', p.caps.challenges), 'query.equalTo === auth.uid'),
    '.indexOn': ['to'],
    $from: {
      '.read': and(AUTH, 'auth.uid === $from'),
      '.write': or(
        // Challenge, in place of the one before it: a friend, while neither of the two plays or
        // waits in a queue. What the writer has in a queue goes in this same update. The answer
        // is the friend's alone.
        and(
          AUTH,
          'auth.uid === $from',
          'newData.exists()',
          "!newData.hasChild('r')",
          `${CFG('flags/challenge')} === true`,
          "newData.child('to').isString()",
          `${TO}.matches(${UID})`,
          `${NEW('at')} === now`,
          `${NEW('n')} === ${NAME('$from')}.val()`,
          areFriends('$from', TO),
          `!root.child('blocks/' + $from + '/' + ${TO}).exists()`,
          `!root.child('blocks/' + ${TO} + '/' + $from).exists()`,
          "!root.child('active/' + $from).exists()",
          `!root.child('active/' + ${TO}).exists()`,
          inNoQueue(NR(2), '$from'),
          inNoQueue('root', TO),
          // The same friend hears from the writer only so often, whatever became of the last challenge.
          CFGN('limits/chalAgainMs'),
          or(`${last('x')} !== ${TO}`, elapsed(last('at'), CFG('limits/chalAgainMs'))),
          BUMPED('chal', 2, TO),
        ),
        // Take it back, or clear it away: either of the two, any time (also onDisconnect().remove()).
        and(AUTH, '!newData.exists()', or('auth.uid === $from', "data.child('to').val() === auth.uid")),
      ),
      '.validate': "newData.hasChildren(['to', 'n', 'at', 'v'])",
      to: IS_STRING,
      n: IS_STRING,
      at: IS_NUMBER,
      v: { '.validate': `newData.val() === ${p.version}` },
      // The answer, once: no, or the match that this same update makes of the two.
      r: {
        '.write': and(
          AUTH,
          '!data.exists()',
          "root.child('chal/' + $from + '/to').val() === auth.uid",
          'newData.isString()',
          or(
            `${m} === '${p.challengeNo}'`,
            and(`${m}.matches(${MID})`, `!root.child('matches/' + ${m} + '/meta').exists()`, `${meta('a')} === auth.uid`, `${meta('b')} === $from`),
          ),
        ),
        '.validate': 'newData.isString()',
      },
      $other: OTHER_FALSE,
    },
  };
}
