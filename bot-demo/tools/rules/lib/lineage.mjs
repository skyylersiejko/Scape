// lineage/{uid}: what Willow has learned from one player, for that player's own Willow. CONTRACT.md §4.19.
//
// The player's own word, and only about the player's own Willow: nobody else reads it, and nothing
// in a match or a rating depends on it. The rules keep it small and well formed, and keep two
// devices from writing over each other unseen: each write makes the version one more than the
// one it read, at least LINEAGE_GAP_MS after the last. Forget deletes the whole row, at any time.
import { AUTH, IS_NOW, NEW, OLD, OTHER_FALSE, POSTER, and, elapsed, or, re } from './expr.mjs';

/** lineage/{uid} = {on, v, at, e?: {e000 … e249: {k, m, n, g, u, at}}}. */
export function lineageRules(p) {
  const L = p.lineage;
  const whole = (max) => and('newData.isNumber()', 'newData.val() % 1 === 0', 'newData.val() >= 0', `newData.val() <= ${max}`);
  const text = (max) => ({ '.validate': and('newData.isString()', `newData.val().length <= ${max}`, `newData.val().matches(${re(p.re.lineageCode)})`) });
  // The next version: 1 for a new row; one more than the last, and not too soon after it.
  const NEXT = and(
    "newData.child('v').isNumber()",
    or(
      and('!data.exists()', `${NEW('v')} === 1`),
      and("data.child('v').isNumber()", "data.child('at').isNumber()", `${NEW('v')} === ${OLD('v')} + 1`, elapsed(OLD('at'), L.gapMs)),
    ),
  );
  return {
    $uid: {
      '.read': and(AUTH, 'auth.uid === $uid'),
      '.write': and(AUTH, 'auth.uid === $uid', or('!newData.exists()', and(POSTER, NEXT))),
      '.validate': and("newData.hasChildren(['on', 'v', 'at'])", `${NEW('at')} === now`),
      on: { '.validate': 'newData.isBoolean()' },
      v: { '.validate': and('newData.isNumber()', 'newData.val() % 1 === 0', 'newData.val() >= 1') },
      at: IS_NOW,
      e: {
        '.validate': 'newData.hasChildren()',
        $slot: {
          '.validate': and(`$slot.matches(${re(p.re.lineageSlot)})`, "newData.hasChildren(['k', 'm', 'n', 'g', 'u', 'at'])", `${NEW('at')} === now`),
          k: text(L.keyMax),
          m: text(L.moveMax),
          n: { '.validate': and(whole(L.nMax), 'newData.val() >= 1') },
          g: { '.validate': and('newData.isNumber()', 'newData.val() >= 0', `newData.val() <= ${L.gainMax}`) },
          u: { '.validate': whole(L.usesMax) },
          at: IS_NOW,
          $other: OTHER_FALSE,
        },
      },
      $other: OTHER_FALSE,
    },
  };
}
