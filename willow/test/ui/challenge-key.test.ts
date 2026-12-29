// @vitest-environment happy-dom
// The key that challenges a friend (ui/ChallengeKey.ts) and the panel over "Challenge" beside the chat dock's bar
// (ui/ChallengePanel.ts, ui/ChatDock.ts): when it is there, what it says and does, and what is read meanwhile. On the fake
// database of chat-fakes.ts; the challenges are steered by the test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Route, ShellContext } from '../../src/main';
import { accountOf } from '../../src/net/account';
import { friendsOf } from '../../src/net/friends';
import { SETTLE_MS, challengeKey, showChallengeKey, watchOwnSide } from '../../src/ui/ChallengeKey';
import { PANEL_TEXT } from '../../src/ui/ChallengePanel';
import { mountChatDock, type ChatDock } from '../../src/ui/ChatDock';
import { settle, type FakePage, type FakeServer } from '../net/chat-fakes';
import { befriend } from '../net/friends-fakes';
import { FakeMatchmaker, MID, fakeOnline, searching, snapshotOf, user } from '../screens/lobby-fakes';
import { FakeChallenges } from './challenge-fakes';
import { NOON, finder, notice, player, world } from './friends-fixtures';
import { seen as withIcons } from './seen';

let server: FakeServer;
let page: FakePage;
let mm: FakeMatchmaker;
let challenges: FakeChallenges;
let ctx: ShellContext;
let route: Route;
let offs: Array<() => void>;

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(console, 'warn');
  server = world();
  page = player(server, 'ann', 'Ann');
  for (const [uid, name] of [['bob', 'Bob'], ['cat', 'Cat'], ['dan', 'Dan'], ['eve', 'Eve'], ['fay', 'Fay']]) player(server, uid, name);
  for (const uid of ['bob', 'cat', 'dan', 'eve']) befriend(server, 'ann', uid);
  mm = new FakeMatchmaker();
  challenges = new FakeChallenges(() => server.now(), mm);
  ctx = { ...page.ctx, mm, challenges };
  route = { name: 'lobby' };
  const friends = friendsOf(ctx);
  offs = [friends.hold()];
  await settle(1_000);
});
afterEach(() => {
  for (const off of offs.splice(0).reverse()) off();
  for (const one of server.pages) accountOf(one.ctx).stop();
  document.body.replaceChildren();
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The key as it looks: its words, dimmed or not; null while it is hidden. */
const says = (key: HTMLElement): string | null => (key.hidden ? null : `${key.textContent}${key.getAttribute('aria-disabled') === 'true' ? ' (off)' : ''}`);

describe('the key at a friend', () => {
  it('is there only while the friend is within reach, and never for somebody who is no friend', () => {
    const bob = challengeKey(ctx, { uid: 'bob', name: 'Bob' })!;
    expect(says(bob)).toBeNull(); // until it is known what they do
    expect((['online', 'willow', 'match', 'searching', 'offline', null] as const).map((activity) => {
      showChallengeKey(bob, activity);
      return says(bob);
    })).toEqual(['Challenge', 'Challenge', null, null, null, null]);
    const fay = challengeKey(ctx, { uid: 'fay', name: 'Fay' })!;
    showChallengeKey(fay, 'online');
    expect(says(fay)).toBeNull();
    expect(challengeKey({ ...ctx, challenges: undefined }, { uid: 'bob', name: 'Bob' })).toBeNull();
  });

  it('challenges, then takes back, and the keys of the others are off meanwhile and say why', async () => {
    const [bob, cat] = ['bob', 'cat'].map((uid) => challengeKey(ctx, { uid, name: uid })!);
    const draw = () => { for (const key of [bob, cat]) showChallengeKey(key, 'online'); };
    offs.push(watchOwnSide(ctx, draw));
    draw();
    expect(bob.getAttribute('aria-label')).toBe('Challenge Bob to a Game');
    bob.click();
    await settle();
    expect(challenges.calls).toEqual(['challenge bob']);
    expect(challenges.state()).toMatchObject({ phase: 'waiting', to: { uid: 'bob', name: 'Bob' } }); // the name of now
    expect([says(bob), says(cat), bob.getAttribute('aria-label')]).toEqual(['Take back', 'Challenge (off)', 'Take your challenge to Bob back']);
    cat.click();
    expect([notice(), challenges.calls.length]).toEqual(['Your challenge to Bob is still open. Take it back first.', 1]);
    bob.click(); // the second half of a double click
    expect(challenges.calls.length).toBe(1);
    await settle(SETTLE_MS);
    bob.click();
    await settle();
    expect([challenges.calls.at(-1), says(bob), says(cat)]).toEqual(['takeBack', 'Challenge', 'Challenge']);
  });

  it('asked a moment ago: it is off, says when, and is back by itself', async () => {
    const bob = challengeKey(ctx, { uid: 'bob', name: 'Bob' })!;
    document.body.append(bob);
    challenges.ready.set('bob', server.now() + 12_000);
    showChallengeKey(bob, 'online');
    bob.click();
    expect([says(bob), notice(), challenges.calls]).toEqual(['Challenge (off)', 'You can challenge Bob again in 12 s.', []]);
    await settle(12_100);
    expect(says(bob)).toBe('Challenge');
  });

  it('is gone while challenges are switched off', () => {
    const bob = challengeKey(ctx, { uid: 'bob', name: 'Bob' })!;
    challenges.open = false;
    showChallengeKey(bob, 'online');
    expect(says(bob)).toBeNull();
  });

  it('is off during a search and an unfinished match, and says what to do', async () => {
    const bob = challengeKey(ctx, { uid: 'bob', name: 'Bob' })!;
    mm.set(searching(1));
    showChallengeKey(bob, 'online');
    bob.click();
    expect([says(bob), notice()]).toEqual(['Challenge (off)', "You're searching for a match. Stop the search to challenge a friend."]);
    mm.set({ phase: 'idle' });
    server.put({ 'active/ann': MID });
    await settle();
    showChallengeKey(bob, 'online');
    bob.click();
    expect([says(bob), notice(), challenges.calls]).toEqual(['Challenge (off)', 'Finish your match first.', []]);
  });

  it('accepts when this friend has challenged the player, as the popup does', async () => {
    const bob = challengeKey(ctx, { uid: 'bob', name: 'Bob' }, 'swords')!;
    challenges.comes({ uid: 'bob', name: 'Bob' });
    showChallengeKey(bob, 'online');
    expect([withIcons(bob), bob.getAttribute('aria-label'), bob.title]).toEqual(['[check]', 'Accept the challenge from Bob', 'Accept the challenge from Bob']);
    bob.click();
    await settle();
    expect(challenges.calls).toEqual(['accept bob']);
  });

  it('both press at the same moment: the slower one\'s "Challenge" has just become "Accept", and the press still counts', async () => {
    const bob = challengeKey(ctx, { uid: 'bob', name: 'Bob' })!;
    offs.push(watchOwnSide(ctx, () => showChallengeKey(bob, 'online')));
    showChallengeKey(bob, 'online');
    challenges.comes({ uid: 'bob', name: 'Bob' });
    expect(says(bob)).toBe('Accept');
    bob.click();
    await settle();
    expect(challenges.calls).toEqual(['accept bob']);
  });

  it('but not when the key was off: a search would end by a press that was meant for something else', async () => {
    const bob = challengeKey(ctx, { uid: 'bob', name: 'Bob' })!;
    offs.push(watchOwnSide(ctx, () => showChallengeKey(bob, 'online')));
    mm.set(searching(1));
    showChallengeKey(bob, 'online');
    challenges.comes({ uid: 'bob', name: 'Bob' });
    bob.click();
    expect(challenges.calls).toEqual([]);
    await settle(SETTLE_MS);
    bob.click();
    await settle();
    expect(challenges.calls).toEqual(['accept bob']);
  });

  it('says so when the servers don\'t take it', async () => {
    vi.spyOn(challenges, 'challenge').mockRejectedValue(new Error('no'));
    const bob = challengeKey(ctx, { uid: 'bob', name: 'Bob' })!;
    showChallengeKey(bob, 'online');
    bob.click();
    await settle();
    expect(notice()).toBe("That didn't work. Try again.");
  });
});

describe('"Challenge" beside the chat dock\'s bar', () => {
  const look = finder(document);
  let dock: ChatDock;
  let online: ReturnType<typeof fakeOnline>;
  const everybody = () => snapshotOf([user('ann', 'Ann'), user('bob', 'Bob'), user('cat', 'Cat', 'match'), user('dan', 'Dan', 'willow'), user('fay', 'Fay')]);
  const open = () => document.getElementById('challenge-panel')!.hidden === false;
  const rows = () => [...document.querySelectorAll<HTMLElement>('#challenge-panel .challenge-friend')].map((row) =>
    `${row.querySelector('.friends-name')!.textContent}: ${row.querySelector('.friends-activity')!.textContent}, ${says(row.querySelector<HTMLElement>('.challenge-key')!)}`);
  async function docked(more: Partial<ShellContext> = {}): Promise<void> {
    online = fakeOnline();
    const wide = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    dock = mountChatDock({ ...ctx, ...more }, { currentRoute: () => route, matchMedia: wide as never, subscribeOnline: online.subscribe });
    document.body.append(dock.element);
    offs.push(() => dock.destroy());
    await settle(1_000);
  }

  it('opens the friends who are there, with what they do and a key for each who can be challenged; who is online is read only meanwhile', async () => {
    await docked();
    expect(withIcons(look.find('#btn-chat-dock-challenge'))).toBe('[attack] Challenge');
    expect([open(), online.activeCount()]).toEqual([false, 0]);
    look.press('#btn-chat-dock-challenge');
    online.emit(everybody());
    expect([open(), online.activeCount(), look.find('#btn-chat-dock-challenge').getAttribute('aria-expanded')]).toEqual([true, 1, 'true']);
    expect(rows()).toEqual(['Bob: Online, Challenge', 'Cat: In a match, null', 'Dan: Playing Willow, Challenge']);
    expect([look.seen('#challenge-panel-note'), look.seen('#challenge-panel-rules')]).toEqual(['1 more is offline.', PANEL_TEXT.rules]);
    look.press('#btn-chat-dock-challenge');
    expect([open(), online.activeCount()]).toEqual([false, 0]);
  });

  it('once both have accepted, the match that begins stands in nobody\'s way: the keys are off and nothing is said', async () => {
    await docked();
    look.press('#btn-chat-dock-challenge');
    online.emit(everybody());
    server.put({ 'active/ann': MID }); // the lock is there a moment before the answer
    await settle();
    expect([look.seen('#challenge-panel-own p'), rows()[0]]).toEqual([PANEL_TEXT.playing, 'Bob: Online, Challenge (off)']);
    challenges.set({ phase: 'starting', with: { uid: 'bob', name: 'Bob' }, mid: MID });
    expect([look.seen('#challenge-panel-own'), rows()[0], look.find('#btn-chat-dock-challenge').className]).toEqual([null, 'Bob: Online, Challenge (off)', 'dock-bar dock-challenge is-idle']);
  });

  it('one of the two is open: the friends to challenge or the list of chats, whose friends have a small key too', async () => {
    await docked();
    look.press('#btn-chat-dock-challenge');
    look.press('#btn-chat-dock');
    online.emit(everybody());
    expect([open(), document.getElementById('chat-dock-list')!.hidden, online.activeCount()]).toEqual([false, false, 1]);
    const key = look.find('#chat-dock-friends [data-uid="bob"] .challenge-key');
    expect([withIcons(key), key.title]).toEqual(['[attack]', 'Challenge Bob to a Game']);
    look.press('#btn-chat-dock-challenge');
    expect([open(), document.getElementById('chat-dock-list')!.hidden]).toEqual([true, true]);
  });

  it('a challenge stands in its friend\'s row with the time that is left, and on the key; nothing above the rows moves them', async () => {
    await docked();
    look.press('#btn-chat-dock-challenge');
    online.emit(everybody());
    look.press('#challenge-panel [data-uid="bob"] .challenge-key');
    await settle(1_000);
    expect([rows()[0], look.seen('#challenge-panel-own')]).toEqual(['Bob: Waiting 0:59, Take back', null]);
    expect(withIcons(look.find('#btn-chat-dock-challenge'))).toBe('[attack] Waiting 0:59');
    look.press('#challenge-panel [data-uid="bob"] .challenge-key');
    await settle();
    expect([rows()[0], withIcons(look.find('#btn-chat-dock-challenge'))]).toEqual(['Bob: Online, Challenge', '[attack] Challenge']);
  });

  it('during a search it says so, and stops it from there', async () => {
    await docked();
    mm.set(searching(1));
    expect(look.find('#btn-chat-dock-challenge').classList.contains('is-idle')).toBe(true);
    look.press('#btn-chat-dock-challenge');
    online.emit(everybody());
    expect([look.seen('#challenge-panel-own p'), rows()[0], look.seen('#challenge-panel-rules')]).toEqual([PANEL_TEXT.searching, 'Bob: Online, Challenge (off)', null]);
    look.press('#btn-challenge-panel-stop');
    await settle();
    expect([mm.calls, look.seen('#challenge-panel-own'), rows()[0], look.seen('#challenge-panel-rules')]).toEqual([['cancel'], null, 'Bob: Online, Challenge', PANEL_TEXT.rules]);
  });

  it('with nobody there it says that, and without friends where to add some', async () => {
    await docked();
    look.press('#btn-chat-dock-challenge');
    online.emit(snapshotOf([user('ann', 'Ann')]));
    expect([rows(), look.seen('#challenge-panel-note'), look.seen('#btn-challenge-panel-add')]).toEqual([[], PANEL_TEXT.none, null]);
    for (const uid of ['bob', 'cat', 'dan', 'eve']) server.put({ [`friends/ann/${uid}`]: null });
    await settle(1_000);
    expect([look.seen('#challenge-panel-note'), look.seen('#btn-challenge-panel-add'), look.seen('#challenge-panel-rules')]).toEqual([PANEL_TEXT.noFriends, PANEL_TEXT.add, null]);
    look.press('#btn-challenge-panel-add');
    expect([page.navigate.mock.calls, open()]).toEqual([[[{ name: 'friends' }]], false]);
  });

  it('closes when a match begins, and in its Chats tab nobody is challenged', async () => {
    await docked();
    look.press('#btn-chat-dock-challenge');
    route = { name: 'match', mid: MID };
    dock.sync();
    expect([open(), online.activeCount()]).toEqual([false, 0]);
    const tab = dock.matchTab();
    document.body.append(tab.handle, tab.panel);
    tab.toggle(true);
    online.emit(everybody());
    expect(says(look.find('#chats-panel [data-uid="bob"] .challenge-key'))).toBeNull();
    tab.dispose();
  });

  it('the keyboard: it goes into what it opened, and Escape brings it back to the key', async () => {
    await docked();
    look.find('#btn-chat-dock-challenge').focus();
    look.press('#btn-chat-dock-challenge'); // a key's click has no detail, as here
    // In a browser only what has a tabindex takes it; here everything does.
    expect([document.activeElement?.id, document.activeElement?.getAttribute('tabindex')]).toEqual(['challenge-panel', '-1']);
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect([open(), document.activeElement?.id]).toEqual([false, 'btn-chat-dock-challenge']);
  });

  it('is gone while challenges are switched off, with what it had opened', async () => {
    await docked();
    look.press('#btn-chat-dock-challenge');
    challenges.open = false;
    challenges.tell();
    expect([look.find('#btn-chat-dock-challenge').hidden, open(), online.activeCount()]).toEqual([true, false, 0]);
  });

  it('without challenges the dock is as it was', async () => {
    await docked({ challenges: undefined });
    expect([document.getElementById('btn-chat-dock-challenge'), document.querySelectorAll('.dock-bars > *').length]).toEqual([null, 1]);
  });
});
