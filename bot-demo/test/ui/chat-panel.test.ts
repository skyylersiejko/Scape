// @vitest-environment happy-dom
// ChatPanel.ts, the lobby chat on screen, in the lobby's own panel list and on the fake database of
// chat-fakes.ts: what each player gets to see and to press, and when the messages are downloaded.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { utcDay } from '../../src/net/contract';
import { timeText } from '../../src/net/rate';
import { LOBBY_HEAD_SEED } from '../../src/net/social-contract';
import { LobbyPanels } from '../../src/screens/lobby/panels';
import { HIDDEN_MS, IDLE_MS, STAFF_NOTICE, lobbyChatPanel, mountLobbyChat, type LobbyChatOptions } from '../../src/ui/ChatPanel';
import type { ChatHandle, ChatMessage, MessageActions } from '../../src/ui/message-actions';
import { FakeServer, chatConfig, chatReads, chatRules, guest, poster, settle, type FakePage } from '../net/chat-fakes';
import { FakeMatchmaker, searching } from '../screens/lobby-fakes';
import { LONG_WORD, MARKUP, TURNED, TURNED_SHOWN, UNSEEN, layOut, nothingRan } from './chat-fixtures';

const NOON = Date.UTC(2026, 11, 17, 12, 0);

let server: FakeServer;
let open: LobbyPanels[] = [];

function message(s: number, t = `m${s}`, by = 'eve', n = 'Eve', rest: object = {}) {
  return { s, by, n, t, at: NOON - 60_000 + s, ...rest };
}
/** The lobby with the messages `from` to `to`. */
function filled(from: number, to: number): Record<string, unknown> {
  const rows = Array.from({ length: to - from + 1 }, (_, i) => message(from + i));
  return {
    'chat/g/m': Object.fromEntries(rows.map((row) => [`k${row.s}`, row])),
    'chat/g/h': { s: to, at: NOON - 60_000 + to, d: utcDay(NOON), dn: to },
  };
}
/** Somebody who isn't on a page of the test posts. */
function posts(s: number, t = `m${s}`): void {
  server.put({ [`chat/g/m/k${s}`]: message(s, t), 'chat/g/h': { s, at: server.now(), d: utcDay(server.now()), dn: s } });
}

/** Opens the lobby on this page, with the chat in it and in sight. */
async function enter(page: FakePage, options?: LobbyChatOptions) {
  const mm = new FakeMatchmaker();
  const panels = new LobbyPanels([{ ...lobbyChatPanel, mount: (ctx) => mountLobbyChat(ctx, options) }], { ...page.ctx, mm });
  open.push(panels);
  const place = document.createElement('div');
  place.append(...panels.mount('chat'));
  document.body.append(place);
  await settle();
  const find = <T extends HTMLElement>(selector: string) => {
    const found = place.querySelector<T>(selector);
    if (!found) throw new Error(`there is no ${selector}`);
    return found;
  };
  /** Its text, or null when it is hidden. */
  const seen = (selector: string) => (find(selector).closest('[hidden]') ? null : find(selector).textContent);
  const box = find<HTMLInputElement>('#lobby-chat-input');
  return {
    mm, panels, place, find, seen, box,
    texts: () => (find('#lobby-chat-log').closest('[hidden]') ? null : [...place.querySelectorAll('.chatlog-text')].map((text) => text.textContent)),
    type(text: string) {
      box.value = text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
    },
    press: (selector: string) => find(selector).click(),
    async post(text: string, ms = 2_500) {
      this.type(text);
      this.press('#btn-lobby-chat-send');
      await settle(ms);
    },
    leave() {
      panels.dispose();
      place.remove();
    },
  };
}

/** The page goes to another tab of the browser, or comes back. */
function setHidden(hidden: boolean): void {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  localStorage.clear(); // a guest who had an account here is asked to sign in again
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn');
  server = new FakeServer();
  server.put({ ...chatConfig(), 'chat/g/h': LOBBY_HEAD_SEED });
  server.rule = chatRules();
  server.mayRead = chatReads(server);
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

describe('reading and writing', () => {
  it('what an account posts is there once, for everybody, and out of its box', async () => {
    const ann = await enter(poster(server, 'ann', 'Ann'));
    const gus = await enter(guest(server, 'gus'));
    expect(ann.texts()).toEqual([]);
    expect(ann.seen('.chatlog-empty')).toBe('No messages yet. Say hello!');
    await ann.post('  hello everybody ');
    for (const { texts } of [ann, gus]) expect(texts()).toEqual(['hello everybody']);
    expect(gus.find('.chatlog-name').textContent).toBe('Ann');
    expect([ann.place, gus.place].map((place) => place.querySelectorAll('.is-mine').length)).toEqual([1, 0]);
    expect([ann.box.value, ann.seen('#lobby-chat-note')]).toEqual(['', '']);
  });

  it('what people write stays text, in the message and in the name', async () => {
    server.put({
      ...filled(1, 4),
      'chat/g/m/k1': message(1, MARKUP, 'eve', MARKUP), 'chat/g/m/k2': message(2, TURNED), 'chat/g/m/k3': message(3, UNSEEN), 'chat/g/m/k4': message(4, LONG_WORD),
    });
    const ann = await enter(poster(server, 'ann', 'Ann'));
    const gus = await enter(guest(server, 'gus'));
    await ann.post(MARKUP);
    expect(gus.texts()).toEqual([MARKUP, TURNED_SHOWN, '(empty)', LONG_WORD, MARKUP]);
    expect(gus.find('.chatlog-name').textContent).toBe(MARKUP);
    nothingRan(document);
  });

  it('a refused post stays in the box, with a reason', async () => {
    const ann = await enter(poster(server, 'ann', 'Ann'));
    server.rule = () => false;
    await ann.post('hello');
    expect([ann.texts(), ann.box.value, ann.seen('#lobby-chat-note')]).toEqual([[], 'hello', "Couldn't send"]);
  });

  it('loads older messages on request', async () => {
    server.put(filled(1, 45));
    const gus = await enter(guest(server, 'gus'));
    expect([gus.texts()!.length, gus.texts()![0]]).toEqual([20, 'm26']);
    gus.press('#btn-lobby-chat-log-older');
    await settle();
    expect([gus.texts()!.length, gus.texts()![0]]).toEqual([40, 'm6']);
    gus.press('#btn-lobby-chat-log-older');
    await settle();
    expect([gus.texts()!.length, gus.texts()![0], gus.seen('#btn-lobby-chat-log-older')]).toEqual([45, 'm1', null]);
  });

  it('shows the staff badge of a stored message only', async () => {
    server.put({ ...filled(1, 2), 'chat/g/m/k1': message(1, 'hi', 'mod', 'Mod', { st: true }), 'chat/g/m/k2': message(2, 'hi', 'eve', 'Staff') });
    const gus = await enter(guest(server, 'gus'));
    expect([...gus.place.querySelectorAll('.chatlog-row')].map((row) => row.querySelectorAll('.chatlog-staff').length)).toEqual([1, 0]);
  });
});

describe('who may write', () => {
  it('a guest reads, and is shown the way to an account', async () => {
    server.put(filled(1, 2));
    const page = guest(server, 'gus');
    const gus = await enter(page);
    expect([gus.texts(), gus.seen('#lobby-chat-input')]).toEqual([['m1', 'm2'], null]);
    expect(gus.seen('#btn-lobby-chat-gate')).toBe('Create an account to chat');
    expect(gus.seen('#lobby-chat-gate')).toBeNull();
    gus.press('#btn-lobby-chat-gate');
    expect(page.navigate).toHaveBeenCalledExactlyOnceWith({ name: 'account' });
  });

  it('says beforehand that going there ends a search', async () => {
    const gus = await enter(guest(server, 'gus'));
    gus.mm.set(searching(NOON));
    expect(gus.seen('#lobby-chat-gate')).toBe('Going there ends your search.');
    gus.mm.set({ phase: 'idle' });
    expect(gus.seen('#lobby-chat-gate')).toBeNull();
  });

  it('what takes time is said without a button, and the draft waits behind it', async () => {
    const ann = await enter(poster(server, 'ann', 'Ann'));
    ann.type('half a tho');
    const until = server.now() + 60_000;
    server.put({ 'mod/s/ann': { mu: until, why: 'spam', by: 'mod', at: 1 } });
    await settle();
    expect([ann.seen('#lobby-chat-input'), ann.seen('#btn-lobby-chat-gate')]).toEqual([null, null]);
    expect(ann.seen('#lobby-chat-gate')).toContain(`You're muted until ${timeText(until, NOON)}`);
    await settle(80_000);
    expect([ann.seen('#lobby-chat-gate'), ann.box.value, ann.box.closest('[hidden]')]).toEqual([null, 'half a tho', null]);
  });

  it('says when today\'s messages are used up', async () => {
    const day = utcDay(NOON);
    server.put({ 'rate/ann/chat': { d: day, n: 4, at: NOON - 60_000 } });
    const ann = await enter(poster(server, 'ann', 'Ann'));
    await ann.post('the last one');
    expect(ann.texts()).toEqual(['the last one']);
    expect(ann.seen('#lobby-chat-input')).toBeNull();
    expect(ann.seen('#lobby-chat-gate')).toBe(`You've used up today's lobby messages (5). More from ${timeText((day + 1) * 86_400_000, NOON)}`);
  });

  it('in slow mode it says so, counts down, and the player can think again', async () => {
    server.put({ ...filled(1, 1), 'chat/g/h': { s: 1, at: NOON - 10_000, d: utcDay(NOON), dn: 2_000 } });
    const ann = await enter(poster(server, 'ann', 'Ann'));
    expect(ann.seen('#lobby-chat-slow')).toBe('Slow mode: one message every 60 s, for everybody together');
    await ann.post('hello', 1_000);
    expect(ann.seen('#lobby-chat-wait')).toMatch(/^Slow mode: sending in 4\d s$/);
    ann.press('#btn-lobby-chat-cancel');
    await settle(120_000);
    expect([ann.texts(), ann.box.value, ann.seen('#lobby-chat-wait')]).toEqual([['m1'], 'hello', null]);
    await ann.post('hello again', 65_000);
    expect(ann.texts()).toEqual(['m1', 'hello again']);
  });

  it('a post that waits stays in sight when something comes up, and says what it was', async () => {
    server.put({ ...filled(1, 1), 'chat/g/h': { s: 1, at: NOON, d: utcDay(NOON), dn: 2_000 } });
    const ann = await enter(poster(server, 'ann', 'Ann'));
    await ann.post('hello', 1_000);
    server.put({ 'mod/s/ann': { mu: server.now() + 3_600_000, why: '', by: 'mod', at: 1 } });
    await settle();
    expect([ann.seen('#lobby-chat-wait'), ann.seen('#lobby-chat-gate')]).toEqual([expect.stringContaining('Slow mode: sending in'), null]);
    await settle(60_000);
    expect([ann.texts(), ann.seen('#lobby-chat-input'), ann.box.value]).toEqual([['m1'], null, 'hello']);
    expect(ann.seen('#lobby-chat-gate')).toContain("You're muted until");
  });

  it('a guest is told about slow mode only once it can write', async () => {
    server.put({ 'chat/g/h': { s: 0, at: 1, d: utcDay(NOON), dn: 2_000 } });
    const gus = await enter(guest(server, 'gus'));
    expect(gus.seen('#lobby-chat-slow')).toBeNull();
  });
});

describe('the line against fake staff messages', () => {
  it('is said once, under the heading, to guests and accounts, and stays where it is whatever the chat shows', async () => {
    server.put(filled(1, 2));
    const gus = await enter(guest(server, 'gus')); // first: the two share a browser here, and it would remember Ann's account
    const ann = await enter(poster(server, 'ann', 'Ann'));
    for (const { place, find } of [gus, ann]) {
      expect([...place.querySelectorAll('.chatbox-notice')].map((line) => line.textContent)).toEqual(['Staff never ask for your password']);
      expect(find('#lobby-chat-heading').nextElementSibling).toBe(find('#lobby-chat-notice'));
    }
    const line = ann.find('#lobby-chat-notice');
    await ann.post('hello');
    for (const chatRead of ['none', 'accounts', 'all']) {
      server.put({ 'config/flags/chatRead': chatRead });
      await settle();
      expect([ann.seen('#lobby-chat-notice'), gus.seen('#lobby-chat-notice')]).toEqual([STAFF_NOTICE, STAFF_NOTICE]);
      expect(ann.find('#lobby-chat-notice')).toBe(line);
    }
    expect(gus.texts()).toEqual(['m1', 'm2', 'hello']);
  });
});

describe('what there is to read', () => {
  it('the switch: nobody, accounts only, everybody', async () => {
    server.put(filled(1, 2));
    const gus = await enter(guest(server, 'gus')); // first: the two share a browser here, and it would remember Ann's account
    const ann = await enter(poster(server, 'ann', 'Ann'));
    server.put({ 'config/flags/chatRead': 'none' });
    await settle();
    for (const { texts, seen } of [ann, gus]) {
      expect([texts(), seen('#lobby-chat-status'), seen('#lobby-chat-input'), seen('#btn-lobby-chat-gate')]).toEqual([null, 'The chat is closed right now', null, null]);
    }
    server.put({ 'config/flags/chatRead': 'accounts' });
    await settle();
    expect([ann.texts(), ann.seen('#lobby-chat-status')]).toEqual([['m1', 'm2'], null]);
    expect([gus.texts(), gus.seen('#lobby-chat-status')]).toEqual([null, 'Only players with an account can read the chat right now']);
    expect(gus.seen('#btn-lobby-chat-gate')).toBe('Create an account to chat');
    server.put({ 'config/flags/chatRead': 'all' });
    await settle();
    expect(gus.texts()).toEqual(['m1', 'm2']);
  });

  it('a chat that is closed for posts only can be read', async () => {
    server.put(filled(1, 2));
    const ann = await enter(poster(server, 'ann', 'Ann'));
    server.put({ 'config/flags/chat': false });
    await settle();
    expect([ann.texts(), ann.seen('#lobby-chat-input'), ann.seen('#lobby-chat-gate')]).toEqual([['m1', 'm2'], null, 'The chat is closed right now']);
  });

  it('says only that it loads while nothing is known yet', async () => {
    const page = guest(server, 'gus');
    page.setConnected(false);
    const { seen } = await enter(page);
    expect([seen('#lobby-chat-status'), seen('#lobby-chat-input'), seen('#lobby-chat-gate'), seen('#btn-lobby-chat-gate')])
      .toEqual(['Loading the messages…', null, null, null]);
  });

  it('can try again when the messages can\'t be loaded', async () => {
    server.put(filled(1, 2));
    vi.mocked(console.warn).mockImplementation(() => {});
    server.mayRead = (path) => path !== 'chat/g/m';
    const ann = await enter(poster(server, 'ann', 'Ann'));
    expect(ann.seen('#lobby-chat-status')).toBe('Loading the messages…');
    await settle(20_000);
    expect([ann.seen('#lobby-chat-status'), ann.seen('#lobby-chat-input')]).toEqual(['The messages could not be loaded', null]);
    expect(console.warn).toHaveBeenCalledTimes(1);
    vi.mocked(console.warn).mockClear();
    server.mayRead = () => true;
    ann.press('#btn-lobby-chat-retry');
    await settle();
    expect([ann.texts(), ann.seen('#lobby-chat-status'), ann.seen('#btn-lobby-chat-retry'), ann.seen('#lobby-chat-input')]).toEqual([['m1', 'm2'], null, null, '']);
  });
});

describe('downloads', () => {
  it('nothing while the lobby shows another tab', async () => {
    const page = guest(server, 'gus');
    const gus = await enter(page);
    expect(page.listening('chat/g/m')).toBe(1);
    gus.panels.show(new Set(['play', 'players']));
    expect(page.listening('chat/g/m')).toBe(0);
    posts(1);
    gus.panels.show(new Set(['chat']));
    await settle();
    expect(gus.texts()).toEqual(['m1']);
    gus.panels.show(new Set(['play', 'players', 'chat', 'friends'])); // a wide screen: everything at once
    expect(page.listening('chat/g/m')).toBe(1);
  });

  it('nothing for a page that has been hidden for a minute', async () => {
    const page = guest(server, 'gus');
    const gus = await enter(page);
    setHidden(true);
    await settle(HIDDEN_MS - 1_000);
    expect(page.listening('chat/g/m')).toBe(1); // a look at another tab costs nothing
    setHidden(false);
    setHidden(true);
    await settle(HIDDEN_MS);
    expect(page.listening('chat/g/m')).toBe(0);
    posts(1);
    setHidden(false);
    await settle();
    expect([page.listening('chat/g/m'), gus.texts()]).toEqual([1, ['m1']]);
    setHidden(true);
    await settle(IDLE_MS);
    setHidden(false); // that alone says that somebody is there
    expect(page.listening('chat/g/m')).toBe(1);
  });

  it('nothing for a page where nobody does anything for ten minutes, whatever arrives', async () => {
    const page = guest(server, 'gus');
    server.put(filled(1, 10));
    const gus = await enter(page);
    layOut(gus.find('#lobby-chat-log'));
    window.dispatchEvent(new Event('pointermove'));
    for (let minute = 1; minute < 10; minute++) {
      await settle(60_000);
      posts(10 + minute); // the log scrolls by itself
    }
    expect([page.listening('chat/g/m'), gus.seen('#lobby-chat-paused')]).toEqual([1, null]);
    await settle(60_000);
    expect([page.listening('chat/g/m'), gus.seen('#lobby-chat-paused')]).toEqual([0, "Paused while you're away"]);
    posts(20);
    await settle();
    expect(gus.texts()).toHaveLength(19); // still there to read
    window.dispatchEvent(new Event('keydown'));
    await settle();
    expect([page.listening('chat/g/m'), gus.seen('#lobby-chat-paused'), gus.texts()!.at(-1)]).toEqual([1, null, 'm20']);
    await settle(IDLE_MS - 1_000);
    expect(page.listening('chat/g/m')).toBe(1);
  });

  it('nothing after the lobby is closed, whatever the player does', async () => {
    const page = guest(server, 'gus');
    accountOf(page.ctx); // lives as long as the page
    await settle();
    const timers = vi.getTimerCount();
    const gus = await enter(page);
    gus.leave();
    expect(vi.getTimerCount()).toBe(timers);
    window.dispatchEvent(new Event('pointermove'));
    setHidden(true);
    setHidden(false);
    await settle(IDLE_MS + HIDDEN_MS);
    window.dispatchEvent(new Event('pointermove'));
    await settle();
    expect(page.listening('chat/g/m')).toBe(0);
  });
});

describe('what was typed', () => {
  it('is still there when the player comes back to the lobby', async () => {
    const page = poster(server, 'ann', 'Ann');
    const before = await enter(page);
    before.type('half a tho');
    before.leave();
    const now = await enter(page);
    expect(now.box.value).toBe('half a tho');
    expect((await enter(poster(server, 'bob', 'Bob'))).box.value).toBe('');
  });

  it('is called off with the lobby while it waits, and kept', async () => {
    const page = poster(server, 'ann', 'Ann');
    accountOf(page.ctx); // lives as long as the page
    await settle();
    const timers = vi.getTimerCount();
    const before = await enter(page);
    await before.post('one', 500);
    await before.post('two', 500); // it waits for the gap
    expect(before.seen('#btn-lobby-chat-cancel')).toBe('Cancel');
    before.leave();
    await settle(1_000);
    expect(vi.getTimerCount()).toBe(timers);
    const now = await enter(page);
    await settle(5_000);
    expect([now.texts(), now.box.value]).toEqual([['one'], 'two']);
  });

  describe('and is on its way when the player leaves and comes back', () => {
    /** Ann has posted " hello " and is in the lobby again before the server has it. */
    async function leaveAndComeBack() {
      const page = poster(server, 'ann', 'Ann');
      const before = await enter(page);
      page.loseAnswers = 1; // it lands, and the connection goes before anybody hears of it
      before.type(' hello ');
      before.press('#btn-lobby-chat-send');
      await settle();
      before.leave();
      const now = await enter(page);
      expect(now.box.value).toBe(' hello ');
      return { page, now };
    }

    it('is not offered again once it has arrived', async () => {
      const { page, now } = await leaveAndComeBack();
      page.setConnected(true);
      await settle(1_000);
      expect([now.texts(), now.box.value]).toEqual([['hello'], '']);
    });

    it('takes nothing with it that was typed meanwhile', async () => {
      const { page, now } = await leaveAndComeBack();
      now.type('something else');
      page.setConnected(true);
      await settle(1_000);
      expect([now.texts(), now.box.value]).toEqual([['hello'], 'something else']);
      now.leave();
      expect((await enter(page)).box.value).toBe('something else');
    });
  });
});

describe('actions on a message', () => {
  it('each feature gets the message as it is stored, and the chat does what it says', async () => {
    server.put({ ...filled(1, 45), 'chat/g/m/k26': message(26, MARKUP, 'eve', 'Eve') });
    let chat: ChatHandle;
    let staff = false;
    const [asked, dispose] = [vi.fn(), vi.fn()];
    const feature: MessageActions = {
      id: 'staff',
      open: (ctx, handle) => {
        expect(ctx.uid).toBe('gus');
        chat = handle;
        return {
          actionsFor: (m: ChatMessage) => (staff ? [{ id: 'delete', label: 'Delete', run: () => asked(m) }] : []),
          dispose,
        };
      },
    };
    const gus = await enter(guest(server, 'gus'), { actions: [feature] });
    gus.press('#btn-lobby-chat-log-older');
    await settle();
    expect(gus.place.querySelectorAll('.chatlog-more')).toHaveLength(0);
    staff = true;
    chat!.changed();
    const row = gus.find('.chatlog-row[data-s="26"]');
    row.querySelector<HTMLButtonElement>('.chatlog-more')!.click();
    row.querySelector<HTMLButtonElement>('[data-action="delete"]')!.click();
    // `staff` is the stored badge (`st`) as the chat shows it: Eve's message has none.
    expect(asked).toHaveBeenCalledExactlyOnceWith({ chat: 'lobby', s: 26, by: 'eve', name: 'Eve', text: MARKUP, at: NOON - 60_000 + 26, staff: false });

    expect(gus.texts()).toContain('m10');
    chat!.removed(10);
    expect(gus.texts()).not.toContain('m10');
    expect(gus.texts()).toHaveLength(39);
    gus.leave();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
