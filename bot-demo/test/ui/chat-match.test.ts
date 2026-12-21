// @vitest-environment happy-dom
// MatchChat.ts, the chat of a match on screen, in the match screen's own chrome and on the fake
// database of chat-fakes.ts: who can say what, how the other player hears of it, where it sits, and
// that the board never hears a key that was pressed in it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OnlineMatchController } from '../../src/match/online/OnlineMatchController';
import type { OnlineMatchSession } from '../../src/match/online/session';
import { accountOf } from '../../src/net/account';
import type { MatchMeta } from '../../src/net/contract';
import { EMOTES } from '../../src/net/social-contract';
import { MatchChrome } from '../../src/screens/match/chrome';
import { BUBBLE_MS, EMOTE_WORDS, matchChat, matchChatOver, placeChat, type MatchChatOptions } from '../../src/ui/MatchChat';
import { PREMIUM_TEXT } from '../../src/ui/premium';
import { FakeServer, chatConfig, chatRules, guest, poster, premium, settle, type FakePage } from '../net/chat-fakes';
import { MID } from '../screens/lobby-fakes';
import { LONG_WORD, MARKUP, TURNED, TURNED_SHOWN, UNSEEN, nothingRan, pressKey, tap } from './chat-fixtures';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const NAMES: Record<string, string> = { ann: 'Ann', gus: 'Guest-2042' };
const ROOM = `mchat/${MID}`;

type SessionPhase = OnlineMatchSession['phase'];

let server: FakeServer;
let meta: MatchMeta;
let open: MatchChrome[] = [];
/** The board's keys: what GameScreen would hear. */
const boardHears = vi.fn((event: KeyboardEvent) => event.code);

interface Opened {
  readonly phase?: SessionPhase;
  readonly name?: string;
  readonly options?: MatchChatOptions;
}
/** The match on this page's screen, with the chat in it. */
async function enter(page: FakePage, opened?: Opened) {
  const shown = mount(page, opened);
  await settle();
  return shown;
}
function mount(page: FakePage, { phase = 'playing', name = NAMES[page.uid === 'ann' ? 'gus' : 'ann'], options }: Opened = {}) {
  const listeners = new Set<() => void>();
  const session = {
    mid: MID, phase, viewerUid: page.uid, meta: () => meta, opponent: { uid: page.uid === 'ann' ? 'gus' : 'ann', name },
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const items = options
    ? [{ ...matchChat, mount: placed('side') }, { ...matchChatOver, mount: placed('result') }]
    : [matchChat, matchChatOver];
  function placed(slot: 'side' | 'result') {
    return (ctx: Parameters<typeof placeChat>[0]) => placeChat(ctx, slot, options);
  }
  const chrome = new MatchChrome(items, {
    ...page.ctx, session: session as unknown as OnlineMatchSession, controller: {} as OnlineMatchController, resilience: () => null,
  });
  open.push(chrome);
  const place = document.createElement('div');
  place.append(...chrome.mount());
  document.body.append(place);
  const find = <T extends HTMLElement>(selector: string) => {
    const found = place.querySelector<T>(selector);
    if (!found) throw new Error(`there is no ${selector}`);
    return found;
  };
  /** Its text, or null when it is hidden. */
  const seen = (selector: string) => (find(selector).closest('[hidden]') ? null : find(selector).textContent);
  const box = find<HTMLInputElement>('#match-chat-input');
  return {
    session, place, find, seen, box, chrome,
    go(next: SessionPhase) {
      session.phase = next;
      for (const listener of [...listeners]) listener();
    },
    toggle: () => tap(find('#btn-match-chat')),
    texts: () => (find('#match-chat-panel').hidden ? null : [...place.querySelectorAll('.chatlog-text')].map((text) => text.textContent)),
    bubble: () => find('#match-chat-bubble').textContent,
    type(text: string) {
      box.value = text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
    },
    async send(text: string) {
      this.type(text);
      find('#match-chat-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle(2_000);
    },
    async emote(emote: string) {
      tap(find(`[data-emote="${emote}"]`));
      await settle(2_000);
    },
    leave() {
      chrome.dispose();
      place.remove();
    },
  };
}
/** Ann, with an account and premium, and Gus, a guest, each on a page of their own. */
async function annAndGus() {
  const pages = { ann: poster(server, 'ann', 'Ann'), gus: guest(server, 'gus') };
  premium(server, 'ann');
  return { pages, gus: await enter(pages.gus), ann: await enter(pages.ann) };
}
/** The other player, who isn't on a page of the test, says something. */
function says(by: string, s: number, t: string): void {
  server.put({ [`${ROOM}/h`]: { s, by, at: server.now() }, [`${ROOM}/m/k${s % 32}`]: { s, by, t, at: server.now() } });
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn');
  server = new FakeServer();
  meta = { a: 'ann', b: 'gus', mode: 'casual', v: 2, at: server.now() - 60_000 };
  server.put({ ...chatConfig(), [`matches/${MID}/meta`]: meta });
  server.rule = chatRules();
  boardHears.mockClear();
  document.addEventListener('keydown', boardHears);
});
afterEach(() => {
  document.removeEventListener('keydown', boardHears);
  for (const chrome of open.splice(0)) chrome.dispose();
  for (const page of server.pages) accountOf(page.ctx).stop();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('talking', () => {
  it('an account types, a guest answers with an emote', async () => {
    const { ann, gus } = await annAndGus();
    ann.toggle();
    await ann.send(' good luck ');
    expect([ann.texts(), ann.box.value]).toEqual([['good luck'], '']);
    expect([gus.bubble(), gus.seen('.matchchat-count')]).toEqual(['Ann: good luck', '1']);
    gus.toggle();
    expect([gus.texts(), gus.bubble(), gus.seen('.matchchat-count')]).toEqual([['good luck'], '', null]);

    await gus.emote('ty');
    expect(ann.texts()).toEqual(['good luck', 'Thanks']);
    expect([...ann.place.querySelectorAll('.chatlog-name')].map((name) => name.textContent)).toEqual(['You', 'Guest-2042']);
    expect([ann.bubble(), ann.seen('.matchchat-count')]).toEqual(['', null]); // it is open, so it isn't news
  });

  it('everybody has the twelve emotes; typing takes an account', async () => {
    const { gus, ann } = await annAndGus();
    gus.toggle();
    ann.toggle();
    for (const { find } of [gus, ann]) {
      expect([...find('#match-chat-emotes').children].map((button) => button.textContent)).toEqual(EMOTES.map((emote) => EMOTE_WORDS[emote]));
    }
    expect([gus.seen('#match-chat-input'), gus.seen('#match-chat-hint')]).toEqual([null, 'Create an account to type messages']);
    expect([ann.seen('#match-chat-input'), ann.seen('#match-chat-hint')]).toEqual(['', null]);
  });

  it('what is said stays beside the button for a while, and the count until it is read', async () => {
    const { gus } = await annAndGus();
    says('ann', 1, ':gl:');
    await settle(BUBBLE_MS - 1_000);
    expect(gus.bubble()).toBe('Ann: Good luck');
    says('ann', 2, 'have fun');
    await settle(BUBBLE_MS - 1_000);
    expect([gus.bubble(), gus.seen('.matchchat-count'), gus.find('#btn-match-chat').getAttribute('aria-label')]).toEqual(['Ann: have fun', '2', 'Chat, 2 new']);
    await settle(1_100);
    expect([gus.bubble(), gus.seen('.matchchat-count')]).toEqual(['', '2']);
    gus.toggle();
    expect([gus.texts(), gus.seen('.matchchat-count')]).toEqual([['Good luck', 'have fun'], null]);
  });

  it('what was said before the screen opened is no news', async () => {
    says('ann', 1, 'hello?');
    const gus = await enter(guest(server, 'gus'));
    expect([gus.bubble(), gus.seen('.matchchat-count')]).toEqual(['', null]);
    gus.toggle();
    expect(gus.texts()).toEqual(['hello?']);
  });

  it('what people write stays text, in the bubble, in the list and in the name', async () => {
    const gus = await enter(guest(server, 'gus'), { name: MARKUP + TURNED });
    for (const [i, [text, shown]] of [[MARKUP, MARKUP], [TURNED, TURNED_SHOWN], [UNSEEN, '(empty)'], [LONG_WORD, LONG_WORD]].entries()) {
      says('ann', i + 1, text);
      await settle();
      expect(gus.bubble()).toBe(`${MARKUP}${TURNED_SHOWN}: ${shown}`);
      expect(gus.find('#match-chat-bubble bdi').textContent).toBe(shown); // whichever way it runs, the name stays where it is
    }
    gus.toggle();
    expect(gus.texts()).toEqual([MARKUP, TURNED_SHOWN, '(empty)', LONG_WORD]);
    nothingRan(document);
  });

  it('one at a time: the pressed emote is marked, and the others wait', async () => {
    const { gus, ann } = await annAndGus();
    ann.toggle();
    gus.toggle();
    const states = () => [...gus.place.querySelectorAll('[data-emote]')].map((button) => `${button.getAttribute('aria-disabled')} ${button.classList.contains('is-sending')}`);
    tap(gus.find('[data-emote="gg"]'));
    tap(gus.find('[data-emote="wp"]'));
    expect([states()[0], states()[3]]).toEqual(['true true', 'true false']);
    await settle(2_000);
    expect([ann.texts(), states()[0]]).toEqual([['Good game'], 'false false']);
  });

  it('an emote leaves the box and what is in it alone', async () => {
    const { ann } = await annAndGus();
    ann.toggle();
    ann.type('half a tho');
    tap(ann.find('[data-emote="hmm"]'));
    ann.type('half a thought');
    expect([ann.box.readOnly, ann.find<HTMLButtonElement>('#btn-match-chat-send').disabled]).toEqual([false, false]);
    await settle(2_000);
    expect([ann.texts(), ann.box.value, ann.seen('#match-chat-note')]).toEqual([['Hmm…'], 'half a thought', '']);
  });

  it('a message that waits stays in sight, whatever comes up, and can be called off', async () => {
    server.put(chatConfig({ mchatMs: 30_000 }));
    const { ann } = await annAndGus();
    ann.toggle();
    await ann.send('one');
    await ann.send('two');
    expect(ann.seen('#match-chat-wait')).toMatch(/^Sending in 2\d s$/);
    server.put({ 'mod/s/ann': { mu: server.now() + 3_600_000, why: '', by: 'mod', at: 1 } });
    await settle();
    expect([ann.seen('#match-chat-input'), ann.seen('#match-chat-hint')]).toEqual(['', null]);
    tap(ann.find('#btn-match-chat-cancel'));
    await settle(); // at once, and not at the end of the wait
    expect([ann.seen('#match-chat-input'), ann.box.value]).toEqual([null, 'two']);
    await settle(40_000);
    expect(ann.texts()).toEqual(['one']);
    expect(ann.seen('#match-chat-hint')).toContain("You're muted until");
  });

  it('says so when the connection goes while a message is on its way', async () => {
    const { pages, ann, gus } = await annAndGus();
    ann.toggle();
    gus.toggle();
    pages.ann.loseAnswers = 1; // it lands, and the connection goes before anybody hears of it
    await ann.send('still there?');
    expect(ann.seen('#match-chat-wait')).toBe('The connection is gone. Once it is back, you will see whether this was sent');
    pages.ann.setConnected(true);
    await settle(1_000);
    expect([ann.texts(), ann.box.value, gus.texts()]).toEqual([['still there?'], '', ['still there?']]);
  });

  it('without premium an account has the emotes and a lock, whose Premium button says what premium is in place', async () => {
    const page = poster(server, 'ann', 'Ann');
    const ann = await enter(page);
    ann.toggle();
    expect([ann.seen('#match-chat-input'), ann.seen('#match-chat-hint'), ann.seen('#match-chat-lock .matchchat-lock-text')]).toEqual([null, null, PREMIUM_TEXT.lock]);
    const button = ann.find('#btn-match-chat-premium');
    expect([button.textContent, button.getAttribute('aria-expanded'), ann.seen('#match-chat-premium')]).toEqual([PREMIUM_TEXT.button, 'false', null]);
    tap(button);
    expect([button.getAttribute('aria-expanded'), ann.seen('#match-chat-premium-info-state'), ann.seen('#match-chat-premium .premium-how')])
      .toEqual(['true', PREMIUM_TEXT.none, ` ${PREMIUM_TEXT.how}`]);
    expect(page.navigate).not.toHaveBeenCalled(); // the match stays
    await ann.emote('gg');
    expect(ann.texts()).toEqual([EMOTE_WORDS.gg]);
    premium(server, 'ann');
    await settle();
    expect([ann.seen('#match-chat-input'), ann.seen('#match-chat-lock'), ann.find('#match-chat-premium').hidden]).toEqual(['', null, true]);
    await ann.send('now I can');
    expect(ann.texts()).toEqual([EMOTE_WORDS.gg, 'now I can']);
  });

  it('asks for nothing while it finds out what the player needs', async () => {
    const page = poster(server, 'ann', 'Ann');
    premium(server, 'ann');
    (await enter(page)).leave(); // the page knows /config and the account by now
    const ann = mount(page);
    ann.toggle();
    expect([ann.seen('#match-chat-input'), ann.seen('#match-chat-hint'), ann.seen('#match-chat-emotes')]).toEqual([null, null, expect.any(String)]);
    await settle();
    expect(ann.seen('#match-chat-input')).toBe('');
  });

  it('says so when an emote was refused, until the next one', async () => {
    const { gus } = await annAndGus();
    gus.toggle();
    server.rule = () => false;
    await gus.emote('gg');
    expect([gus.texts(), gus.find('#match-chat-status').textContent]).toEqual([[], "Couldn't send"]);
    server.rule = chatRules();
    await gus.emote('gg');
    expect([gus.texts(), gus.find('#match-chat-status').textContent]).toEqual([['Good game'], '']);
  });

  it('is over some hours after the match began, and can still be read', async () => {
    const { ann } = await annAndGus();
    ann.toggle();
    await ann.send('good game');
    await settle(21_600_000);
    expect([ann.texts(), ann.seen('#match-chat-hint'), ann.seen('#match-chat-input'), ann.seen('#match-chat-emotes')]).toEqual([['good game'], 'The chat of this match is over', null, null]);
  });

  it('goes away when it can\'t be read at all', async () => {
    vi.mocked(console.warn).mockImplementation(() => {});
    server.mayRead = (path) => path !== ROOM;
    const gus = await enter(guest(server, 'gus'));
    expect(gus.seen('#btn-match-chat')).toBe('Chat');
    await settle(20_000);
    expect(gus.seen('#btn-match-chat')).toBeNull();
    expect(console.warn).toHaveBeenCalledTimes(1);
    vi.mocked(console.warn).mockClear();
  });
});

describe('muting', () => {
  it('hides what the opponent has said and says, on this device, until it is switched off', async () => {
    const { pages, ann, gus } = await annAndGus();
    says('ann', 1, 'you are bad at this');
    await settle();
    expect(gus.bubble()).toContain('bad');
    gus.toggle();
    expect(gus.find('#btn-match-chat-mute').textContent).toBe("Mute this opponent's messages");
    gus.toggle();
    says('ann', 2, 'really bad');
    await settle();
    gus.toggle();
    tap(gus.find('#btn-match-chat-mute'));
    expect([gus.texts(), gus.find('#btn-match-chat-mute').textContent]).toEqual([[], "Show this opponent's messages"]);
    gus.toggle();
    says('ann', 3, 'hello?');
    await settle();
    expect([gus.bubble(), gus.seen('.matchchat-count')]).toEqual(['', null]);
    gus.toggle();
    await gus.emote('gg'); // the other one still hears
    expect(ann.bubble()).toBe('Guest-2042: Good game');
    expect(gus.texts()).toEqual(['Good game']);

    gus.leave();
    const again = await enter(pages.gus);
    again.toggle();
    expect(again.texts()).toEqual(['Good game']);
    tap(again.find('#btn-match-chat-mute'));
    expect(again.texts()).toEqual(['you are bad at this', 'really bad', 'hello?', 'Good game']);
  });

  it('tells nobody', async () => {
    const { gus, pages } = await annAndGus();
    gus.toggle();
    tap(gus.find('#btn-match-chat-mute'));
    await settle();
    expect(pages.gus.log.filter((entry) => /^(?:update|set|remove)/.test(entry))).toEqual([]);
  });
});

describe('the keyboard', () => {
  it('no key pressed in the chat reaches the board', async () => {
    const { ann } = await annAndGus();
    ann.toggle();
    expect(document.activeElement).toBe(ann.box);
    for (const key of [' ', 'a', 'Enter']) pressKey(key);
    ann.find('[data-emote="gg"]').focus();
    pressKey(' ');
    expect(boardHears).not.toHaveBeenCalled();
  });

  it('a button that was clicked gives the keyboard back, so Space still passes', async () => {
    const { gus } = await annAndGus();
    gus.toggle();
    expect(document.activeElement).toBe(document.body); // a guest has nothing to type in
    await gus.emote('gg');
    expect(document.activeElement).toBe(document.body);
    pressKey(' ');
    expect(boardHears.mock.results.map(({ value }) => value)).toEqual(['Space']);
  });

  it('Escape closes the chat and gives the keyboard back, and so does its button', async () => {
    const { ann } = await annAndGus();
    for (const close of [() => pressKey('Escape'), () => ann.toggle()]) {
      ann.toggle();
      ann.box.focus();
      close();
      expect([ann.texts(), document.activeElement]).toEqual([null, document.body]);
    }
    expect(ann.find('#btn-match-chat').getAttribute('aria-expanded')).toBe('false');
  });

  it('who opens it with the keyboard goes on with the keyboard', async () => {
    const { ann, gus } = await annAndGus();
    const pressed = (button: HTMLElement) => {
      button.focus();
      button.click(); // as Enter does it: detail is 0
    };
    pressed(ann.find('#btn-match-chat'));
    expect(document.activeElement).toBe(ann.box);
    pressed(gus.find('#btn-match-chat'));
    expect(document.activeElement).toBe(gus.find('[data-emote="gg"]'));
    pressed(gus.find('[data-emote="wp"]'));
    expect(document.activeElement).toBe(gus.find('[data-emote="wp"]'));
  });

  it('on a touch screen the keyboard stays away until the box is touched', async () => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({ matches: query === '(pointer: coarse)' }) as MediaQueryList);
    const { ann } = await annAndGus();
    ann.toggle();
    expect(document.activeElement).toBe(document.body);
  });
});

describe('where it is', () => {
  it('over the dialogs before and after the match, under them while it is played, with all that is in it', async () => {
    const page = poster(server, 'ann', 'Ann');
    premium(server, 'ann');
    const ann = await enter(page, { phase: 'picking' });
    const place = () => ann.find('#match-chat').parentElement!.className;
    expect(place()).toBe('matchchat-place is-result');
    ann.toggle();
    ann.type('good lu');
    ann.go('playing');
    expect([place(), ann.box.value, document.activeElement]).toEqual(['matchchat-place is-side', 'good lu', ann.box]);
    ann.go('ended');
    expect([place(), ann.box.value, document.activeElement]).toEqual(['matchchat-place is-result', 'good lu', ann.box]);
    expect(page.listening(ROOM)).toBe(1);
    expect(document.querySelectorAll('#match-chat')).toHaveLength(1);
  });

  it('ends above the hand while there is one to play from', async () => {
    const hand = document.createElement('div');
    hand.id = 'hand-area';
    document.body.append(hand);
    const { ann } = await annAndGus();
    const at = (element: Element, top: number) => void vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({ top } as DOMRect);
    const panel = ann.find('#match-chat-panel');
    at(panel, 120);
    at(hand, 560);
    ann.toggle();
    expect(panel.style.maxHeight).toBe('432px');
    at(hand, 500);
    window.dispatchEvent(new Event('resize'));
    expect(panel.style.maxHeight).toBe('372px');
    ann.go('ended');
    expect(panel.style.maxHeight).toBe(`${window.innerHeight - 8 - 120}px`);
  });

  it('stays where it still has a place, and begins anew when the match is opened again', async () => {
    const page = guest(server, 'gus');
    const { chrome, session, leave } = await enter(page);
    chrome.dispose();
    const places = (['side', 'result'] as const).map((slot) => placeChat({ ...page.ctx, session, viewerUid: 'gus' } as unknown as Parameters<typeof placeChat>[0], slot));
    const [side, result] = places;
    side.update!();
    side.dispose();
    result.update!();
    await settle();
    expect(result.el!.querySelector('#match-chat')).not.toBeNull();
    expect(page.listening(ROOM)).toBe(1);
    result.dispose();
    expect(page.listening(ROOM)).toBe(0);
    leave();
  });

  it('leaves nothing behind', async () => {
    const page = poster(server, 'ann', 'Ann');
    accountOf(page.ctx); // lives as long as the page
    await settle();
    const timers = vi.getTimerCount();
    const [added, removed] = [vi.spyOn(window, 'addEventListener'), vi.spyOn(window, 'removeEventListener')];
    const ann = await enter(page);
    ann.toggle();
    await ann.send('one');
    await ann.send('two');
    ann.type('three');
    ann.find('#match-chat-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    ann.toggle();
    says('gus', 3, ':hi:');
    await settle(40);
    expect(ann.bubble()).toContain('Hi!');
    ann.leave();
    await settle(2_000); // what waited is called off; the bubble's time isn't over yet
    expect([page.listening(ROOM), page.listening('mod/s/ann'), vi.getTimerCount()]).toEqual([0, 0, timers]);
    expect(removed.mock.calls.map(([, listener]) => listener)).toEqual(expect.arrayContaining(added.mock.calls.map(([, listener]) => listener)));
    expect(document.querySelector('#match-chat')).toBeNull();
  });
});

describe('actions on a message', () => {
  it('each feature gets the message as it is stored, with its match', async () => {
    const asked = vi.fn();
    const dispose = vi.fn();
    const actions = [{ id: 'reports', open: () => ({ dispose, actionsFor: (message: { by: string }) => (message.by === 'ann' ? [{ id: 'report', label: 'Report', run: () => asked(message) }] : []) }) }];
    const gus = await enter(guest(server, 'gus'), { options: { actions } });
    says('ann', 1, MARKUP);
    await settle();
    gus.toggle();
    await gus.emote('hmm');
    expect(gus.place.querySelectorAll('.chatlog-more')).toHaveLength(1);
    tap(gus.find('.chatlog-more'));
    tap(gus.find('[data-action="report"]'));
    expect(asked).toHaveBeenCalledExactlyOnceWith({ chat: 'match', mid: MID, s: 1, by: 'ann', name: 'Ann', text: MARKUP, at: expect.any(Number) });
    gus.leave();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
