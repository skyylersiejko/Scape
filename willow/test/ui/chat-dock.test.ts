// @vitest-environment happy-dom
// The chat dock (ui/ChatDock.ts): where it is and what it reads then, the bar's unread count, the
// list of whom to write to, the windows, and the Chats tab that holds them in a match. On the fake
// database of chat-fakes.ts with the rules of friends-fakes.ts; the thread inside a window is
// dm-thread.test.ts's.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Route } from '../../src/main';
import { accountOf } from '../../src/net/account';
import { DOCK_ONLINE_LIMIT, DOCK_WINDOWS, mountChatDock, type ChatDock } from '../../src/ui/ChatDock';
import { settle, type FakeServer } from '../net/chat-fakes';
import { asks, befriend } from '../net/friends-fakes';
import { FakeMatchmaker, fakeOnline, snapshotOf, user } from '../screens/lobby-fakes';
import { NOON, finder, player, world, writes } from './friends-fixtures';
import { seen as withIcons } from './seen';

/** The match of the tests that are in one. */
const MATCH = '-Nmatch0000000000001';

let server: FakeServer;
let route: Route;
let docks: ChatDock[] = [];

/** A window of this size, as the dock's media queries see it: each is a widest width, or a greatest height. */
function fakeWindow(width: number, height = 900) {
  const listeners = new Set<() => void>();
  return {
    matchMedia: (query: string) => ({
      get matches() { return [...query.matchAll(/max-(width|height): ([\d.]+)px/g)].some(([, side, px]) => (side === 'width' ? width : height) <= Number(px)); },
      addEventListener: (_type: string, fn: () => void) => { listeners.add(fn); },
      removeEventListener: (_type: string, fn: () => void) => { listeners.delete(fn); },
    }),
    resize(...size: [width: number, height?: number]) {
      [width, height = 900] = size;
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
  const view = fakeWindow(width);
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
  it('on every online page outside a match, with the unread count; a match reads on for its Chats tab, elsewhere hidden it reads nothing, and the count waits', async () => {
    const { ann, seen, go } = await docked();
    expect([withIcons(document.querySelector('#chat-dock .dock-bar-text')), seen('#chat-dock-unread')]).toEqual(['[chat] Chats', null]);
    writes(server, 'bob', 'ann', 1);
    await settle();
    expect(seen('#chat-dock-unread')).toBe('1');
    go({ name: 'match', mid: MATCH });
    expect(document.querySelector<HTMLElement>('#chat-dock')!.hidden).toBe(true);
    expect([ann.listening('dm/ann/bob/h'), ann.listening('dml/ann')]).toEqual([1, 1]);
    for (const name of ['start', 'willow'] as const) {
      go({ name });
      expect(document.querySelector<HTMLElement>('#chat-dock')!.hidden).toBe(true);
      expect([ann.listening('dm/ann/bob/h'), ann.listening('dml/ann')]).toEqual([0, 0]);
    }
    writes(server, 'bob', 'ann', 2);
    go({ name: 'leaderboard' });
    await settle();
    expect(seen('#chat-dock-unread')).toBe('2');
  });

  it('not on a phone, upright or on its side, whose lobby has the threads in People', async () => {
    const { ann, view } = await docked(390);
    expect(document.querySelector<HTMLElement>('#chat-dock')!.hidden).toBe(true);
    expect(ann.listening('dm/ann/bob/h')).toBe(0);
    view.resize(800);
    await settle();
    expect([document.querySelector<HTMLElement>('#chat-dock')!.hidden, ann.listening('dm/ann/bob/h')]).toEqual([false, 1]);
    view.resize(844, 390);
    expect([document.querySelector<HTMLElement>('#chat-dock')!.hidden, ann.listening('dm/ann/bob/h')]).toEqual([true, 0]);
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

describe('in a match: the Chats tab', () => {
  /** Ann's dock in a match, with its tab where the board puts it (the Rules tab's column and the top bar). */
  async function inMatch() {
    const look = await docked();
    look.go({ name: 'match', mid: MATCH });
    const tab = look.dock.matchTab();
    document.body.append(tab.handle, tab.panel, tab.barButton);
    await settle();
    return { ...look, tab };
  }
  const lit = (button: HTMLElement) => button.classList.contains('is-new');

  it('the count and the bell on the handle and on the bar\'s button; only a message that comes in the match lights them, once', async () => {
    const look = await docked();
    writes(server, 'bob', 'ann', 1);
    await settle();
    look.go({ name: 'match', mid: MATCH });
    const tab = look.dock.matchTab();
    document.body.append(tab.handle, tab.panel, tab.barButton);
    const { seen } = look;
    expect([seen('#btn-chats-tab .chats-count'), seen('#btn-chats .chats-count'), seen('#btn-chats-tab .chats-bell'), lit(tab.handle)]).toEqual(['1', '1', '', false]);
    expect(tab.handle.title).toBe('Chats: 1 unread message');
    writes(server, 'bob', 'ann', 2);
    await settle();
    expect([seen('#btn-chats-tab .chats-count'), lit(tab.handle), lit(tab.barButton), tab.barButton.title]).toEqual(['2', true, true, 'Chats: 2 unread messages']);
    tab.handle.dispatchEvent(new Event('animationend'));
    tab.barButton.dispatchEvent(new Event('animationend'));
    look.dock.open({ uid: 'bob', name: 'Bob' }); // in the closed panel nobody sees it: still unread
    await settle();
    expect(seen('#btn-chats-tab .chats-count')).toBe('2');
    tab.toggle(false); // read now: the count goes, and nothing lights
    await settle();
    expect([seen('#btn-chats-tab .chats-count'), seen('#btn-chats-tab .chats-bell'), lit(tab.handle), tab.handle.title]).toEqual([null, null, false, 'Chats']);
  });

  it('from a page where the dock read nothing (Willow while the search runs), what was unread before lights nothing either', async () => {
    const look = await docked();
    writes(server, 'bob', 'ann', 1);
    await settle();
    look.go({ name: 'willow' });
    expect(look.ann.listening('dm/ann/bob/h')).toBe(0);
    await settle(60_000);
    look.go({ name: 'match', mid: MATCH });
    const tab = look.dock.matchTab();
    document.body.append(tab.handle, tab.panel, tab.barButton);
    await settle();
    expect([look.seen('#btn-chats-tab .chats-count'), lit(tab.handle)]).toEqual(['1', false]);
    writes(server, 'bob', 'ann', 2);
    await settle();
    expect([look.seen('#btn-chats-tab .chats-count'), lit(tab.handle)]).toEqual(['2', true]);
  });

  it('opens the dock\'s list as its panel, with one window at a time; Esc closes it and the keyboard goes back to the handle', async () => {
    player(server, 'cat', 'Cat');
    const { tab, dock, press, rows, seen, windows, waiting } = await inMatch();
    expect([tab.isOpen, seen('#chats-panel')]).toEqual([false, null]);
    press('#btn-chats-tab');
    await settle();
    expect([tab.isOpen, tab.handle.getAttribute('aria-expanded'), tab.barButton.getAttribute('aria-expanded')]).toEqual([true, 'true', 'true']);
    expect([seen('#chats-panel #chat-dock-list') !== null, rows('friends')]).toEqual([true, ['Bob']]);
    expect(tab.panel.contains(document.activeElement)).toBe(true);
    for (const [uid, name] of [['bob', 'Bob'], ['cat', 'Cat']] as const) dock.open({ uid, name });
    await settle();
    expect([windows(), waiting()]).toEqual([['Cat'], ['Bob']]);
    tab.panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect([tab.isOpen, document.activeElement, tab.handle.getAttribute('aria-expanded')]).toEqual([false, tab.handle, 'false']);
    tab.toggle(false);
    press('#btn-chats-close');
    expect(tab.isOpen).toBe(false);
  });

  it('no All friends in it, which would leave the match; after the match the list and the windows are the foot\'s again', async () => {
    const { tab, go, press, seen } = await inMatch();
    tab.toggle(true);
    await settle();
    expect([seen('#chats-panel #chat-dock-friends'), seen('#btn-chat-dock-all')]).toEqual([expect.any(String), null]);
    tab.dispose();
    for (const gone of ['#chats-panel', '#btn-chats-tab', '#btn-chats']) expect(document.querySelector(gone)).toBeNull();
    expect([document.querySelector('#chat-dock .dock-side #chat-dock-list'), document.querySelector('#chat-dock > #chat-dock-windows')]).not.toContain(null);
    go({ name: 'lobby' });
    press('#btn-chat-dock');
    expect(seen('#btn-chat-dock-all')).toBe('All friends');
  });

  it('what an account still needs is said without the way to the account page, which would leave the match', async () => {
    const ann = player(server, 'ann', 'Ann');
    ann.world.user!.token.verified = ann.world.user!.emailVerified = false;
    route = { name: 'match', mid: MATCH };
    const dock = mountChatDock({ ...ann.ctx, mm: new FakeMatchmaker() }, { currentRoute: () => route, subscribeOnline: fakeOnline().subscribe });
    docks.push(dock);
    document.body.append(dock.element);
    const tab = dock.matchTab();
    document.body.append(tab.handle, tab.panel, tab.barButton);
    await settle(1_000);
    const { press, seen } = finder(document.body);
    tab.toggle(true);
    await settle(1_000);
    expect([seen('#chat-dock-gate'), seen('#btn-chat-dock-gate')]).toEqual(['Verify your email to write messages', null]);
    tab.dispose();
    route = { name: 'lobby' };
    window.dispatchEvent(new Event('hashchange'));
    press('#btn-chat-dock');
    await settle(1_000);
    expect([seen('#chat-dock-gate'), seen('#btn-chat-dock-gate')]).toEqual([null, 'Verify your email to write messages']);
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
    expect(document.querySelector('#chat-dock-bob-window')!.hasAttribute('data-unfinished')).toBe(false);
    press('#chat-dock-bob-window .dock-window-head');
    await settle();
    expect([windows(), seen('#chat-dock-bob-window .chatlog-text'), seen('#chat-dock-unread')]).toEqual([['Bob'], 'hi', null]);
    expect(document.querySelector('#chat-dock-bob-window')!.hasAttribute('data-unfinished')).toBe(true); // a conversation: no update restarts the app by itself (ui/UpdateBar.ts)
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
