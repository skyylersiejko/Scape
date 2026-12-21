// @vitest-environment happy-dom
// DmThread.ts, one thread of private messages on screen, on the fake database of chat-fakes.ts:
// what each player sees and can do in it, what is downloaded when, and the actions of others.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { DmHeads, READ_STORE_PREFIX } from '../../src/net/dm';
import { createFriends, type PageFriends } from '../../src/net/friends';
import { SANCTION_FOREVER } from '../../src/net/social-contract';
import { memoryStore } from '../../src/net/store';
import { HIDDEN_MS, STAFF_NOTICE } from '../../src/ui/ChatPanel';
import { mountDmThread, type DmActions, type DmThreadOptions, type MountedThread } from '../../src/ui/DmThread';
import { settle, type FakePage, type FakeServer } from '../net/chat-fakes';
import { befriend } from '../net/friends-fakes';
import { FakeMatchmaker, searching } from '../screens/lobby-fakes';
import { LONG_WORD, MARKUP, TURNED, TURNED_SHOWN, UNSEEN, nothingRan } from './chat-fixtures';
import { NOON, finder, player, world, writes } from './friends-fixtures';

let server: FakeServer;
let mounted: Array<{ readonly thread: MountedThread; readonly release: () => void }> = [];

/** Ann and Bob, friends; the page is Ann's. */
function friendsPair(): FakePage {
  const ann = player(server, 'ann', 'Ann');
  player(server, 'bob', 'Bob');
  befriend(server, 'ann', 'bob');
  return ann;
}

/** Ann's thread with Bob on screen. */
async function opened(page: FakePage, options: Partial<DmThreadOptions> = {}, mm = new FakeMatchmaker()) {
  const friends: PageFriends = createFriends(page.ctx, { store: memoryStore() });
  const release = friends.hold();
  const thread = mountDmThread({ ...page.ctx, mm }, { uid: 'bob', name: 'Bob' }, { friends, ...options });
  mounted.push({ thread, release });
  document.body.append(thread.el);
  await settle(1_000);
  const look = finder(thread.el);
  return {
    ...look, thread, friends, mm,
    texts: () => (look.seen('#dm-log') === null ? null : look.all('.chatlog-text')),
    async send(text: string, ms = 1_000) {
      look.type('#dm-input', text);
      look.submit('#dm-form');
      await settle(ms);
    },
    leave() {
      thread.dispose();
      thread.el.remove();
    },
  };
}

function setHidden(hidden: boolean): void {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
  document.dispatchEvent(new Event('visibilitychange'));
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
  for (const { thread, release } of mounted.splice(0)) {
    thread.dispose();
    release();
  }
  for (const page of server.pages) accountOf(page.ctx).stop();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('reading and writing', () => {
  it('what a friend writes is there once, for both, and out of the box', async () => {
    const ann = await opened(friendsPair());
    expect([ann.seen('#dm-name'), ann.seen('.chatlog-empty')]).toEqual(['Bob', 'No messages yet. Say hello!']);
    expect(ann.find('#dm-input').getAttribute('aria-label')).toBe('Message to Bob');
    await ann.send('  hello Bob ');
    expect(ann.texts()).toEqual(['hello Bob']);
    expect(ann.find<HTMLInputElement>('#dm-input').value).toBe('');
    expect(ann.thread.el.querySelectorAll('.is-mine')).toHaveLength(1);
    writes(server, 'bob', 'ann', 2, 'hi Ann');
    await settle();
    expect(ann.texts()).toEqual(['hello Bob', 'hi Ann']);
    expect(ann.all('.chatlog-name')).toEqual(['Ann', 'Bob']);
  });

  it('what people write stays text', async () => {
    const page = friendsPair();
    for (const [s, t] of [MARKUP, TURNED, UNSEEN, LONG_WORD].entries()) writes(server, 'bob', 'ann', s + 1, t);
    const ann = await opened(page);
    expect(ann.texts()).toEqual([MARKUP, TURNED_SHOWN, '(empty)', LONG_WORD]);
    nothingRan(document);
  });

  it('a refused message stays in the box, and says only "Couldn\'t send"', async () => {
    const ann = await opened(friendsPair());
    server.rule = () => false;
    await ann.send('are you there?');
    expect([ann.texts(), ann.find<HTMLInputElement>('#dm-input').value, ann.seen('#dm-note')]).toEqual([[], 'are you there?', "Couldn't send"]);
  });

  it('loads older messages on request', async () => {
    const page = friendsPair();
    for (let s = 1; s <= 40; s++) writes(server, 'bob', 'ann', s);
    const ann = await opened(page);
    expect([ann.texts()!.length, ann.texts()![0]]).toEqual([30, 'm11']);
    ann.press('#btn-dm-log-older');
    await settle();
    expect([ann.texts()!.length, ann.texts()![0], ann.seen('#btn-dm-log-older')]).toEqual([40, 'm1', null]);
  });

  it('says once, under the friend\'s name, that staff never ask for a password, and it stays where it is', async () => {
    const ann = await opened(friendsPair());
    const line = ann.find('#dm-notice');
    expect(ann.all('.chatbox-notice')).toEqual(['Staff never ask for your password']);
    expect(ann.find('.dm-bar').nextElementSibling).toBe(line);
    await ann.send('hello Bob');
    writes(server, 'bob', 'ann', 2, 'hi Ann');
    server.put({ 'config/flags/dm': false });
    await settle();
    expect([ann.texts(), ann.seen('#dm-gate'), ann.all('.chatbox-notice')])
      .toEqual([['hello Bob', 'hi Ann'], 'Private messages are closed right now', [STAFF_NOTICE]]);
    expect(ann.find('#dm-notice')).toBe(line);
  });

  it('what was typed stays for each friend, also when the thread closes', async () => {
    const page = friendsPair();
    const first = await opened(page);
    first.type('#dm-input', 'half a tho');
    first.leave();
    const again = await opened(page);
    expect(again.find<HTMLInputElement>('#dm-input').value).toBe('half a tho');
  });

  it('a message that arrives once the thread is closed is not offered again when it opens', async () => {
    const page = friendsPair();
    const first = await opened(page);
    page.loseAnswers = 1; // it lands, and the connection goes before anybody hears of it
    await first.send('hello', 100);
    first.leave();
    page.setConnected(true);
    await settle(1_000);
    const again = await opened(page);
    expect([again.texts(), again.find<HTMLInputElement>('#dm-input').value]).toEqual([['hello'], '']);
  });
});

describe('what stands in the way', () => {
  it.each<[string, () => FakePage, string | null, string | null]>([
    ['a muted player', () => {
      server.put({ 'mod/s/ann': { mu: SANCTION_FOREVER, why: 'spam', at: 1, log: 'x' } });
      return friendsPair();
    }, "You're muted permanently (spam)", null],
    ['a friendship that has ended, for a player who writes only to friends', () => {
      const page = friendsPair();
      server.put({ 'friends/ann/bob': null, 'friends/bob/ann': null, 'prefs/ann': { frOff: false, onlyFriends: true } });
      return page;
    }, null, 'You write only to friends now. Change it in your profile'],
    ['a player blocked', () => {
      const page = friendsPair();
      server.put({ 'friends/ann/bob': null, 'friends/bob/ann': null, 'blocks/ann/bob': { at: NOON - 1 } });
      return page;
    }, null, 'Unblock this player to write to them'],
    ['messages switched off', () => {
      server.put({ 'config/flags/dm': false });
      return friendsPair();
    }, 'Private messages are closed right now', null],
  ])('%s: a line instead of the box, and the messages stay', async (_what, makePage, text, button) => {
    const page = makePage();
    writes(server, 'bob', 'ann', 1, 'earlier');
    const ann = await opened(page);
    expect([ann.seen('#dm-gate'), ann.seen('#dm-form'), ann.seen('#btn-dm-gate')]).toEqual([text, null, button]);
    expect(ann.texts()).toEqual(['earlier']);
  });

  it('a friendship that has ended: the two still write, as players who are no friends', async () => {
    const page = friendsPair();
    server.put({ 'friends/ann/bob': null, 'friends/bob/ann': null });
    writes(server, 'bob', 'ann', 1, 'earlier');
    const ann = await opened(page);
    await ann.send('still here');
    expect([ann.texts(), ann.seen('#dm-gate'), server.value('dml/bob/ann/s')]).toEqual([['earlier', 'still here'], null, 2]);
  });

  it('an account that hasn\'t verified gets the way there, and hears that it ends a search', async () => {
    const page = friendsPair();
    page.world.user!.token.verified = page.world.user!.emailVerified = false;
    const mm = new FakeMatchmaker(searching(NOON));
    const ann = await opened(page, {}, mm);
    expect([ann.seen('#btn-dm-gate'), ann.seen('#dm-gate')]).toEqual(['Verify your email to write messages', 'Going there ends your search.']);
    ann.press('#btn-dm-gate');
    expect(page.navigate).toHaveBeenCalledWith({ name: 'account' });
  });

  it('a message under way stays in sight when the friendship ends meanwhile, and the switch keeps it from going', async () => {
    server.put({ 'prefs/ann': { frOff: false, onlyFriends: true } });
    const ann = await opened(friendsPair());
    await ann.send('one', 200);
    ann.type('#dm-input', 'two');
    ann.submit('#dm-form');
    await settle(100); // it waits for its gap
    server.put({ 'friends/ann/bob': null, 'friends/bob/ann': null });
    await settle(100);
    expect(ann.seen('#dm-form')).not.toBeNull();
    await settle(5_000);
    expect([ann.seen('#dm-form'), ann.seen('#btn-dm-gate'), ann.texts()])
      .toEqual([null, 'You write only to friends now. Change it in your profile', ['one']]);
  });
});

describe('looking', () => {
  it('downloads the messages only while the thread is in sight and the page is looked at', async () => {
    const page = friendsPair();
    let visible = true;
    const ann = await opened(page, { visible: () => visible });
    expect(page.listening('dm/ann/bob/m')).toBe(1);
    visible = false;
    ann.thread.update();
    expect(page.listening('dm/ann/bob/m')).toBe(0);
    visible = true;
    ann.thread.update();
    setHidden(true);
    await settle(HIDDEN_MS + 1_000);
    expect([page.listening('dm/ann/bob/m'), ann.seen('#dm-paused')]).toEqual([0, "Paused while you're away"]);
    setHidden(false);
    await settle();
    expect([page.listening('dm/ann/bob/m'), ann.seen('#dm-paused')]).toEqual([1, null]);
    ann.leave();
    expect(page.listening('dm/ann/bob/m')).toBe(0);
  });

  it('marks as read what it shows while somebody looks, not before', async () => {
    const page = friendsPair();
    writes(server, 'bob', 'ann', 1);
    const store = memoryStore();
    const friends = createFriends(page.ctx, { store: memoryStore() });
    const heads = new DmHeads(page.ctx, friends, store);
    let visible = false;
    const ann = await opened(page, { heads, friends, visible: () => visible });
    expect(heads.unread('bob')).toBe(1);
    visible = true;
    ann.thread.update();
    await settle();
    expect([heads.unread('bob'), JSON.parse(store.getItem(`${READ_STORE_PREFIX}ann`)!)]).toEqual([0, { bob: 1 }]);
    setHidden(true);
    await settle(HIDDEN_MS + 1_000);
    writes(server, 'bob', 'ann', 2);
    await settle();
    expect(heads.unread('bob')).toBe(1);
    heads.dispose();
  });
});

describe('what others do with a message', () => {
  it('each feature gets the message with its thread; one that throws is left out', async () => {
    const asked = vi.fn();
    const dispose = vi.fn();
    const actions: DmActions[] = [
      { id: 'reports', open: () => ({ dispose, actionsFor: (message) => (message.by === 'bob' ? [{ id: 'report', label: 'Report', run: () => asked(message) }] : []) }) },
      { id: 'broken', open: () => { throw new Error('broken'); } },
    ];
    const page = friendsPair();
    writes(server, 'bob', 'ann', 1, MARKUP);
    const ann = await opened(page, { actions });
    await ann.send('mine');
    expect(ann.thread.el.querySelectorAll('.chatlog-more')).toHaveLength(1);
    ann.press('.chatlog-more');
    ann.press('[data-action="report"]');
    expect(asked).toHaveBeenCalledExactlyOnceWith({ chat: 'dm', lo: 'ann', hi: 'bob', s: 1, by: 'bob', name: 'Bob', text: MARKUP, at: expect.any(Number) });
    expect(console.error).toHaveBeenCalledTimes(1);
    vi.mocked(console.error).mockClear();
    ann.leave();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('without features, a message has no More button', async () => {
    const page = friendsPair();
    writes(server, 'bob', 'ann', 1);
    const ann = await opened(page, { actions: [] });
    expect(ann.thread.el.querySelectorAll('.chatlog-more')).toHaveLength(0);
  });
});
