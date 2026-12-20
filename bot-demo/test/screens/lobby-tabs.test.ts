// @vitest-environment happy-dom
// The lobby on a narrow screen (p1-mobile; retention §6.4): tabs Play | Players | Chat | Friends
// below 900 px, Play first, Me at the bottom bar; the list of who is online at most 50 rows and
// listening only while it is on screen; the "Add friend" button of each row, disposed with it.
// Where the tabs sit (top or bottom) is the stylesheet's: the browser suite (test/e2e/mobile) looks.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MatchmakingState } from '../../src/net/matchmaking';
import type { OnlineSnapshot } from '../../src/net/presence';
import { LOBBY_LIST_LIMIT, LOBBY_TABS_QUERY, LobbyScreen, type LobbyScreenOptions, type MediaWatch } from '../../src/screens/LobbyScreen';
import type { LobbyPanel, LobbyPanelContext, LobbyTab } from '../../src/screens/lobby/panels';
import { FakeMatchmaker, fakeContext, fakeOnline, searching, snapshotOf, user } from './lobby-fakes';

// The friends' button reads the page's friends from the database: here a stand-in that counts.
const buttons = vi.hoisted(() => ({ mounted: [] as Array<{ uid: string; disposed: boolean }> }));
vi.mock('../../src/ui/friend-actions', () => ({
  mountFriendButton: (_ctx: unknown, player: { uid: string; name: string }) => {
    const record = { uid: player.uid, disposed: false };
    buttons.mounted.push(record);
    const el = document.createElement('button');
    el.className = 'friends-player-button is-compact';
    el.dataset.uid = player.uid;
    el.textContent = 'Add friend';
    return { el, update() {}, dispose() { record.disposed = true; } };
  },
}));

/** A media query the test turns on and off. */
function fakeMedia(narrow: boolean) {
  const listeners = new Set<() => void>();
  const asked: string[] = [];
  const watch: MediaWatch = {
    get matches() { return narrow; },
    addEventListener: ((_type: string, fn: () => void) => { listeners.add(fn); }) as MediaWatch['addEventListener'],
    removeEventListener: ((_type: string, fn: () => void) => { listeners.delete(fn); }) as MediaWatch['removeEventListener'],
  };
  return {
    asked,
    matchMedia: (query: string) => { asked.push(query); return watch; },
    set(next: boolean) { narrow = next; for (const fn of [...listeners]) fn(); },
    listeners: () => listeners.size,
  };
}

/** A panel that shows its tab's name and records what it was told. */
function panel(tab: LobbyTab, seen: Array<{ tab: LobbyTab; visible: boolean; online: OnlineSnapshot | null }>): LobbyPanel {
  return {
    id: `test-${tab}`,
    tab,
    order: 10,
    mount(ctx: LobbyPanelContext) {
      const el = document.createElement('section');
      el.className = `lobby-panel test-panel-${tab}`;
      el.textContent = `${tab} panel`;
      return { el, update: () => { seen.push({ tab, visible: ctx.visible, online: ctx.online }); }, dispose() {} };
    },
  };
}

function setup(narrow: boolean, options: LobbyScreenOptions = {}, initial: MatchmakingState = { phase: 'idle' }) {
  const fake = fakeContext();
  const mm = new FakeMatchmaker(initial);
  const online = fakeOnline();
  const media = fakeMedia(narrow);
  const seen: Array<{ tab: LobbyTab; visible: boolean; online: OnlineSnapshot | null }> = [];
  const screen = new LobbyScreen(fake.ctx, mm, {
    subscribeOnline: online.subscribe,
    matchMedia: media.matchMedia,
    panels: [panel('play', seen), panel('chat', seen), panel('friends', seen)],
    ...options,
  });
  document.body.replaceChildren(screen.getElement());
  return { ...fake, mm, online, media, seen, screen };
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const root = () => $('#lobby-screen')!;
/** The tabs' labels, and which one is open. */
const tabs = () => [...document.querySelectorAll<HTMLElement>('.lobby-tab[role="tab"]')]
  .map((t) => `${t.textContent}${t.getAttribute('aria-selected') === 'true' ? '*' : ''}`);
/** What is on screen: the sections not taken away by the open tab. */
const shown = () => [
  ['play', $('#lobby-section-play')],
  ['players', $('#lobby-section-players')],
  ['chat', $('#lobby-section-chat')],
  ['friends', $('#lobby-section-friends')],
].filter(([, node]) => node && !(node as HTMLElement).classList.contains('lobby-off-tab')).map(([tab]) => tab);
const press = (selector: string) => $(selector)!.click();
const many = (n: number) => Array.from({ length: n }, (_, i) => user(`u${i}`, `Guest-${1000 + i}`));
/** The latest visibility each panel was told. */
const visibility = (seen: Array<{ tab: LobbyTab; visible: boolean }>) =>
  Object.fromEntries((['play', 'chat', 'friends'] as const).map((tab) => [tab, seen.filter((s) => s.tab === tab).at(-1)?.visible]));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  buttons.mounted.length = 0;
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the lobby\'s layout', () => {
  it('from 900 px: every section at once, the list listening, every panel visible', () => {
    const { online, media, seen } = setup(false);
    expect(media.asked).toEqual([LOBBY_TABS_QUERY]);
    expect(root().dataset.layout).toBe('wide');
    expect(shown()).toEqual(['play', 'players', 'chat', 'friends']);
    expect(online.activeCount()).toBe(1);
    expect(visibility(seen)).toEqual({ play: true, chat: true, friends: true });
  });

  it('below 900 px: tabs, Play first and alone; the list does not listen while Play is open', () => {
    const { online, seen } = setup(true);
    expect(root().dataset.layout).toBe('tabs');
    expect(tabs()).toEqual(['Play*', 'Players', 'Chat', 'Friends']);
    expect(shown()).toEqual(['play']);
    expect(online.activeCount()).toBe(0);
    expect(visibility(seen)).toEqual({ play: true, chat: false, friends: false });
    expect($('#lobby-section-play')!.getAttribute('role')).toBe('tabpanel');
  });

  it('Players opens the list and starts it; another tab stops it and tells the panels', () => {
    const { online, seen } = setup(true);
    press('#lobby-tab-players');
    expect(tabs()).toEqual(['Play', 'Players*', 'Chat', 'Friends']);
    expect(shown()).toEqual(['players']);
    expect(online.activeCount()).toBe(1);
    expect($('#lobby-players')!.textContent).toBe('Loading players…');
    online.emit(snapshotOf([user('me1', 'Guest-1314'), user('a1', 'Guest-1111')]));
    expect(document.querySelectorAll('#lobby-players .lobby-player-row')).toHaveLength(2);
    expect(seen.at(-1)?.online?.count).toBe(2);

    press('#lobby-tab-chat');
    expect(shown()).toEqual(['chat']);
    expect(online.activeCount()).toBe(0);
    expect(document.querySelectorAll('#lobby-players .lobby-player-row')).toHaveLength(0);
    expect(seen.at(-1)?.online).toBeNull();
    expect(visibility(seen)).toEqual({ play: false, chat: true, friends: false });
  });

  it('a tab change leaves a search alone', () => {
    const { mm } = setup(true, {}, searching(Date.now()));
    press('#lobby-tab-players');
    press('#lobby-tab-friends');
    press('#lobby-tab-play');
    // Only the lobby's own setWillow(false) on opening (back from "Willow while you wait"): no cancel.
    expect(mm.calls).toEqual(['setWillow:false']);
    expect($('#lobby-matchmaking')!.dataset.phase).toBe('searching');
  });

  it('follows the screen: narrower shows tabs, wider every section again', () => {
    const { online, media } = setup(false);
    media.set(true);
    expect(root().dataset.layout).toBe('tabs');
    expect(shown()).toEqual(['play']);
    expect(online.activeCount()).toBe(0);
    media.set(false);
    expect(shown()).toEqual(['play', 'players', 'chat', 'friends']);
    expect(online.activeCount()).toBe(1);
    expect($('#lobby-section-play')!.hasAttribute('role')).toBe(false);
  });

  it('has no tab for a section without panels', () => {
    setup(true, { panels: [] });
    expect(tabs()).toEqual(['Play*', 'Players']);
  });

  it('the arrow keys move along the tabs', () => {
    setup(true);
    const play = $('#lobby-tab-play')!;
    play.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(tabs()).toEqual(['Play', 'Players*', 'Chat', 'Friends']);
    expect(document.activeElement?.id).toBe('lobby-tab-players');
    $('#lobby-tab-players')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(tabs()).toEqual(['Play', 'Players', 'Chat', 'Friends*']);
    $('#lobby-tab-friends')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(tabs()).toEqual(['Play*', 'Players', 'Chat', 'Friends']);
  });

  it('Me opens the player\'s own profile', () => {
    const { navigate } = setup(true);
    press('#btn-lobby-me');
    expect(navigate).toHaveBeenCalledWith({ name: 'profile' });
  });

  it('stops listening to the screen with the lobby', () => {
    const { media, screen, online } = setup(false);
    screen.destroy();
    expect(media.listeners()).toBe(0);
    expect(online.activeCount()).toBe(0);
  });
});

describe('the list of who is online', () => {
  it('asks for at most 50 players and shows at most 50 rows', () => {
    const { online } = setup(false, { onlineLimit: 200 });
    expect(LOBBY_LIST_LIMIT).toBe(50);
    online.emit(snapshotOf([user('me1', 'Guest-1314'), ...many(79)], { limit: 200 }));
    const rows = document.querySelectorAll<HTMLElement>('#lobby-players .lobby-player-row');
    expect(rows).toHaveLength(50);
    expect(rows[0].dataset.uid).toBe('me1');
    expect($('#lobby-online-count')!.textContent).toBe('80 online');
    expect($('#lobby-capped-note')!.hidden).toBe(false);
    expect($('#lobby-capped-note')!.textContent).toBe('Showing the first 50 players online.');
  });

  it('by default asks the server for 50', () => {
    const { online } = setup(false);
    expect(online.subscriptions[0].options?.limit).toBe(50);
  });
});

describe('"Add friend" in the list', () => {
  const names = () => [...document.querySelectorAll<HTMLElement>('#lobby-players .lobby-player-row')]
    .map((row) => `${row.dataset.uid}${row.querySelector('.friends-player-button') ? '+' : ''}`);

  it('on rows with a username, not on the player\'s own nor on guests; one button per player, kept', () => {
    const { online } = setup(false);
    online.emit(snapshotOf([user('me1', 'Guest-1314'), user('a1', 'Ann'), user('g1', 'Guest-2222'), user('b2', 'Bo_7')]));
    expect(names()).toEqual(['me1', 'a1+', 'g1', 'b2+']);
    const before = $('#lobby-players [data-uid="a1"] .friends-player-button');
    online.emit(snapshotOf([user('me1', 'Guest-1314'), user('a1', 'Ann', 'queue'), user('b2', 'Bo_7')]));
    expect($('#lobby-players [data-uid="a1"] .friends-player-button')).toBe(before);
    expect(buttons.mounted.map((b) => b.uid)).toEqual(['a1', 'b2']);
  });

  it('disposes the buttons of players who leave the list, of rows past the 50, and all when the list is off screen', () => {
    const { online, screen } = setup(true);
    press('#lobby-tab-players');
    const users = [user('me1', 'Guest-1314'), ...Array.from({ length: 60 }, (_, i) => user(`p${i}`, `Player_${i}`))];
    online.emit(snapshotOf(users, { limit: 200 }));
    expect(buttons.mounted).toHaveLength(49);
    expect(buttons.mounted.every((b) => !b.disposed)).toBe(true);

    // p0 leaves; p49 moves up into the 50 rows.
    online.emit(snapshotOf(users.filter((u) => u.uid !== 'p0'), { limit: 200 }));
    expect(buttons.mounted.filter((b) => b.disposed).map((b) => b.uid)).toEqual(['p0']);
    expect(buttons.mounted.filter((b) => !b.disposed)).toHaveLength(49);

    press('#lobby-tab-play');
    expect(buttons.mounted.every((b) => b.disposed)).toBe(true);

    press('#lobby-tab-players');
    online.emit(snapshotOf(users.slice(0, 3)));
    screen.destroy();
    expect(buttons.mounted.every((b) => b.disposed)).toBe(true);
  });
});
