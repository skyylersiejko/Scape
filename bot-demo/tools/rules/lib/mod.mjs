// Moderation: mod/s (mutes), mod/rb (ranked bans), mod/reports and mod/log.
// SOCIAL.md §4.8-§4.10. mod/disputes is in disputes.mjs.
import { ADMIN, AUTH, BUMPED, IS_ME, IS_NOW, IS_NUMBER, LOGGED, MID, NAME, NEW, NR, OTHER_FALSE, POSTER, SLOT, STAFF, STRING, UID, and, enumCheck, or, queryLast, re, tern } from './expr.mjs';

export function modRules(p) {
  return { s: mutesRules(p), rb: rankedBansRules(p), reports: reportsRules(p), log: logRules(p) };
}

/** An end of now or later: lifting a mute or a ban early writes now. */
const END = Object.freeze({ '.validate': 'newData.isNumber() && newData.val() >= now' });

/** mod/s/{uid} = {mu, why, at, log}: muted until mu. Staff, with a log entry; only an admin mutes a mod, nobody an admin. */
function mutesRules(p) {
  return {
    '.read': and(AUTH, STAFF),
    $uid: {
      '.read': and(AUTH, 'auth.uid === $uid'),
      '.write': and(
        AUTH,
        STAFF,
        'newData.exists()',
        '$uid !== auth.uid',
        "root.child('admins/' + $uid).val() !== true",
        or(ADMIN, "root.child('mods/' + $uid).val() !== true"),
        LOGGED(3, tern(`${NEW('mu')} === now`, "'unmute'", "'mute'"), '$uid', 'mu'),
      ),
      '.validate': "newData.hasChildren(['mu', 'why', 'at', 'log'])",
      mu: END,
      why: STRING(p.maxLen.note),
      at: IS_NOW,
      log: STRING(32),
      $other: OTHER_FALSE,
    },
  };
}

/** mod/rb/{uid} = {until, why, at, log}: banned from ranked until then. Admins only, with a log entry. */
function rankedBansRules(p) {
  return {
    '.read': and(AUTH, STAFF),
    $uid: {
      '.read': and(AUTH, 'auth.uid === $uid'),
      '.write': and(AUTH, ADMIN, 'newData.exists()', '$uid !== auth.uid', LOGGED(3, "'rban'", '$uid', 'until')),
      '.validate': "newData.hasChildren(['until', 'why', 'at', 'log'])",
      until: END,
      why: STRING(p.maxLen.note),
      at: IS_NOW,
      log: STRING(32),
      $other: OTHER_FALSE,
    },
  };
}

/**
 * mod/reports/{id} = {by, k, tgt, why, at, note?, done?} and the evidence of its
 * kind, written once by the reporter. The evidence is checked in .write, not in
 * .validate: the row's .validate runs again when staff write `done`, and by then
 * the message may have been overwritten.
 */
function reportsRules(p) {
  const KIND = (k) => `${NEW('k')} === '${k}'`;
  const TGT = NEW('tgt');
  const slotOk = `newData.child('slot').isString() && ${NEW('slot')}.matches(${re(p.re.slot)})`;
  const midOk = `newData.child('mid').isString() && ${NEW('mid')}.matches(${MID})`;
  /** The stored message at `base` equals {s, by: tgt, t: q}. */
  const quoted = (base) =>
    and(
      `root.child(${base} + '/s').val() === ${NEW('s')}`,
      "newData.child('s').isNumber()",
      `root.child(${base} + '/by').val() === ${TGT}`,
      "newData.child('q').isString()",
      `root.child(${base} + '/t').val() === ${NEW('q')}`,
    );
  /** The reporter and tgt are x and y, in either order. */
  const between = (x, y) => or(and(`${x} === auth.uid`, `${y} === ${TGT}`), and(`${y} === auth.uid`, `${x} === ${TGT}`));
  const meta = (f) => `root.child('matches/' + ${NEW('mid')} + '/meta/${f}').val()`;
  const PLAYERS = between(meta('a'), meta('b'));

  const LOBBY = and(KIND('lobby'), POSTER, slotOk, quoted(`'chat/g/m/' + ${NEW('slot')}`));
  const DM = and(
    KIND('dm'),
    POSTER,
    slotOk,
    "newData.child('lo').isString()",
    "newData.child('hi').isString()",
    `${NEW('lo')}.matches(${UID})`,
    `${NEW('hi')}.matches(${UID})`,
    between(NEW('lo'), NEW('hi')),
    quoted(`'dm/' + ${NEW('lo')} + '/' + ${NEW('hi')} + '/m/' + ${NEW('slot')}`),
  );
  const MCHAT = and(KIND('mchat'), slotOk, midOk, PLAYERS, quoted(`'mchat/' + ${NEW('mid')} + '/m/' + ${NEW('slot')}`));
  const USERNAME = and(KIND('name'), POSTER, "newData.child('q').isString()", `${NAME(TGT)}.val() === ${NEW('q')}`);
  const PLAYER = and(KIND('player'), midOk, PLAYERS);
  return {
    '.read': and(AUTH, STAFF, queryLast('at', p.caps.reports)),
    '.indexOn': ['at'],
    $id: {
      '.write': and(
        AUTH,
        '!data.exists()',
        'newData.exists()',
        `$id.matches(${MID})`,
        "!newData.hasChild('done')",
        `${NEW('by')} === auth.uid`,
        `${NEW('at')} === now`,
        `${TGT} !== auth.uid`,
        "newData.child('tgt').isString()",
        `${TGT}.matches(${UID})`,
        BUMPED('rep', 3, '$id'),
        or(LOBBY, DM, MCHAT, USERNAME, PLAYER),
      ),
      '.validate': "newData.hasChildren(['by', 'k', 'tgt', 'why', 'at'])",
      by: { '.validate': 'newData.isString()' },
      k: { '.validate': enumCheck(p.vocab.reportKinds) },
      tgt: { '.validate': 'newData.isString()' },
      why: { '.validate': enumCheck(p.vocab.reportWhys) },
      at: IS_NUMBER,
      note: STRING(p.maxLen.note),
      slot: STRING(4),
      s: IS_NUMBER,
      q: STRING(p.maxLen.text),
      lo: STRING(128),
      hi: STRING(128),
      mid: STRING(20),
      // Staff close a report once.
      done: {
        '.write': and(AUTH, STAFF, '!data.exists()', 'newData.exists()', "root.child('mod/reports/' + $id).exists()"),
        '.validate': "newData.hasChildren(['by', 'r', 'at'])",
        by: IS_ME,
        r: { '.validate': enumCheck(p.vocab.reportResults) },
        at: IS_NOW,
        $other: OTHER_FALSE,
      },
      $other: OTHER_FALSE,
    },
  };
}

/**
 * mod/log/{id} = {by, act, tgt, at} and the fields of its act: append-only. The
 * deletion of lobby message s is g{s}, with the text it removed.
 */
function logRules(p) {
  const ACT = (a) => `${NEW('act')} === '${a}'`;
  const slot = (tree, f) => `${tree}.child('chat/g/m/' + ${NEW('slot')}${f ? ` + '/${f}'` : ''})`;
  const DEL = and(
    "newData.child('s').isNumber()",
    `$id === 'g' + ${NEW('s')}`,
    `${NEW('slot')} === ${SLOT(NEW('s'), p.rings.lobby)}`,
    `${slot('root', 's')}.val() === ${NEW('s')}`,
    `${slot('root', 'by')}.val() === ${NEW('tgt')}`,
    `${slot('root', 't')}.val() === ${NEW('q')}`,
    `!${slot(NR(3), '')}.exists()`,
  );
  return {
    '.read': and(AUTH, STAFF, queryLast('at', p.caps.modlog)),
    '.indexOn': ['at'],
    $id: {
      '.write': and(AUTH, STAFF, '!data.exists()', 'newData.exists()', or(ADMIN, ACT('mute'), ACT('unmute'), ACT('del'))),
      '.validate': and("newData.hasChildren(['by', 'act', 'tgt', 'at'])", tern(ACT('del'), DEL, `$id.matches(${MID})`)),
      by: IS_ME,
      act: { '.validate': enumCheck(p.vocab.modActs) },
      tgt: STRING(160),
      at: IS_NOW,
      mu: IS_NUMBER,
      until: IS_NUMBER,
      n: IS_NUMBER,
      s: IS_NUMBER,
      w: STRING(128),
      slot: STRING(4),
      q: STRING(p.maxLen.text),
      note: STRING(p.maxLen.rulingNote),
      r: { '.validate': enumCheck(p.vocab.disputeReviews) },
      $other: OTHER_FALSE,
    },
  };
}
