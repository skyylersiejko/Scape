// The mark of a browser that is signed in to an account (scape_account_v1). net/account.ts sets it
// when an account's token has been read and clears it on Sign out and on "Play on as a guest". The
// start screen reads it to choose where Play Online leads (main.ts, N20.11) without fetching the
// account's code.

import type { KeyValueStore } from './store';

/** Set while this browser is signed in to an account, so that a lost sign-in can be told from none. */
export const ACCOUNT_MARK_KEY = 'scape_account_v1';

/** Whether this browser was signed in to an account and nobody here pressed Sign out. */
export function hasAccountMark(store: Pick<KeyValueStore, 'getItem'> | null): boolean {
  try {
    return store?.getItem(ACCOUNT_MARK_KEY) === '1';
  } catch {
    return false;
  }
}
