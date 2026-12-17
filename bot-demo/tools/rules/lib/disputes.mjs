// mod/disputes/{mid}_{uid}: the record of a dispute, for the admins' list, with
// its diagnostics x and its review rv. CONTRACT.md §4.13.
import { ACCOUNT, ADMIN, AUTH, BUMPED, IS_ME, IS_NOW, IS_NUMBER, LOGGED, MID, NAME, NEW, NR, OTHER_FALSE, STRING, and, enumCheck, formatCheck, or, queryLast, tern } from './expr.mjs';

export function disputesRules(p) {
  const M = NEW('m');
  const meta = (f) => `root.child('matches/' + ${M} + '/meta/${f}')`;
  const OTHER = tern(`${meta('a')}.val() === auth.uid`, `${meta('b')}.val()`, `${meta('a')}.val()`);
  /** The writer's dispute, which may come in this same update. */
  const DISPUTE = (f) => `${NR(3)}.child('matches/' + ${M} + '/result/dispute/' + auth.uid + '/${f}').val()`;
  return {
    '.read': and(AUTH, ADMIN, queryLast('at', p.caps.disputes)),
    '.indexOn': ['at'],
    $k: {
      '.read': and(AUTH, or(ADMIN, "data.child('u').val() === auth.uid")),
      // Once, by the disputer, after or with the dispute itself. Ranked: in the
      // same update. Casual: only if an account is involved, with a rate stamp.
      '.write': and(
        AUTH,
        '!data.exists()',
        'newData.exists()',
        "!newData.hasChild('rv')", // or the player could bring a review along
        "newData.child('m').isString()",
        `${M}.matches(${MID})`,
        `$k === ${M} + '_' + auth.uid`,
        `${NEW('u')} === auth.uid`,
        or(`${meta('a')}.val() === auth.uid`, `${meta('b')}.val() === auth.uid`),
        // It says what the dispute says, so it can't fail for a reason of its own.
        "newData.child('why').isString()",
        `${NEW('why')} === ${DISPUTE('why')}`,
        `${NEW('seq')} === ${DISPUTE('seq')}`,
        `${NEW('k')} === ${meta('mode')}.val()`,
        or(`${meta('mode')}.val() === 'ranked'`, and(or(ACCOUNT, `${NAME(OTHER)}.isString()`), BUMPED('disp', 3, M))),
      ),
      '.validate': "newData.hasChildren(['m', 'u', 'k', 'why', 'seq', 'at'])",
      m: { '.validate': 'newData.isString()' },
      u: { '.validate': 'newData.isString()' },
      k: { '.validate': enumCheck(p.vocab.matchModes) },
      why: { '.validate': 'newData.isString()' },
      seq: IS_NUMBER,
      at: IS_NOW,
      // Diagnostics: the disputer, once, after the record.
      x: {
        '.write': and(AUTH, '!data.exists()', 'newData.exists()', "root.child('mod/disputes/' + $k + '/u').val() === auth.uid"),
        '.validate': "newData.hasChildren(['v'])", // or it takes a bare string of any length
        v: IS_NUMBER,
        hp: { '.validate': formatCheck(p.re.digest) },
        hx: { '.validate': formatCheck(p.re.digest) },
        d: STRING(p.maxLen.disputeDetail),
        ua: STRING(p.maxLen.disputeUa),
        cv: STRING(p.maxLen.disputeBuild),
        $other: OTHER_FALSE,
      },
      // The review: an admin, once, with a log entry.
      rv: {
        '.write': and(AUTH, ADMIN, '!data.exists()', 'newData.exists()', "root.child('mod/disputes/' + $k).exists()", LOGGED(4, "'review'", '$k')),
        '.validate': "newData.hasChildren(['by', 'r', 'at', 'log'])",
        by: IS_ME,
        r: { '.validate': enumCheck(p.vocab.disputeReviews) },
        at: IS_NOW,
        log: { '.validate': 'newData.isString()' },
        note: STRING(p.maxLen.rulingNote),
        $other: OTHER_FALSE,
      },
      $other: OTHER_FALSE,
    },
  };
}
