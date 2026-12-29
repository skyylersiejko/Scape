// @vitest-environment happy-dom
// Challenges between friends in the lobby (screens/LobbyScreen.ts): the line for the player's own one, what is off
// meanwhile, and the key in the rows of who is online. The challenges are steered by the test (ui/challenge-fakes.ts).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import type { ChallengeState } from '../../src/net/challenge';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import { rankedPanel } from '../../src/screens/lobby/RankedPanel';
import { SETTLE_MS } from '../../src/ui/ChallengeKey';
import { settle, type FakePage, type FakeServer } from '../net/chat-fakes';
import { befriend } from '../net/friends-fakes';
import { FakeChallenges } from '../ui/challenge-fakes';
import { NOON, finder, player, world } from '../ui/friends-fixtures';
import { FakeMatchmaker, HOSTILE, MID, fakeOnline, searching, snapshotOf, user } from './lobby-fakes';

const CONFIG = JSON.parse(readFileSync(resolve(__dirname, '../../tools/config/config.prod.json'), 'utf8')) as Record<string, unknown>;
const BOB = { uid: 'bob', name: 'Bob' };
let server: FakeServer;
let page: FakePage;
let mm: FakeMatchmaker;
let challenges: FakeChallenges;
let screen: LobbyScreen;
let online: ReturnType<typeof fakeOnline>;
const look = finder(document);

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers({ now: NOON });
  server = world();
  server.put({ config: CONFIG }); // Ranked is open with the live game's own numbers
  page = player(server, 'ann', 'Ann');
  for (const [uid, name] of [['bob', 'Bob'], ['cat', 'Cat'], ['dan', 'Dan']]) player(server, uid, name);
  for (const uid of ['bob', 'cat']) befriend(server, 'ann', uid);
  mm = new FakeMatchmaker();
  challenges = new FakeChallenges(() => server.now(), mm);
  online = fakeOnline();
  screen = new LobbyScreen(page.ctx, mm, { subscribeOnline: online.subscribe, panels: [rankedPanel], challenges });
  document.body.replaceChildren(screen.getElement());
  await settle(1_000);
});
afterEach(() => {
  screen.destroy();
  for (const one of server.pages) accountOf(one.ctx).stop();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const waiting = (ms = 45_000): ChallengeState => ({ phase: 'waiting', to: BOB, until: server.now() + ms });
const line = () => [look.seen('.lobby-search-title'), look.seen('.lobby-search-text p'), look.all('.lobby-search-buttons button')];
const play = () => look.find<HTMLButtonElement>('#btn-lobby-play');

describe('the line of the player\'s own challenge', () => {
  it('whom it waits for and how long still, Take it back; and no search meanwhile', async () => {
    expect([line()[0], play().textContent, play().disabled]).toEqual([null, 'Play Online', false]);
    challenges.set({ phase: 'sending', to: BOB });
    const about = "The match begins when they accept. Until then you can't search for another one.";
    expect([line(), play().disabled]).toEqual([['Asking Bob…', about, ['Take it back']], true]);
    challenges.set(waiting());
    await settle(5_000);
    expect(line()).toEqual(['Waiting for Bob0:40', about, ['Take it back']]);
    expect([play().textContent, play().disabled, look.find<HTMLButtonElement>('#btn-lobby-willow').disabled]).toEqual(['Waiting…', true, false]);
    play().click();
    expect(mm.calls).toEqual([]);
    look.press('#btn-lobby-challenge-back');
    await settle();
    expect([challenges.calls, line()[0], play().disabled]).toEqual([['takeBack'], null, false]);
  });

  it.each([
    ['declined', true, 'Bob declined.', ['OK']], ['expired', true, "Bob didn't answer.", ['Challenge again', 'OK']], ['busy', true, 'Bob is in a match now, or searching for one.', ['OK']],
    ['gone', true, 'Bob has gone offline.', ['OK']], ['takenBack', false, 'Bob took the challenge back.', ['OK']], ['expired', false, 'Too late: the time was up.', ['OK']],
  ] as const)('what came of it: %s (own: %s). A search can begin again, and it stays until it is read', async (why, mine, says, keys) => {
    challenges.set({ phase: 'ended', with: BOB, why, mine });
    await settle(60_000);
    expect([line()[0], line()[2], play().disabled]).toEqual([says, keys, false]);
    look.press('#btn-lobby-challenge-ok');
    expect([line()[0], challenges.calls]).toEqual([null, ['reset']]);
  });

  it('Challenge again asks the same friend, and a search takes the place of what the line still said', async () => {
    challenges.set({ phase: 'ended', with: BOB, why: 'expired', mine: true });
    look.press('#btn-lobby-challenge-again');
    await settle();
    expect([challenges.calls, line()[0]]).toEqual([['challenge bob'], 'Waiting for Bob1:00']);
    challenges.set({ phase: 'ended', with: BOB, why: 'declined', mine: true });
    play().click();
    expect([challenges.calls.at(-1), line()[0]]).toEqual(['reset', 'Joining the queue…']);
    mm.finishJoin(server.now());
    await mm.cancel();
    expect(line()[0]).toBeNull();
  });

  it('both have accepted: it says so, and everything waits for the match', () => {
    challenges.set({ phase: 'accepting', from: BOB });
    expect([line()[0], play().textContent, play().disabled]).toEqual([null, 'Starting…', true]);
    challenges.set({ phase: 'starting', with: BOB, mid: MID });
    expect([line(), play().textContent]).toEqual([['You and Bob have accepted', 'Starting the match…', []], 'Starting…']);
  });

  it('Back takes it back: the start page is offline', async () => {
    challenges.set(waiting());
    look.press('#btn-lobby-back');
    await settle();
    expect([challenges.calls, page.navigate.mock.calls]).toEqual([['takeBack'], [[{ name: 'start' }, { replace: true }]]]);
  });

  it('another page doesn\'t: the challenge goes on without the lobby', () => {
    challenges.set(waiting());
    screen.destroy();
    expect(challenges.calls).toEqual([]);
  });

  it('a name in it is only ever text', () => {
    challenges.set({ phase: 'waiting', to: { uid: 'bad', name: HOSTILE }, until: server.now() + 9_000 });
    expect([document.querySelector('img[onerror]'), look.seen('#lobby-challenge')]).toEqual([null, `Waiting for ${HOSTILE}`]);
  });
});

it('Ranked is off meanwhile and says why', () => {
  const ranked = () => [look.find('#btn-lobby-ranked').textContent, look.find<HTMLButtonElement>('#btn-lobby-ranked').disabled, look.seen('#lobby-ranked-note')];
  expect(ranked().slice(0, 2)).toEqual(['Play Ranked', false]);
  challenges.set(waiting());
  expect(ranked()).toEqual(['Play Ranked', true, 'Your challenge is open. Take it back to play ranked.']);
  challenges.set({ phase: 'starting', with: BOB, mid: MID });
  expect(ranked()).toEqual(['Play Ranked', true, 'Your match is starting.']);
  challenges.set({ phase: 'ended', with: BOB, why: 'declined', mine: true });
  expect(ranked()[1]).toBe(false);
});

describe('who is online', () => {
  const keys = () => [...document.querySelectorAll<HTMLElement>('.lobby-player-row')].map((row) => {
    const key = row.querySelector<HTMLElement>('.challenge-key');
    return `${row.dataset.uid}: ${[key && !key.hidden ? `${key.textContent}${key.getAttribute('aria-disabled') === 'true' ? ' (off)' : ''}` : null, row.querySelector('.friends-player-button')?.textContent].filter(Boolean).join(', ')}`;
  });
  const show = (st: 'lobby' | 'match' = 'lobby') => online.emit(snapshotOf([user('ann', 'Ann'), user('bob', 'Bob', st), user('cat', 'Cat', 'match'), user('dan', 'Dan'), user('eli', 'Guest-1')]));

  it('a friend\'s row has the key beside "Friends", as long as they can be challenged', async () => {
    show();
    await settle(1_000);
    expect(keys()).toEqual(['ann: ', 'bob: Challenge, Friends', 'cat: Friends', 'dan: Add friend', 'eli: ']);
    show('match');
    expect(keys()[1]).toBe('bob: Friends');
    befriend(server, 'ann', 'dan'); // while the list is on the screen
    await settle(1_000);
    expect(keys()[3]).toBe('dan: Challenge, Friends');
  });

  it('its keys stay on the page while others come and go, and while the player there does something else: a press on one is not lost', async () => {
    show();
    await settle(1_000);
    const key = look.find('[data-uid="bob"] .challenge-key');
    const friends = look.find('[data-uid="bob"] .friends-player-button');
    const taken: Node[] = [];
    const watch = new MutationObserver((all) => all.forEach(({ removedNodes }) => taken.push(...removedNodes)));
    watch.observe(look.find('#lobby-players'), { childList: true, subtree: true });
    show('match');
    show();
    online.emit(snapshotOf([user('bob', 'Bob'), user('dan', 'Dan', 'queue')])); // Ann's own row and Cat's are gone
    online.emit(snapshotOf([user('ann', 'Ann'), user('abe', 'Abe'), user('bob', 'Bob', 'willow')]));
    await settle();
    watch.disconnect();
    expect(taken.filter((node) => node.contains(key) || node.contains(friends))).toEqual([]);
    expect([key.isConnected, keys()]).toEqual([true, ['ann: ', 'abe: Add friend', 'bob: Challenge, Friends']]);
    expect(look.seen('[data-uid="bob"] .lobby-player-status')).toBe('playing Willow');
  });

  it('it challenges, takes back, and is off while the player searches', async () => {
    show();
    await settle(1_000);
    look.press('[data-uid="bob"] .challenge-key');
    await settle();
    expect([challenges.calls, keys()[1]]).toEqual([['challenge bob'], 'bob: Take back, Friends']);
    await settle(SETTLE_MS);
    look.press('[data-uid="bob"] .challenge-key');
    await settle();
    mm.set(searching(server.now()));
    expect(keys()[1]).toBe('bob: Challenge (off), Friends');
  });
});
