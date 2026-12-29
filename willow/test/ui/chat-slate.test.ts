// @vitest-environment happy-dom
// The chat of a match while the match is being played, at the player's ritual zone (ui/ChatSlate.ts and ui/MatchChat.ts):
// what stands in the zone and for how long, and what the tab beside it does. The board is a stand-in with nothing but the
// zone; what the real one does with the slate is in test/screens/ritual-slate.test.ts, and what the chat does everywhere
// in chat-match.test.ts. How large the words are is seen in the browser (test/e2e/board).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OnlineMatchController } from '../../src/match/online/OnlineMatchController';
import type { OnlineMatchSession } from '../../src/match/online/session';
import { accountOf } from '../../src/net/account';
import type { MatchMeta } from '../../src/net/contract';
import { MatchChrome, type MatchBoard } from '../../src/screens/match/chrome';
import { BUBBLE_MS, matchChat, matchChatOver } from '../../src/ui/MatchChat';
import { FakeServer, chatConfig, chatRules, guest, poster, premium, settle, type FakePage } from '../net/chat-fakes';
import { MID } from '../screens/lobby-fakes';
import { MARKUP, TURNED, TURNED_SHOWN, nothingRan, pressKey, tap } from './chat-fixtures';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const ROOM = `mchat/${MID}`;

let server: FakeServer;
let meta: MatchMeta;
let open: MatchChrome[] = [];

/** The match on this page's screen, with the chat, and a board that has a ritual zone. */
async function enter(page: FakePage, name = page.uid === 'ann' ? 'Gus' : 'Ann') {
  const listeners = new Set<() => void>();
  const session = {
    mid: MID, phase: 'playing' as OnlineMatchSession['phase'], viewerUid: page.uid, meta: () => meta, opponent: { uid: page.uid === 'ann' ? 'gus' : 'ann', name },
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const zone = document.createElement('div');
  zone.id = 'ritual-zone';
  const board: MatchBoard = { layInRitualZone: (slate) => zone.replaceChildren(...(slate ? [slate] : [])) };
  const chrome = new MatchChrome([matchChat, matchChatOver], {
    ...page.ctx, session: session as unknown as OnlineMatchSession, controller: {} as OnlineMatchController, board, resilience: () => null,
  });
  open.push(chrome);
  const place = document.createElement('div');
  place.append(zone, ...chrome.mount());
  document.body.append(place);
  await settle();
  const find = <T extends HTMLElement>(selector: string) => place.querySelector<T>(selector)!;
  return {
    place, zone, find, chrome,
    /** What stands in the zone, the oldest first: who said it, and what. */
    lines: () => [...zone.querySelectorAll('.slate-line')].map((line) => [line.querySelector('.slate-name')!.textContent, line.querySelector('.slate-words')!.textContent]),
    /** Whose words are getting smaller there. */
    going: () => [...zone.querySelectorAll('.slate-line.is-going .slate-name')].map((name) => name.textContent),
    under: () => (find('.slate-note').hidden ? null : find('.slate-note').textContent),
    count: () => (find('.matchchat-count').hidden ? null : find('.matchchat-count').textContent),
    face: () => (find('#match-chat-panel').hidden ? null : find('#match-chat-panel').dataset.face),
    aloud: () => find('#match-chat-bubble').textContent,
    toggle: () => tap(find('#btn-match-chat')),
    emote: (emote: string) => tap(find(`[data-emote="${emote}"]`)),
    go(next: OnlineMatchSession['phase']) {
      session.phase = next;
      for (const listener of [...listeners]) listener();
    },
  };
}
/** So long an emote or a word stands in the zone: four seconds and a little for every letter. Then it goes, in GOES ms. */
const stands = (words: string): number => 4_000 + 40 * words.length;
const GOES = 1_200;
/** Until what was just said has come up in the zone, and not a moment longer. */
async function comes(gus: { lines(): unknown[] }): Promise<void> {
  const before = gus.lines().length;
  for (let ms = 0; ms < 1_000 && gus.lines().length === before; ms += 1) await settle(1);
}
/** The page goes out of sight, or comes back. */
function hidden(on: boolean): void {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(on);
  document.dispatchEvent(new Event('visibilitychange'));
}
/** The other player, who isn't on a page of the test, says something. */
function says(by: string, s: number, t: string): void {
  server.put({ [`${ROOM}/h`]: { s, by, at: server.now() }, [`${ROOM}/m/k${s % 32}`]: { s, by, t, at: server.now() } });
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  server = new FakeServer();
  meta = { a: 'ann', b: 'gus', mode: 'casual', v: 2, at: server.now() - 60_000 };
  server.put({ ...chatConfig(), [`matches/${MID}/meta`]: meta });
  server.rule = chatRules();
});
afterEach(() => {
  for (const chrome of open.splice(0)) chrome.dispose();
  for (const page of server.pages) accountOf(page.ctx).stop();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('what stands in the ritual zone', () => {
  it('both players\' words, the newest at the foot, each for a few seconds; then it gets smaller and is gone', async () => {
    const gus = await enter(guest(server, 'gus'));
    expect(gus.lines()).toEqual([]);
    says('ann', 1, ':gg:');
    await comes(gus);
    await settle(1_500);
    says('gus', 2, ':ty:');
    await settle(500);
    expect([gus.lines(), gus.going()]).toEqual([[['Ann', 'Good game'], ['You', 'Thanks']], []]);
    expect([...gus.zone.querySelectorAll('.slate-line')].map(({ className }) => className)).toEqual(['slate-line is-theirs is-emote', 'slate-line is-mine is-emote']);
    await settle(stands('Good game') - 2_000 - 1);
    expect(gus.going()).toEqual([]);
    await settle(1);
    expect([gus.lines().length, gus.going()]).toEqual([2, ['Ann']]);
    await settle(GOES);
    expect([gus.lines(), gus.going()]).toEqual([[['You', 'Thanks']], []]);
    await settle(10_000);
    expect([gus.lines(), gus.zone.querySelectorAll('.slate').length]).toEqual([[], 1]);
  });

  it('the longer the words, the longer they stand, up to eight seconds; nothing goes before what was said before it', async () => {
    const gus = await enter(guest(server, 'gus'));
    says('ann', 1, 'x'.repeat(160));
    await comes(gus);
    says('ann', 2, ':hi:');
    await settle(1_000);
    await settle(7_000 - 1);
    expect([gus.lines().length, gus.going()]).toEqual([2, []]);
    await settle(1);
    expect(gus.going()).toEqual(['Ann', 'Ann']);
    await settle(GOES);
    expect(gus.lines()).toEqual([]);
  });

  it('what is already going goes on, with something new under it', async () => {
    const gus = await enter(guest(server, 'gus'));
    says('ann', 1, ':hi:');
    await settle();
    await settle(stands('Hi!') + 200);
    const going = gus.zone.querySelector('.slate-line');
    says('ann', 2, ':gl:');
    await settle();
    expect([gus.lines(), gus.going(), gus.zone.querySelector('.slate-line') === going]).toEqual([[['Ann', 'Hi!'], ['Ann', 'Good luck']], ['Ann'], true]);
    await settle(GOES);
    expect(gus.lines()).toEqual([['Ann', 'Good luck']]);
  });

  it('with the animations off it stands as long, and is gone at once', async () => {
    localStorage.setItem('scape.motion.v1', 'off');
    const gus = await enter(guest(server, 'gus'));
    says('ann', 1, ':hi:');
    await comes(gus);
    await settle(stands('Hi!') - 1);
    expect(gus.lines()).toHaveLength(1);
    await settle(1);
    expect(gus.lines()).toEqual([]);
  });

  it('no time goes by while the page is out of sight', async () => {
    const gus = await enter(guest(server, 'gus'));
    says('ann', 1, ':hi:');
    await comes(gus);
    await settle(1_000);
    hidden(true);
    await settle(60_000);
    says('ann', 2, ':gl:');
    await settle(60_000);
    expect([gus.lines().length, gus.going()]).toEqual([2, []]);
    hidden(false);
    await settle(stands('Hi!') - 1_000 - 1);
    expect(gus.going()).toEqual([]);
    await settle(1);
    expect([gus.lines().length, gus.going()]).toEqual([2, ['Ann']]);
    await settle(10_000);
    expect(gus.lines()).toEqual([]);
  });

  it('what was said before the screen was opened doesn\'t come up, and of what comes then no more than six at once', async () => {
    for (let s = 1; s <= 3; s += 1) says(s % 2 ? 'ann' : 'gus', s, `word ${s}`);
    const gus = await enter(guest(server, 'gus'));
    expect([gus.lines(), gus.count()]).toEqual([[], null]);
    for (let s = 4; s <= 11; s += 1) {
      says(s % 2 ? 'ann' : 'gus', s, `word ${s}`);
      await settle();
    }
    expect(gus.lines().map(([, words]) => words)).toEqual([6, 7, 8, 9, 10, 11].map((s) => `word ${s}`));
    gus.toggle();
    tap(gus.find('#btn-match-chat-turn'));
    expect(gus.find('#match-chat-log').textContent, 'all of it is in the list').toContain('word 1');
  });

  it('text and nothing else, the name as well', async () => {
    const gus = await enter(guest(server, 'gus'), MARKUP + TURNED);
    says('ann', 1, TURNED + MARKUP);
    await settle();
    expect(gus.lines()).toEqual([[MARKUP + TURNED_SHOWN, TURNED_SHOWN + MARKUP]]);
    nothingRan(document);
  });

  it('nothing in it is there for a press or a screen reader: that is the zone\'s and the status line\'s', async () => {
    const gus = await enter(guest(server, 'gus'));
    says('ann', 1, ':gg:');
    await settle();
    expect([gus.zone.firstElementChild!.getAttribute('aria-hidden'), gus.zone.querySelectorAll('button, a, input, [tabindex]').length]).toEqual(['true', 0]);
    expect(gus.aloud()).toBe('Ann: Good game');
    expect(gus.find('#match-chat-bubble').getAttribute('role')).toBe('status');
  });

  it('a muted player\'s words go at once, one\'s own stay, and it is said there; unmuted, only what is said from then on comes up', async () => {
    const gus = await enter(guest(server, 'gus'));
    says('ann', 1, 'you are bad at this');
    await settle();
    says('gus', 2, ':ty:');
    await settle();
    gus.toggle();
    tap(gus.find('#btn-match-chat-mute'));
    expect([gus.lines(), gus.under()]).toEqual([[['You', 'Thanks']], 'Ann is muted']);
    says('ann', 3, 'hello?');
    await settle();
    expect([gus.lines(), gus.count(), gus.aloud()]).toEqual([[['You', 'Thanks']], null, '']);
    await settle(20_000);
    expect([gus.lines(), gus.under()]).toEqual([[], 'Ann is muted']);
    tap(gus.find('#btn-match-chat-mute'));
    expect([gus.lines(), gus.under()]).toEqual([[], null]);
    says('ann', 4, 'sorry');
    await settle();
    expect(gus.lines()).toEqual([['Ann', 'sorry']]);
  });
});

describe('the tab beside it', () => {
  it('one press brings the emotes, one press sends one: it stands there at once, and the emotes are gone', async () => {
    const gus = await enter(guest(server, 'gus'));
    gus.toggle();
    expect(gus.face()).toBe('quick');
    gus.emote('gl');
    expect([gus.lines(), gus.face()]).toEqual([[['You', 'Good luck']], null]);
    expect(gus.zone.querySelectorAll('.is-on-its-way')).toHaveLength(1);
    await settle(2_000);
    expect([gus.lines(), gus.zone.querySelectorAll('.is-on-its-way').length]).toEqual([[['You', 'Good luck']], 0]);
    await settle(10_000);
    expect(gus.lines()).toEqual([]);
  });

  it('one that is still on its way stands there until it has arrived, and then as long as every other', async () => {
    const page = guest(server, 'gus');
    const gus = await enter(page);
    page.loseAnswers = 1; // the connection goes with it on the way
    gus.toggle();
    gus.emote('gl');
    await settle(30_000);
    expect(gus.zone.querySelectorAll('.is-on-its-way')).toHaveLength(1);
    page.setConnected(true);
    await settle(1_000);
    expect([gus.lines(), gus.zone.querySelectorAll('.is-on-its-way').length, gus.going()]).toEqual([[['You', 'Good luck']], 0, []]);
    await settle(10_000);
    expect(gus.lines()).toEqual([]);
  });

  it('where the emotes come out over the tab, a quick second tap on the same spot puts them away; a later one is the emote\'s', async () => {
    const gus = await enter(guest(server, 'gus'));
    gus.find('#btn-match-chat').getBoundingClientRect = () => new DOMRect(231, 300, 44, 69);
    const at = (y: number) => gus.find('[data-emote="hi"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX: 253, clientY: y }));
    gus.toggle();
    await settle(300);
    at(334);
    expect([gus.face(), gus.lines()]).toEqual([null, []]);
    gus.toggle();
    await settle(700);
    at(334);
    expect([gus.face(), gus.lines()]).toEqual([null, [['You', 'Hi!']]]);
    await settle(20_000);
    gus.toggle();
    at(400); // at once, but not where the tab is
    expect([gus.face(), gus.lines()]).toEqual([null, [['You', 'Hi!']]]);
  });

  it('while one is on its way, a press on another one does nothing', async () => {
    const gus = await enter(guest(server, 'gus'));
    gus.toggle();
    gus.emote('gl');
    gus.toggle();
    gus.emote('hf');
    expect([gus.lines(), gus.face()]).toEqual([[['You', 'Good luck']], 'quick']);
  });

  it('a refused one goes, and the zone says why for a while', async () => {
    const gus = await enter(guest(server, 'gus'));
    server.rule = () => false;
    gus.toggle();
    gus.emote('gg');
    await settle(2_000);
    expect([gus.lines(), gus.under(), gus.aloud()]).toEqual([[], "Couldn't send", "Couldn't send"]);
    await settle(10_000);
    expect([gus.under(), gus.aloud()]).toEqual([null, '']);
    gus.go('ended');
    expect(gus.aloud()).toBe(''); // seen beside the button now: nothing old stands there
  });

  it('what stood there before a refused one does not come up again as if it were new', async () => {
    const gus = await enter(guest(server, 'gus'));
    says('ann', 1, ':hi:');
    await comes(gus);
    const comesUp = vi.fn(() => ({}) as Animation);
    gus.find('.slate-lines').animate = comesUp;
    server.rule = () => false;
    gus.toggle(); // what was new comes up once more
    comesUp.mockClear();
    gus.emote('gg');
    expect([gus.lines(), comesUp.mock.calls.length]).toEqual([[['Ann', 'Hi!'], ['You', 'Good game']], 1]);
    await settle(2_000);
    expect([gus.lines(), gus.under(), comesUp.mock.calls.length]).toEqual([[['Ann', 'Hi!']], "Couldn't send", 1]);
  });

  it('counts what is new until the chat is opened, and then the new words come up once more', async () => {
    const gus = await enter(guest(server, 'gus'));
    says('ann', 1, ':hi:');
    await settle();
    expect([gus.count(), gus.find('#btn-match-chat').classList.contains('is-new')]).toEqual(['1', true]);
    await settle(10_000);
    says('ann', 2, ':gl:');
    await settle(30_000);
    expect([gus.count(), gus.aloud(), gus.lines()]).toEqual(['2', '', []]);
    gus.toggle();
    expect([gus.count(), gus.lines(), gus.going()]).toEqual([null, [['Ann', 'Hi!'], ['Ann', 'Good luck']], []]);
    await settle(10_000);
    expect(gus.lines()).toEqual([]);
    // It has been opened: what was read doesn't come up again.
    gus.toggle();
    gus.toggle();
    expect([gus.count(), gus.lines()]).toEqual([null, []]);
  });

  it('a press beside the emotes closes them, and is the board\'s; the messages stay open', async () => {
    const gus = await enter(guest(server, 'gus'));
    const pressBoard = () => gus.zone.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    gus.toggle();
    pressBoard();
    expect(gus.face()).toBeNull();
    gus.toggle();
    tap(gus.find('#btn-match-chat-turn'));
    pressBoard();
    expect(gus.face()).toBe('talk');
    tap(gus.find('#btn-match-chat-turn'));
    expect(gus.face()).toBe('quick');
  });

  it('a premium member types under the emotes, and what is typed stands in the zone', async () => {
    const page = poster(server, 'ann', 'Ann');
    premium(server, 'ann');
    const ann = await enter(page);
    ann.toggle();
    const box = ann.find<HTMLInputElement>('#match-chat-input');
    expect(document.activeElement).toBe(box);
    box.value = 'nice deck';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    ann.find('#match-chat-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle(2_000);
    expect([ann.lines(), ann.face()]).toEqual([[['You', 'nice deck']], 'quick']);
  });

  it('who sends an emote with the keyboard is on the tab again; who clicked, on the board', async () => {
    const gus = await enter(guest(server, 'gus'));
    const byKey = (button: HTMLElement) => {
      button.focus();
      button.click(); // as Enter does it: detail is 0
    };
    byKey(gus.find('#btn-match-chat'));
    expect(document.activeElement).toBe(gus.find('[data-emote="gg"]'));
    byKey(gus.find('[data-emote="gg"]'));
    expect(document.activeElement).toBe(gus.find('#btn-match-chat'));
    await settle(2_000);
    (document.activeElement as HTMLElement).blur();
    gus.toggle();
    gus.emote('wp');
    expect(document.activeElement).toBe(document.body);
  });

  it('Escape closes it, and no key of the chat reaches the board', async () => {
    const heard = vi.fn();
    document.addEventListener('keydown', heard);
    const gus = await enter(guest(server, 'gus'));
    gus.toggle();
    gus.find('[data-emote="gg"]').focus();
    for (const key of [' ', 'Escape']) pressKey(key);
    document.removeEventListener('keydown', heard);
    expect([heard.mock.calls.length, gus.face()]).toEqual([0, null]);
  });
});

describe('before the match and after it', () => {
  it('the chat is the button at the edge of the screen, with all of it in one panel', async () => {
    const gus = await enter(guest(server, 'gus'));
    gus.go('ended');
    expect(gus.find('#match-chat').parentElement!.className).toBe('matchchat-place is-result');
    says('ann', 1, ':gg:');
    await settle(BUBBLE_MS + 100);
    expect([gus.aloud(), gus.count()]).toEqual(['', '1']); // there it waits to be read
    gus.toggle();
    gus.emote('wp');
    await settle(2_000);
    expect(gus.face()).not.toBeNull(); // and the panel stays open
  });

  it('when the match begins, open emotes go, and half a message stays', async () => {
    const page = poster(server, 'ann', 'Ann');
    premium(server, 'ann');
    const ann = await enter(page);
    ann.go('picking');
    ann.toggle();
    (document.activeElement as HTMLElement | null)?.blur();
    ann.go('playing');
    expect(ann.face()).toBeNull();

    ann.go('picking');
    ann.toggle();
    const box = ann.find<HTMLInputElement>('#match-chat-input');
    box.focus();
    box.value = 'good lu';
    ann.go('playing');
    expect([ann.face(), box.value, document.activeElement]).toEqual(['talk', 'good lu', box]);
  });
});

it('leaves nothing in the zone when the match\'s screen goes', async () => {
  const gus = await enter(guest(server, 'gus'));
  says('ann', 1, ':gg:');
  await settle();
  gus.chrome.dispose();
  expect(gus.zone.childElementCount).toBe(0);
});
