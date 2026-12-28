// @vitest-environment happy-dom
// The lobby in the window's three shapes (screens/lobby/layout.ts, whose table is in
// lobby-layout.test.ts): its tabs, the switch beside them, and what is there only while it is on
// screen; who is online, which the lobby follows in every shape and on every tab for the number, and
// whose list, 50 rows with the "Add friend" button of each, is drawn on screen only. Where everything
// sits is the stylesheet's: the browser suites look.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MatchmakingState } from '../../src/net/matchmaking';
import type { OnlineSnapshot } from '../../src/net/presence';
import { LOBBY_LIST_LIMIT, LobbyScreen, type LobbyScreenOptions, type MediaWatch } from '../../src/screens/LobbyScreen';
import { LOBBY_SIDES, LOBBY_TABS, type LobbyPanel, type LobbyPanelContext, type LobbySection } from '../../src/screens/lobby/panels';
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

/** A window of this size, as the lobby's media queries see it. A comma in a query is an "or". */
function fakeWindow(size: [width: number, height: number]) {
  const listeners = new Set<() => void>();
  const says = (query: string): boolean => query.split(',').some((part) => [...part.matchAll(/\((min|max)-(width|height): ([\d.]+)px\)/g)]
    .every(([, end, side, px]) => (end === 'min' ? size[side === 'width' ? 0 : 1] >= Number(px) : size[side === 'width' ? 0 : 1] <= Number(px))));
  return {
    matchMedia: (query: string): MediaWatch => ({
      get matches() { return query.includes('reduced-motion') ? false : says(query); },
      addEventListener: ((_type: string, fn: () => void) => { listeners.add(fn); }) as MediaWatch['addEventListener'],
      removeEventListener: ((_type: string, fn: () => void) => { listeners.delete(fn); }) as MediaWatch['removeEventListener'],
    }),
    resize(width: number, height: number) { size = [width, height]; for (const fn of [...listeners]) fn(); },
    listeners: () => listeners.size,
  };
}
const DESKTOP: [number, number] = [1440, 900];
const PHONE: [number, number] = [390, 844];
const PHONE_SIDE: [number, number] = [932, 430];

type Seen = Array<{ place: LobbySection; visible: boolean; online: OnlineSnapshot | null }>;

/** A panel that shows its section's name and records what it was told. */
function panel(place: LobbySection, seen: Seen): LobbyPanel {
  return {
    id: `test-${place}`,
    place,
    order: 10,
    mount(ctx: LobbyPanelContext) {
      const el = document.createElement('section');
      el.className = `lobby-panel test-panel-${place}`;
      el.textContent = `${place} panel`;
      return { el, update: () => { seen.push({ place, visible: ctx.visible, online: ctx.online }); }, dispose() {} };
    },
  };
}

function setup(size: [number, number], options: LobbyScreenOptions = {}, initial: MatchmakingState = { phase: 'idle' }) {
  const fake = fakeContext();
  const mm = new FakeMatchmaker(initial);
  const online = fakeOnline();
  const view = fakeWindow(size);
  const seen: Seen = [];
  const screen = new LobbyScreen(fake.ctx, mm, {
    subscribeOnline: online.subscribe,
    matchMedia: view.matchMedia,
    panels: [panel('play', seen), panel('profile', seen), panel('chat', seen), panel('past', seen), panel('friends', seen)],
    ...options,
  });
  document.body.replaceChildren(screen.getElement());
  return { ...fake, mm, online, view, seen, screen };
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const root = () => $('#lobby-screen')!;
/** The labels of a bar's tabs, * the open one; null while there is no bar. */
const labels = (bar: string) => {
  const list = $(bar)!;
  return list.hidden ? null : [...list.querySelectorAll<HTMLElement>('[role="tab"]')].filter((tab) => !tab.hidden)
    .map((tab) => `${(tab.querySelector('.lobby-tab-long') ?? tab).textContent}${tab.getAttribute('aria-selected') === 'true' ? '*' : ''}`).join(' ');
};
const tabs = () => labels('.lobby-tabs');
const choice = () => labels('.lobby-switch');
/** The sections on screen. */
const shown = () => [...LOBBY_TABS, ...LOBBY_SIDES].filter((section) => {
  const node = $(`#lobby-section-${section}`);
  return node !== null && !node.classList.contains('lobby-off');
}).join(' ');
const press = (id: string) => $(`#lobby-tab-${id}`)!.click();
/** How many players the list of who is online shows. */
const rows = () => document.querySelectorAll('#lobby-players .lobby-player-row').length;
const many = (n: number) => Array.from({ length: n }, (_, i) => user(`u${i}`, `Guest-${1000 + i}`));
/** The panels that were last told they are on screen. */
const watching = (seen: Seen) => (['play', 'profile', 'chat', 'past', 'friends'] as const).filter((place) => seen.filter((s) => s.place === place).at(-1)?.visible).join(' ');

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

describe("the lobby's layout", () => {
  it('wide: the tabs with the chat under them, who is online and the past games beside them, all at once; friends are in the dock', () => {
    const { online, seen } = setup(DESKTOP);
    expect([root().dataset.layout, root().dataset.chat]).toEqual(['wide', 'own']);
    expect([tabs(), choice()]).toEqual(['Play* Profile', null]);
    expect(shown()).toBe('play chat past players');
    expect(online.activeCount()).toBe(1);
    expect(watching(seen)).toBe('play chat past');

    press('profile');
    expect([tabs(), shown(), watching(seen)]).toEqual(['Play Profile*', 'profile chat past players', 'profile chat past']);
    expect($('#lobby-section-profile')!.getAttribute('aria-labelledby')).toBe('lobby-tab-profile');
    expect(online.subscriptions).toHaveLength(1); // the list went on
  });

  it('wide and low: the chat and the past games take turns behind a switch', () => {
    const { seen } = setup([1280, 720]);
    expect([root().dataset.low, root().dataset.chat]).toEqual(['true', 'shared']);
    expect([choice(), shown()]).toEqual(['Chat* Past games', 'play chat players']);
    press('past');
    expect([choice(), shown(), watching(seen)]).toEqual(['Chat Past games*', 'play past players', 'play past']);
    expect($('#lobby-section-past')!.getAttribute('role')).toBe('tabpanel');
  });

  it('medium: the past games and who is online take turns beside the chat; the list has rows only while it is there', () => {
    const { online, seen } = setup([1000, 900]);
    expect(root().dataset.layout).toBe('medium');
    expect([choice(), shown(), rows()]).toEqual(['Past games* Online', 'play chat past', 0]);
    press('players');
    expect([choice(), shown()]).toEqual(['Past games Online*', 'play chat players']);
    expect($('#lobby-players')!.textContent).toBe('Loading players…');
    online.emit(snapshotOf([user('me1', 'Guest-1314'), user('a1', 'Guest-1111')]));
    expect([rows(), seen.at(-1)?.online?.count]).toEqual([2, 2]);

    press('past');
    expect([shown(), rows()]).toEqual(['play chat past', 0]);
    online.emit(snapshotOf(many(3)));
    expect([rows(), seen.at(-1)?.online?.count]).toEqual([0, 3]); // the panels go on hearing of it
    press('players');
    expect([rows(), online.subscriptions.length]).toEqual([3, 1]); // at once: it was read all the time
  });

  it('narrow: one tab at a time, with People for the three parts beside them, and the past games in Profile', () => {
    const { online, seen } = setup(PHONE);
    expect(root().dataset.layout).toBe('narrow');
    online.emit(snapshotOf(many(3)));
    expect([tabs(), choice(), shown()]).toEqual(['Play* Profile People', null, 'play']);
    expect([rows(), watching(seen)]).toEqual([0, 'play']);
    press('people');
    expect([tabs(), choice(), shown()]).toEqual(['Play Profile People*', 'Chat* Friends Online', 'chat']);
    press('players');
    expect([choice(), shown(), rows()]).toEqual(['Chat Friends Online*', 'players', 3]);
    press('profile');
    expect([tabs(), choice(), shown(), rows()]).toEqual(['Play Profile* People', null, 'profile past', 0]);
    expect($('#lobby-section-profile')!.nextElementSibling).toBe($('#lobby-section-past'));
    expect(watching(seen)).toBe('profile past');
    press('people'); // where the player was
    expect(shown()).toBe('players');
  });

  it('a phone on its side: one tab at a time whatever its width, and the tabs in the bar; turned upright they are back over the page', () => {
    const { view } = setup(PHONE_SIDE);
    const over = () => $('.lobby-tabs')!.nextElementSibling;
    expect([root().dataset.layout, tabs(), shown()]).toEqual(['narrow', 'Play* Profile People', 'play']);
    expect([over(), $('.lobby-tabs')!.parentElement]).toEqual([$('.lobby-bar-end'), $('.lobby-navbar')]);
    press('people');
    view.resize(...PHONE);
    expect([tabs(), choice(), shown()]).toEqual(['Play Profile People*', 'Chat* Friends Online', 'chat']);
    expect(over()).toBe($('.lobby-pages'));
    view.resize(...PHONE_SIDE);
    expect([shown(), over()]).toEqual(['chat', $('.lobby-bar-end')]);
  });

  it('how many have signed up for the cup is read for the banner\'s clock, which a narrow lobby does not have', () => {
    let live = 0;
    const signUps = { cup: null, count: null, subscribe: () => { live += 1; return () => { live -= 1; }; } };
    const { view, screen } = setup(PHONE, { signUps });
    expect(live).toBe(0);
    for (const [size, wanted] of [[DESKTOP, 1], [PHONE_SIDE, 0], [[1000, 900], 1], [[768, 1024], 0], [DESKTOP, 1]] as Array<[[number, number], number]>) {
      view.resize(...size);
      expect([size, live]).toEqual([size, wanted]);
    }
    press('profile');
    expect(live).toBe(1);
    screen.destroy();
    expect(live).toBe(0);
  });

  it('in every shape the number of players online stands in the bar, on every tab, from one query', () => {
    for (const size of [DESKTOP, [1000, 900], [768, 1024], PHONE, PHONE_SIDE] as Array<[number, number]>) {
      const { online, presence, screen } = setup(size);
      presence.setConnected(true);
      online.emit(snapshotOf(many(12)));
      const number = () => [$('#lobby-online')!.textContent, $('#lobby-online')!.hidden, $('#lobby-online')!.parentElement === $('.lobby-navbar'), online.subscriptions.length, online.activeCount()];
      const there = [...document.querySelectorAll<HTMLElement>('.lobby-tabs [role="tab"]')].filter((tab) => !tab.hidden).map((tab) => tab.id.replace('lobby-tab-', ''));
      for (const tab of there) {
        press(tab);
        expect([size, tab, number()]).toEqual([size, tab, ['12 players online', false, true, 1, 1]]);
      }
      screen.destroy();
      expect(online.activeCount()).toBe(0);
    }
  });

  it('a change of tabs leaves a search alone, and its line stays over every tab', () => {
    const { mm } = setup(PHONE, {}, searching(Date.now()));
    for (const tab of ['people', 'friends', 'profile', 'play']) press(tab);
    // Only the lobby's own setWillow(false) on opening (back from "Willow while you wait"): no cancel.
    expect(mm.calls).toEqual(['setWillow:false']);
    press('profile');
    expect($('#lobby-matchmaking')!.dataset.phase).toBe('searching');
    expect($('#lobby-matchmaking')!.closest('.lobby-columns')).toBeNull();
    $('#btn-lobby-cancel')!.click();
    expect(mm.calls.at(-1)).toBe('cancel');
  });

  it('follows the window, and keeps what the player opened', () => {
    const { online, view } = setup(DESKTOP);
    online.emit(snapshotOf(many(3)));
    press('profile');
    view.resize(...PHONE);
    expect([shown(), rows()]).toEqual(['profile past', 0]);
    press('people');
    view.resize(1280, 720);
    expect([tabs(), shown(), rows()]).toEqual(['Play* Profile', 'play chat players', 3]);
    view.resize(...DESKTOP);
    expect([choice(), shown()]).toEqual([null, 'play chat past players']);
    expect($('#lobby-section-chat')!.hasAttribute('role')).toBe(false);
    expect($('#lobby-section-past')!.parentElement!.classList.contains('lobby-columns')).toBe(true);
  });

  it('without panels there is nothing to choose: no tabs, no switch', () => {
    setup(DESKTOP, { panels: [] });
    expect([tabs(), choice(), shown()]).toEqual([null, null, 'play players']);
    setup(PHONE, { panels: [] });
    expect([tabs(), shown()]).toEqual(['Play* People', 'play']);
  });

  it('a news button opens a tab here, or another screen; not while that would end a search', () => {
    const news = { slot: 'n0', title: 'Look', text: '', from: 0, end: Number.MAX_SAFE_INTEGER } as const;
    const source = (go: 'profile' | 'leaderboard' | 'cup') => ({ value: { news: [{ ...news, go }] }, subscribe: () => () => {} });
    const button = () => $('.lobby-news-item.is-on button')!;
    setup(DESKTOP, { news: source('profile') });
    button().click();
    expect(shown()).toBe('profile chat past players');
    expect(button().hidden).toBe(true); // it is open already

    const { mm, navigate } = setup(DESKTOP, { news: source('leaderboard') });
    button().click();
    expect(navigate).toHaveBeenCalledWith({ name: 'leaderboard' });
    mm.set(searching(Date.now()));
    expect(button().hidden).toBe(true);

    setup(DESKTOP, { news: source('cup') }); // no such tab in this lobby
    expect(button().hidden).toBe(true);
  });

  it('stops listening to the window with the lobby', () => {
    const { view, screen, online } = setup(DESKTOP);
    screen.destroy();
    expect(view.listeners()).toBe(0);
    expect(online.activeCount()).toBe(0);
  });
});

describe('the list of who is online', () => {
  it('shows at most 50 rows, the player first, and says so; the number counts everybody', () => {
    const { online, presence } = setup(DESKTOP);
    presence.setConnected(true);
    expect(LOBBY_LIST_LIMIT).toBe(50);
    online.emit(snapshotOf([...many(79), user('me1', 'Guest-1314')], { limit: 101 }));
    expect([rows(), $('#lobby-players .lobby-player-row')!.dataset.uid, $('#lobby-online-count')!.textContent]).toEqual([50, 'me1', '80 online']);
    expect([$('#lobby-capped-note')!.hidden, $('#lobby-capped-note')!.textContent]).toEqual([false, 'Showing the first 50 players online.']);
    online.emit(snapshotOf(many(50), { limit: 101 }));
    expect([rows(), $('#lobby-capped-note')!.hidden]).toEqual([50, true]);
  });
});

describe('"Add friend" in the list', () => {
  const names = () => [...document.querySelectorAll<HTMLElement>('#lobby-players .lobby-player-row')]
    .map((row) => `${row.dataset.uid}${row.querySelector('.friends-player-button') ? '+' : ''}`);

  it('on rows with a username, not on the player\'s own nor on guests; one button per player, kept', () => {
    const { online } = setup(DESKTOP);
    online.emit(snapshotOf([user('me1', 'Guest-1314'), user('a1', 'Ann'), user('g1', 'Guest-2222'), user('b2', 'Bo_7')]));
    expect(names()).toEqual(['me1', 'a1+', 'g1', 'b2+']);
    const before = $('#lobby-players [data-uid="a1"] .friends-player-button');
    online.emit(snapshotOf([user('me1', 'Guest-1314'), user('a1', 'Ann', 'queue'), user('b2', 'Bo_7')]));
    expect($('#lobby-players [data-uid="a1"] .friends-player-button')).toBe(before);
    expect(buttons.mounted.map((b) => b.uid)).toEqual(['a1', 'b2']);
  });

  it('disposes the buttons of players who leave the list, of rows past the 50, and all when the list is off screen', () => {
    const { online, screen } = setup(PHONE);
    press('people');
    press('players');
    const users = [user('me1', 'Guest-1314'), ...Array.from({ length: 60 }, (_, i) => user(`p${i}`, `Player_${i}`))];
    online.emit(snapshotOf(users, { limit: 200 }));
    expect(buttons.mounted).toHaveLength(49);
    expect(buttons.mounted.every((b) => !b.disposed)).toBe(true);

    // p0 leaves; p49 moves up into the 50 rows.
    online.emit(snapshotOf(users.filter((u) => u.uid !== 'p0'), { limit: 200 }));
    expect(buttons.mounted.filter((b) => b.disposed).map((b) => b.uid)).toEqual(['p0']);
    expect(buttons.mounted.filter((b) => !b.disposed)).toHaveLength(49);

    press('play');
    expect(buttons.mounted.every((b) => b.disposed)).toBe(true);

    press('people');
    online.emit(snapshotOf(users.slice(0, 3)));
    screen.destroy();
    expect(buttons.mounted.every((b) => b.disposed)).toBe(true);
  });
});
