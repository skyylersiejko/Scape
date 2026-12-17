// /config, admins and mods: what the owner decides. CONTRACT.md §4.14.
import { ADMIN, AUTH, and, enumCheck } from './expr.mjs';

/**
 * config: read by everyone, signed in or not. An admin flips the switches and
 * never deletes one; everything else is written from the console or a tool.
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
