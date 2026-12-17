// Phase 1 spike: usernames, profiles, em (PLAN §2.1, §4.3), the presence name
// rule, and config/admins/mods. Spike code, not for production.
import { AUTH, NR, OTHER_FALSE, and, or, re, tern } from '../../lib/expr.mjs';
import { presenceRules } from '../../lib/lobby.mjs';
import { ACCOUNT, ADMIN, EKEY, EMAIL_PLAIN, FOLD, LOGGED, USERNAME, USERNAME_KEY, VERIFIED } from './macros.mjs';

export function usernamesRules() {
  return {
    $key: {
      '.read': AUTH,
      '.write': and(AUTH, ACCOUNT, '!data.exists()', 'newData.val() === auth.uid', `$key.matches(${USERNAME_KEY})`, "!$key.beginsWith('guest')",
        `${NR(2)}.child('profiles/' + auth.uid + '/k').val() === $key`, "!root.child('profiles/' + auth.uid).exists()"),
    },
  };
}

export function profilesRules() {
  const P = 'newData.parent()';
  const kept = (check) => ({ '.validate': tern('data.exists()', 'newData.val() === data.val()', check) });
  return {
    $uid: {
      '.read': AUTH,
      '.write': and(AUTH, 'auth.uid === $uid', ACCOUNT, 'newData.exists()'),
      '.validate': "newData.hasChildren(['n', 'k', 'at'])",
      n: kept(and('newData.isString()', `newData.val().matches(${USERNAME})`, `${FOLD('newData.val()')} === ${P}.child('k').val()`)),
      k: kept(and('newData.isString()', `${NR(3)}.child('usernames/' + newData.val()).val() === $uid`)),
      at: kept('newData.val() === now'),
      c: { '.validate': `newData.isString() && newData.val().matches(${re(/^#[0-9a-f]{6}$/)})` },
      $other: OTHER_FALSE,
    },
  };
}

/** em/{ekey} = uid. `key` is EKEY; the spike's real-token variant swaps the domain. */
export function emRules(key = EKEY) {
  return {
    $ekey: {
      '.read': and(AUTH, 'data.val() === auth.uid'),
      '.write': and(AUTH, '!data.exists()', 'newData.val() === auth.uid', ACCOUNT, VERIFIED, 'auth.token.email != null', EMAIL_PLAIN, `$ekey === ${key}`),
    },
  };
}

/** Phase 0 presence; only the `n` child changes (never the row, see A7). */
export function presence2Rules(p) {
  const v1 = presenceRules(p);
  return {
    ...v1,
    $uid: {
      ...v1.$uid,
      n: { '.validate': and('newData.isString()', or(`newData.val().matches(${re(p.re.guestName)})`, "newData.val() === root.child('profiles/' + $uid + '/n').val()")) },
    },
  };
}

export function configRules() {
  const flag = (check) => ({ '.write': and(AUTH, ADMIN, 'newData.exists()'), '.validate': check });
  return {
    '.read': true,
    flags: {
      ranked: flag('newData.isBoolean()'),
      chat: flag('newData.isBoolean()'),
      dm: flag('newData.isBoolean()'),
      chatRead: flag('newData.isString() && newData.val().matches(/^(all|accounts|none)$/)'),
    },
  };
}
export const adminsRules = () => ({ $uid: { '.read': and(AUTH, 'auth.uid === $uid') } });
export const modsRules = () => ({ '.read': and(AUTH, ADMIN), $uid: { '.read': and(AUTH, 'auth.uid === $uid') } });
export { LOGGED };
