// /config, admins and mods: what the owner decides. CONTRACT.md §4.14.
import { ADMIN, AUTH, IS_NUMBER, IS_STRING, LOGGED, NEW, OTHER_FALSE, STRING, and, enumCheck, oneOf } from './expr.mjs';

/**
 * config: read by everyone, signed in or not. An admin flips the switches and
 * writes the news, and never deletes either; everything else is written from the
 * console or a tool.
 */
export function configRules(p) {
  const flag = (check) => ({ '.write': and(AUTH, ADMIN, 'newData.exists()'), '.validate': check });
  return {
    '.read': true,
    flags: {
      ranked: flag('newData.isBoolean()'),
      chat: flag('newData.isBoolean()'),
      dm: flag('newData.isBoolean()'),
      chatRead: flag(enumCheck(p.vocab.chatReadModes)),
      challenge: flag('newData.isBoolean()'),
    },
    // The banner's news: five slots of plain text with a start and an end, each write with its log entry.
    news: {
      $slot: {
        '.write': and(AUTH, ADMIN, 'newData.exists()', `$slot.matches(${oneOf(p.vocab.newsSlots)})`, LOGGED(3, "'news'", '$slot', 't', 'end')),
        '.validate': and("newData.hasChildren(['t', 'b', 'from', 'end', 'log'])", "newData.child('from').isNumber()", "newData.child('end').isNumber()", `${NEW('from')} <= ${NEW('end')}`),
        t: STRING(p.maxLen.newsTitle),
        b: STRING(p.maxLen.newsText),
        go: { '.validate': enumCheck(p.vocab.newsPlaces) },
        from: IS_NUMBER,
        end: IS_NUMBER,
        log: IS_STRING,
        $other: OTHER_FALSE,
      },
    },
  };
}

/**
 * admins/{uid} and mods/{uid} = true. No client ever writes them, admins
 * included, so there is no .write here; the generator refuses one.
 */
export function adminsRules() {
  return { $uid: { '.read': and(AUTH, 'auth.uid === $uid') } };
}

export function modsRules() {
  return { '.read': and(AUTH, ADMIN), $uid: { '.read': and(AUTH, 'auth.uid === $uid') } };
}
