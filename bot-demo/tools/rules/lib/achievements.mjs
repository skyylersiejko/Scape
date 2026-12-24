// What a player has unlocked: ach/{uid}/{id}. CONTRACT.md §4.15.
//
// Every row is written once, by the account itself, and its value is the proof: the id of a match or
// the key of a cup that shows it, or the server's time where ratings/{uid} or the count of days shows
// it. Seven ids are the player's own word about a game that the database never sees. They are good for
// looks only.
import { ACCOUNT, AUTH, CFG, CFG_AT, IS_MOVE, IS_NUMBER, KEY, MID, NEW, OLD, OTHER_FALSE, and, oneOf, or, re, tern } from './expr.mjs';

const VALUE = 'newData.val()';
const NOW = `${VALUE} === now`;
/** The value is a match id. Comes first: the value becomes a part of paths. */
const IS_MATCH = and('newData.isString()', `${VALUE}.matches(${MID})`);
/** A field of the match that the value names, and of the player's own row about it. */
const M = (path) => `root.child('matches/' + ${VALUE} + '/${path}')`;
const H = (field) => `root.child('history/' + $uid + '/' + ${VALUE} + '/${field}').val()`;

/** ach/{uid} = {[id]: time, match id or cup key, days?: {n, d}}. */
export function achievementRules(p) {
  const { rated, nights, badges, crown, giant, reported } = p.achievements;
  const rating = (f) => `root.child('ratings/' + $uid + '/${f}').val()`;
  /** `wl`: the games against real opponents, wins and losses (placement games against Willow count only in g). */
  const counted = (f) => (f === 'wl' ? `(${rating('w')} + ${rating('l')})` : rating(f));
  const RATED = or(...Object.entries(rated).map(([id, { f, min }]) => and(`$id === '${id}'`, `${counted(f)} >= ${min === 'place' ? CFG('elo/place') : min}`)));
  const NIGHTS = and("$id === 'nights'", `root.child('ach/' + $uid + '/days/n').val() >= ${nights}`);
  const FIRST = and("$id === 'first'", or(`${M('meta/a')}.val() === $uid`, `${M('meta/b')}.val() === $uid`), `${M('result/claim')}.exists()`);
  const begunWith = `root.child('matches/' + ${VALUE} + '/setup/anc/' + $uid + '/d').val()`;
  /** The last move of the game, which the claim of a game that was played to its end names. */
  const last = (field) => `root.child('matches/' + ${VALUE} + '/actions/' + ${KEY(`${M('result/claim/seq')}.val()`)} + '/${field}').val()`;
  // A ranked win. `begunWith` is one of the five Ancients or nothing, so it can't equal another id.
  const WON = and(
    `${H('w')} === true`,
    or(
      and("$id === 'giant'", `${H('d')} >= ${giant}`),
      `${begunWith} === $id`,
      // Its fifth use ends the game, in the same move.
      and(
        "$id === 'imagine'",
        `${H('why')} === 'game'`,
        `${begunWith} === 'field_of_imagination'`,
        IS_MOVE(last('a'), 'useAncient'),
        `root.child('matches/' + ${VALUE} + '/meta/' + ${last('by')}).val() === $uid`,
      ),
    ),
  );
  /** The value is a cup's key. First, like IS_MATCH. */
  const IS_CUP = and('newData.isString()', `${VALUE}.matches(${re(p.re.cupKey)})`);
  const cup = (path) => `root.child('cup/' + ${VALUE} + '/${path}').val()`;
  const points = `root.child('cup/' + ${VALUE} + '/s/' + $uid + '/p').val()`;
  const PLACED = or(
    ...Object.entries(badges).map(([id, min]) => and(`$id === '${id}'`, `${points} >= ${min}`)),
    and("$id === 'champion'", `${cup('top/u')} === $uid`, `${cup('top/p')} >= ${crown}`, `now > ${CFG_AT('cups/', VALUE, '/end')}.val()`),
  );
  return {
    $uid: {
      '.read': AUTH,
      days: {
        // One more for a day with a ranked win that came after the last one counted: wallet/{uid}/fw.
        '.write': and(AUTH, 'auth.uid === $uid', ACCOUNT, 'newData.exists()'),
        '.validate': and(
          "newData.hasChildren(['n', 'd'])",
          `${NEW('d')} === root.child('wallet/' + $uid + '/fw').val()`,
          `${NEW('d')} > ${tern('data.exists()', OLD('d'), '0')}`,
          `${NEW('n')} === ${tern('data.exists()', `${OLD('n')} + 1`, '1')}`,
        ),
        n: IS_NUMBER,
        d: IS_NUMBER,
        $other: OTHER_FALSE,
      },
      $id: {
        '.write': and(
          AUTH,
          'auth.uid === $uid',
          ACCOUNT,
          '!data.exists()',
          or(and(NOW, or(RATED, NIGHTS, `$id.matches(${oneOf(reported)})`)), and(IS_MATCH, or(FIRST, WON)), and(IS_CUP, PLACED)),
        ),
      },
    },
  };
}
