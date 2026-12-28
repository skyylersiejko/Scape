// @vitest-environment happy-dom
// FriendsScreen.ts, #/friends, on the fake database of chat-fakes.ts: every list and every act on
// it, the thread beside them, and what the page reads while it is open.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { createFriends, STORE_PREFIX } from '../../src/net/friends';
import { timeText } from '../../src/net/rate';
import { memoryStore } from '../../src/net/store';
import { FriendsScreen } from '../../src/screens/FriendsScreen';
import { guest, settle, type FakePage, type FakeServer } from '../net/chat-fakes';
import { asks, befriend } from '../net/friends-fakes';
import { MARKUP, nothingRan } from '../ui/chat-fixtures';
import { NOON, answer, finder, notice, player, world } from '../ui/friends-fixtures';
import { FakeMatchmaker } from './lobby-fakes';

let server: FakeServer;
let screens: FriendsScreen[] = [];

async function visit(page: FakePage, memory: object = {}) {
  const store = memoryStore({ [`${STORE_PREFIX}${page.uid}`]: JSON.stringify(memory) });
  const friends = createFriends(page.ctx, { store });
  const screen = new FriendsScreen({ ...page.ctx, mm: new FakeMatchmaker() }, { friends, store: memoryStore() });
  screens.push(screen);
  document.body.append(screen.getElement());
  await settle(1_000);
  const look = finder(screen.getElement());
  const names = (section: string) => look.all(`#${section} .friends-name`);
  return {
    ...look, screen, friends, names, root: screen.getElement(),
    row: (section: string, uid: string) => look.find(`#${section} [data-uid="${uid}"]`),
    act: (section: string, uid: string, action: string) => look.find(`#${section} [data-uid="${uid}"] [data-action="${action}"]`).click(),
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
  for (const screen of screens.splice(0)) screen.destroy();
  for (const page of server.pages) accountOf(page.ctx).stop();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the lists', () => {
  it('requests both ways, friends with what each one does, and blocked players', async () => {
    const ann = player(server, 'ann', 'Ann');
    for (const [uid, name] of [['bob', 'Bob'], ['cat', 'Cat'], ['dan', 'Dan'], ['eve', 'Eve'], ['fay', 'Fay']]) player(server, uid, name);
    befriend(server, 'ann', 'bob');
    befriend(server, 'ann', 'eve');
    asks(server, 'cat', 'ann', server.now() - 60_000);
    asks(server, 'ann', 'dan', server.now() - 120_000);
    server.put({
      'blocks/ann/fay': { at: server.now() - 1_000 },
      'presence/bob': { on: true, at: 1, n: 'Bob', st: 'match' },
      'presence/eve': { on: false, at: server.now() - 3_600_000, n: 'Eve' },
    });
    const page = await visit(ann, { sent: { dan: { n: 'Dan', at: server.now() - 120_000 } } });
    expect(page.names('friends-incoming')).toEqual(['Cat']);
    expect(page.all('#friends-incoming .friends-when')).toEqual([`Sent ${timeText(server.now() - 60_000, server.now())}`]);
    expect(page.names('friends-sent')).toEqual(['Dan']);
    expect(page.all('#friends-list .friends-activity')).toEqual(['In a match', `Offline since ${timeText(server.now() - 3_600_000, server.now())}`]);
    expect([page.names('friends-list'), page.seen('#friends-list-heading')]).toEqual([['Bob', 'Eve'], 'Friends (2)']);
    expect(page.names('friends-blocked')).toEqual(['Fay']);
    expect(page.seen('#friends-screen-summary')).toBe('1 of 2 online · 1 request');
    expect([ann.listening('presence/bob'), ann.listening('presence/eve'), ann.listening('freq/dan/ann')]).toEqual([1, 1, 1]);
    server.put({ 'presence/eve': { on: true, at: 2, n: 'Eve', st: 'willow' } });
    await settle();
    expect(page.all('#friends-list .friends-activity')).toEqual(['In a match', 'Playing Willow']);
  });

  it('a sent request leaves the list once it is answered, either way', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    player(server, 'cat', 'Cat');
    const page = await visit(ann);
    for (const name of ['Bob', 'Cat']) {
      page.type('#friends-add-input', name);
      page.submit('#friends-add-form');
      await settle(3_000);
    }
    expect(page.names('friends-sent')).toEqual(['Cat', 'Bob']);
    server.put({ 'freq/cat/ann': null }); // declined
    server.put({ 'freq/bob/ann': null, 'friends/ann/bob': { at: 1 }, 'friends/bob/ann': { at: 1 } }); // accepted
    await settle();
    expect([page.seen('#friends-sent'), page.names('friends-list')]).toEqual([null, ['Bob']]);
    expect([ann.listening('freq/bob/ann'), ann.listening('freq/cat/ann')]).toEqual([0, 0]);
  });

  it('names stay text', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    player(server, 'cat', 'Cat');
    befriend(server, 'ann', 'bob');
    server.put({ 'profiles/bob/n': MARKUP, 'freq/ann/cat': { at: server.now(), n: MARKUP } });
    const page = await visit(ann);
    expect([...page.names('friends-list'), ...page.names('friends-incoming')]).toEqual([MARKUP, MARKUP]);
    nothingRan(document);
  });
});

describe('acts', () => {
  it('accept and decline', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    player(server, 'cat', 'Cat');
    asks(server, 'bob', 'ann');
    asks(server, 'cat', 'ann');
    const page = await visit(ann);
    page.act('friends-incoming', 'bob', 'accept');
    await settle(1_000);
    page.act('friends-incoming', 'cat', 'decline');
    await settle(1_000);
    expect([page.seen('#friends-incoming'), page.names('friends-list'), notice()]).toEqual([null, ['Bob'], 'Request declined']);
  });

  it('take back a request', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'dan', 'Dan');
    asks(server, 'ann', 'dan', server.now() - 1_000);
    const page = await visit(ann, { sent: { dan: { n: 'Dan', at: server.now() - 1_000 } } });
    page.act('friends-sent', 'dan', 'cancel');
    await settle(1_000);
    expect([server.value('freq/dan/ann'), page.seen('#friends-sent'), notice()]).toEqual([null, null, 'Request taken back']);
  });

  it('remove asks first, and ends the friendship for both', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    befriend(server, 'ann', 'bob');
    const page = await visit(ann);
    page.act('friends-list', 'bob', 'remove');
    expect(document.getElementById('friends-remove-dialog-title')!.textContent).toBe('Remove Bob?');
    answer('friends-remove-dialog', false);
    await settle(1_000);
    expect(server.value('friends/ann/bob')).not.toBeNull();
    page.act('friends-list', 'bob', 'remove');
    answer('friends-remove-dialog', true);
    await settle(1_000);
    expect([server.value('friends/ann/bob'), server.value('friends/bob/ann'), page.seen('#friends-list'), notice()]).toEqual([null, null, null, 'Bob is no longer your friend']);
    expect(page.seen('#friends-screen-empty')).toBe('No friends yet. Add somebody by their username, or from the chat in the lobby.');
  });

  it('block asks first; unblock doesn\'t, and the friendship stays over', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    befriend(server, 'ann', 'bob');
    const page = await visit(ann);
    page.act('friends-list', 'bob', 'block');
    answer('friends-block-dialog', true);
    await settle(1_000);
    expect([page.names('friends-blocked'), page.seen('#friends-list'), notice()]).toEqual([['Bob'], null, 'You have blocked Bob']);
    page.act('friends-blocked', 'bob', 'unblock');
    await settle(1_000);
    expect([page.seen('#friends-blocked'), page.seen('#friends-list'), notice()]).toEqual([null, null, 'Bob is no longer blocked']);
  });

  it('nobody may send me requests: on, and off again', async () => {
    const ann = player(server, 'ann', 'Ann');
    const page = await visit(ann);
    const box = page.find<HTMLInputElement>('#friends-fr-off');
    expect([page.seen('#friends-fr-off-line'), box.checked]).toEqual([' Nobody may send me friend requests', false]);
    box.click();
    await settle(1_000);
    expect([server.value('prefs/ann'), box.checked, notice()]).toEqual([{ frOff: true, onlyFriends: false }, true, 'Nobody can send you friend requests now']);
    box.click();
    await settle(1_000);
    expect([server.value('prefs/ann'), box.checked, notice()]).toEqual([{ frOff: false, onlyFriends: false }, false, 'Players can send you friend requests again']);
  });
});

describe('the page', () => {
  it('a thread beside the lists, and on a phone instead of them; Back closes it', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    befriend(server, 'ann', 'bob');
    server.put({ 'presence/bob': { on: true, at: 1, n: 'Bob' } });
    const page = await visit(ann);
    expect(page.seen('#friends-thread-empty')).toBe('Choose a friend to send them a message.');
    page.find('#friends-list [data-uid="bob"] .friends-open').click();
    await settle();
    expect([page.root.classList.contains('is-thread'), page.seen('#dm-name'), page.seen('#dm-friend-status')]).toEqual([true, 'Bob', 'Online']);
    expect(page.row('friends-list', 'bob').classList.contains('is-open')).toBe(true);
    expect(ann.listening('dm/ann/bob/m')).toBe(1);
    page.press('#btn-dm-back');
    expect([page.root.classList.contains('is-thread'), page.screen.getElement().querySelector('#dm-thread'), ann.listening('dm/ann/bob/m')]).toEqual([false, null, 0]);
  });

  it('back to the lobby', async () => {
    const ann = player(server, 'ann', 'Ann');
    const page = await visit(ann);
    page.press('#btn-friends-back');
    expect(ann.navigate).toHaveBeenCalledWith({ name: 'lobby' }, { replace: true });
  });

  it('a guest is shown the way to an account, and the players it has blocked', async () => {
    const gus = guest(server, 'gus');
    server.put({ 'blocks/gus/eve': { at: 1 } });
    const page = await visit(gus, { names: { eve: 'Eve' } });
    expect([page.seen('#btn-friends-screen-gate'), page.seen('#friends-add-form'), page.seen('#friends-fr-off-line'), page.names('friends-blocked')])
      .toEqual(['Create an account to add friends', null, null, ['Eve']]);
    page.press('#btn-friends-screen-gate');
    expect(gus.navigate).toHaveBeenCalledWith({ name: 'account' });
  });

  it('leaves nothing behind', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    befriend(server, 'ann', 'bob');
    asks(server, 'ann', 'dan');
    const page = await visit(ann, { sent: { dan: { n: 'Dan', at: server.now() } } });
    page.find('#friends-list [data-uid="bob"] .friends-open').click();
    await settle();
    page.screen.destroy();
    await settle(10_000);
    expect(['presence/bob', 'freq/dan/ann', 'dm/ann/bob/m', 'dm/ann/bob/h', 'friends/ann'].map((path) => ann.listening(path))).toEqual([0, 0, 0, 0, 0]);
  });
});
