// past/{uid}: each player's last PAST_RING online games, for its own page. CONTRACT.md §4.18.
//
// The player's own page writes a game once its result is settled. The rules check what the match
// itself says: that the player played it, the opponent, the kind, the cup, the Ancients, the rating
// change and the result. Turns and length are the page's word.
import { AUTH, CFG_AT, IS_NOW, IS_NUMBER, IS_STRING, MID, NEW, OLD, OTHER_FALSE, SLOT, and, enumCheck, not, or, re, tern } from './expr.mjs';
import { final } from './matches.mjs';

/** past/{uid}/{slot} = {s, m, k, c?, o, n?, r, a?, b?, t, l, d?, at}: one game, in slot k{s % PAST_RING}. */
export function pastRules(p) {
  const M = NEW('m');
  /** root.child('matches/' + m + '/<path>'), path fixed. */
  const RM = (path) => `root.child('matches/' + ${M} + '/${path}')`;
  /** root.child('matches/' + m + '/<prefix>' + <expr> + '<suffix>'), a computed segment. */
  const RMx = (prefix, expr, suffix = '') => `root.child('matches/' + ${M} + '/${prefix}' + ${expr}${suffix ? ` + '${suffix}'` : ''})`;
  const A = `${RM('meta/a')}.val()`;
  const B = `${RM('meta/b')}.val()`;
  /** The other player of the match (use only once $uid is known to be one of them). */
  const OPP = tern(`${A} === $uid`, B, A);
  const result = (sub) => RM(`result/${sub}`);

  // The match's result as it stands: applied, ruled, or a claim nobody can dispute any more; or no contest.
  const APPLIED = `${result('applied/w')}.isString()`;
  const RULED = and(`${result('ruling/w')}.isString()`, `${result('ruling/w')}.val() !== ''`);
  const FINAL = final(p, result, (x) => RMx('result/ok/', x), A, B);
  const DECIDED = or(APPLIED, RULED, FINAL);
  const WINNER = tern(APPLIED, `${result('applied/w')}.val()`, tern(RULED, `${result('ruling/w')}.val()`, `${result('claim/w')}.val()`));
  const NO_CONTEST = and(not(APPLIED), not(RULED), or(`${result('void')}.exists()`, `${result('dispute')}.exists()`));
  const R = NEW('r');
  const RESULT = or(
    and(DECIDED, or(and(`${R} === 'won'`, `${WINNER} === $uid`), and(`${R} === 'lost'`, `${WINNER} === ${OPP}`))),
    and(`${R} === 'none'`, NO_CONTEST),
  );

  const MODE = `${RM('meta/mode')}.val()`;
  const PAIRED = `${RM('meta/at')}.val()`;
  const CUP = and(
    `${MODE} === 'ranked'`,
    "newData.child('c').isString()",
    `${NEW('c')}.matches(${re(p.re.cupKey)})`,
    `${PAIRED} >= ${CFG_AT('cups/', NEW('c'), '/from')}.val()`,
    `${PAIRED} < ${CFG_AT('cups/', NEW('c'), '/to')}.val()`,
  );
  const PICK = (who) => `${RMx('setup/anc/', who, '/d')}.val()`;
  const optional = (f, check) => or(`!newData.hasChild('${f}')`, check);
  const isName = and('newData.isString()', or(`newData.val().matches(${re(p.re.username)})`, `newData.val().matches(${re(p.re.guestName)})`));
  const notNegative = { '.validate': and('newData.isNumber()', 'newData.val() >= 0') };

  return {
    $uid: {
      '.read': and(AUTH, 'auth.uid === $uid'),
      $slot: {
        // A row is overwritten by a later game only, so the ring keeps the newest PAST_RING.
        '.write': and(
          AUTH,
          'auth.uid === $uid',
          'newData.exists()',
          "newData.child('s').isNumber()",
          `$slot === ${SLOT(NEW('s'), p.past.ring)}`,
          or("!data.child('s').isNumber()", `${NEW('s')} > ${OLD('s')}`),
          "newData.child('m').isString()",
          `${M}.matches(${MID})`,
          or(`${A} === $uid`, `${B} === $uid`),
          `${NEW('o')} === ${OPP}`,
          `${NEW('k')} === ${MODE}`,
          optional('c', CUP),
          optional('a', `${NEW('a')} === ${PICK('$uid')}`),
          optional('b', `${NEW('b')} === ${PICK(OPP)}`),
          optional('d', `${NEW('d')} === root.child('history/' + $uid + '/' + ${M} + '/d').val()`),
          RESULT,
        ),
        '.validate': and("newData.hasChildren(['s', 'm', 'k', 'o', 'r', 't', 'l', 'at'])", `${NEW('at')} === now`),
        s: IS_NUMBER,
        m: IS_STRING,
        k: { '.validate': enumCheck(p.vocab.matchModes) },
        c: IS_STRING,
        o: IS_STRING,
        n: { '.validate': isName },
        r: { '.validate': enumCheck(p.vocab.pastResults) },
        a: { '.validate': enumCheck(p.vocab.ancients) },
        b: { '.validate': enumCheck(p.vocab.ancients) },
        t: notNegative,
        l: notNegative,
        d: IS_NUMBER,
        at: IS_NOW,
        $other: OTHER_FALSE,
      },
    },
  };
}
