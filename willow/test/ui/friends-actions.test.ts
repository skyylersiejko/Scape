// @vitest-environment happy-dom
// friend-actions.ts: "Add friend" and "Block" at the chats' messages, the button for one player,
// the question before an act and the notice after it. On the fake database of chat-fakes.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { friendsOf } from '../../src/net/friends';
import { askFirst, addFriendAction, blockAction, mountFriendButton, NOTICE_MS, showNotice } from '../../src/ui/friend-actions';
import { MESSAGE_ACTIONS, type ChatMessage, type MessageActions } from '../../src/ui/message-actions';
import { guest, settle, type FakePage, type FakeServer } from '../net/chat-fakes';
import { asks, befriend } from '../net/friends-fakes';
import { MARKUP, nothingRan, pressKey } from './chat-fixtures';
import { NOON, answer, notice, player, world } from './friends-fixtures';

let server: FakeServer;
let ends: Array<() => void> = [];

const message = (by: string, name: string, chat: 'lobby' | 'match' = 'lobby'): ChatMessage =>
  chat === 'lobby' ? { chat, s: 1, by, name, text: 'hi', at: NOON } : { chat, mid: '-Nx_9abcdefghijklmno', s: 1, by, name, text: 'hi', at: NOON };

/** The actions of `feature` in a chat on this page, once everything is read. */
async function actionsOn(page: FakePage, feature: MessageActions) {
  const chat = { changed: vi.fn(), removed: vi.fn() };
  const open = feature.open(page.ctx, chat);
  ends.push(() => open.dispose());
  await settle(1_000);
  return {
    chat,
    open,
    labels: (by: string, name: string, kind: 'lobby' | 'match' = 'lobby') => open.actionsFor(message(by, name, kind)).map(({ label }) => label),
    run: (by: string, name: string) => open.actionsFor(message(by, name))[0].run(),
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
  for (const end of ends.splice(0)) end();
  for (const page of server.pages) accountOf(page.ctx).stop();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('at a message', () => {
  it('both are in MESSAGE_ACTIONS', () => {
    expect(MESSAGE_ACTIONS).toEqual(expect.arrayContaining([addFriendAction, blockAction]));
  });

  it('"Add friend" for a player with a username who is nothing to this one yet, in the lobby and in a match', async () => {
    const ann = player(server, 'ann', 'Ann');
    for (const [uid, name] of [['bob', 'Bob'], ['cat', 'Cat'], ['dan', 'Dan'], ['eve', 'Eve'], ['fay', 'Fay']]) player(server, uid, name);
    befriend(server, 'ann', 'cat');
    asks(server, 'dan', 'ann');
    server.put({ 'blocks/ann/eve': { at: 1 } });
    const { labels } = await actionsOn(ann, addFriendAction);
    expect(labels('bob', 'Bob')).toEqual(['Add friend']);
    expect(labels('bob', 'Bob', 'match')).toEqual(['Add friend']);
    expect(labels('dan', 'Dan')).toEqual(['Accept friend request']);
    expect([labels('cat', 'Cat'), labels('eve', 'Eve'), labels('ann', 'Ann'), labels('gus', 'Guest-1234'), labels('fay', MARKUP)]).toEqual([[], [], [], [], []]);
  });

  it('nothing to add for a player who can\'t add friends yet', async () => {
    player(server, 'bob', 'Bob');
    const { labels } = await actionsOn(guest(server, 'gus'), addFriendAction);
    expect(labels('bob', 'Bob')).toEqual([]);
  });

  it('adding sends the request and says so; the chat hears that the actions have changed', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    const { labels, run, chat } = await actionsOn(ann, addFriendAction);
    chat.changed.mockClear();
    run('bob', 'Bob');
    await settle(1_000);
    expect(server.value('freq/bob/ann')).toEqual({ at: expect.any(Number), n: 'Ann' });
    expect(notice()).toBe('Friend request sent to Bob');
    expect(labels('bob', 'Bob')).toEqual([]);
    expect(chat.changed).toHaveBeenCalledTimes(1);
    await settle(NOTICE_MS);
    expect(notice()).toBeNull();
  });

  it('"Block" for every other player, guests too, until they are blocked', async () => {
    const gus = guest(server, 'gus');
    const { labels } = await actionsOn(gus, blockAction);
    expect([labels('bob', 'Bob'), labels('kim', 'Guest-1234', 'match'), labels('gus', 'Guest-1314')]).toEqual([['Block'], ['Block'], []]);
    server.put({ 'blocks/gus/bob': { at: 1 } });
    await settle();
    expect(labels('bob', 'Bob')).toEqual([]);
  });

  it('asks first: Cancel, Escape and a press beside it keep everything as it was', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    befriend(server, 'ann', 'bob');
    const { run } = await actionsOn(ann, blockAction);
    const before = document.body.appendChild(document.createElement('button'));
    before.focus();
    run('bob', 'Bob');
    expect(document.getElementById('friends-block-dialog-title')!.textContent).toBe('Block Bob?');
    expect(document.activeElement?.id).toBe('btn-friends-block-dialog-cancel');
    answer('friends-block-dialog', false);
    await settle();
    expect(document.activeElement).toBe(before);
    run('bob', 'Bob');
    pressKey('Escape');
    await settle();
    run('bob', 'Bob');
    (document.querySelector('.friends-dialog-layer') as HTMLElement).click();
    await settle();
    expect([document.querySelector('.friends-dialog'), server.value('blocks/ann/bob'), notice()]).toEqual([null, null, null]);
    expect(server.value('friends/ann/bob')).not.toBeNull();
  });

  it('then blocks, ends the friendship and both requests, and says so', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    befriend(server, 'ann', 'bob');
    const { run } = await actionsOn(ann, blockAction);
    run('bob', 'Bob');
    answer('friends-block-dialog', true);
    await settle(1_000);
    expect([server.value('blocks/ann/bob'), server.value('friends/ann/bob'), server.value('friends/bob/ann')]).toEqual([{ at: expect.any(Number) }, null, null]);
    expect(notice()).toBe('You have blocked Bob');
  });

  it('while the question is open, no key reaches the screen below, and Tab stays in it', async () => {
    const heard = vi.fn();
    window.addEventListener('keydown', heard);
    document.addEventListener('keydown', heard);
    const asked = askFirst({ id: 'q', title: 'Sure?', text: 'Really.', confirm: 'Yes' });
    for (const key of ['a', ' ', 'Enter', 'ArrowLeft']) pressKey(key);
    expect(heard).not.toHaveBeenCalled();
    expect(document.activeElement?.id).toBe('btn-q-cancel');
    pressKey('Tab');
    expect(document.activeElement?.id).toBe('btn-q-confirm');
    pressKey('Tab');
    expect(document.activeElement?.id).toBe('btn-q-cancel');
    answer('q', true);
    expect(await asked).toBe(true);
    pressKey('a');
    expect(heard).toHaveBeenCalledTimes(2);
    window.removeEventListener('keydown', heard);
    document.removeEventListener('keydown', heard);
  });

  it('a name stays text in the question and in the notice', async () => {
    const gus = guest(server, 'gus');
    const { run } = await actionsOn(gus, blockAction);
    run('eve', MARKUP);
    expect(document.getElementById('friends-block-dialog-title')!.textContent).toBe(`Block ${MARKUP}?`);
    nothingRan(document);
    answer('friends-block-dialog', true);
    await settle(1_000);
    expect(notice()).toBe('You have blocked this player');
    showNotice(MARKUP);
    expect(notice()).toBe(MARKUP);
    nothingRan(document);
  });

  it('a chat that goes leaves no listener behind, unless somebody else holds the lists', async () => {
    const ann = player(server, 'ann', 'Ann');
    const { open } = await actionsOn(ann, blockAction);
    expect(ann.listening('friends/ann')).toBe(1);
    open.dispose();
    expect([ann.listening('friends/ann'), ann.listening('blocks/ann')]).toEqual([0, 0]);
  });
});

describe('the button for one player', () => {
  async function button(page: FakePage, uid: string, name: string, compact = false) {
    const mounted = mountFriendButton(page.ctx, { uid, name }, { compact });
    ends.push(() => mounted.dispose());
    document.body.append(mounted.el);
    await settle(1_000);
    const state = () => (mounted.el.hidden ? null : `${mounted.el.textContent}${mounted.el.getAttribute('aria-disabled') === 'true' ? ' (idle)' : ''}`);
    return { el: mounted.el, state };
  }

  it('from "Add friend" to "Request sent" to "Friends"', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    const add = await button(ann, 'bob', 'Bob', true);
    expect([add.state(), add.el.classList.contains('is-compact'), add.el.getAttribute('aria-label')]).toEqual(['Add friend', true, 'Add friend: Bob']);
    add.el.click();
    await settle(1_000);
    expect([add.state(), notice()]).toEqual(['Request sent (idle)', 'Friend request sent to Bob']);
    add.el.click();
    await settle(1_000);
    expect(server.asked.filter(({ uid, updates }) => uid === 'ann' && Object.keys(updates).some((path) => path.startsWith('freq/')))).toHaveLength(1);
    server.put({ 'friends/ann/bob': { at: 1 }, 'friends/bob/ann': { at: 1 }, 'freq/bob/ann': null });
    await settle();
    expect(add.state()).toBe('Friends (idle)');
  });

  it('"Accept request" for one who has asked; "Blocked" for one who is', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    player(server, 'cat', 'Cat');
    asks(server, 'bob', 'ann');
    server.put({ 'blocks/ann/cat': { at: 1 } });
    const bob = await button(ann, 'bob', 'Bob');
    const cat = await button(ann, 'cat', 'Cat');
    expect([bob.state(), cat.state()]).toEqual(['Accept request', 'Blocked (idle)']);
    bob.el.click();
    await settle(1_000);
    expect([bob.state(), notice()]).toEqual(['Friends (idle)', 'Bob had asked you too. You are friends now']);
  });

  it('nothing for the player itself, nor for one who can\'t add friends', async () => {
    const ann = player(server, 'ann', 'Ann');
    player(server, 'bob', 'Bob');
    expect((await button(ann, 'ann', 'Ann')).state()).toBeNull();
    expect((await button(guest(server, 'gus'), 'bob', 'Bob')).state()).toBeNull();
  });

  it('holds the lists until it is disposed', async () => {
    const ann = player(server, 'ann', 'Ann');
    const mounted = mountFriendButton(ann.ctx, { uid: 'bob', name: 'Bob' });
    await settle(1_000);
    expect(ann.listening('friends/ann')).toBe(1);
    mounted.dispose();
    await settle(10_000);
    expect(ann.listening('friends/ann')).toBe(0);
    expect(friendsOf(ann.ctx)).toBe(friendsOf(ann.ctx));
  });
});
