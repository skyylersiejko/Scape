// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MatchmakingState } from '../../src/net/matchmaking';
import {
  LobbyScreen,
  PAIRED_DELAY_MS,
  onlineNumber,
  type LobbyScreenOptions,
} from '../../src/screens/LobbyScreen';
import {
  FakeMatchmaker,
  HOSTILE,
  MID,
  OTHER_MID,
  fakeContext,
  fakeOnline,
  paired,
  searching,
  snapshotOf,
  user,
} from './lobby-fakes';
import { pictureOf } from '../../src/ui/portrait';

const UNREACHABLE = 'Servers are full or unreachable. You can play Willow offline.';

function setup(initial: MatchmakingState = { phase: 'idle' }, options: LobbyScreenOptions = {}) {
  const log: string[] = [];
  const fake = fakeContext(log);
  const mm = new FakeMatchmaker(initial, log);
  const online = fakeOnline();
  const screen = new LobbyScreen(fake.ctx, mm, { subscribeOnline: online.subscribe, ...options });
  document.body.replaceChildren(screen.getElement());
  return { ...fake, log, mm, online, screen };
}

function $(selector: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(selector);
}

function text(selector: string): string | null {
  return $(selector)?.textContent ?? null;
}

function view(): string | undefined {
  return $('#lobby-matchmaking')?.dataset.phase;
}

function click(selector: string): void {
  const node = $(selector);
  if (!node) throw new Error(`nothing matches ${selector}`);
  node.click();
}

function button(selector: string): HTMLButtonElement {
  const node = $(selector);
  if (!(node instanceof HTMLButtonElement)) throw new Error(`no button ${selector}`);
  return node;
}

/** The three ways to play, as their buttons stand there now. */
function ways(): string[] {
  return ['#btn-lobby-play', '#btn-lobby-willow'].map((selector) => `${button(selector).textContent}${button(selector).disabled ? ' (off)' : ''}`);
}

/** Pictures in the page besides the banner's logo and the tabs' icons: what a name or a message must never make. */
const strangePictures = () => document.querySelectorAll('img:not(.lobby-logo, .ico)').length;

/** Lets settled promises run their callbacks (timers are fake; microtasks are not). */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('LobbyScreen: idle', () => {
  it('shows the guest name, Play Online and Play Willow, and nothing about a search', () => {
    const { mm, navigate } = setup();
    expect(text('#lobby-you')).toBe('You are Guest-1314');
    expect(text('#lobby-title')).toBe('Online Lobby');
    expect(view()).toBe('idle');
    expect(ways()).toEqual(['Play Online', 'Play Willow']);
    expect(text('#lobby-matchmaking')).toBe('');
    expect(text('#lobby-unreachable')).toBe('');
    expect(mm.calls).toEqual([]);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('Play Willow opens a Willow game and leaves the queue alone', () => {
    const { mm, navigate } = setup();
    click('#btn-lobby-willow');
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({ name: 'willow' });
    expect(mm.calls).toEqual([]);
  });

  it('the name at the top opens the profile (its page, in a lobby without the tab), and Leaderboard the board', () => {
    const { navigate } = setup();
    click('#btn-lobby-me');
    click('#btn-lobby-board');
    expect(navigate.mock.calls).toEqual([[{ name: 'profile' }], [{ name: 'leaderboard' }]]);
  });

  it('Back goes to the start screen without touching the queue', () => {
    const { mm, navigate } = setup();
    click('#btn-lobby-back');
    expect(navigate).toHaveBeenCalledWith({ name: 'start' }, { replace: true });
    expect(mm.calls).toEqual([]);
  });
});

describe('LobbyScreen: who is online', () => {
  /** The number on every tab, and the one over the list; null for one that is not there. */
  const numbers = () => ['#lobby-online', '#lobby-online-count'].map((selector) => ($(selector)!.hidden ? null : text(selector)));
  const crowd = (n: number) => Array.from({ length: n }, (_, i) => user(i === 0 ? 'me1' : `u${i}`, `Guest-${1000 + i}`));
  /** A lobby with a connection. */
  const connected = () => {
    const lobby = setup();
    lobby.presence.setConnected(true);
    return lobby;
  };

  it('asks for as many as can be connected at once, and one more, of this client', () => {
    const { online, ctx } = setup();
    expect(online.subscriptions).toHaveLength(1);
    expect(online.subscriptions[0].client).toBe(ctx.client);
    expect(online.subscriptions[0].options?.limit).toBe(101);
    expect(text('#lobby-players')).toBe('Loading players…');
  });

  it('how many are online: the player alone, more, and up to a hundred exactly; the same over the list', () => {
    const { online } = connected();
    for (const [n, bar, heading] of [[1, '1 player online', '1 online'], [2, '2 players online', '2 online'], [51, '51 players online', '51 online'], [100, '100 players online', '100 online']] as const) {
      online.emit(snapshotOf(crowd(n), { limit: 101 }));
      expect(numbers()).toEqual([bar, heading]);
    }
    online.emit(snapshotOf(crowd(101), { limit: 101, capped: true }));
    expect(numbers()).toEqual(['100+ players online', '100+ online']);
    expect($('#lobby-online .lobby-number-word')!.textContent).toBe('players '); // what a small bar leaves to a screen reader
    expect($('#lobby-online .activity-dot')!.getAttribute('aria-hidden')).toBe('true');
  });

  it('no number while it isn\'t known, and no old one without a connection', () => {
    const { online, presence } = setup();
    expect(numbers()).toEqual([null, '…']);
    online.emit(snapshotOf(crowd(12)));
    expect(numbers()).toEqual([null, '…']); // it may be from before the connection was lost
    presence.setConnected(true);
    expect(numbers()).toEqual(['12 players online', '12 online']);
    presence.setConnected(false);
    expect(numbers()).toEqual([null, '…']);
    presence.setConnected(true);
    expect(numbers()).toEqual(['12 players online', '12 online']);
    online.emit(snapshotOf(crowd(3)));
    expect(numbers()).toEqual(['3 players online', '3 online']);
  });

  it('lists everyone, you first with "(you)", each with a picture and a status', () => {
    const { online } = connected();
    online.emit(snapshotOf([
      user('a1', 'Guest-1111', 'lobby', 'c4'),
      user('me1', 'Guest-1314', 'lobby'),
      user('b2', 'Guest-2222', 'queue'),
      user('c3', 'Guest-3333', 'match'),
      user('d4', 'Guest-4444', 'willow'),
      user('e5', 'Guest-5555', null),
    ]));
    expect(text('#lobby-online-count')).toBe('6 online');
    const rows = [...document.querySelectorAll('#lobby-players .lobby-player-row')].map((row) => [
      row.querySelector('.lobby-player-name')?.textContent,
      row.querySelector('.lobby-player-status')?.textContent,
    ]);
    expect(rows).toEqual([
      ['Guest-1314 (you)', 'in lobby'],
      ['Guest-1111', 'in lobby'],
      ['Guest-2222', 'searching'],
      ['Guest-3333', 'in a match'],
      ['Guest-4444', 'playing Willow'],
      ['Guest-5555', 'online'],
    ]);
    const pictures = [...document.querySelectorAll<HTMLElement>('#lobby-players .picture')].map((node) => node.dataset.picture);
    expect(pictures).toEqual([pictureOf('me1', null), 'c4', ...['b2', 'c3', 'd4', 'e5'].map((uid) => pictureOf(uid, null))]);
    expect([...document.querySelectorAll('#lobby-players .activity-dot')].map((dot) => dot.className.replace('activity-dot ', '')))
      .toEqual(['is-online', 'is-online', 'is-searching', 'is-match', 'is-willow', 'is-online']);
    expect(document.querySelectorAll('.lobby-player-you')).toHaveLength(1);
    expect($('#lobby-players .is-me')?.dataset.uid).toBe('me1');
    expect($('#lobby-capped-note')?.hidden).toBe(true);
    expect($('#lobby-players-empty')).toBeNull();
  });

  it('renders a hostile name as text', () => {
    const { online } = setup();
    online.emit(snapshotOf([user('me1', 'Guest-1314'), user('x1', HOSTILE, 'queue')]));
    expect(strangePictures()).toBe(0);
    const names = [...document.querySelectorAll<HTMLElement>('.lobby-player-name-text')].map((n) => [n.dataset.nameOf, n.textContent]);
    expect(names).toEqual([['me1', 'Guest-1314'], ['x1', HOSTILE]]);
    expect($('#lobby-players')?.innerHTML).toContain('&lt;img');
  });

  it('says when nobody else is online, when the own row is still on its way, and when it can\'t be read', () => {
    const { online } = connected();
    online.emit(snapshotOf(crowd(1)));
    expect([text('#lobby-players-empty'), $('#lobby-capped-note')!.hidden]).toEqual(['No one else is online right now.', true]);
    online.emit(snapshotOf([]));
    expect([text('#lobby-players-empty'), ...numbers()]).toEqual(['No players online.', null, '…']);
    online.emit(snapshotOf(crowd(5)));
    online.fail(new Error('permission_denied'));
    expect([text('#lobby-players-error'), document.querySelectorAll('.lobby-player-row').length, ...numbers()]).toEqual(["Couldn't load who is online.", 0, null, null]);
  });
});

describe('LobbyScreen: Play Online', () => {
  it('joins, shows joining, then searching with the time since `since` on the server clock', async () => {
    const { mm, ctx } = setup();
    click('#btn-lobby-play');
    expect(mm.calls).toEqual(['join']);
    expect(view()).toBe('joining');
    expect(text('#lobby-mm-status')).toBe('Joining the queue…');
    expect(ways()).toEqual(['Joining… (off)', 'Play Willow (off)']);
    click('#btn-lobby-play');
    expect(mm.calls).toEqual(['join']);

    // The server clock is 5 s ahead of Date.now(); the queue entry was written 42 s ago.
    mm.finishJoin(ctx.serverNow() - 42_000);
    await flush();
    expect(view()).toBe('searching');
    expect(text('#lobby-mm-status')).toBe('Searching for an opponent…');
    expect(text('#lobby-search-elapsed')).toBe('0:42');
    vi.advanceTimersByTime(1000);
    expect(text('#lobby-search-elapsed')).toBe('0:43');
    vi.advanceTimersByTime(60_000);
    expect(text('#lobby-search-elapsed')).toBe('1:43');
    expect(text('#btn-lobby-cancel')).toBe('Cancel');
    expect(text('#btn-lobby-willow-wait')).toBe('Play Willow while you wait');
    expect(ways()).toEqual(['Searching… (off)', 'Play Willow']);
    expect(mm.calls).toEqual(['join']);
  });

  it('a ranked search says who it pairs with', () => {
    const mm = setup({ ...searching(Date.now()), mode: 'ranked' } as MatchmakingState).mm;
    expect(text('#lobby-search-about')).toBe('You will be paired with a ranked player near your rating. Leaving the lobby ends the search.');
    expect(ways()).toEqual(['Play Online (off)', 'Play Willow']); // "Searching…" is for Ranked to say
    mm.set(searching(Date.now()));
    expect(text('#lobby-search-about')).toBe('You will be paired with the next player who presses Play Online. Leaving the lobby ends the search.');
  });

  it('a since in the future shows 0:00', () => {
    const { ctx } = setup(searching(Date.now() + 60_000));
    expect(ctx.serverNow()).toBeLessThan(Date.now() + 60_000);
    expect(text('#lobby-search-elapsed')).toBe('0:00');
  });

  it('Cancel leaves the queue', async () => {
    const { mm } = setup(searching(Date.now()));
    click('#btn-lobby-cancel');
    expect(mm.calls).toEqual(['setWillow:false', 'cancel']);
    await flush();
    expect(view()).toBe('idle');
    expect(ways()).toEqual(['Play Online', 'Play Willow']);
    expect($('#btn-lobby-cancel')).toBeNull();
  });

  it('while Cancel is in flight the buttons are off; a failed cancel says so', async () => {
    const { mm } = setup(searching(Date.now()));
    mm.holdCancel = true;
    click('#btn-lobby-cancel');
    expect(text('#lobby-mm-status')).toBe('Leaving the queue…');
    expect(button('#btn-lobby-cancel').disabled).toBe(true);
    expect(button('#btn-lobby-willow-wait').disabled).toBe(true);
    expect(ways()).toEqual(['Searching… (off)', 'Play Willow (off)']);
    click('#btn-lobby-cancel');
    expect(mm.calls.filter((c) => c === 'cancel')).toHaveLength(1);

    mm.failCancel('offline');
    await flush();
    expect(view()).toBe('searching');
    expect(text('#lobby-cancel-error')).toBe("Couldn't leave the queue. Try again.");
    expect(button('#btn-lobby-cancel').disabled).toBe(false);

    mm.holdCancel = false;
    click('#btn-lobby-cancel');
    await flush();
    expect(view()).toBe('idle');
    expect($('#lobby-cancel-error')).toBeNull();
  });

  it('Play Willow while you wait: setWillow(true), then the Willow route, still queued', () => {
    const { mm, log } = setup(searching(Date.now()));
    click('#btn-lobby-willow-wait');
    expect(log).toEqual(['setWillow:false', 'setWillow:true', 'navigate:willow']);
    expect(mm.state()).toMatchObject({ phase: 'searching', willow: true });
  });

  it('so does Play Willow on its card: the search goes on', () => {
    const { log } = setup(searching(Date.now()));
    click('#btn-lobby-willow');
    expect(log).toEqual(['setWillow:false', 'setWillow:true', 'navigate:willow']);
  });

  it('Back while searching cancels first, then goes to the start screen', () => {
    const { log } = setup(searching(Date.now()));
    click('#btn-lobby-back');
    expect(log).toEqual(['setWillow:false', 'cancel', 'navigate:start:replace']);
  });

  it('Back while joining also leaves the queue once the join lands', async () => {
    const { mm, log, screen } = setup();
    click('#btn-lobby-play');
    click('#btn-lobby-back');
    expect(log).toEqual(['join', 'cancel', 'navigate:start:replace']);
    screen.destroy(); // the router destroys the screen it leaves
    mm.finishJoin(Date.now());
    await flush();
    expect(log).toEqual(['join', 'cancel', 'navigate:start:replace', 'cancel']);
    expect(mm.state().phase).toBe('idle');
  });
});

describe('LobbyScreen: paired', () => {
  it('shows "Opponent found", then after 1.5 s resets mm and opens the match', () => {
    const { mm, navigate, log } = setup(searching(Date.now()));
    mm.set(paired('Guest-2042'));
    expect(view()).toBe('paired');
    expect(text('#lobby-opponent')).toBe('Opponent found: Guest-2042');
    expect(text('#lobby-mm-status')).toBe('Starting the match…');
    expect($('#btn-lobby-cancel')).toBeNull();
    expect(ways()).toEqual(['Play Online (off)', 'Play Willow (off)']);
    vi.advanceTimersByTime(PAIRED_DELAY_MS - 1);
    expect(navigate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(log.slice(-2)).toEqual(['reset', 'navigate:match']);
    expect(navigate).toHaveBeenCalledWith({ name: 'match', mid: MID });
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('opens the match when mounted while already paired', () => {
    const { navigate, mm } = setup(paired());
    expect(text('#lobby-opponent')).toBe('Opponent found: Guest-2042');
    vi.advanceTimersByTime(PAIRED_DELAY_MS);
    expect(mm.calls).toEqual(['reset']);
    expect(navigate).toHaveBeenCalledWith({ name: 'match', mid: MID });
  });

  it('renders an unreadable or hostile opponent name as text', () => {
    const { mm, navigate } = setup(searching(Date.now()));
    mm.set(paired(null));
    expect(text('#lobby-opponent')).toBe('Opponent found: another player');
    mm.set(paired(HOSTILE, OTHER_MID));
    expect(text('#lobby-opponent')).toBe(`Opponent found: ${HOSTILE}`);
    expect(strangePictures()).toBe(0);
    vi.advanceTimersByTime(PAIRED_DELAY_MS);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({ name: 'match', mid: OTHER_MID });
  });

  it('does nothing once destroyed before the delay ends', () => {
    const { mm, navigate, screen } = setup(searching(Date.now()));
    mm.set(paired());
    screen.destroy();
    vi.advanceTimersByTime(PAIRED_DELAY_MS * 4);
    expect(navigate).not.toHaveBeenCalled();
    expect(mm.calls).not.toContain('reset');
  });
});

describe('LobbyScreen: errors', () => {
  it('shows mm\'s error with Try again, which joins again', async () => {
    const { mm } = setup();
    click('#btn-lobby-play');
    mm.failJoin("Couldn't reach the queue. Check your connection.");
    await flush();
    expect(view()).toBe('error');
    expect(text('#lobby-error')).toBe("Couldn't reach the queue. Check your connection.");
    expect(text('#btn-lobby-retry')).toBe('Try again');
    expect(ways()).toEqual(['Play Online', 'Play Willow']);
    click('#btn-lobby-retry');
    expect(mm.calls).toEqual(['join', 'join']);
    expect(view()).toBe('joining');
  });

  it('shows why a join failed even when mm went back to idle', async () => {
    const { mm } = setup();
    click('#btn-lobby-play');
    mm.failJoin('The queue is closed', false);
    await flush();
    expect(view()).toBe('error');
    expect(text('#lobby-error')).toBe('The queue is closed');
    click('#btn-lobby-retry');
    expect(mm.calls).toEqual(['join', 'join']);
    expect(view()).toBe('joining');
  });

  it('renders an error message as text', () => {
    setup({ phase: 'error', message: HOSTILE });
    expect(text('#lobby-error')).toBe(HOSTILE);
    expect(strangePictures()).toBe(0);
  });
});

describe('LobbyScreen: mount, connection and teardown', () => {
  it('back from Willow while you wait: setWillow(false) on mount', () => {
    const { mm } = setup(searching(Date.now() - 5000, true));
    expect(mm.calls).toEqual(['setWillow:false']);
    expect(mm.state()).toMatchObject({ phase: 'searching', willow: false });
    expect(view()).toBe('searching');
  });

  it('does not touch willow when not searching', () => {
    for (const state of [{ phase: 'idle' }, { phase: 'joining' }, paired(), { phase: 'error', message: 'x' }] as MatchmakingState[]) {
      const { mm, screen } = setup(state);
      expect(mm.calls).toEqual([]);
      screen.destroy();
    }
  });

  it('shows the connection: Connecting…, Connected, then unreachable after 15 s without one', () => {
    const { presence } = setup();
    expect(text('#lobby-connection')).toBe('Connecting…');
    presence.setConnected(true);
    expect(text('#lobby-connection')).toBe('Connected');
    presence.setConnected(false);
    expect(text('#lobby-connection')).toBe('Connecting…');
    expect(text('#lobby-unreachable')).toBe('');
    vi.advanceTimersByTime(15_000);
    expect(text('#lobby-connection')).toBe('No connection');
    expect(text('#lobby-unreachable')).toBe(UNREACHABLE);
    presence.setConnected(true);
    expect(text('#lobby-connection')).toBe('Connected');
    expect(text('#lobby-unreachable')).toBe('');
  });

  it('stays Connected when connected at 15 s', () => {
    const { presence } = setup();
    presence.setConnected(true);
    vi.advanceTimersByTime(20_000);
    expect(text('#lobby-connection')).toBe('Connected');
  });

  it('destroy() unsubscribes everything and stops its timers; while searching it leaves the queue', () => {
    // Leaving the lobby another way than its buttons: browser Back or Forward, an edited URL.
    const { mm, online, presence, screen, navigate } = setup(searching(Date.now()));
    expect(mm.listenerCount).toBe(1);
    expect(online.activeCount()).toBe(1);
    expect(presence.listenerCount()).toBe(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    screen.destroy();
    expect(mm.listenerCount).toBe(0);
    expect(online.activeCount()).toBe(0);
    expect(presence.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(mm.calls).toEqual(['setWillow:false', 'cancel']);
    expect(mm.state().phase).toBe('idle');

    screen.destroy(); // twice is fine
    vi.advanceTimersByTime(60_000);
    expect(navigate).not.toHaveBeenCalled();
    expect(mm.calls).toEqual(['setWillow:false', 'cancel']);
  });

  it('destroy() after Play Willow while you wait keeps the player queued', () => {
    const { mm, screen, log } = setup(searching(Date.now()));
    click('#btn-lobby-willow-wait');
    screen.destroy(); // the router leaves the lobby for #/willow
    expect(log).toEqual(['setWillow:false', 'setWillow:true', 'navigate:willow']);
    expect(mm.state()).toMatchObject({ phase: 'searching', willow: true });
  });

  it('destroy() while joining leaves the queue, also once the join lands', async () => {
    const { mm, screen } = setup();
    click('#btn-lobby-play');
    screen.destroy();
    expect(mm.calls).toEqual(['join', 'cancel']);
    mm.finishJoin(Date.now());
    await flush();
    expect(mm.calls).toEqual(['join', 'cancel', 'cancel']);
    expect(mm.state().phase).toBe('idle');
  });

  it('destroy() leaves nothing when idle, in error, paired, or once the match has opened', () => {
    for (const state of [{ phase: 'idle' }, { phase: 'error', message: 'x' }, paired()] as MatchmakingState[]) {
      const { mm, screen } = setup(state);
      screen.destroy();
      expect(mm.calls).toEqual([]);
    }
    const { mm, screen } = setup(searching(Date.now()));
    mm.set(paired());
    vi.advanceTimersByTime(PAIRED_DELAY_MS); // resets mm, then opens the match
    screen.destroy();
    expect(mm.calls).toEqual(['setWillow:false', 'reset']);
  });

  it('also stops a pending paired timer', () => {
    const { mm, screen } = setup(searching(Date.now()));
    mm.set(paired());
    expect(vi.getTimerCount()).toBe(2); // paired delay and the unreachable check
    screen.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('helpers', () => {
  it('onlineNumber: exact, unless there may be more than the query asked for', () => {
    expect(onlineNumber(snapshotOf([user('a1', 'Guest-1')]))).toBe('1');
    expect(onlineNumber({ count: 100, users: [], capped: false, limit: 101 })).toBe('100');
    expect(onlineNumber({ count: 101, users: [], capped: true, limit: 101 })).toBe('100+');
  });

  it('the screens import only types from main.ts (no runtime import cycle)', () => {
    for (const file of ['LobbyScreen.ts', 'MatchFoundBanner.ts']) {
      const code = readFileSync(resolve(__dirname, '../../src/screens', file), 'utf8');
      const fromMain = [...code.matchAll(/^\s*(?:import|export)\s+([^;]*?)\s+from\s+['"]\.\.\/main(?:\.ts)?['"]/gm)];
      expect(fromMain.length, file).toBeGreaterThan(0);
      for (const match of fromMain) expect(match[1].trim(), file).toMatch(/^type\s/);
      expect(code, file).not.toMatch(/import\(\s*['"]\.\.\/main/);
    }
  });
});
