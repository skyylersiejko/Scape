// Lobby-side rules: presence/{uid}, the casual queue mm/q/{uid}, and the
// one-match lock active/{uid}. CONTRACT.md §4.1–§4.3.
import { AUTH, NAME, NR, OTHER_FALSE, and, enumCheck, formatCheck, or, re } from './expr.mjs';

/** presence/{uid} = {on, at, n, st?}: lobby presence. */
export function presenceRules(p) {
  return {
    // The lobby list: only this bounded query reads the whole node (spike T0-5).
    '.read': and(
      AUTH,
      "query.orderByChild === 'on'",
      'query.equalTo === true',
      'query.limitToFirst !== null',
      `query.limitToFirst <= ${p.lobbyQueryMax}`,
    ),
    '.indexOn': ['on'],
    $uid: {
      '.read': AUTH,
      // The owner only, never deleted. A row is {on, at, n, st?}, or, only while
      // offline, a fragment without n and st. The fragment is what the client's
      // first onDisconnect().update({on: false, at}) looks like: it is armed
      // before the first set(), and the emulator checks an armed update child
      // by child ({on: false}, then {at}), so it cannot see the siblings. For
      // the same reason no rule here compares two children of the row.
      // Fragments are never online, so they never show in the lobby query and
      // never satisfy pairing (presence/{b}/on === true).
      '.write': and(AUTH, 'auth.uid === $uid', 'newData.exists()'),
      '.validate': or(
        "newData.hasChildren(['on', 'at', 'n'])",
        and("!newData.hasChild('n')", "!newData.hasChild('st')", "newData.child('on').val() !== true"),
      ),
      on: { '.validate': 'newData.isBoolean()' },
      at: { '.validate': 'newData.val() === now' },
      // A guest name, or the account's own username. On this field only: on the
      // row it would refuse the armed update above (VERDICT-P1 A7).
      n: { '.validate': and('newData.isString()', or(`newData.val().matches(${re(p.re.guestName)})`, `newData.val() === ${NAME('$uid')}.val()`)) },
      st: { '.validate': enumCheck(p.vocab.presenceStatuses) },
      $other: OTHER_FALSE,
    },
  };
}

/** mm/q/{uid} = {at, v, claim?{by, m}}: the casual quick-match queue. */
export function queueRules(p) {
  const L = p.limits;
  const M = "newData.child('m').val()";
  const nr = NR(4); // from mm/q/$uid/claim
  return {
    q: {
      // Matching reads only this bounded query; owners read their own entry.
      '.read': and(
        AUTH,
        "query.orderByChild === 'at'",
        'query.limitToFirst !== null',
        `query.limitToFirst <= ${p.queueQueryMax}`,
      ),
      '.indexOn': ['at'],
      $uid: {
        '.read': and(AUTH, 'auth.uid === $uid'),
        '.write': or(
          // Join or re-join: the owner, not in a match, entry not claimed;
          // the new value carries no claim and is stamped now.
          and(
            AUTH,
            'auth.uid === $uid',
            'newData.exists()',
            "!newData.hasChild('claim')",
            "!data.hasChild('claim')",
            "!root.child('active/' + $uid).exists()",
            "newData.child('at').val() === now",
          ),
          // Leave: the owner, any time (also through onDisconnect().remove()).
          and(AUTH, 'auth.uid === $uid', '!newData.exists()'),
          // Stale: anyone signed in, once the owner's lobby presence is not on
          // and the entry is queueStaleMs old. Last, because it does arithmetic.
          and(
            AUTH,
            '!newData.exists()',
            "root.child('presence/' + $uid + '/on').val() !== true",
            "data.child('at').isNumber()",
            `now - data.child('at').val() >= ${L.queueStaleMs}`,
          ),
          // Too old: anyone signed in, once the entry is queueMaxAgeMs old,
          // whatever the owner's presence says. A presence row is its owner's
          // own write and needs no connection, so an entry whose owner only
          // claims to be online must still expire. Arithmetic, so last too.
          and(
            AUTH,
            '!newData.exists()',
            "data.child('at').isNumber()",
            `now - data.child('at').val() >= ${L.queueMaxAgeMs}`,
          ),
        ),
        '.validate': "newData.hasChildren(['at', 'v'])",
        at: { '.validate': 'newData.isNumber()' },
        v: { '.validate': `newData.val() === ${p.version}` },
        // The claim slot: written once, by the player who pairs this entry,
        // only in the pairing update that creates match m with $uid in it.
        claim: {
          '.write': and(
            AUTH,
            '!data.exists()',
            "newData.child('by').val() === auth.uid",
            "newData.child('m').isString()",
            `${M}.matches(${re(p.re.mid)})`,
            `root.child('mm/q/' + $uid + '/v').val() === ${p.version}`,
            `!root.child('matches/' + ${M} + '/meta').exists()`,
            `${nr}.child('matches/' + ${M} + '/meta/a').val() === auth.uid`,
            or(
              `${nr}.child('matches/' + ${M} + '/meta/a').val() === $uid`,
              `${nr}.child('matches/' + ${M} + '/meta/b').val() === $uid`,
            ),
          ),
          '.validate': "newData.hasChildren(['by', 'm'])",
          by: { '.validate': 'newData.isString()' },
          m: { '.validate': 'newData.isString()' },
          $other: OTHER_FALSE,
        },
        $other: OTHER_FALSE,
      },
    },
  };
}

/** active/{uid} = mid: at most one match per player. */
export function activeRules(p) {
  const nr = NR(2); // from active/$uid
  const NEW = 'newData.val()';
  const OLD = 'data.val()';
  return {
    $uid: {
      '.read': and(AUTH, 'auth.uid === $uid'),
      '.write': or(
        // Set: only in the pairing update that creates match newData.val(),
        // written by its `a`, with $uid as one of its two players.
        and(
          AUTH,
          '!data.exists()',
          'newData.isString()',
          `${NEW}.matches(${re(p.re.mid)})`,
          `!root.child('matches/' + ${NEW} + '/meta').exists()`,
          `${nr}.child('matches/' + ${NEW} + '/meta/a').val() === auth.uid`,
          or(
            `${nr}.child('matches/' + ${NEW} + '/meta/a').val() === $uid`,
            `${nr}.child('matches/' + ${NEW} + '/meta/b').val() === $uid`,
          ),
        ),
        // Clear (delete only): by the owner or a player of that match, once
        // the match has a claim, a void or a dispute (also one written in this
        // same update), or when the match does not exist.
        and(
          AUTH,
          'data.exists()',
          '!newData.exists()',
          'data.isString()',
          `${OLD}.matches(${re(p.re.mid)})`,
          or(
            'auth.uid === $uid',
            `root.child('matches/' + ${OLD} + '/meta/a').val() === auth.uid`,
            `root.child('matches/' + ${OLD} + '/meta/b').val() === auth.uid`,
          ),
          or(
            `!root.child('matches/' + ${OLD} + '/meta').exists()`,
            `${nr}.child('matches/' + ${OLD} + '/result/claim').exists()`,
            `${nr}.child('matches/' + ${OLD} + '/result/void').exists()`,
            `${nr}.child('matches/' + ${OLD} + '/result/dispute').exists()`,
          ),
        ),
      ),
      '.validate': formatCheck(p.re.mid),
    },
  };
}
