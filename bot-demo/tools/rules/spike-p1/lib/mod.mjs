// Phase 1 spike: mod/s (mutes), mod/rb (ranked bans), mod/reports, mod/log
// (PLAN §2.4; drafts/social.md §7). Spike code, not for production.
import { AUTH, NR, OTHER_FALSE, and, enumCheck, or, tern } from '../../lib/expr.mjs';
import { ADMIN, LOGGED, MID, POSTER, STAFF, UID, queryLast } from './macros.mjs';
import { CAPS, DISPUTE_REVIEWS, MOD_ACTS, REPORT_WHYS } from './params.mjs';

const N = (f) => `newData.child('${f}').val()`;
const str = (max) => ({ '.validate': `newData.isString() && newData.val().length <= ${max}` });
const num = { '.validate': 'newData.isNumber()' };
const NOW = { '.validate': 'newData.val() === now' };
const ME = { '.validate': 'newData.val() === auth.uid' };

export function modRules(p) {
  return {
    s: {
      '.read': and(AUTH, STAFF),
      $uid: {
        '.read': and(AUTH, 'auth.uid === $uid'),
        '.write': and(AUTH, STAFF, 'newData.exists()', '$uid !== auth.uid',
          "root.child('admins/' + $uid).val() !== true",
          or(ADMIN, "root.child('mods/' + $uid).val() !== true"),
          LOGGED(3, tern(`${N('mu')} === now`, "'unmute'", "'mute'"), '$uid'),
          `${NR(3)}.child('mod/log/' + ${N('log')} + '/mu').val() === ${N('mu')}`),
        '.validate': "newData.hasChildren(['mu', 'why', 'at', 'log'])",
        mu: { '.validate': 'newData.isNumber() && newData.val() >= now' },
        why: str(200), at: NOW, log: str(32), $other: OTHER_FALSE,
      },
    },
    rb: {
      '.read': and(AUTH, STAFF),
      $uid: {
        '.read': and(AUTH, 'auth.uid === $uid'),
        '.write': and(AUTH, ADMIN, 'newData.exists()', '$uid !== auth.uid', LOGGED(3, "'rban'", '$uid'),
          `${NR(3)}.child('mod/log/' + ${N('log')} + '/until').val() === ${N('until')}`),
        '.validate': "newData.hasChildren(['until', 'why', 'at', 'log'])",
        until: { '.validate': 'newData.isNumber() && newData.val() >= now' },
        why: str(200), at: NOW, log: str(32), $other: OTHER_FALSE,
      },
    },
    reports: reportsRules(p),
    log: logRules(p),
  };
}

/** One report: the evidence is checked in .write, so staff can still write `done` later (A10). */
function reportsRules(p) {
  const K = (k) => `${N('k')} === '${k}'`;
  const slotOk = "newData.child('slot').isString() && newData.child('slot').val().matches(/^k[0-9]{1,3}$/)";
  const midOk = `newData.child('mid').isString() && ${N('mid')}.matches(${MID})`;
  /** The stored message equals {s, by: tgt, t: q}. */
  const quoted = (base) =>
    and(`root.child(${base} + '/s').val() === ${N('s')}`, "newData.child('s').isNumber()",
      `root.child(${base} + '/by').val() === ${N('tgt')}`, "newData.child('q').isString()", `root.child(${base} + '/t').val() === ${N('q')}`);
  const meta = (s) => `root.child('matches/' + ${N('mid')} + '/meta/${s}').val()`;
  const bothPlayers = or(
    and(`${meta('a')} === auth.uid`, `${meta('b')} === ${N('tgt')}`),
    and(`${meta('b')} === auth.uid`, `${meta('a')} === ${N('tgt')}`),
  );
  const LOBBY = and(K('lobby'), POSTER, slotOk, quoted(`'chat/g/m/' + ${N('slot')}`));
  const DM = and(K('dm'), POSTER, slotOk, `newData.child('lo').isString()`, `newData.child('hi').isString()`,
    `${N('lo')}.matches(${UID})`, `${N('hi')}.matches(${UID})`,
    or(and(`${N('lo')} === auth.uid`, `${N('hi')} === ${N('tgt')}`), and(`${N('hi')} === auth.uid`, `${N('lo')} === ${N('tgt')}`)),
    quoted(`'dm/' + ${N('lo')} + '/' + ${N('hi')} + '/m/' + ${N('slot')}`));
  const MCHAT = and(K('mchat'), slotOk, midOk, bothPlayers, quoted(`'mchat/' + ${N('mid')} + '/m/' + ${N('slot')}`));
  const NAME = and(K('name'), POSTER, "newData.child('q').isString()", `root.child('profiles/' + ${N('tgt')} + '/n').val() === ${N('q')}`);
  const PLAYER = and(K('player'), midOk, bothPlayers);
  return {
    '.read': and(AUTH, STAFF, queryLast('at', CAPS.reports)),
    '.indexOn': ['at'],
    $id: {
      '.write': and(AUTH, '!data.exists()', 'newData.exists()', `$id.matches(${MID})`, "!newData.hasChild('done')",
        `${N('by')} === auth.uid`, `${N('at')} === now`, `${N('tgt')} !== auth.uid`, "newData.child('tgt').isString()", `${N('tgt')}.matches(${UID})`,
        `${NR(3)}.child('rate/' + auth.uid + '/rep/at').val() === now`, "root.child('rate/' + auth.uid + '/rep/at').val() !== now",
        `${NR(3)}.child('rate/' + auth.uid + '/rep/x').val() === $id`,
        or(LOBBY, DM, MCHAT, NAME, PLAYER)),
      '.validate': "newData.hasChildren(['by', 'k', 'tgt', 'why', 'at'])",
      by: { '.validate': 'newData.isString()' },
      k: { '.validate': enumCheck(['lobby', 'dm', 'mchat', 'name', 'player']) },
      tgt: { '.validate': 'newData.isString()' },
      why: { '.validate': enumCheck(REPORT_WHYS) },
      at: num, note: str(200), slot: str(4), s: num, q: str(500), lo: str(128), hi: str(128), mid: str(20),
      done: {
        '.write': and(AUTH, STAFF, '!data.exists()', 'newData.exists()', "root.child('mod/reports/' + $id).exists()"),
        '.validate': "newData.hasChildren(['by', 'r', 'at'])",
        by: ME, r: { '.validate': enumCheck(['acted', 'dismissed']) }, at: NOW, $other: OTHER_FALSE,
      },
      $other: OTHER_FALSE,
    },
  };
}

/** Append-only. A lobby delete is logged as g{s} with the text it removed. */
function logRules(p) {
  const A = (a) => `${N('act')} === '${a}'`;
  const slot = (tree, f) => `${tree}.child('chat/g/m/' + ${N('slot')}${f ? ` + '/${f}'` : ''})`;
  const DEL = and(
    "newData.child('s').isNumber()",
    `$id === 'g' + ${N('s')}`,
    `${N('slot')} === 'k' + (${N('s')} % ${p.rings.lobby})`,
    `${slot('root', 's')}.val() === ${N('s')}`,
    `${slot('root', 'by')}.val() === ${N('tgt')}`,
    `${slot('root', 't')}.val() === ${N('q')}`,
    `!${slot(NR(3), '')}.exists()`,
  );
  return {
    '.read': and(AUTH, STAFF, queryLast('at', CAPS.modlog)),
    '.indexOn': ['at'],
    $id: {
      '.write': and(AUTH, STAFF, '!data.exists()', 'newData.exists()', or(ADMIN, A('mute'), A('unmute'), A('del'))),
      '.validate': and("newData.hasChildren(['by', 'act', 'tgt', 'at'])", tern(A('del'), DEL, `$id.matches(${MID})`)),
      by: ME,
      act: { '.validate': enumCheck(MOD_ACTS) },
      tgt: str(160), at: NOW, mu: num, until: num, n: num, s: num, w: str(128), slot: str(4), q: str(500), note: str(200), r: { '.validate': enumCheck(DISPUTE_REVIEWS) },
      $other: OTHER_FALSE,
    },
  };
}
