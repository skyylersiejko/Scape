// @vitest-environment happy-dom
// The popup of a challenge (ui/ChallengePopup.ts): on which pages, what it says, what it takes from the mouse and the
// keyboard, how it ends, and the way into the match. The challenges are steered by the test (challenge-fakes.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Route } from '../../src/main';
import { BOTH_MS, ENDED_MS, GUARD_MS, LOW_QUERY, SLOW_MS, UNFOLDED_MS, mountChallengePopup, type ChallengePopup } from '../../src/ui/ChallengePopup';
import { settle, type FakeServer } from '../net/chat-fakes';
import { FakeMatchmaker, HOSTILE, MID, paired, searching } from '../screens/lobby-fakes';
import { FakeChallenges } from './challenge-fakes';
import { NOON, finder, notice, player, world } from './friends-fixtures';

const JUNO = { uid: 'juno', name: 'Juno' };
const WREN = { uid: 'wren', name: 'Wren' };
const SOL = { uid: 'sol', name: 'Sol' };
const PIP = { uid: 'pip', name: 'Pip' };

let route: Route;
let server: FakeServer;
let mm: FakeMatchmaker;
let challenges: FakeChallenges;
let popup: ChallengePopup;
let ring: ReturnType<typeof vi.fn<() => void>>;
let navigate: ReturnType<typeof vi.fn<(next: Route) => void>>;
let hidden: boolean;
const look = finder(document);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const go = (next: Route) => {
  route = next;
  window.dispatchEvent(new Event('hashchange'));
};
/** The rows as they read: the words, the note, the clock. */
const rows = () => [...document.querySelectorAll<HTMLElement>('#challenge-asks:not([hidden]) .challenge-row')].map((row) =>
  ['.challenge-title', '.challenge-note:not([hidden])', '.challenge-clock'].map((part) => row.querySelector(part)?.textContent ?? '').filter(Boolean).join(' | '));
const button = (uid: string, action: 'accept' | 'decline') => look.find<HTMLButtonElement>(`.challenge-row[data-uid="${uid}"] [data-action="${action}"]`);
const key = (init: KeyboardEventInit, on: EventTarget = document.activeElement ?? document.body) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  on.dispatchEvent(event);
  return event;
};
const see = (now: boolean) => {
  hidden = !now;
  document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ now: NOON });
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  document.title = 'Scape';
  document.body.innerHTML = '<div id="page"><button id="tab">Play</button><input id="box"></div>';
  route = { name: 'lobby' };
  server = world();
  const { ctx } = player(server, 'skye', 'Skye');
  server.put({ 'presence/juno': { on: true, n: 'Juno', st: 'lobby', i: 'a2', at: 1 } });
  mm = new FakeMatchmaker();
  challenges = new FakeChallenges(Date.now, mm);
  ring = vi.fn();
  navigate = vi.fn((next: Route) => { route = next; });
  popup = mountChallengePopup({ ...ctx, serverNow: Date.now, navigate, mm, challenges }, { currentRoute: () => route, ring });
});
afterEach(() => {
  popup.destroy();
  challenges.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('a friend\'s challenge', () => {
  it('says who asks and how long still, calls once, and is read out once', async () => {
    expect(rows()).toEqual([]);
    challenges.comes(JUNO, 60_000);
    expect(rows()).toEqual(['Juno challenges you to a Game | 1:00']);
    await settle();
    expect(look.find('.challenge-row [data-picture]').dataset.picture).toBe('a2'); // the one they chose
    expect([look.find('#challenge-aloud').getAttribute('role'), look.find('#challenge-aloud').textContent]).toEqual(['alert', 'Juno challenges you to a Game. Press Tab to answer.']);
    expect([button('juno', 'accept').getAttribute('aria-label'), button('juno', 'decline').getAttribute('aria-label')]).toEqual(['Accept the challenge from Juno', 'Decline the challenge from Juno']);
    await wait(15_000);
    expect(rows()).toEqual(['Juno challenges you to a Game | 0:45']);
    expect(look.find('.challenge-left').style.width).toBe('75%');
    expect([look.find('.challenge-row').classList.contains('is-late'), ring.mock.calls.length]).toEqual([false, 1]);
    await wait(35_000);
    expect(look.find('.challenge-row').classList.contains('is-late')).toBe(true); // the last ten seconds
  });

  it('never says more than a minute, where the page\'s clock is behind the servers\'', () => {
    challenges.comes(JUNO, 60_000, -400);
    expect([rows(), look.find('.challenge-left').style.width]).toEqual([['Juno challenges you to a Game | 1:00'], '100%']);
  });

  it('on every page but a match that goes on, and not once an opponent was found', async () => {
    for (const next of [{ name: 'lobby' }, { name: 'friends' }, { name: 'profile' }, { name: 'willow' }, { name: 'signin' }] as Route[]) {
      go(next);
      challenges.comes(JUNO);
      expect(rows(), next.name).toHaveLength(1);
      challenges.goes('juno');
      vi.advanceTimersByTime(10);
    }
    ring.mockClear();
    mm.set(paired());
    challenges.comes(WREN);
    expect([rows(), ring.mock.calls.length]).toEqual([[], 0]);
    mm.set({ phase: 'idle' }); // that match came to nothing, and Wren still asks
    expect([rows().length, ring.mock.calls.length]).toEqual([1, 1]);
    server.put({ 'active/skye': MID });
    await settle();
    go({ name: 'match', mid: MID });
    challenges.comes(SOL);
    expect([rows(), ring.mock.calls.length]).toEqual([[], 1]);
  });

  it('on the page of a match that has its result, where a friend wants another one: the yes opens that one', async () => {
    server.put({ 'active/skye': MID });
    go({ name: 'match', mid: MID });
    challenges.comes(JUNO);
    await settle();
    expect([rows(), ring.mock.calls.length]).toEqual([[], 0]);
    server.put({ 'active/skye': null });
    await settle();
    expect([rows().length, ring.mock.calls.length]).toEqual([1, 1]);
    const next = `${MID.slice(0, -1)}9`;
    server.put({ 'active/skye': next }); // the yes makes the next one, while this page still shows the last
    await settle();
    challenges.set({ phase: 'starting', with: JUNO, mid: next });
    await wait(BOTH_MS);
    expect(navigate).toHaveBeenCalledWith({ name: 'match', mid: next });
  });

  it('one that ends on such a page says so there too', async () => {
    go({ name: 'match', mid: MID });
    challenges.comes(JUNO);
    await settle();
    challenges.goes('juno');
    await wait(250);
    expect(rows()[0]).toMatch(/^Juno's challenge has ended\./);
    await wait(ENDED_MS);
    expect(rows()).toEqual([]);
  });

  it('what accepting costs stands beside it: a search, a game against Willow, a placement game, the own challenge; and with a match on it can\'t', async () => {
    challenges.comes(JUNO);
    const note = () => rows()[0].split(' | ')[1];
    mm.set(searching(1));
    expect(note()).toBe('Accepting ends your search.');
    go({ name: 'willow' });
    expect(note()).toBe('Accepting ends your search and your game against Willow.');
    mm.set({ phase: 'idle' });
    expect(note()).toBe('Accepting ends your game against Willow.');
    go({ name: 'placement' });
    expect(note()).toBe('Accepting ends your placement game, and it will not count.');
    for (const name of ['willow', 'placement'] as const) { // it has its result: there is nothing left to end
      go({ name });
      look.find('#page').insertAdjacentHTML('beforeend', '<div id="win-overlay">DEFEAT!</div>');
      await wait(250);
      expect(rows(), name).toEqual([expect.stringMatching(/^Juno challenges you to a Game \| \d:\d\d$/)]);
      look.find('#win-overlay').remove();
    }
    go({ name: 'friends' });
    challenges.set({ phase: 'waiting', to: WREN, until: Date.now() + 9_000 });
    expect(note()).toBe('Accepting takes your challenge to Wren back.');
    server.put({ 'active/skye': MID });
    await settle();
    challenges.set({ phase: 'idle' });
    expect([note(), button('juno', 'accept').disabled, button('juno', 'decline').disabled]).toEqual(['Finish your match first.', true, false]);
  });

  it('Accept and Decline each answer once; what the servers don\'t take can be pressed again', async () => {
    challenges.comes(JUNO);
    button('juno', 'decline').click();
    await wait(0);
    expect([challenges.calls, rows()]).toEqual([['decline juno'], []]);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(challenges, 'accept').mockRejectedValueOnce(new Error('no'));
    challenges.comes(WREN);
    button('wren', 'accept').click();
    expect(button('wren', 'accept').disabled).toBe(true);
    await wait(0);
    expect([notice(), button('wren', 'accept').disabled]).toEqual(["That didn't work. Try again.", false]);
    const accept = button('wren', 'accept');
    accept.click();
    accept.click();
    await wait(0);
    expect(challenges.calls).toEqual(['decline juno', 'accept wren']);
  });

  it('a press that comes just after the last moment answers nothing, and the popup says so', () => {
    challenges.comes(JUNO, 5_000);
    vi.setSystemTime(Date.now() + 5_000); // the page has not heard yet that it is gone
    button('juno', 'accept').click();
    expect([challenges.calls, rows()[0]]).toEqual([[], expect.stringMatching(/^You missed a challenge from Juno\./)]);
  });

  it('for half a second it takes no press, and a press then goes to what lies under it', async () => {
    challenges.comes(JUNO);
    const card = look.find('#challenge-asks');
    expect(card.classList.contains('is-fresh')).toBe(true); // pointer-events: none (challenge.css)
    await wait(GUARD_MS);
    expect(card.classList.contains('is-fresh')).toBe(false);
  });

  it('several: the first stays where it is, the next come under it, and only what has come or moved takes no press', async () => {
    challenges.comes(JUNO, 5_000);
    await wait(1_000);
    challenges.comes(WREN);
    const fresh = () => [...document.querySelectorAll('.challenge-popup .is-fresh')].map((part) => (part as HTMLElement).dataset.uid ?? part.id);
    expect([rows().map((row) => row.split(' ')[0]), fresh()]).toEqual([['Juno', 'Wren'], ['wren']]);
    await wait(1_000);
    challenges.comes(SOL);
    challenges.comes(PIP);
    expect([rows().length, look.seen('#challenge-more'), ring.mock.calls.length]).toEqual([3, 'and 1 more', 4]);
    await wait(1_000);
    button('juno', 'decline').click();
    await wait(0);
    expect([rows().map((row) => row.split(' ')[0]), look.seen('#challenge-more')]).toEqual([['Wren', 'Sol', 'Pip'], null]);
    expect(fresh()).toEqual(['wren', 'sol', 'pip']); // each has moved up under a finger that may be on its way
  });

  it('on a phone on its side one at a time', () => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({ matches: query === LOW_QUERY }) as MediaQueryList);
    for (const who of [JUNO, WREN, SOL]) challenges.comes(who);
    expect([rows().length, look.seen('#challenge-more')]).toEqual([1, 'and 2 more']);
  });

  it('over the open rulebook, which lies over everything that is not in it: it comes up in there, and stands in the page again after it', async () => {
    const book = document.createElement('dialog');
    const read = () => {
      document.body.append(book);
      book.showModal();
    };
    book.addEventListener('close', () => book.remove()); // as Rulebook.ts does, before the popup hears of it
    const at = () => [popup.element.parentElement === book, popup.element.parentElement === document.body, rows().length];
    read();
    challenges.comes(JUNO);
    expect(at()).toEqual([true, false, 1]);
    book.replaceChildren('The rules'); // what it fetched has come
    await wait(250);
    expect(at()).toEqual([true, false, 1]);
    book.close();
    await wait(0);
    expect([...at(), popup.element.isConnected]).toEqual([false, true, 1, true]);
    read(); // while somebody asks
    await wait(250);
    expect(at()).toEqual([true, false, 1]);
    button('juno', 'accept').click();
    expect([challenges.calls, book.open]).toEqual([['accept juno'], true]);
    popup.destroy();
    book.close();
    await wait(0);
    expect(document.querySelector('#challenge-popup')).toBeNull();
  });

  it('one that ends without an answer says so for a while, longer if nobody was looking', async () => {
    challenges.comes(JUNO, 5_000);
    await wait(2_000);
    challenges.goes('juno');
    expect([rows(), look.find('#challenge-asks').classList.contains('is-quiet')]).toEqual([["Juno's challenge has ended. | 0:03"], true]);
    await wait(ENDED_MS);
    expect(rows()).toEqual([]);
    see(false);
    challenges.comes(WREN, 5_000);
    await wait(60_000);
    expect(rows()[0]).toMatch(/^You missed a challenge from Wren\./);
    see(true);
    await wait(ENDED_MS - 1);
    expect(rows()).toHaveLength(1);
    await wait(1);
    expect(rows()).toEqual([]);
  });

  it('the same friend again takes the place of what their last one still says, and calls again', () => {
    challenges.comes(JUNO, 5_000);
    challenges.goes('juno');
    vi.advanceTimersByTime(10);
    challenges.comes(JUNO, 5_000);
    expect(rows()).toEqual(['Juno challenges you to a Game | 0:05']);
    expect(ring).toHaveBeenCalledTimes(2);
  });

  it('the same challenge is back when a lost connection is, without a second call', async () => {
    challenges.comes(JUNO);
    vi.spyOn(challenges, 'incoming').mockReturnValueOnce([]);
    challenges.tell();
    expect(rows()[0]).toMatch(/^Juno's challenge has ended\./);
    challenges.tell();
    expect([rows(), ring.mock.calls.length]).toEqual([['Juno challenges you to a Game | 1:00'], 1]);
    await wait(ENDED_MS);
    expect(rows()).toEqual(['Juno challenges you to a Game | 0:54']);
  });

  it('the tab\'s title says it while the page is in the background', () => {
    see(false);
    challenges.comes(JUNO);
    expect(document.title).toBe('(Juno challenges you) Scape');
    see(true);
    expect(document.title).toBe('Scape');
    see(false);
    expect(document.title).toBe('(Juno challenges you) Scape');
    challenges.goes('juno');
    expect(document.title).toBe('Scape');
  });

  it('a name is only ever text, and an update does not restart the app over it', () => {
    challenges.comes({ uid: 'bad', name: HOSTILE });
    expect([document.querySelector('.challenge-popup img[onerror]'), look.find('.challenge-title bdi').textContent]).toEqual([null, HOSTILE]);
    expect(look.find('#challenge-asks').hasAttribute('data-unfinished')).toBe(true); // ui/UpdateBar.ts
  });
});

describe('the keyboard', () => {
  it('stays where it is; the first Tab leads to the challenge, Escape back without an answer', () => {
    look.find('#tab').focus();
    challenges.comes(JUNO);
    expect(document.activeElement?.id).toBe('tab');
    expect(key({ key: 'Tab' }).defaultPrevented).toBe(true);
    expect(document.activeElement?.id).toBe('challenge-asks'); // the card, not yet a key: Tab and Enter pressed blindly accept nothing
    expect(key({ key: 'Tab' }).defaultPrevented).toBe(false); // from here on the browser's own way: Accept, Decline
    button('juno', 'accept').focus();
    key({ key: 'Escape' });
    expect([document.activeElement?.id, challenges.calls, rows().length]).toEqual(['tab', [], 1]);
    expect(key({ key: 'Tab' }).defaultPrevented).toBe(false); // once
  });

  it('who is writing keeps their Tab', () => {
    look.find('#box').focus();
    challenges.comes(JUNO);
    expect(key({ key: 'Tab' }).defaultPrevented).toBe(false);
    expect(document.activeElement?.id).toBe('box');
  });

  it('no key that is pressed in it reaches the board under it, and after the answer the keyboard is back', async () => {
    const board = vi.fn();
    document.addEventListener('keydown', board);
    look.find('#tab').focus();
    challenges.comes(JUNO);
    key({ key: 'Tab' });
    board.mockClear();
    key({ key: ' ', code: 'Space' });
    key({ key: 'Enter' });
    expect(board).not.toHaveBeenCalled();
    button('juno', 'decline').focus();
    button('juno', 'decline').click();
    await wait(0);
    expect(document.activeElement?.id).toBe('tab');
    document.removeEventListener('keydown', board);
  });
});

describe('both have accepted', () => {
  const both = () => (look.find('#challenge-both').hidden ? null : [
    look.find('#challenge-both .challenge-title').textContent,
    ...look.all('#challenge-both .challenge-side').map((name, i) => `${name}${document.querySelectorAll('#challenge-both .challenge-side')[i].classList.contains('is-in') ? ' yes' : ''}`),
  ]);

  it('the one who was asked: their friend\'s mark is there, theirs comes, and the match opens', async () => {
    challenges.comes(JUNO);
    challenges.comes(WREN);
    button('juno', 'accept').click();
    await wait(0);
    expect([rows(), both()]).toEqual([[], ['You accept…', 'You', 'Juno yes']]);
    server.put({ 'active/skye': MID }); // the yes makes the match
    challenges.set({ phase: 'starting', with: JUNO, mid: MID });
    expect(both()).toEqual(['Both have accepted!', 'You yes', 'Juno yes']);
    await wait(BOTH_MS - 1);
    expect(navigate).not.toHaveBeenCalled();
    await wait(1);
    expect(navigate.mock.calls).toEqual([[{ name: 'match', mid: MID }]]);
    expect(challenges.calls).toEqual(['accept juno', 'reset']);
    await wait(1_000);
    expect([both(), rows()]).toEqual([null, []]);
  });

  it('a yes that the servers don\'t answer says after a while that the connection is slow', async () => {
    challenges.comes(JUNO);
    button('juno', 'accept').click();
    const note = () => look.find('#challenge-both .challenge-note').textContent;
    await wait(SLOW_MS - 1);
    expect(note()).toBe('One moment…');
    await wait(1);
    expect(note()).toBe('The connection is slow. Your yes is on its way.');
    challenges.set({ phase: 'starting', with: JUNO, mid: MID });
    await wait(BOTH_MS - 1);
    expect([note(), navigate.mock.calls.length]).toEqual(['The match begins.', 0]);
  });

  it('a yes by the key in a list, or because both have asked: the popup says nothing of a challenge that has ended', async () => {
    challenges.comes(JUNO);
    void challenges.accept('juno');
    expect([rows(), both()]).toEqual([[], ['You accept…', 'You', 'Juno yes']]);
    challenges.set({ phase: 'starting', with: JUNO, mid: MID });
    challenges.set({ phase: 'idle' }); // for a moment, while the match opens
    expect([rows(), both()]).toEqual([[], null]);
  });

  it('the one who asked, from any page', async () => {
    go({ name: 'willow' });
    challenges.set({ phase: 'waiting', to: JUNO, until: Date.now() + 9_000 });
    challenges.set({ phase: 'starting', with: JUNO, mid: MID });
    expect(both()).toEqual(['Both have accepted!', 'You yes', 'Juno yes']);
    await wait(BOTH_MS);
    expect(navigate).toHaveBeenCalledWith({ name: 'match', mid: MID });
  });

  it('the connection was gone and the friend\'s yes had been faster: the match opens although the challenge had ended', async () => {
    go({ name: 'friends' });
    challenges.set({ phase: 'ended', with: JUNO, why: 'failed', mine: true, text: 'You were offline for a moment.' });
    expect(both()).toBeNull();
    await wait(1_000);
    challenges.set({ phase: 'starting', with: JUNO, mid: MID });
    expect([both(), look.find('#challenge-mine').hidden]).toEqual([['Both have accepted!', 'You yes', 'Juno yes'], true]);
    await wait(BOTH_MS);
    expect(navigate.mock.calls).toEqual([[{ name: 'match', mid: MID }]]);
  });

  it('it failed after all: the marks go, and it says why', () => {
    go({ name: 'friends' });
    challenges.set({ phase: 'accepting', from: JUNO });
    challenges.set({ phase: 'ended', with: JUNO, why: 'takenBack', mine: false });
    expect([both(), look.seen('#challenge-mine')]).toEqual([null, 'Juno took the challenge back.']);
  });

  it('so it does on the page of a match that has its result, and never over one that goes on', async () => {
    go({ name: 'match', mid: MID });
    challenges.comes(JUNO);
    await settle();
    button('juno', 'accept').click();
    challenges.set({ phase: 'ended', with: JUNO, why: 'takenBack', mine: false });
    expect([both(), look.seen('#challenge-mine')]).toEqual([null, 'Juno took the challenge back.']);
    server.put({ 'active/skye': MID });
    await settle();
    expect(look.seen('#challenge-mine')).toBeNull();
    server.put({ 'active/skye': null });
    challenges.set({ phase: 'waiting', to: JUNO, until: Date.now() + 9_000 });
    await settle();
    expect(look.seen('#challenge-mine')).toBeNull(); // its clock would lie on the Chats tab
  });
});

describe('the player\'s own challenge', () => {
  const mine = () => look.seen('#challenge-mine');
  const badge = () => look.seen('#btn-challenge-waiting');

  it('in the lobby its own line says it; elsewhere it is written out, folds to its clock, and opens again', async () => {
    challenges.set({ phase: 'waiting', to: JUNO, until: Date.now() + 45_000 });
    expect([mine(), badge()]).toEqual([null, null]);
    go({ name: 'willow' });
    expect([mine(), badge()]).toEqual(['Waiting for Juno 0:45Take it back', null]);
    await wait(UNFOLDED_MS);
    expect([mine(), badge()]).toEqual([null, '0:41']);
    expect(look.find('#btn-challenge-waiting').getAttribute('aria-label')).toBe('Your challenge to Juno');
    look.press('#btn-challenge-waiting');
    expect([mine(), document.activeElement?.id]).toEqual(['Waiting for Juno 0:41Take it back', 'btn-challenge-take-back']);
    look.press('#btn-challenge-take-back');
    await wait(0);
    expect([challenges.calls, mine(), badge()]).toEqual([['takeBack', 'reset'], null, null]); // they know what they did
  });

  it('on its way out it can be taken back too, once for each press', async () => {
    go({ name: 'friends' });
    challenges.set({ phase: 'sending', to: JUNO });
    expect(mine()).toBe('Asking Juno…Take it back');
    const back = look.find<HTMLButtonElement>('#btn-challenge-take-back');
    vi.spyOn(challenges, 'takeBack').mockRejectedValueOnce(new Error('no'));
    back.click();
    expect(back.disabled).toBe(true);
    await wait(0);
    expect([back.disabled, notice()]).toEqual([false, "That didn't work. Try again."]);
  });

  it('a friend\'s challenge or the two marks have the place to themselves', async () => {
    go({ name: 'willow' });
    challenges.set({ phase: 'waiting', to: JUNO, until: Date.now() + 45_000 });
    await wait(UNFOLDED_MS);
    challenges.comes(WREN);
    expect(badge()).toBeNull();
    challenges.goes('wren');
    await wait(ENDED_MS + 250);
    expect(badge()).toBe('0:35');
  });

  it.each([
    ['declined', true, 'Juno declined.'], ['expired', true, "Juno didn't answer."], ['busy', true, 'Juno is in a match now, or searching for one.'],
    ['gone', true, 'Juno has gone offline.'], ['failed', true, "The challenge didn't get through. Try again."],
    ['takenBack', false, 'Juno took the challenge back.'], ['expired', false, 'Too late: the time was up.'],
  ] as const)('what came of it: %s (own: %s)', async (why, own, says) => {
    go({ name: 'friends' });
    challenges.set({ phase: 'ended', with: JUNO, why, mine: own });
    expect(mine()).toBe(says);
    await wait(ENDED_MS);
    expect([mine(), challenges.calls]).toEqual([null, ['reset']]);
  });

  it('what the servers\' side knows better it says in its own words', () => {
    go({ name: 'friends' });
    challenges.set({ phase: 'ended', with: JUNO, why: 'failed', mine: true, text: 'No connection. Try again when it is back' });
    expect(mine()).toBe('No connection. Try again when it is back');
  });

  it('in the lobby that stays until the player has read it: a line that goes by itself would move the page under a finger', async () => {
    challenges.set({ phase: 'ended', with: JUNO, why: 'declined', mine: true });
    await wait(60_000);
    expect([mine(), challenges.calls]).toEqual([null, []]);
  });
});

it('destroy() takes it from the page with everything that runs', async () => {
  see(false);
  challenges.comes(JUNO);
  challenges.set({ phase: 'starting', with: JUNO, mid: MID });
  popup.destroy();
  await wait(60_000);
  expect([document.querySelector('.challenge-popup'), document.title, navigate.mock.calls.length, mm.listenerCount, challenges.listenerCount]).toEqual([null, 'Scape', 0, 0, 0]);
});
