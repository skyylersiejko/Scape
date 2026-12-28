// The Saturday Cup: everybody's points in it, its first place, and how many have signed up. CONTRACT.md §4.17.
//
// A player's own page hands in each ranked game after it was applied. Nothing of it is taken on trust:
// ratings/{uid}, which only an apply writes with a match, names the player's last game, says who won it and how many
// wins in a row that makes, and counts the games, so that none is handed in twice. A placement game against Willow
// counts one game more and names no match (ranked.mjs, WILLOW): then there is nothing to hand in.
//
// Signing up says that a player is coming, no more. Everybody may read the number, nobody the names, so the rules
// have to keep it true: it changes only together with a row of the writer's own, by one.
import { AUTH, CFG, CFG_AT, IS_NUMBER, IS_STRING, MID, NAME, NEW, NR, OLD, OTHER_FALSE, POSTER, RBAN, and, or, queryLast, tern } from './expr.mjs';

/** cup/{k} = {s: {[uid]: {n, p, w, l, g, at}}, top?: {u, n, p}, in?: {[uid]: at}, n?: how many are in}. */
export function cupRules(p) {
  const rating = (f) => `root.child('ratings/' + $uid + '/${f}').val()`;
  const hours = (f) => `${CFG_AT('cups/', '$k', `/${f}`)}.val()`;
  const PAIRED = `root.child('matches/' + ${rating('m')} + '/meta/at').val()`;
  const was = (f) => tern('data.exists()', OLD(f), '0');
  const plus = (f, more) => `${NEW(f)} === ${was(f)} + ${more}`;
  const IN_A_RUN = and(`${rating('st')} >= ${p.cup.run}`, `${was('w')} >= ${p.cup.run - 1}`);
  const WON = and(`${rating('st')} > 0`, plus('w', 1), plus('l', 0), plus('p', tern(IN_A_RUN, CFG('cup/run'), CFG('cup/win'))));
  const LOST = and(
    `${rating('st')} < 0`,
    `root.child('history/' + $uid + '/' + ${rating('m')} + '/why').val() === 'game'`,
    plus('w', 0),
    plus('l', 1),
    plus('p', CFG('cup/loss')),
  );
  const own = (f) => `${NR(3)}.child('cup/' + $k + '/s/' + auth.uid + '/${f}').val()`;

  /** A row of $uid in this cup, after the update. */
  const after = (part) => `${NR(4)}.child('cup/' + $k + '/${part}/' + $uid)`;
  const COUNT = "root.child('cup/' + $k + '/n')";
  const COUNTED = `${NR(4)}.child('cup/' + $k + '/n').val()`;
  /** The cup is in the calendar, and its hours aren't over. */
  const OPEN = `now < ${hours('to')}`;
  const STAMP = "'rate/' + $uid + '/cup/at'";
  const SIGNS_UP = and(
    OPEN,
    POSTER,
    `${NAME('$uid')}.isString()`,
    `!${RBAN('$uid')}`,
    `${NR(4)}.child(${STAMP}).val() === now`, // its own rule keeps the gap (lobby.mjs)
    `root.child(${STAMP}).val() !== now`,
  );
  /** The same update brings a game of the player, which the rule of `s` proves, until the cup's end. */
  const HANDS_IN = `${after('s')}.child('at').val() === now`;
  return {
    $k: {
      s: {
        '.read': and(AUTH, queryLast('p', p.caps.cup)),
        '.indexOn': ['p'],
        $uid: {
          '.read': AUTH,
          '.write': and(
            AUTH,
            'auth.uid === $uid',
            "root.child('ratings/' + $uid + '/m').isString()",
            `${rating('m')}.matches(${MID})`,
            `${PAIRED} >= ${hours('from')}`,
            `${PAIRED} < ${hours('to')}`,
            `now <= ${hours('end')}`,
            `${NEW('g')} === ${rating('g')}`,
            `${was('g')} < ${rating('g')}`,
            or(WON, LOST),
            `${NEW('n')} === ${NAME('$uid')}.val()`,
            `${NEW('at')} === now`,
            `!${RBAN('$uid')}`,
            // So the first place is always the true best.
            `${NR(4)}.child('cup/' + $k + '/top/p').val() >= ${NEW('p')}`,
            // Who plays has signed up, at the latest with this game.
            `${after('in')}.exists()`,
          ),
          '.validate': "newData.hasChildren(['n', 'p', 'w', 'l', 'g', 'at'])",
          n: IS_STRING,
          p: IS_NUMBER,
          w: IS_NUMBER,
          l: IS_NUMBER,
          g: IS_NUMBER,
          at: IS_NUMBER,
          $other: OTHER_FALSE,
        },
      },
      top: {
        '.read': AUTH,
        // Only its player's own points, and only more than before: who got there first stays first.
        '.write': and(
          AUTH,
          `${NEW('u')} === auth.uid`,
          `${NEW('p')} === ${own('p')}`,
          `${NEW('n')} === ${own('n')}`,
          or('!data.exists()', `${NEW('p')} > ${OLD('p')}`),
        ),
        '.validate': "newData.hasChildren(['u', 'n', 'p'])",
        u: IS_STRING,
        n: IS_STRING,
        p: IS_NUMBER,
        $other: OTHER_FALSE,
      },
      in: {
        $uid: {
          '.read': and(AUTH, 'auth.uid === $uid'),
          '.write': and(
            AUTH,
            'auth.uid === $uid',
            or(
              and('!data.exists()', `${COUNTED} === ${tern(`${COUNT}.exists()`, `${COUNT}.val() + 1`, '1')}`, or(HANDS_IN, SIGNS_UP)),
              // Taken back: not by who has points here.
              and('!newData.exists()', `${COUNTED} === ${COUNT}.val() - 1`, OPEN, `!${after('s')}.exists()`),
            ),
          ),
          '.validate': 'newData.val() === now',
        },
      },
      n: {
        '.read': AUTH,
        // Only with the writer's own row, which comes or goes and whose rule says by how much.
        '.write': and(AUTH, `root.child('cup/' + $k + '/in/' + auth.uid).exists() !== ${NR(3)}.child('cup/' + $k + '/in/' + auth.uid).exists()`),
        ...IS_NUMBER,
      },
    },
  };
}
