// premium/{uid}: premium membership, SOCIAL.md §4.12. With it a player writes words to the
// opponent in a match (chat.mjs reads it through PREMIUM); the emotes are everyone's.
import { ADMIN, AUTH, IS_ME, IS_NOW, IS_STRING, LOGGED, NEW, OTHER_FALSE, STRING, and } from './expr.mjs';

/**
 * premium/{uid} = {until, by, why, at, log}: premium until then, given by `by` for the reason `why`,
 * and the id of the log entry of the act that wrote it. Admins write it, an admin's own too, each
 * time with a log entry; ending it early writes until = now. The player and admins read it.
 */
export function premiumRules(p) {
  // Every act writes over the row: who gave it and when are asked on the row, so that a write
  // that leaves a field out can't keep the old one unchecked.
  return {
    '.read': and(AUTH, ADMIN),
    '.indexOn': ['until'],
    $uid: {
      '.read': and(AUTH, 'auth.uid === $uid'),
      '.write': and(AUTH, ADMIN, 'newData.exists()', LOGGED(2, "'prem'", '$uid', 'until', 'why')),
      '.validate': and("newData.hasChildren(['until', 'by', 'why', 'at', 'log'])", "newData.child('until').isNumber()", `${NEW('until')} >= now`, `${NEW('by')} === auth.uid`, `${NEW('at')} === now`),
      until: { '.validate': 'newData.isNumber() && newData.val() >= now' },
      by: IS_ME,
      why: STRING(p.maxLen.note),
      at: IS_NOW,
      log: IS_STRING,
      $other: OTHER_FALSE,
    },
  };
}
