// Moderation: mod/s (mutes), mod/rb (ranked bans), mod/reports and mod/log.
// SOCIAL.md §4.8-§4.10. mod/disputes is in disputes.mjs.
import { ADMIN, AUTH, BUMPED, CFG_AT, IS_ME, IS_NOW, IS_NUMBER, LOGGED, MID, NAME, NEW, NR, OTHER_FALSE, POSTER, SLOT, STAFF, STRING, UID, and, enumCheck, oneOf, or, queryLast, re, tern } from './expr.mjs';

export function modRules(p) {
  return { s: mutesRules(p), rb: rankedBansRules(p), reports: reportsRules(p), log: logRules(p) };
}

/** Text whose format or value the rule of its row checks. */
const IS_STRING = Object.freeze({ '.validate': 'newData.isString()' });

/**
 * The fields of a row whose kind decides them: all of `table[kind]`, and none of
 * the others that the table knows. What no kind has is refused by $other.
 */
function exactly(table, kind) {
  const own = table[kind];
  const others = [...new Set(Object.values(table).flat())].filter((f) => !own.includes(f));
  return and(own.length ? `newData.hasChildren([${own.map((f) => `'${f}'`).join(', ')}])` : '', ...others.map((f) => `!newData.hasChild('${f}')`));
}

/**
 * The row of a sanction: until `end`, why, since when, and the id of the log entry
 * of the act that wrote it. The next act on the same player writes over it, so end
 * and time are on the row too; LOGGED() checks the other two there.
 */
function sanctionRow(p, end) {
  const END = '>= now'; // lifting a sanction early writes now
  return {
    '.validate': and(`newData.hasChildren(['${end}', 'why', 'at', 'log'])`, `newData.child('${end}').isNumber()`, `${NEW(end)} ${END}`, `${NEW('at')} === now`),
    [end]: { '.validate': `newData.isNumber() && newData.val() ${END}` },
    why: STRING(p.maxLen.note),
    at: IS_NOW,
    log: IS_STRING,
    $other: OTHER_FALSE,
  };
}

/** mod/s/{uid} = {mu, why, at, log}: muted until mu. Staff, with a log entry; only an admin mutes a mod, nobody an admin. */
function mutesRules(p) {
  return {
    '.read': and(AUTH, STAFF),
    '.indexOn': ['mu'],
    $uid: {
      '.read': and(AUTH, 'auth.uid === $uid'),
      '.write': and(
        AUTH,
        STAFF,
        'newData.exists()',
        '$uid !== auth.uid',
        "root.child('admins/' + $uid).val() !== true",
        or(ADMIN, "root.child('mods/' + $uid).val() !== true"),
        LOGGED(3, tern(`${NEW('mu')} === now`, "'unmute'", "'mute'"), '$uid', 'mu', 'why'),
      ),
      ...sanctionRow(p, 'mu'),
    },
  };
}

/** mod/rb/{uid} = {until, why, at, log}: banned from ranked until then. Admins only, with a log entry. */
function rankedBansRules(p) {
  return {
    '.read': and(AUTH, STAFF),
    '.indexOn': ['until'],
    $uid: {
      '.read': and(AUTH, 'auth.uid === $uid'),
      '.write': and(AUTH, ADMIN, 'newData.exists()', '$uid !== auth.uid', LOGGED(3, "'rban'", '$uid', 'until', 'why')),
      ...sanctionRow(p, 'until'),
    },
  };
}

/**
 * mod/reports/{id} = {by, k, tgt, why, at, note?, done?} and the evidence of its
 * kind, written once by the reporter. The evidence is compared with what is stored,
 * and a field that the kind doesn't have is refused: a quote that nobody checked
 * must never look checked. All of that is in .write, not in .validate, because the
 * row's .validate runs again when staff write `done`, and by then the message may
 * have been overwritten.
 */
function reportsRules(p) {
  const TGT = NEW('tgt');
  /** Field f is text of this format: asked before it becomes part of a path. */
  const is = (f, format) => and(`newData.child('${f}').isString()`, `${NEW(f)}.matches(${format})`);
  const SLOT_KEY = is('slot', re(p.re.slot));
  /** The message stored at `base` has the number s, is by tgt and says q. exactly() has made sure of s and q. */
  const quoted = (base) =>
    and(`root.child(${base} + '/s').val() === ${NEW('s')}`, `root.child(${base} + '/by').val() === ${TGT}`, `root.child(${base} + '/t').val() === ${NEW('q')}`);
  /** The reporter and tgt are x and y, in either order. */
  const between = (x, y) => or(and(`${x} === auth.uid`, `${y} === ${TGT}`), and(`${y} === auth.uid`, `${x} === ${TGT}`));
  const meta = (f) => `root.child('matches/' + ${NEW('mid')} + '/meta/${f}').val()`;
  const OPPONENTS = and(is('mid', MID), between(meta('a'), meta('b')));

  const kinds = {
    lobby: and(POSTER, SLOT_KEY, quoted(`'chat/g/m/' + ${NEW('slot')}`)),
    dm: and(POSTER, SLOT_KEY, is('lo', UID), is('hi', UID), between(NEW('lo'), NEW('hi')), quoted(`'dm/' + ${NEW('lo')} + '/' + ${NEW('hi')} + '/m/' + ${NEW('slot')}`)),
    mchat: and(SLOT_KEY, OPPONENTS, quoted(`'mchat/' + ${NEW('mid')} + '/m/' + ${NEW('slot')}`)),
    name: and(POSTER, `${NAME(TGT)}.val() === ${NEW('q')}`),
    player: OPPONENTS,
  };
  return {
    '.read': and(AUTH, STAFF, queryLast('at', p.caps.reports)),
    '.indexOn': ['at'],
    $id: {
      '.write': and(
        AUTH,
        '!data.exists()',
        'newData.exists()',
        `$id.matches(${MID})`,
        "!newData.hasChild('done')", // or it could be closed before anyone has seen it
        is('tgt', UID),
        `${TGT} !== auth.uid`,
        BUMPED('rep', 3, '$id'),
        or(...Object.entries(kinds).map(([k, evidence]) => and(`${NEW('k')} === '${k}'`, exactly(p.reportFields, k), evidence))),
      ),
      '.validate': "newData.hasChildren(['by', 'k', 'tgt', 'why', 'at'])",
      by: IS_ME,
      k: { '.validate': enumCheck(p.vocab.reportKinds) },
      tgt: IS_STRING,
      why: { '.validate': enumCheck(p.vocab.reportWhys) },
      at: IS_NOW,
      note: STRING(p.maxLen.note),
      slot: IS_STRING,
      s: IS_NUMBER,
      q: STRING(p.maxLen.text),
      lo: IS_STRING,
      hi: IS_STRING,
      mid: IS_STRING,
      // Staff close a report once. Who did it is in the report itself, not in the log.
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

/** What mods may log. Everything else is for admins. */
const ACTS_OF_MODS = ['mute', 'unmute', 'del'];

/**
 * mod/log/{id} = {by, act, tgt, at} and exactly the fields of its act: written
 * once, in the update that does what it says. The act's own rule asks for a new
 * entry (LOGGED) and the entry asks for the act, so the log has every act and
 * nothing that didn't happen. One exception: a switch is a bare value that can't
 * name an entry, so the entry of a flip is checked, but can't be demanded.
 */
function logRules(p) {
  const TGT = NEW('tgt');
  const ACT = (a) => `${NEW('act')} === '${a}'`;
  const about = (format) => `${TGT}.matches(${format})`;
  /** The row that the act writes names this entry as its log, and both have the same values; `after(f)` is the row's field f after the update. */
  const linked = (after, ...same) => and(`${after('log')} === $id`, ...same.map((f) => `${after(f)} === ${NEW(f)}`));
  const wrote = (row, ...same) => linked((f) => `${NR(3)}.child(${row} + '/${f}').val()`, ...same);
  const muted = wrote(`'mod/s/' + ${TGT}`, 'mu', 'why');
  const slot = `'chat/g/m/' + ${NEW('slot')}`;
  const stored = (f) => `root.child(${slot} + '/${f}').val()`;

  /** The ids g1, g2, … belong to the deletions of these messages, so nobody can take one in advance. */
  const PUSH_ID = and(`$id.matches(${MID})`, "!$id.beginsWith('g')");
  const DELETION = and(
    "newData.child('s').isNumber()",
    `$id === 'g' + ${NEW('s')}`,
    `${NEW('slot')} === ${SLOT(NEW('s'), p.rings.lobby)}`,
    `${stored('s')} === ${NEW('s')}`,
    `${stored('by')} === ${TGT}`,
    `${stored('t')} === ${NEW('q')}`,
    `!${NR(3)}.child(${slot}).exists()`,
  );
  const acts = {
    mute: and(about(UID), `${NEW('mu')} !== now`, muted),
    unmute: and(about(UID), `${NEW('mu')} === now`, muted),
    ruling: and(about(MID), wrote(`'matches/' + ${TGT} + '/result/ruling'`, 'w')),
    review: and(about(re(p.re.disputeKey)), wrote(`'mod/disputes/' + ${TGT} + '/rv'`)),
    dz: and(about(UID), wrote(`'rk/dz/' + ${TGT}`, 'n')),
    rban: and(about(UID), wrote(`'mod/rb/' + ${TGT}`, 'until', 'why')),
    flag: and(about(oneOf(p.vocab.configFlags)), `${CFG_AT('flags/', TGT, '', NR(3))}.val() === ${NEW('v')}`),
    news: and(about(oneOf(p.vocab.newsSlots)), linked((f) => `${CFG_AT('news/', TGT, `/${f}`, NR(3))}.val()`, 't', 'end')),
  };
  const entry = (act, check) => and(ACT(act), exactly(p.modActFields, act), check);
  return {
    '.read': and(AUTH, STAFF, queryLast('at', p.caps.modlog)),
    '.indexOn': ['at'],
    $id: {
      '.write': and(AUTH, STAFF, '!data.exists()', 'newData.exists()', or(ADMIN, ...ACTS_OF_MODS.map(ACT))),
      '.validate': and(
        "newData.hasChildren(['by', 'act', 'tgt', 'at'])",
        "newData.child('tgt').isString()",
        or(entry('del', DELETION), and(PUSH_ID, or(...Object.entries(acts).map(([act, check]) => entry(act, check))))),
      ),
      by: IS_ME,
      act: { '.validate': enumCheck(p.vocab.modActs) },
      tgt: IS_STRING,
      at: IS_NOW,
      mu: IS_NUMBER,
      until: IS_NUMBER,
      why: STRING(p.maxLen.note),
      s: IS_NUMBER,
      slot: IS_STRING,
      q: STRING(p.maxLen.text),
      w: STRING(128), // a uid, or nothing
      n: IS_NUMBER,
      v: { '.validate': or('newData.isBoolean()', enumCheck(p.vocab.chatReadModes)) },
      t: STRING(p.maxLen.newsTitle),
      end: IS_NUMBER,
      $other: OTHER_FALSE,
    },
  };
}
