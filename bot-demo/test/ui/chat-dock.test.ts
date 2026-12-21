// @vitest-environment happy-dom
// The chat dock (ui/ChatDock.ts): where it is and what it reads then, the bar's unread count, the
// list of whom to write to, and the windows. On the fake database of chat-fakes.ts with the rules of
// friends-fakes.ts; the thread inside a window is dm-thread.test.ts's.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Route } from '../../src/main';
import { accountOf } from '../../src/net/account';
import { DOCK_ONLINE_LIMIT, DOCK_WINDOWS, mountChatDock, type ChatDock } from '../../src/ui/ChatDock';
import { settle, type FakeServer } from '../net/chat-fakes';
import { asks, befriend } from '../net/friends-fakes';
import { FakeMatchmaker, fakeOnline, snapshotOf, user } from '../screens/lobby-fakes';
import { NOON, finder, player, world, writes } from './friends-fixtures';
import { seen as withIcons } from './seen';

let server: FakeServer;
let route: Route;
let docks: ChatDock[] = [];

/** A window this wide, as the dock's media queries see it. */
function fakeWidth(width: number) {
  const listeners = new Set<() => void>();
  return {
    matchMedia: (query: string) => ({
      get matches() { return Number(/max-width: ([\d.]+)px/.exec(query)?.[1] ?? Infinity) >= width; },
      addEventListener: (_type: string, fn: () => void) => { listeners.add(fn); },
      removeEventListener: (_type: string, fn: () => void) => { listeners.delete(fn); },
    }),
    resize(next: number) {
      width = next;
      for (const fn of [...listeners]) fn();
    },
  };
}

/** Ann's page with the dock, Bob her friend. */
async function docked(width = 1440) {
  const ann = player(server, 'ann', 'Ann');
  player(server, 'bob', 'Bob');
  befriend(server, 'ann', 'bob');
  const online = fakeOnline();
  const view = fakeWidth(width);
  const mm = new FakeMatchmaker();
  const dock = mountChatDock({ ...ann.ctx, mm }, { currentRoute: () => route, matchMedia: view.matchMedia as never, subscribeOnline: online.subscribe });
  docks.push(dock);
  document.body.append(dock.element);
  await settle(1_000);
  const look = finder(document.body);
  return {
    ann, dock, mm, online, view, ...look,
    rows: (group: string) => look.all(`#chat-dock-${group} .friends-name`),
    windows: () => [...document.querySelectorAll<HTMLElement>('#chat-dock-windows .dock-window')].map((win) =>
      `${win.querySelector('.dock-window-name')!.textContent}${win.classList.contains('is-folded') ? ' (folded)' : ''}`),
    waiting: () => look.all('#chat-dock-more .dock-chip-name'),
    go(next: Route) {
      route = next;
      window.dispatchEvent(new Event('hashchange'));
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'warn');
  server = world();
  route = { name: 'lobby' };
});
afterEach(() => {
  for (const dock of docks.splice(0)) dock.destroy();
  for (const page of server.pages) accountOf(page.ctx).stop();
  document.body.replaceChildren();
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('where it is', () => {
  it('on every online page outside a match, with the unread count; hidden it reads nothing, and the count waits', async () => {
    const { ann, seen, go } = await docked();
    expect([withIcons(document.querySelector('#chat-dock .dock-bar-text')), seen('#chat-dock-unread')]).toEqual(['[chat] Chats', null]);
    writes(server, 'bob', 'ann', 1);
    await settle();
    expect(seen('#chat-dock-unread')).toBe('1');
    go({ name: 'match', mid: '-Nmatch0000000000001' });
    expect(document.querySelector<HTMLElement>('#chat-dock')!.hidden).toBe(true);
    expect([ann.listening('dm/ann/bob/h'), ann.listening('dml/ann')]).toEqual([0, 0]);
    writes(server, 'bob', 'ann', 2);
    for (const name of ['start', 'willow'] as const) {
      go({ name });
      expect(document.querySelector<HTMLElement>('#chat-dock')!.hidden).toBe(true);
    }
    go({ name: 'leaderboard' });
    await settle();
    expect(seen('#chat-dock-unread')).toBe('2');
  });

  it('not on a phone, whose lobby has the threads in People', async () => {
    const { ann, view } = await docked(390);
    expect(document.querySelector<HTMLElement>('#chat-dock')!.hidden).toBe(true);
    expect(ann.listening('dm/ann/bob/h')).toBe(0);
    view.resize(800);
    await settle();
    expect([document.querySelector<HTMLElement>('#chat-dock')!.hidden, ann.listening('dm/ann/bob/h')]).toEqual([false, 1]);
  });
});

describe('the list', () => {
  it('requests, friends with what they do, chats with other players, the others online; who is online only while it is open', async () => {
    player(server, 'cat', 'Cat');
    player(server, 'dan', 'Dan');
    player(server, 'eve', 'Eve');
    asks(server, 'dan', 'ann');
    server.put({ 'dml/ann/cat': { s: 2, by: 'cat', n: 'Cat', at: NOON - 1_000 } });
    const { online, press, rows, seen } = await docked();
    expect(online.activeCount()).toBe(0);
    press('#btn-chat-dock');
    expect([online.activeCount(), online.subscriptions[0]!.options?.limit]).toEqual([1, DOCK_ONLINE_LIMIT]);
    online.emit(snapshotOf([user('ann', 'Ann'), user('bob', 'Bob', 'match'), user('cat', 'Cat'), user('eve', 'Eve'), user('gus', 'Guest-1234')]));
    await settle();
    expect([rows('requests'), rows('friends'), rows('chats'), rows('online')]).toEqual([['Dan'], ['Bob'], ['Cat'], ['Eve']]);
    expect(seen('#chat-dock-friends .friends-activity')).toBe('In a match');
    expect(seen('#chat-dock-chats .friends-unread')).toBe('2');
    press('#btn-chat-dock');
    expect([online.activeCount(), seen('#chat-dock-list')]).toEqual([0, null]);
  });

  it('an account that has not verified its email: the way there, instead of the list', async () => {
    const ann = player(server, 'ann', 'Ann');
    ann.world.user!.token.verified = ann.world.user!.emailVerified = false;
    const dock = mountChatDock({ ...ann.ctx, mm: new FakeMatchmaker() }, { currentRoute: () => route, subscribeOnline: fakeOnline().subscribe });
    docks.push(dock);
    document.body.append(dock.element);
    await settle(1_000);
    const { press, seen } = finder(document.body);
    press('#btn-chat-dock');
    await settle(1_000);
    expect([seen('#btn-chat-dock-gate'), seen('#chat-dock-empty')]).toEqual(['Verify your email to write messages', null]);
    press('#btn-chat-dock-gate');
    expect(ann.navigate).toHaveBeenCalledWith({ name: 'account' });
  });

  it('"All friends" at its foot leads to #/friends, says that going there ends a search, and is not on #/friends itself', async () => {
    const { ann, mm, press, seen } = await docked();
    press('#btn-chat-dock');
    expect([seen('#btn-chat-dock-all'), seen('#chat-dock-all-hint')]).toEqual(['All friends', null]);
    mm.set({ phase: 'joining' });
    expect(seen('#chat-dock-all-hint')).toBe('Going there ends your search.');
    press('#btn-chat-dock-all');
    expect([ann.navigate.mock.calls.at(-1), seen('#chat-dock-list')]).toEqual([[{ name: 'friends' }], null]);
    route = { name: 'friends' };
    press('#btn-chat-dock');
    expect(seen('#btn-chat-dock-all')).toBeNull();
  });
});

describe('the windows', () => {
  it('a name opens one; three at once, the oldest waits beside the bar until it is pressed', async () => {
    for (const [uid, name] of [['cat', 'Cat'], ['dan', 'Dan'], ['eve', 'Eve']]) player(server, uid, name);
    const { dock, press, windows, waiting } = await docked();
    for (const [uid, name] of [['bob', 'Bob'], ['cat', 'Cat'], ['dan', 'Dan']] as const) dock.open({ uid, name });
    await settle();
    expect([windows(), waiting()]).toEqual([['Dan', 'Cat', 'Bob'], []]);
    expect(DOCK_WINDOWS).toBe(3);
    dock.open({ uid: 'eve', name: 'Eve' });
    await settle();
    expect([windows(), waiting()]).toEqual([['Eve', 'Dan', 'Cat'], ['Bob']]);
    press('#chat-dock-more .dock-chip');
    await settle();
    expect([windows(), waiting()]).toEqual([['Bob', 'Eve', 'Dan'], ['Cat']]);
    dock.open({ uid: 'dan', name: 'Dan' }); // there already
    expect(windows()).toEqual(['Bob', 'Eve', 'Dan']);
  });

  it('folds, with the unread count on its head, and closes', async () => {
    const { dock, press, windows, seen } = await docked();
    dock.open({ uid: 'bob', name: 'Bob' });
    await settle();
    press('#btn-chat-dock-bob-fold');
    writes(server, 'bob', 'ann', 1, 'hi');
    await settle();
    expect([windows(), seen('#chat-dock-bob-window .dock-badge'), seen('#chat-dock-unread')]).toEqual([['Bob (folded)'], '1', '1']);
    press('#chat-dock-bob-window .dock-window-head');
    await settle();
    expect([windows(), seen('#chat-dock-bob-window .chatlog-text'), seen('#chat-dock-unread')]).toEqual([['Bob'], 'hi', null]);
    press('#btn-chat-dock-bob-close');
    expect(windows()).toEqual([]);
  });

  it('fewer at once in a smaller window', async () => {
    for (const [uid, name] of [['cat', 'Cat'], ['dan', 'Dan']]) player(server, uid, name);
    const { dock, view, windows, waiting } = await docked(1100);
    for (const [uid, name] of [['bob', 'Bob'], ['cat', 'Cat'], ['dan', 'Dan']] as const) dock.open({ uid, name });
    await settle();
    expect([windows(), waiting()]).toEqual([['Dan', 'Cat'], ['Bob']]);
    view.resize(800);
    expect([windows(), waiting()]).toEqual([['Dan'], ['Cat', 'Bob']]);
  });

  it('a player found by username: a window to write in, also to somebody who is no friend', async () => {
    player(server, 'cat', 'Cat');
    const { press, type, submit, seen, windows } = await docked();
    press('#btn-chat-dock');
    for (const [typed, said] of [['nobody', 'Nobody is called nobody'], ['Ann', "That's you"], ['a b', 'A username has 3 to 16 letters, digits or _']]) {
      type('#chat-dock-find-input', typed);
      submit('#chat-dock-find');
      await settle();
      expect(seen('#chat-dock-find-note')).toBe(said);
    }
    type('#chat-dock-find-input', 'CAT');
    submit('#chat-dock-find');
    await settle(1_000);
    expect(windows()).toEqual(['Cat']);
    type('#chat-dock-cat-input', 'hello Cat');
    submit('#chat-dock-cat-form');
    await settle(1_000);
    expect([seen('#chat-dock-cat-window .chatlog-text'), server.value('dml/cat/ann/n')]).toEqual(['hello Cat', 'Ann']);
  });
});
