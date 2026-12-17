// Phase 1 spike: chat/g (lobby ring), mchat/{mid}, dm/{lo}/{hi}
// (PLAN §2.4, §3.9, §4.3; drafts/social.md §3.3, §4.3, §5.3, §6.4).
// Spike code, not for production.
import { AUTH, NR, OTHER_FALSE, and, or, tern } from '../../lib/expr.mjs';
import { ACCOUNT, BUMPED, CFG, CFGN, DAY, MID, NOTMUTED, POSTER, STAFF, TEXT, UID, queryLast } from './macros.mjs';
import { CAPS, EMOTES } from './params.mjs';

const N = (f) => `newData.child('${f}').val()`;
const num = { '.validate': 'newData.isNumber()' };
const NOW = { '.validate': 'newData.val() === now' };
const ME = { '.validate': 'newData.val() === auth.uid' };
/** The slot key of sequence s (A8): 'k' + (s % ring). */
const slotKey = (ring) => `'k' + (${N('s')} % ${ring})`;

export function chatRules(p) {
  const R = p.rings.lobby;
  const gap = tern(and(`data.child('d').val() === ${DAY}`, `data.child('dn').val() >= ${CFG('limits/lobbySoftDay')}`), CFG('limits/lobbySlowGapMs'), CFG('limits/lobbyGapMs'));
  return {
    g: {
      h: {
        '.read': AUTH,
        '.write': and(AUTH, 'data.exists()', 'newData.exists()', "newData.child('s').isNumber()",
          `${NR(3)}.child('chat/g/m/' + ${slotKey(R)} + '/s').val() === ${N('s')}`),
        '.validate': and("newData.hasChildren(['s', 'at', 'd', 'dn'])", `${N('s')} === data.child('s').val() + 1`,
          CFGN('limits/lobbyGapMs'), CFGN('limits/lobbySoftDay'), CFGN('limits/lobbySlowGapMs'),
          `now - data.child('at').val() >= ${gap}`,
          `${N('d')} === ${DAY}`, `${N('dn')} === ${tern(`data.child('d').val() === ${DAY}`, "data.child('dn').val() + 1", '1')}`),
        s: num, at: NOW, d: num, dn: num, $other: OTHER_FALSE,
      },
      m: {
        '.read': and(AUTH, queryLast('s', CAPS.lobbyWindow), or(`${CFG('flags/chatRead')} === 'all'`, and(`${CFG('flags/chatRead')} === 'accounts'`, ACCOUNT))),
        '.indexOn': ['s'],
        $slot: {
          '.write': and(AUTH, or(
            and('newData.exists()', POSTER, `${CFG('flags/chat')} === true`, NOTMUTED,
              "newData.child('s').isNumber()", `$slot === ${slotKey(R)}`,
              `${N('s')} === ${NR(4)}.child('chat/g/h/s').val()`,
              "root.child('chat/g/h/s').isNumber()", `${N('s')} === root.child('chat/g/h/s').val() + 1`,
              CFGN('limits/chatMinAgeMs'),
              or(`${CFG('limits/chatMinAgeMs')} === 0`, `now - root.child('profiles/' + auth.uid + '/at').val() >= ${CFG('limits/chatMinAgeMs')}`),
              BUMPED('chat', 4)),
            // Staff delete: only with its log entry mod/log/g{s} in this same update (A10).
            and('!newData.exists()', 'data.exists()', STAFF, "data.child('s').isNumber()",
              `${NR(4)}.child('mod/log/g' + data.child('s').val() + '/by').val() === auth.uid`),
          )),
          '.validate': "newData.hasChildren(['s', 'by', 'n', 't', 'at'])",
          s: num, by: ME, n: { '.validate': "newData.val() === root.child('profiles/' + auth.uid + '/n').val()" },
          t: { '.validate': TEXT('chatMaxLen') }, at: NOW,
          st: { '.validate': and('newData.val() === true', STAFF) },
          $other: OTHER_FALSE,
        },
      },
    },
  };
}

const EMOTE = `/^:(${EMOTES.join('|')}):$/`;

export function mchatRules(p) {
  const R = p.rings.mchat;
  const meta = (s) => `root.child('matches/' + $mid + '/meta/${s}')`;
  const PART = or(`${meta('a')}.val() === auth.uid`, `${meta('b')}.val() === auth.uid`);
  const OTHER = tern(`${meta('a')}.val() === auth.uid`, `${meta('b')}.val()`, `${meta('a')}.val()`);
  const oldS = "root.child('mchat/' + $mid + '/h/s')";
  return {
    $mid: {
      '.read': and(AUTH, PART),
      h: {
        '.write': and(AUTH, 'newData.exists()', PART, "newData.child('s').isNumber()",
          `${NR(3)}.child('mchat/' + $mid + '/m/' + ${slotKey(R)} + '/s').val() === ${N('s')}`),
        '.validate': and("newData.hasChildren(['s', 'by', 'at'])", `${N('s')} === ${tern('data.exists()', "data.child('s').val() + 1", '1')}`),
        s: num, by: ME, at: NOW, $other: OTHER_FALSE,
      },
      m: {
        $slot: {
          '.write': and(AUTH, 'newData.exists()', `$mid.matches(${MID})`, PART,
            `${meta('at')}.isNumber()`, CFGN('limits/mchatOpenMs'), `now - ${meta('at')}.val() < ${CFG('limits/mchatOpenMs')}`,
            `!root.child('blocks/' + ${OTHER} + '/' + auth.uid).exists()`,
            "newData.child('s').isNumber()", `$slot === ${slotKey(R)}`,
            `${N('s')} === ${NR(4)}.child('mchat/' + $mid + '/h/s').val()`,
            `${N('s')} === ${tern(`${oldS}.exists()`, `${oldS}.val() + 1`, '1')}`,
            BUMPED('mchat', 4, '$mid')),
          '.validate': "newData.hasChildren(['s', 'by', 't', 'at'])",
          s: num, by: ME, at: NOW,
          t: { '.validate': or(and('newData.isString()', `newData.val().matches(${EMOTE})`), and(POSTER, NOTMUTED, TEXT('mchatMaxLen'))) },
          $other: OTHER_FALSE,
        },
      },
    },
  };
}

export function dmRules(p) {
  const R = p.rings.dm;
  const ONE_OF = or('auth.uid === $lo', 'auth.uid === $hi');
  const oldS = "root.child('dm/' + $lo + '/' + $hi + '/h/s')";
  return {
    $lo: {
      $hi: {
        h: {
          '.read': and(AUTH, ONE_OF),
          '.write': and(AUTH, 'newData.exists()', ONE_OF, "newData.child('s').isNumber()",
            `${NR(4)}.child('dm/' + $lo + '/' + $hi + '/m/' + ${slotKey(R)} + '/s').val() === ${N('s')}`),
          '.validate': and("newData.hasChildren(['s', 'by', 'at'])", `${N('s')} === ${tern('data.exists()', "data.child('s').val() + 1", '1')}`),
          s: num, by: ME, at: NOW, $other: OTHER_FALSE,
        },
        m: {
          '.read': and(AUTH, ONE_OF, queryLast('s', CAPS.dmWindow)),
          '.indexOn': ['s'],
          $slot: {
            '.write': and(AUTH, 'newData.exists()', ONE_OF, '$lo !== $hi', `$lo.matches(${UID})`, `$hi.matches(${UID})`,
              POSTER, `${CFG('flags/dm')} === true`, NOTMUTED,
              "root.child('friends/' + $lo + '/' + $hi).exists()", "root.child('friends/' + $hi + '/' + $lo).exists()",
              "newData.child('s').isNumber()", `$slot === ${slotKey(R)}`,
              `${N('s')} === ${NR(5)}.child('dm/' + $lo + '/' + $hi + '/h/s').val()`,
              `${N('s')} === ${tern(`${oldS}.exists()`, `${oldS}.val() + 1`, '1')}`,
              BUMPED('dm', 5, tern('auth.uid === $lo', '$hi', '$lo'))),
            '.validate': "newData.hasChildren(['s', 'by', 't', 'at'])",
            s: num, by: ME, t: { '.validate': TEXT('dmMaxLen') }, at: NOW, $other: OTHER_FALSE,
          },
        },
      },
    },
  };
}
