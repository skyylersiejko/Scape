// Card backs, and what SP buy. CONTRACT.md §4.16.
//
// A card back is five characters. Most of their parts are free; the others open with an achievement or
// with a purchase, whose rows are written once and never go away, so what was earned stays earned.
import { ACCOUNT, AUTH, CFG_AT, NR, and, formatCheck, oneOf, or, re, tern } from './expr.mjs';

/**
 * `.validate` text of a card back of $uid's, in the profile and in the commit of a match: the form is
 * right, and each part that is not free is the player's. A guest has neither rows nor purchases.
 */
export function skinCheck(p) {
  return and(
    formatCheck(p.re.skin),
    ...p.skins.locks.map(({ uses, needs }) => or(`!newData.val().matches(${re(uses)})`, and(...needs.map((row) => `root.child('${row}').exists()`)))),
  );
}

/**
 * shop/{uid}/{item} = the price paid. The wallet stays as it is and means everything that was ever
 * earned: all purchases together, those of this same update too, may not cost more than that.
 */
export function shopRules(p) {
  const { items } = p.skins;
  const paid = (item) => `${NR(3)}.child('shop/' + $uid + '/${item}')`;
  const spent = items.map((item) => tern(`${paid(item)}.exists()`, `${paid(item)}.val()`, '0')).join(' + ');
  return {
    $uid: {
      '.read': and(AUTH, 'auth.uid === $uid'),
      $item: {
        '.write': and(
          AUTH,
          'auth.uid === $uid',
          ACCOUNT,
          '!data.exists()',
          `$item.matches(${oneOf(items)})`,
          'newData.isNumber()',
          `newData.val() === ${CFG_AT('shop/', '$item')}.val()`,
          `${spent} <= root.child('wallet/' + $uid + '/sp').val()`,
        ),
      },
    },
  };
}
