// @vitest-environment happy-dom
// FriendsPanel.ts, the lobby's tab `friends`, in the lobby's own panel list and on the fake database
// of chat-fakes.ts: what each player sees and can press there, and what it costs to read.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { createFriends } from '../../src/net/friends';
import type { OnlineSnapshot } from '../../src/net/presence';
import { memoryStore } from '../../src/net/store';
import { LobbyPanels } from '../../src/screens/lobby/panels';
import { friendsPanel, mountFriendsPanel } from '../../src/ui/FriendsPanel';
import { guest, settle, type FakePage, type FakeServer } from '../net/chat-fakes';
import { asks, befriend } from '../net/friends-fakes';
import { FakeMatchmaker, searching, snapshotOf, user } from '../screens/lobby-fakes';
import { MARKUP, nothingRan } from './chat-fixtures';
import { NOON, finder, notice, player, world, writes } from './friends-fixtures';

let server: FakeServer;
let open: LobbyPanels[] = [];

/** Opens the lobby on this page with the friends panel in it, in sight. */
async function enter(page: FakePage, online: OnlineSnapshot | null = null) {
  const mm = new FakeMatchmaker();
  const store = memoryStore();
  const panels = new LobbyPanels([{ ...friendsPanel, mount: (ctx) => mountFriendsPanel(ctx, { friends: createFriends(ctx, { store: memoryStore() }), store }) }], { ...page.ctx, mm });
  open.push(panels);
  panels.setOnline(online);
  const place = document.createElement('div');
  place.append(...panels.mount('friends'));
  document.body.append(place);
  await settle(1_000);
  const look = finder(place);
  return {
    ...look, mm, panels, place, store,
    /** The friends' rows: name and status, and the unread mark when there is one. */
    rows: () => [...place.querySelectorAll<HTMLElement>('#lobby-friends-list .friends-row')].map((row) => {
      const text = (selector: string) => row.querySelector<HTMLElement>(selector)?.hidden ? null : row.querySelector(selector)?.textContent;
      return [text('.friends-name'), text('.friends-activity'), text('.friends-unread')].filter((part) => part !== null).join(' ');
    }),
    openThread: (uid: string) => look.find(`#lobby-friends-list [data-uid="${uid}"] .friends-open`).click(),
    /** Whether a phone's People tab has its mark (lobby.css). */
    waits: () => look.find('#lobby-friends').classList.contains('is-waiting'),
    leave() {
      panels.dispose();
      place.remove();
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn');
  server = world();
});
afterEach(() => {
  for (const panels of open.splice(0)) panels.dispose();
  for (const page of server.pages) accountOf(page.ctx).stop();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('in one look', () => {
  it('friends online first, with what they do, from the lobby\'s own list: nothing more is read for it', async () => {
    const ann = player(server, 'ann', 'Ann');
    for (const [uid, name] of [['bob', 'Bob'], ['cat', 'Cat'], ['dan', 'Dan'], ['eve', 'Eve']]) {
      player(server, uid, name);
      befriend(server, 'ann', uid);
    }
    const lobby = await enter(ann, snapshotOf([user('ann', 'Ann'), user('eve', 'Eve'), user('cat', 'Cat', 'match'), user('bob', 'Bob', 'queue')]));
    expect(lobby.rows()).toEqual(['Bob Searching', 'Cat In a match', 'Eve Online', 'Dan Offline']);
    expect(lobby.seen('#lobby-friends-summary')).toBe('3 online');
    expect(server.pages[0].log.filter((entry) => entry.includes('presence/'))).toEqual([]);
    lobby.panels.setOnline(snapshotOf([user('dan', 'Dan', 'willow')]));
    await settle();
    expect(lobby.rows()).toEqual(['Dan Playing Willow', 'Bob Offline', 'Cat Offline', 'Eve Offline']);
  });

  it('where the list of who is online is not on screen, each friend\'s own row says it, at once', async () => {
    const ann = player(server, 'ann', 'Ann');
    for (const [uid, name] of [['bob', 'Bob'], ['cat', 'Cat']]) {
      player(server, uid, name);
      befriend(server, 'ann', uid);
    }
    server.put({ 'presence/bob': { on: true, at: 9, n: 'Bob', st: 'willow' } });
    const lobby = await enter(ann);
    expect(lobby.rows()).toEqual(['Bob', 'Cat']);
    lobby.panels.show(new Set(['play', 'friends']));
    await settle();
    expect(lobby.rows()).toEqual(['Bob Playing Willow', 'Cat Offline']);
    expect(lobby.seen('#lobby-friends-summary')).toBe('1 online');
  });

  it('requests that wait, three of them here, with Accept and Decline', async () => {
    const ann = player(server, 'ann', 'Ann');
    for (const [i, [uid, name]] of [['bob', 'Bob'], ['cat', 'Cat'], ['dan', 'Dan'], ['eve', 'Eve'], ['fay', 'Fay']].entries()) {
      player(server, uid, name);
      asks(server, uid, 'ann', server.now() - 10_000 + i);
    }
    const lobby = await enter(ann);
    expect(lobby.all('#lobby-friends-requests .friends-name')).toEqual(['Fay', 'Eve', 'Dan']);
    expect(lobby.seen('#lobby-friends-requests-more')).toBe('2 more on the friends page');
    expect([lobby.seen('#lobby-friends-summary'), lobby.waits()]).toEqual(['5 requests', true]);
    lobby.press('#lobby-friends-request-fay [data-action="accept"]');
    await settle(1_000);
    expect(server.value('friends/ann/fay')).toEqual({ at: expect.any(Number) });
    expect(notice()).toBe('You and Fay are friends now');
    lobby.press('#lobby-friends-request-eve [data-action="decline"]');
    await settle(1_000);
    expect(server.value('freq/ann/eve')).toBeNull();
    expect(notice()).toBe('Request declined');
    expect(lobby.all('#lobby-friends-requests .friends-name')).toEqual(['Dan', 'Cat', 'Bob']);
    expect(lobby.rows()).toEqual(['Fay']);
  });

  it('unread messages by friend and in all, until the thread has been looked at', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    befriend(server, 'ann', 'bob');
    for (let s = 1; s <= 12; s++) writes(server, 'bob', 'ann', s);
    const lobby = await enter(ann, snapshotOf([user('bob', 'Bob')]));
    expect(lobby.rows()).toEqual(['Bob Online 9+']);
    expect([lobby.seen('#lobby-friends-summary'), lobby.waits()]).toEqual(['1 online · 12 unread', true]);
    lobby.openThread('bob');
    await settle();
    lobby.press('#btn-dm-back');
    expect(lobby.rows()).toEqual(['Bob Online']);
    expect([lobby.seen('#lobby-friends-summary'), lobby.waits()]).toEqual(['1 online', false]);
    expect(document.activeElement).toBe(lobby.find('#lobby-friends-list [data-uid="bob"] .friends-open'));
  });

  it('the chats with players who are no friends, with their unread messages; a thread opens from them too', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'cat', 'Cat');
    writes(server, 'cat', 'ann', 1, 'hello stranger');
    server.put({ 'dml/ann/cat': { s: 1, by: 'cat', n: 'Cat', at: NOON - 1_000 }, 'dml/cat/ann': { s: 1, by: 'cat', n: 'Ann', at: NOON - 1_000 } });
    const lobby = await enter(ann);
    expect([lobby.all('#lobby-friends-chats .friends-name'), lobby.seen('#lobby-friends-chats .friends-unread'), lobby.seen('#lobby-friends-summary')])
      .toEqual([['Cat'], '1', '1 unread']);
    lobby.press('#lobby-friends-chats [data-uid="cat"] .friends-open');
    await settle(1_000);
    expect([lobby.seen('#dm-name'), lobby.all('.chatlog-text')]).toEqual(['Cat', ['hello stranger']]);
    lobby.type('#dm-input', 'hi Cat');
    lobby.find('#btn-dm-send').click();
    await settle(1_000);
    expect(server.value('dml/cat/ann')).toMatchObject({ s: 2, by: 'ann', n: 'Ann' });
    lobby.press('#btn-dm-back');
    expect(document.activeElement).toBe(lobby.find('#lobby-friends-chats [data-uid="cat"] .friends-open'));
  });

  it('names stay text', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    player(server, 'cat', 'Cat');
    befriend(server, 'ann', 'bob');
    server.put({ 'profiles/bob/n': MARKUP, 'freq/ann/cat': { at: server.now() - 1_000, n: MARKUP } });
    const lobby = await enter(ann);
    expect(lobby.all('.friends-name')).toEqual([MARKUP, MARKUP]);
    expect([...lobby.place.querySelectorAll<HTMLElement>('.friends-name')].map((name) => name.dataset.nameOf)).toEqual(['cat', 'bob']);
    nothingRan(document);
  });
});

describe('what a player still needs', () => {
  it('a guest is shown the way to an account, and that going there ends a search', async () => {
    const lobby = await enter(guest(server, 'gus'));
    expect(lobby.seen('#btn-lobby-friends-gate')).toBe('Create an account to add friends');
    expect([lobby.seen('#lobby-friends-add-form'), lobby.seen('#lobby-friends-list'), lobby.seen('#lobby-friends-all-hint')]).toEqual([null, '', null]);
    lobby.mm.set(searching(NOON));
    await settle();
    expect([lobby.seen('#lobby-friends-gate'), lobby.seen('#lobby-friends-all-hint')]).toEqual(['Going there ends your search.', 'Going there ends your search.']);
    lobby.press('#btn-lobby-friends-gate');
    expect(server.pages[0].navigate).toHaveBeenCalledWith({ name: 'account' });
    lobby.press('#btn-lobby-friends-all');
    expect(server.pages[0].navigate).toHaveBeenLastCalledWith({ name: 'friends' });
  });

  it('an account without friends is told how to get some', async () => {
    const lobby = await enter(player(server, 'ann', 'Ann'));
    expect([lobby.seen('#lobby-friends-empty'), lobby.seen('#lobby-friends-gate'), lobby.seen('#lobby-friends-summary')])
      .toEqual(['No friends yet. Add somebody by their username.', null, null]);
  });

  it('says when the lists can\'t be read, and tries again', async () => {
    server.mayRead = (path) => path !== 'friends/ann';
    const ann = player(server, 'ann', 'Ann');
    const lobby = await enter(ann);
    expect(lobby.seen('#lobby-friends-status')).toBe("Your friends couldn't be loaded");
    server.mayRead = () => true;
    lobby.press('#btn-lobby-friends-retry');
    await settle(1_000);
    expect(lobby.seen('#lobby-friends-status')).toBeNull();
    expect(console.warn).toHaveBeenCalled();
    vi.mocked(console.warn).mockClear();
  });
});

describe('adding', () => {
  it('by username, as typed in any case; what came of it stays under the box', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'cat', 'Cat_9');
    const lobby = await enter(ann);
    lobby.type('#lobby-friends-add-input', ' cat_9 ');
    lobby.submit('#lobby-friends-add-form');
    await settle(1_000);
    expect(server.value('freq/cat/ann')).toEqual({ at: expect.any(Number), n: 'Ann' });
    expect([lobby.seen('#lobby-friends-add-note'), lobby.find<HTMLInputElement>('#lobby-friends-add-input').value]).toEqual(['Friend request sent to Cat_9', '']);
    lobby.type('#lobby-friends-add-input', 'nobody_here');
    expect(lobby.seen('#lobby-friends-add-note')).toBeNull();
    lobby.submit('#lobby-friends-add-form');
    await settle(1_000);
    expect(lobby.seen('#lobby-friends-add-note')).toBe('Nobody is called nobody_here');
    expect(lobby.find('#lobby-friends-add-note').classList.contains('is-bad')).toBe(true);
    expect(lobby.find<HTMLInputElement>('#lobby-friends-add-input').value).toBe('nobody_here');
  });
});

describe('a thread right here', () => {
  it('opens with the messages and the name, sends, and goes back to the list', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    befriend(server, 'ann', 'bob');
    writes(server, 'bob', 'ann', 1, 'hi Ann');
    const lobby = await enter(ann, snapshotOf([user('bob', 'Bob', 'match')]));
    lobby.openThread('bob');
    await settle();
    expect([lobby.seen('#dm-name'), lobby.seen('#dm-friend-status'), lobby.seen('#lobby-friends-list-view')]).toEqual(['Bob', 'In a match', null]);
    expect(lobby.all('.chatlog-text')).toEqual(['hi Ann']);
    expect(document.activeElement).toBe(lobby.find('#dm-input'));
    lobby.type('#dm-input', 'hello Bob');
    lobby.find('#btn-dm-send').click();
    await settle(1_000);
    expect(lobby.all('.chatlog-text')).toEqual(['hi Ann', 'hello Bob']);
    expect(lobby.all('.chatlog-name')).toEqual(['Bob', 'Ann']);
    lobby.press('#btn-dm-back');
    expect([lobby.seen('#lobby-friends-thread'), lobby.place.querySelector('#dm-thread')]).toEqual([null, null]);
  });

  it('downloads the messages only while the tab is in sight', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    befriend(server, 'ann', 'bob');
    const lobby = await enter(ann);
    lobby.openThread('bob');
    await settle();
    expect(ann.listening('dm/ann/bob/m')).toBe(1);
    lobby.panels.show(new Set(['play', 'chat']));
    expect(ann.listening('dm/ann/bob/m')).toBe(0);
    lobby.panels.show(new Set(['play', 'friends']));
    expect(ann.listening('dm/ann/bob/m')).toBe(1);
    lobby.leave();
    expect(ann.listening('dm/ann/bob/m')).toBe(0);
  });

  it('leaves nothing behind but the lists, which stay a few seconds for #/friends', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    befriend(server, 'ann', 'bob');
    const lobby = await enter(ann);
    lobby.openThread('bob');
    await settle();
    lobby.leave();
    expect([ann.listening('dm/ann/bob/m'), ann.listening('dm/ann/bob/h'), ann.listening('friends/ann')]).toEqual([0, 0, 1]);
    await settle(10_000);
    expect(ann.listening('friends/ann')).toBe(0);
  });
});
