// The time in an RTDB push id, e.g. a match id. Nothing is read for it.

/** The characters of a push id, in the order of their value. */
const PUSH_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';

/** When a push id was made, by the clock of the client that made it: its first eight characters. */
export function pushIdTime(id: string): number {
  return [...id.slice(0, 8)].reduce((ms, char) => ms * 64 + PUSH_CHARS.indexOf(char), 0);
}
