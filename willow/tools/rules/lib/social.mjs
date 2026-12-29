// Rate stamps, friends, friend requests, blocks and preferences.
// SOCIAL.md §4.1, §4.6 and §4.7.
import { CUP_SIGN_UP_GAP_MS, QUEUE_JOIN_GAP_MS } from '../../../src/net/contract.ts';
import { AUTH, BUMPED, CFG_AT, DAY, IS_NOW, IS_NUMBER, NAME, NEW, NR, OLD, OTHER_FALSE, POSTER, STRING, UID, and, oneOf, or, queryLast, tern } from './expr.mjs';
import { stampRules } from './lobby.mjs';

/**
 * rate/{uid}/{kind} = {at, d, n, x?}: the player's last act of a kind, its UTC
 * day, how many that day, and its target. The acts ask for a fresh one with
 * BUMPED(); a stamp alone only uses up its owner's allowance. Nobody deletes one:
 * the count would begin again. The stamp of a challenge never goes alone: it says
 * who was challenged last, and the pause for the same friend goes by that (challenge.mjs).
 */
export function rateRules(p) {
  const limit = (suffix) => CFG_AT('limits/', '$kind', suffix);
  return {
    $uid: {
      '.read': and(AUTH, 'auth.uid === $uid'),
      // The stamps of the casual queue and of a sign-up for the cup, which are no rate kinds: lobby.mjs.
      q: stampRules(QUEUE_JOIN_GAP_MS),
      cup: stampRules(CUP_SIGN_UP_GAP_MS),
      $kind: {
        '.write': and(
          AUTH,
          'auth.uid === $uid',
          'newData.exists()',
          `$kind.matches(${oneOf(p.vocab.rateKinds)})`,
          or("$kind !== 'chal'", `${NR(3)}.child('chal/' + $uid + '/at').val() === now`),
        ),
        '.validate': and(
          "newData.hasChildren(['at', 'd', 'n'])",
          `${NEW('at')} === now`,
          `${limit('Ms')}.isNumber()`,
          `${limit('Day')}.isNumber()`,
          `${NEW('d')} === ${DAY}`,
          `${NEW('n')} === ${tern(`${OLD('d')} === ${DAY}`, `${OLD('n')} + 1`, '1')}`,
          `${NEW('n')} <= ${limit('Day')}.val()`,
          or('!data.exists()', `now - ${OLD('at')} >= ${limit('Ms')}.val()`),
        ),
        at: IS_NOW,
        d: IS_NUMBER,
        n: IS_NUMBER,
        x: STRING(p.maxLen.rateTarget),
        $other: OTHER_FALSE,
      },
    },
  };
}

/**
 * friends/{u}/{f} = {at}: both directions in one update, made by whoever accepts a
 * request, deleted by either. Accepting uses up every request between the two: one
 * that stayed would renew the friendship later without asking again.
 */
export function friendsRules() {
  const request = (tree, to, from) => `${tree}.child('freq/' + ${to} + '/' + ${from}).exists()`;
  const asked = (me, other) => and(`auth.uid === ${me}`, request('root', me, other));
  const BACK = `${NR(3)}.child('friends/' + $f + '/' + $u).exists()`; // the other direction, after the update
  return {
    $u: {
      '.read': and(AUTH, 'auth.uid === $u'),
      $f: {
        '.write': and(
          AUTH,
          `$f.matches(${UID})`,
          '$u !== $f',
          or(
            and(
              '!data.exists()',
              'newData.exists()',
              POSTER,
              or(asked('$u', '$f'), asked('$f', '$u')),
              BACK,
              `!${request(NR(3), '$u', '$f')}`,
              `!${request(NR(3), '$f', '$u')}`,
            ),
            and('!newData.exists()', or('auth.uid === $u', 'auth.uid === $f'), `!${BACK}`),
          ),
        ),
        '.validate': "newData.hasChildren(['at'])",
        at: IS_NOW,
        $other: OTHER_FALSE,
      },
    },
  };
}

/** freq/{to}/{from} = {at, n}: a friend request under the sender's username. Either side takes it away. */
export function freqRules(p) {
  return {
    $to: {
      '.read': and(AUTH, 'auth.uid === $to', queryLast('at', p.caps.freq)),
      '.indexOn': ['at'],
      $from: {
        '.read': and(AUTH, or('auth.uid === $to', 'auth.uid === $from')),
        '.write': and(
          AUTH,
          or(
            and(
              '!data.exists()',
              'newData.exists()',
              'auth.uid === $from',
              '$to !== $from',
              `$to.matches(${UID})`,
              POSTER,
              `${NAME('$to')}.isString()`,
              "root.child('prefs/' + $to + '/frOff').val() !== true",
              "!root.child('blocks/' + $to + '/' + $from).exists()",
              "!root.child('blocks/' + $from + '/' + $to).exists()",
              "!root.child('friends/' + $from + '/' + $to).exists()",
              BUMPED('fr', 3, '$to'),
            ),
            and('!newData.exists()', or('auth.uid === $to', 'auth.uid === $from')),
          ),
        ),
        '.validate': "newData.hasChildren(['at', 'n'])",
        at: IS_NOW,
        n: { '.validate': `newData.val() === ${NAME('auth.uid')}.val()` },
        $other: OTHER_FALSE,
      },
    },
  };
}

/** blocks/{u}/{b} = {at}: guests may block too. Lifting a block needs no stamp. */
export function blocksRules() {
  return {
    $u: {
      '.read': and(AUTH, 'auth.uid === $u'),
      $b: {
        '.write': and(AUTH, 'auth.uid === $u', '$b !== $u', `$b.matches(${UID})`, or('!newData.exists()', BUMPED('blk', 3, '$b'))),
        '.validate': "newData.hasChildren(['at'])",
        at: IS_NOW,
        $other: OTHER_FALSE,
      },
    },
  };
}

/** prefs/{u} = {frOff, onlyFriends}: true means no friend requests; true means messages with friends only (chat.mjs). */
export function prefsRules() {
  return {
    $u: {
      '.read': and(AUTH, 'auth.uid === $u'),
      '.write': and(AUTH, 'auth.uid === $u'),
      '.validate': "newData.hasChildren(['frOff', 'onlyFriends'])",
      frOff: { '.validate': 'newData.isBoolean()' },
      onlyFriends: { '.validate': 'newData.isBoolean()' },
      $other: OTHER_FALSE,
    },
  };
}
