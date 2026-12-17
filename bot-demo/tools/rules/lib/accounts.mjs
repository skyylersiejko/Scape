// Who a player is: usernames/{key}, profiles/{uid} and em/{ekey}.
// CONTRACT.md §4.11. The name in presence/{uid} is in lobby.mjs.
import { ACCOUNT, AUTH, EKEY, EMAIL_PLAIN, FOLD, NR, OTHER_FALSE, VERIFIED, and, re, tern } from './expr.mjs';

/** usernames/{key} = uid, or '-' for a reserved name. Claimed once, together with the profile; never given back. */
export function usernamesRules(p) {
  return {
    $key: {
      '.read': AUTH,
      '.write': and(
        AUTH,
        ACCOUNT,
        '!data.exists()',
        'newData.val() === auth.uid',
        `$key.matches(${re(p.re.usernameKey)})`,
        `!$key.beginsWith('${p.guestPrefix}')`,
        `${NR(2)}.child('profiles/' + auth.uid + '/k').val() === $key`,
        "!root.child('profiles/' + auth.uid).exists()",
      ),
    },
  };
}

/** profiles/{uid} = {n, k, at, c?}. The owner may change the colour c; the name n, its key k and at keep their first value. */
export function profilesRules(p) {
  const ROW = 'newData.parent()'; // the profile, seen from one of its fields
  const kept = (check) => ({ '.validate': tern('data.exists()', 'newData.val() === data.val()', check) });
  return {
    $uid: {
      '.read': AUTH,
      '.write': and(AUTH, 'auth.uid === $uid', ACCOUNT, 'newData.exists()'),
      '.validate': "newData.hasChildren(['n', 'k', 'at'])",
      n: kept(and('newData.isString()', `newData.val().matches(${re(p.re.username)})`, `${FOLD('newData.val()')} === ${ROW}.child('k').val()`)),
      k: kept(and('newData.isString()', `${NR(3)}.child('usernames/' + newData.val()).val() === $uid`)),
      at: kept('newData.val() === now'),
      c: { '.validate': `newData.isString() && newData.val().matches(${re(p.re.color)})` },
      $other: OTHER_FALSE,
    },
  };
}

/** em/{ekey} = uid: the one account of an inbox. Claimed once, for the verified address of the token. */
export function emRules() {
  return {
    $ekey: {
      '.read': and(AUTH, 'data.val() === auth.uid'),
      '.write': and(AUTH, '!data.exists()', 'newData.val() === auth.uid', ACCOUNT, VERIFIED, EMAIL_PLAIN, `$ekey === ${EKEY}`),
    },
  };
}
