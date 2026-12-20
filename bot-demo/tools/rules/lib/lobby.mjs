// Lobby-side rules: presence/{uid}, the casual queue mm/q/{uid} with its stamp
// rate/{uid}/q, and the one-match lock active/{uid}. CONTRACT.md §4.1–§4.3.
import { AUTH, IS_NOW, NAME, NEW, NR, OLD, OTHER_FALSE, and, enumCheck, formatCheck, or, queryFirst, re } from './expr.mjs';

/**
 * The shortest time between two writes that leave a lobby presence row online
 * (review quota Q1). Every such write reaches every player who has the list of who
 * is online on screen, and every searcher. One write every 2 s is far above the 8
 * status changes an honest player makes in an hour, and src/net/presence.ts waits
 * for it, so an honest page never meets it.
 */
export const PRESENCE_GAP_MS = 2_000;

/**
 * The shortest time between two writes of a casual queue entry by one player (review
 * quota Q1): each one changes what every searcher reads. A leave deletes the entry, so
 * the entry can't keep the time: its stamp rate/{uid}/q does, written in the same update.
 * src/net/matchmaking.ts waits for it.
 */
export const QUEUE_JOIN_GAP_MS = 2_000;

/** presence/{uid} = {on, at, n, st?}: lobby presence. */
export function presenceRules(p) {
  const OFFLINE = "newData.child('on').val() !== true";
  /** The row was online and keeps its status. Its name can't have changed either: `n` checks itself. */
  const ONLY_AT = and("data.child('on').val() === true", "newData.child('st').val() === data.child('st').val()");
  /** A guest name, or the account's username as it is now. `n` is the node of the name. */
  const ownName = (n) => and(`${n}.isString()`, or(`${n}.val().matches(${re(p.re.guestName)})`, `${n}.val() === ${NAME('$uid')}.val()`));
  /**
   * A write that leaves the row online moves `at` to now, PRESENCE_GAP_MS or more after
   * the row's last `at`: the first row of a player needs no gap. Offline is exempt.
   */
  const PACED = and(`${NEW('at')} === now`, or('!data.exists()', and("data.child('at').isNumber()", `now - ${OLD('at')} >= ${PRESENCE_GAP_MS}`)));
  return {
    // The lobby list: only this bounded query reads the whole node (spike T0-5).
    '.read': and(AUTH, queryFirst('on', p.lobbyQueryMax), 'query.equalTo === true'),
    '.indexOn': ['on'],
    $uid: {
      '.read': AUTH,
      // The owner only, never deleted. A row is {on, at, n, st?, i?}, or, only while
      // offline, a fragment without n, st and i. The fragment is what the client's
      // first onDisconnect().update({on: false, at}) looks like: it is armed
      // before the first set(), and the emulator checks an armed update child
      // by child ({on: false}, then {at}), so it cannot see the siblings.
      // Fragments are never online, so they never show in the lobby query and
      // never satisfy pairing (presence/{b}/on === true).
      // Every write of an online row checks its name again, also one that leaves
      // the name out: under a username that was taken away nobody goes online or
      // changes the status. An offline row is exempt, or a fired onDisconnect would
      // be refused and its player would stay online for good (VERDICT-P1 A7). So is
      // a write that moves only `at`: that is how the armed update looks while the
      // row is still online, and the client arms it before it writes its new name.
      '.write': and(AUTH, 'auth.uid === $uid', 'newData.exists()'),
      '.validate': or(
        and("newData.hasChildren(['on', 'at', 'n'])", or(OFFLINE, and(or(ownName("newData.child('n')"), ONLY_AT), PACED))),
        and('newData.hasChildren()', "!newData.hasChild('n')", "!newData.hasChild('st')", "!newData.hasChild('i')", OFFLINE),
      ),
      on: { '.validate': 'newData.isBoolean()' },
      at: { '.validate': 'newData.val() === now' },
      n: { '.validate': ownName('newData') },
      st: { '.validate': enumCheck(p.vocab.presenceStatuses) },
      i: { '.validate': formatCheck(p.re.picture) },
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
      '.read': and(AUTH, queryFirst('at', p.queueQueryMax)),
      '.indexOn': ['at'],
      $uid: {
        '.read': and(AUTH, 'auth.uid === $uid'),
        '.write': or(
          // Join or re-join: the owner, not in a match, entry not claimed;
          // the new value carries no claim and is stamped now, and so is
          // rate/{uid}/q in the same update (its own rule keeps the gap).
          and(
            AUTH,
            'auth.uid === $uid',
            'newData.exists()',
            "!newData.hasChild('claim')",
            "!data.hasChild('claim')",
            "!root.child('active/' + $uid).exists()",
            "newData.child('at').val() === now",
            `${NR(3)}.child('rate/' + $uid + '/q/at').val() === now`,
            "root.child('rate/' + $uid + '/q/at').val() !== now",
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

/**
 * rate/{uid}/q = {at}: when the player last wrote a casual queue entry (queueRules
 * asks for it in the same update). Mounted beside the rate kinds (social.mjs
 * rateRules). The owner only, never deleted: deleting it would skip the gap.
 */
export function queueStampRules() {
  return {
    '.write': and(AUTH, 'auth.uid === $uid', 'newData.exists()'),
    '.validate': and(
      "newData.hasChildren(['at'])",
      `${NEW('at')} === now`,
      or('!data.exists()', and("data.child('at').isNumber()", `now - ${OLD('at')} >= ${QUEUE_JOIN_GAP_MS}`)),
    ),
    at: IS_NOW,
    $other: OTHER_FALSE,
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
        // same update), or when $uid has no seat in it: the match does not
        // exist, or its id was used again after the prune by two others
        // (fix-ranked's new finding 1), and the lock would stay for good.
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
            and(
              `root.child('matches/' + ${OLD} + '/meta/a').val() !== $uid`,
              `root.child('matches/' + ${OLD} + '/meta/b').val() !== $uid`,
            ),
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
