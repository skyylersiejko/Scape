// What the tests of the friends' screens share: a world with the rules of friends-fakes.ts, its
// players, a thread's messages, and ways to look at what is on screen. Not a test file.
import { expect } from 'vitest';
import { usernameKey } from '../../src/net/contract';
import { RINGS } from '../../src/net/social-contract';
import { FakeServer, chatConfig, poster, type FakePage } from '../net/chat-fakes';
import { friendsRules } from '../net/friends-fakes';

export const NOON = Date.UTC(2026, 11, 17, 12, 0);

export function world(): FakeServer {
  const server = new FakeServer();
  server.put(chatConfig());
  server.rule = friendsRules(server);
  return server;
}

/** A poster whose username is also its key in usernames/, as the real claim writes it. */
export function player(server: FakeServer, uid: string, name: string): FakePage {
  const page = poster(server, uid, name);
  server.put({ [`usernames/${name.toLowerCase()}`]: null, [`usernames/${usernameKey(name)}`]: uid });
  return page;
}

/** Somebody who isn't on a page of the test writes in the thread of `by` and `to`. */
export function writes(server: FakeServer, by: string, to: string, s: number, t = `m${s}`): void {
  const [lo, hi] = by < to ? [by, to] : [to, by];
  server.put({
    [`dm/${lo}/${hi}/m/k${s % RINGS.dm}`]: { s, by, t, at: server.now() },
    [`dm/${lo}/${hi}/h`]: { s, by, at: server.now() },
  });
}

/** Ways to look into `root`. */
export function finder(root: ParentNode) {
  const find = <T extends HTMLElement = HTMLElement>(selector: string): T => {
    const found = root.querySelector<T>(selector);
    if (!found) throw new Error(`there is no ${selector}`);
    return found;
  };
  /** Its text, or null when it or a box around it is hidden. */
  const seen = (selector: string): string | null => {
    const found = root.querySelector<HTMLElement>(selector);
    return !found || found.closest('[hidden]') ? null : found.textContent;
  };
  /** The texts of everything that matches and can be seen. */
  const all = (selector: string): string[] =>
    [...root.querySelectorAll<HTMLElement>(selector)].filter((one) => !one.closest('[hidden]')).map((one) => one.textContent ?? '');
  return {
    find,
    seen,
    all,
    press: (selector: string) => find(selector).click(),
    type(selector: string, text: string) {
      const box = find<HTMLInputElement>(selector);
      box.value = text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
    },
    submit: (selector: string) => find(selector).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  };
}

/** The notice at the foot of the screen, or null while there is none. */
export function notice(): string | null {
  const shown = document.getElementById('friends-notice');
  return shown && !shown.hidden ? shown.textContent : null;
}

/** The question that is open, by its id; answers it. */
export function answer(id: string, yes: boolean): void {
  const button = document.getElementById(`btn-${id}-${yes ? 'confirm' : 'cancel'}`);
  expect(button, `the question ${id} is open`).not.toBeNull();
  button!.click();
}
