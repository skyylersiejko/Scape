// The three chats: chat/g (the lobby), mchat/{mid} (a match) and dm/{lo}/{hi}
// (two players), with dml/{u}, each player's list of its chats with players who
// aren't friends. SOCIAL.md §4.2-§4.5.
//
// Each is a head h, which counts the messages, and a ring of slots m/k0 …:
// message s goes into slot k{s % size} and overwrites the one `size` numbers
// older. Head and message are one update, and each rule asks for the other.
//
// Slots and heads are overwritten all the time, and a client may write one field
// by field. So author, name, time, badge and permission are checked on the row:
// a check on the field alone never sees a write that leaves the field out and
// keeps the old author (VERDICT-P1 A10).
import { ACCOUNT, AUTH, BUMPED, CFG, CFGN, DAY, IS_ME, IS_NOW, IS_NUMBER, IS_STRING, MID, NAME, NEW, NOTMUTED, NR, OLD, OTHER_FALSE, POSTER, PREMIUM, SLOT, STAFF, TEXT, UID, and, or, queryLast, re, tern } from './expr.mjs';

const S = NEW('s');
/** On the row: written by me, now. */
const MINE_NOW = and(`${NEW('by')} === auth.uid`, `${NEW('at')} === now`);
const MY_NAME = `${NAME('auth.uid')}.val()`;

/** chat/g = {h: {s, at, d, dn}, m/{slot}: {s, by, n, t, at, st?}}. */
export function chatRules(p) {
  const size = p.rings.lobby;
  const TODAY = `${OLD('d')} === ${DAY}`; // the head's last post was today
  const GAP = tern(and(TODAY, `${OLD('dn')} >= ${CFG('limits/lobbySoftDay')}`), CFG('limits/lobbySlowGapMs'), CFG('limits/lobbyGapMs'));
  return {
    g: {
      h: {
        '.read': AUTH,
        // The owner writes the first head; until then the lobby is closed.
        '.write': and(AUTH, 'data.exists()', 'newData.exists()', "newData.child('s').isNumber()", `${NR(3)}.child('chat/g/m/' + ${SLOT(S, size)} + '/s').val() === ${S}`),
        '.validate': and(
          "newData.hasChildren(['s', 'at', 'd', 'dn'])",
          `${NEW('at')} === now`,
          `${S} === ${OLD('s')} + 1`,
          CFGN('limits/lobbyGapMs'),
          CFGN('limits/lobbySoftDay'),
          CFGN('limits/lobbySlowGapMs'),
          `now - ${OLD('at')} >= ${GAP}`,
          `${NEW('d')} === ${DAY}`,
          `${NEW('dn')} === ${tern(TODAY, `${OLD('dn')} + 1`, '1')}`,
        ),
        s: IS_NUMBER,
        at: IS_NOW,
        d: IS_NUMBER,
        dn: IS_NUMBER,
        $other: OTHER_FALSE,
      },
      m: {
        '.read': and(AUTH, queryLast('s', p.caps.lobbyWindow), or(`${CFG('flags/chatRead')} === 'all'`, and(`${CFG('flags/chatRead')} === 'accounts'`, ACCOUNT))),
        '.indexOn': ['s'],
        $slot: {
          '.write': and(
            AUTH,
            or(
              and(
                'newData.exists()',
                POSTER,
                `${CFG('flags/chat')} === true`,
                NOTMUTED,
                "newData.child('s').isNumber()",
                `$slot === ${SLOT(S, size)}`,
                `${S} === ${NR(4)}.child('chat/g/h/s').val()`,
                "root.child('chat/g/h/s').isNumber()",
                `${S} === root.child('chat/g/h/s').val() + 1`,
                CFGN('limits/chatMinAgeMs'),
                or(`${CFG('limits/chatMinAgeMs')} === 0`, `now - root.child('profiles/' + auth.uid + '/at').val() >= ${CFG('limits/chatMinAgeMs')}`),
                BUMPED('chat', 4),
              ),
              // Staff delete a message, with its entry mod/log/g{s} in this same update.
              and('!newData.exists()', 'data.exists()', STAFF, "data.child('s').isNumber()", `${NR(4)}.child('mod/log/g' + ${OLD('s')} + '/by').val() === auth.uid`),
            ),
          ),
          '.validate': and("newData.hasChildren(['s', 'by', 'n', 't', 'at'])", MINE_NOW, `${NEW('n')} === ${MY_NAME}`, or("!newData.hasChild('st')", STAFF)),
          s: IS_NUMBER,
          by: IS_ME,
          n: { '.validate': `newData.val() === ${MY_NAME}` },
          t: { '.validate': TEXT('chatMaxLen') },
          at: IS_NOW,
          st: { '.validate': and('newData.val() === true', STAFF) },
          $other: OTHER_FALSE,
        },
      },
    },
  };
}

/** mchat/{mid} = {h: {s, by, at}, m/{slot}: {s, by, t, at}}: the two players of the match, for mchatOpenMs after its meta. */
export function mchatRules(p) {
  const size = p.rings.mchat;
  const meta = (f) => `root.child('matches/' + $mid + '/meta/${f}')`;
  const PART = or(`${meta('a')}.val() === auth.uid`, `${meta('b')}.val() === auth.uid`);
  const OTHER = tern(`${meta('a')}.val() === auth.uid`, `${meta('b')}.val()`, `${meta('a')}.val()`);
  const HEAD_S = "root.child('mchat/' + $mid + '/h/s')";
  const T = "newData.child('t')";
  return {
    $mid: {
      '.read': and(AUTH, PART),
      h: {
        '.write': and(AUTH, 'newData.exists()', PART, "newData.child('s').isNumber()", `${NR(3)}.child('mchat/' + $mid + '/m/' + ${SLOT(S, size)} + '/s').val() === ${S}`),
        '.validate': and("newData.hasChildren(['s', 'by', 'at'])", MINE_NOW, `${S} === ${tern('data.exists()', `${OLD('s')} + 1`, '1')}`),
        s: IS_NUMBER,
        by: IS_ME,
        at: IS_NOW,
        $other: OTHER_FALSE,
      },
      m: {
        $slot: {
          '.write': and(
            AUTH,
            'newData.exists()',
            `$mid.matches(${MID})`,
            PART,
            `${meta('at')}.isNumber()`,
            CFGN('limits/mchatOpenMs'),
            `now - ${meta('at')}.val() < ${CFG('limits/mchatOpenMs')}`,
            `!root.child('blocks/' + ${OTHER} + '/' + auth.uid).exists()`,
            "newData.child('s').isNumber()",
            `$slot === ${SLOT(S, size)}`,
            `${S} === ${NR(4)}.child('mchat/' + $mid + '/h/s').val()`,
            `${S} === ${tern(`${HEAD_S}.exists()`, `${HEAD_S}.val() + 1`, '1')}`,
            BUMPED('mchat', 4, '$mid'),
          ),
          // An emote from either player, or text from a verified one who isn't muted and has premium.
          // The text decides who may type, so it is checked on the row.
          '.validate': and(
            "newData.hasChildren(['s', 'by', 't', 'at'])",
            MINE_NOW,
            or(and(`${T}.isString()`, `${T}.val().matches(${re(p.re.emote)})`), and(POSTER, NOTMUTED, PREMIUM, TEXT('mchatMaxLen', T))),
          ),
          s: IS_NUMBER,
          by: IS_ME,
          at: IS_NOW,
          t: IS_STRING,
          $other: OTHER_FALSE,
        },
      },
    },
  };
}

/**
 * dm/{lo}/{hi} = {h: {s, by, at}, m/{slot}: {s, by, t, at}}: one thread per pair. Friends write
 * while both are friends. Others write while neither has switched on onlyFriends, with both rows
 * of the chat list in the same update (dmListRules). A block in either direction stops both.
 */
export function dmRules(p) {
  const size = p.rings.dm;
  const PART = or('auth.uid === $lo', 'auth.uid === $hi');
  const HEAD_S = "root.child('dm/' + $lo + '/' + $hi + '/h/s')";
  const LISTED = (u, o) => `${NR(5)}.child('dml/' + ${u} + '/' + ${o} + '/s').val() === ${S}`;
  return {
    $lo: {
      $hi: {
        h: {
          '.read': and(AUTH, PART),
          '.write': and(AUTH, 'newData.exists()', PART, "newData.child('s').isNumber()", `${NR(4)}.child('dm/' + $lo + '/' + $hi + '/m/' + ${SLOT(S, size)} + '/s').val() === ${S}`),
          '.validate': and("newData.hasChildren(['s', 'by', 'at'])", MINE_NOW, `${S} === ${tern('data.exists()', `${OLD('s')} + 1`, '1')}`),
          s: IS_NUMBER,
          by: IS_ME,
          at: IS_NOW,
          $other: OTHER_FALSE,
        },
        m: {
          '.read': and(AUTH, PART, queryLast('s', p.caps.dmWindow)),
          '.indexOn': ['s'],
          $slot: {
            '.write': and(
              AUTH,
              'newData.exists()',
              PART,
              '$lo < $hi', // one thread per pair: in the other order it would be a second one that nobody reads
              `$lo.matches(${UID})`,
              `$hi.matches(${UID})`,
              POSTER,
              `${CFG('flags/dm')} === true`,
              NOTMUTED,
              "!root.child('blocks/' + $lo + '/' + $hi).exists()",
              "!root.child('blocks/' + $hi + '/' + $lo).exists()",
              or(
                and("root.child('friends/' + $lo + '/' + $hi).exists()", "root.child('friends/' + $hi + '/' + $lo).exists()"),
                and(
                  "root.child('prefs/' + $lo + '/onlyFriends').val() !== true",
                  "root.child('prefs/' + $hi + '/onlyFriends').val() !== true",
                  LISTED('$lo', '$hi'),
                  LISTED('$hi', '$lo'),
                ),
              ),
              "newData.child('s').isNumber()",
              `$slot === ${SLOT(S, size)}`,
              `${S} === ${NR(5)}.child('dm/' + $lo + '/' + $hi + '/h/s').val()`,
              `${S} === ${tern(`${HEAD_S}.exists()`, `${HEAD_S}.val() + 1`, '1')}`,
              BUMPED('dm', 5, tern('auth.uid === $lo', '$hi', '$lo')),
            ),
            '.validate': and("newData.hasChildren(['s', 'by', 't', 'at'])", MINE_NOW),
            s: IS_NUMBER,
            by: IS_ME,
            t: { '.validate': TEXT('dmMaxLen') },
            at: IS_NOW,
            $other: OTHER_FALSE,
          },
        },
      },
    },
  };
}

/**
 * dml/{u}/{o} = {s, by, n, at}: u's chat with o, who isn't u's friend, as of its newest message.
 * The writer of a message writes both rows with it (dmRules asks for them): each equals the
 * thread's new head, and carries the other one's username. The first message to somebody who
 * isn't in the writer's list yet is a new chat, stamped (dmn).
 */
export function dmListRules(p) {
  const LO = tern('$u < $o', '$u', '$o');
  const HI = tern('$u < $o', '$o', '$u');
  const head = (f) => `${NR(3)}.child('dm/' + ${LO} + '/' + ${HI} + '/h/${f}').val()`;
  return {
    $u: {
      '.read': and(AUTH, 'auth.uid === $u', queryLast('at', p.caps.dmList)),
      '.indexOn': ['at'],
      $o: {
        '.read': and(AUTH, 'auth.uid === $u'),
        '.write': and(
          AUTH,
          'newData.exists()',
          or('auth.uid === $u', 'auth.uid === $o'),
          '$u !== $o',
          `$u.matches(${UID})`,
          `$o.matches(${UID})`,
          "newData.child('s').isNumber()",
          `${S} === ${head('s')}`,
          `${head('by')} === auth.uid`,
          `${head('at')} === now`,
          `${NR(3)}.child('dml/' + $o + '/' + $u + '/s').val() === ${S}`,
          or('auth.uid === $o', 'data.exists()', BUMPED('dmn', 3, '$o')),
        ),
        '.validate': and("newData.hasChildren(['s', 'by', 'n', 'at'])", MINE_NOW, `${NEW('n')} === ${NAME('$o')}.val()`),
        s: IS_NUMBER,
        by: IS_ME,
        n: IS_STRING,
        at: IS_NOW,
        $other: OTHER_FALSE,
      },
    },
  };
}
