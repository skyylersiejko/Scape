// Phase 1 spike: rate, friends, freq, blocks, prefs (PLAN §2.4;
// drafts/social.md §3.2, §6.2). Spike code, not for production.
import { AUTH, NR, OTHER_FALSE, and, oneOf, or, tern } from '../../lib/expr.mjs';
import { BUMPED, DAY, POSTER, UID, queryLast } from './macros.mjs';
import { CAPS, RATE_KINDS } from './params.mjs';

const N = (f) => `newData.child('${f}').val()`;
const O = (f) => `data.child('${f}').val()`;
const num = { '.validate': 'newData.isNumber()' };
const NOW = { '.validate': 'newData.val() === now' };

export function rateRules() {
  const lim = (suffix) => `root.child('config/limits/' + $kind + '${suffix}')`;
  return {
    $uid: {
      '.read': and(AUTH, 'auth.uid === $uid'),
      $kind: {
        '.write': and(AUTH, 'auth.uid === $uid', 'newData.exists()', `$kind.matches(${oneOf(RATE_KINDS)})`),
        '.validate': and("newData.hasChildren(['at', 'd', 'n'])", `${lim('Ms')}.isNumber()`, `${lim('Day')}.isNumber()`,
          `${N('d')} === ${DAY}`, `${N('n')} === ${tern(`${O('d')} === ${DAY}`, `${O('n')} + 1`, '1')}`, `${N('n')} <= ${lim('Day')}.val()`,
          or('!data.exists()', `now - ${O('at')} >= ${lim('Ms')}.val()`)),
        at: NOW, d: num, n: num, x: { '.validate': 'newData.isString() && newData.val().length <= 128' }, $other: OTHER_FALSE,
      },
    },
  };
}

export function friendsRules() {
  return {
    $u: {
      '.read': and(AUTH, 'auth.uid === $u'),
      $f: {
        '.write': and(AUTH, `$f.matches(${UID})`, '$u !== $f', or(
          and('!data.exists()', 'newData.exists()', POSTER,
            or(and('auth.uid === $u', "root.child('freq/' + $u + '/' + $f).exists()"), and('auth.uid === $f', "root.child('freq/' + $f + '/' + $u).exists()")),
            `${NR(3)}.child('friends/' + $f + '/' + $u).exists()`),
          and('!newData.exists()', or('auth.uid === $u', 'auth.uid === $f'), `!${NR(3)}.child('friends/' + $f + '/' + $u).exists()`),
        )),
        '.validate': "newData.hasChildren(['at'])", at: NOW, $other: OTHER_FALSE,
      },
    },
  };
}

export function freqRules() {
  return {
    $to: {
      '.read': and(AUTH, 'auth.uid === $to', queryLast('at', CAPS.freq)),
      '.indexOn': ['at'],
      $from: {
        '.read': and(AUTH, or('auth.uid === $to', 'auth.uid === $from')),
        '.write': and(AUTH, or(
          and('!data.exists()', 'newData.exists()', 'auth.uid === $from', '$to !== $from', `$to.matches(${UID})`, POSTER,
            "root.child('profiles/' + $to + '/n').isString()",
            "root.child('prefs/' + $to + '/frOff').val() !== true",
            "!root.child('blocks/' + $to + '/' + $from).exists()", "!root.child('blocks/' + $from + '/' + $to).exists()",
            "!root.child('friends/' + $from + '/' + $to).exists()",
            BUMPED('fr', 3, '$to')),
          and('!newData.exists()', or('auth.uid === $to', 'auth.uid === $from')),
        )),
        '.validate': "newData.hasChildren(['at', 'n'])",
        at: NOW, n: { '.validate': "newData.val() === root.child('profiles/' + auth.uid + '/n').val()" }, $other: OTHER_FALSE,
      },
    },
  };
}

export function blocksRules() {
  return {
    $u: {
      '.read': and(AUTH, 'auth.uid === $u'),
      $b: {
        '.write': and(AUTH, 'auth.uid === $u', '$b !== $u', `$b.matches(${UID})`, or('!newData.exists()', BUMPED('blk', 3, '$b'))),
        '.validate': "newData.hasChildren(['at'])", at: NOW, $other: OTHER_FALSE,
      },
    },
  };
}

export function prefsRules({ shapeChecks = false } = {}) {
  return {
    $u: {
      '.read': and(AUTH, 'auth.uid === $u'),
      '.write': and(AUTH, 'auth.uid === $u'),
      ...(shapeChecks ? { '.validate': 'newData.hasChildren()' } : {}),
      frOff: { '.validate': 'newData.isBoolean()' },
      $other: OTHER_FALSE,
    },
  };
}
