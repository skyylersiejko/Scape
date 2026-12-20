// @vitest-environment happy-dom
// The player's own connection during a match (src/ui/match/ConnectionBanner.ts): when the board is
// covered and when it is free again, what the words say at each moment, the keys meanwhile, and
// the note for iPhones and iPads.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryStore, type KeyValueStore } from '../../src/match/online/storage';
import * as chromeItems from '../../src/screens/match/chrome-items';
import {
  BACK_ONLINE_MS,
  EXIT_AFTER_MS,
  IOS_NOTE_STORAGE_KEY,
  clockText,
  connectionBanner,
  isIos,
  mountConnection,
} from '../../src/ui/match/ConnectionBanner';
import { T0 } from '../match/resilience/fixtures';
import { fakeContext } from '../screens/lobby-fakes';
import { RANKED, StatusSession, show, visible, words } from './match-status-fakes';

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const open: Array<() => void> = [];
const toLobby = vi.fn();

function mount({ ios = false, store = memoryStore() as KeyValueStore, session = new StatusSession() } = {}) {
  const shown = show(session, mountConnection(session, { store, ios, toLobby }));
  open.push(shown.close);
  return { session, store, ...shown };
}

/** True when the press got through to the board, whose keys are on document. */
function boardHears(code: string, type: 'keydown' | 'keyup' = 'keydown', from: Element = document.body): boolean {
  let heard = false;
  const board = () => { heard = true; };
  document.addEventListener(type, board);
  from.dispatchEvent(new KeyboardEvent(type, { code, bubbles: true, cancelable: true }));
  document.removeEventListener(type, board);
  return heard;
}

const covered = () => visible('#match-offline')?.classList.contains('is-covering') ?? false;
const TITLE = '#match-offline strong';
const TEXT = '#match-offline p';

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  toLobby.mockClear();
});
afterEach(() => {
  for (const close of open.splice(0)) close();
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
});

describe('the connection is gone', () => {
  it('a gap of less than a second is not worth a word', async () => {
    const { session } = mount();
    session.setConnected(false);
    await wait(999);
    expect(visible('#match-offline')).toBeNull();
    expect(boardHears('Space')).toBe(true);
    session.setConnected(true);
    session.catchUps[0].resolve();
    await wait(5_000);
    expect([visible('#match-offline'), visible('#match-online-again')]).toEqual([null, null]);
  });

  it('after a second the board is covered, and the words count up', async () => {
    const { session } = mount();
    session.setConnected(false);
    await wait(1_000);
    expect(covered()).toBe(true);
    expect(words(TITLE)).toBe('Reconnecting… 0:01');
    expect(words(TEXT)).toBe("Your moves wait until you're back. After about 1:30 offline your opponent can claim the win.");
    await wait(11_000);
    expect(words(TITLE)).toBe('Reconnecting… 0:12');
    session.emit(); // any other news does not start the count again
    expect(words(TITLE)).toBe('Reconnecting… 0:12');
  });

  it('once the opponent may claim the win, the words say so', async () => {
    const { session } = mount();
    session.setConnected(false);
    await wait(89_000);
    expect(words(TEXT)).toContain('After about 1:30 offline');
    await wait(1_000);
    expect(words(TITLE)).toBe('Reconnecting… 1:30');
    expect(words(TEXT)).toBe("You have been offline for more than 1:30, so your opponent can claim the win now. If they haven't, the match goes on when you're back.");
  });

  it('a phone that slept counts the whole time', async () => {
    const { session } = mount();
    session.setConnected(false);
    await wait(1_000);
    vi.setSystemTime(T0 + 75_000); // no timer ran meanwhile
    await wait(1_000);
    expect(words(TITLE)).toBe('Reconnecting… 1:16');
  });

  it('Space and Enter do nothing to the board while it is covered, and work again afterwards', async () => {
    const { session } = mount();
    session.setConnected(false);
    await wait(1_000);
    for (const code of ['Space', 'Enter', 'NumpadEnter']) {
      expect(boardHears(code), code).toBe(false);
      expect(boardHears(code, 'keyup'), code).toBe(false);
    }
    expect(boardHears('KeyA')).toBe(true);
    const input = document.body.appendChild(document.createElement('input'));
    expect(boardHears('Space', 'keydown', input)).toBe(true); // typing goes on
    session.setConnected(true);
    session.catchUps[0].resolve();
    await wait(0);
    expect(boardHears('Space')).toBe(true);
    expect(boardHears('Enter', 'keyup')).toBe(true);
  });

  it('the way out comes after ten seconds, not under the pointer of somebody who is playing', async () => {
    const { session } = mount();
    session.setConnected(false);
    await wait(EXIT_AFTER_MS - 1_000);
    expect(covered()).toBe(true);
    expect(visible('#btn-offline-lobby')).toBeNull();
    await wait(1_000);
    const exit = visible('#btn-offline-lobby')!;
    expect(exit.textContent).toBe('Exit to Lobby');
    expect(boardHears('Enter', 'keydown', exit)).toBe(true); // it can be pressed with a key
    exit.click();
    expect(toLobby).toHaveBeenCalledTimes(1);
  });

  it('during the Ancient picks the words are about the choice', async () => {
    const { session } = mount();
    session.setPhase('picking');
    session.setConnected(false);
    await wait(1_000);
    expect(covered()).toBe(true);
    expect(words(TEXT)).toBe("Choose your Ancient as soon as you're back. If a player doesn't choose in time, nobody wins the match.");
    session.metaValue = RANKED;
    session.emit();
    expect(words(TEXT)).toBe("Choose your Ancient as soon as you're back. A player who doesn't choose in time loses the match.");
    session.pick = 'misty_isle';
    session.emit();
    expect(words(TEXT)).toBe("Your Ancient is chosen. The match starts when you're back and your opponent has chosen too.");
  });

  it('after the match it is only a line: the result can be read and left', async () => {
    const { session } = mount();
    session.end({ void: { why: 'stale', by: 'bob2', at: T0 } });
    session.setConnected(false);
    await wait(60_000);
    expect(words('#match-offline')).toBe('Reconnecting… 1:00');
    expect(covered()).toBe(false);
    expect(boardHears('Space')).toBe(true);
  });
});

describe('the connection is back', () => {
  it('the board stays covered until the missed moves are in; then "Back online" for two seconds', async () => {
    const { session } = mount();
    session.setConnected(false);
    await wait(12_000);
    session.setConnected(true);
    session.emit();
    await wait(700);
    expect(session.catchUps).toHaveLength(1);
    expect(covered()).toBe(true);
    expect(boardHears('Space')).toBe(false);
    session.catchUps[0].resolve();
    await wait(0);
    expect(visible('#match-offline')).toBeNull();
    expect(words('#match-online-again')).toBe('Back online');
    await wait(BACK_ONLINE_MS - 1);
    expect(visible('#match-online-again')).not.toBeNull();
    await wait(1);
    expect(visible('#match-online-again')).toBeNull();
  });

  it('lost again while the moves are read: that reading no longer frees the board', async () => {
    const { session } = mount();
    session.setConnected(false);
    await wait(2_000);
    session.setConnected(true);
    session.setConnected(false);
    session.catchUps[0].resolve();
    await wait(3_000);
    expect(covered()).toBe(true);
    expect(words(TITLE)).toBe('Reconnecting… 0:05');
    session.setConnected(true);
    session.catchUps[1].resolve();
    await wait(0);
    expect(covered()).toBe(false);
  });

  it('lost again right after: "Back online" makes room at once', async () => {
    const { session } = mount();
    session.setConnected(false);
    await wait(2_000);
    session.setConnected(true);
    session.catchUps[0].resolve();
    await wait(100);
    session.setConnected(false);
    expect(visible('#match-online-again')).toBeNull();
    await wait(1_000);
    expect(words(TITLE)).toBe('Reconnecting… 0:01');
  });
});

it('leaves nothing behind when the player leaves the match while it is covered', async () => {
  const { session, close } = mount();
  session.setConnected(false);
  await wait(2_000);
  session.setConnected(true);
  close();
  session.catchUps[0].resolve();
  await wait(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(boardHears('Space')).toBe(true);
});

describe('the note for iPhones and iPads', () => {
  const NOTE = '#match-ios-note p';

  it('is there from the Ancient picks on, until it has been read once on this device', async () => {
    const session = new StatusSession();
    session.setPhase('picking');
    const first = mount({ ios: true, session });
    expect(words(NOTE)).toBe('Keep Scape open during a match. iPhones and iPads pause it in the background: '
      + 'after about 1:30 away your opponent can claim the win, and if you miss the choice of your Ancient, the match ends with no winner.');
    first.close();
    const second = mount({ ios: true, store: first.store });
    expect(visible(NOTE)).not.toBeNull(); // nobody read it
    visible('#btn-ios-note-ok')!.click();
    expect(visible(NOTE)).toBeNull();
    second.close();
    mount({ ios: true, store: first.store });
    expect(visible(NOTE)).toBeNull();
  });

  it('says what a missed choice means in a ranked match', () => {
    const session = new StatusSession();
    session.metaValue = RANKED;
    mount({ ios: true, session });
    expect(words(NOTE)).toContain('if you miss the choice of your Ancient, you lose the match.');
  });

  it('makes room while the connection is gone, and goes with the match', async () => {
    const { session } = mount({ ios: true });
    session.setConnected(false);
    await wait(1_000);
    expect(visible(NOTE)).toBeNull();
    session.setConnected(true);
    session.catchUps[0].resolve();
    await wait(0);
    expect(visible(NOTE)).not.toBeNull();
    session.end({ void: { why: 'stale', by: 'bob2', at: T0 } });
    expect(visible(NOTE)).toBeNull();
  });

  it('is not for other devices, and works where nothing can be stored', () => {
    const other = mount();
    expect(visible(NOTE)).toBeNull();
    other.close();
    const refuse = () => { throw new Error('storage is blocked'); };
    mount({ ios: true, store: { getItem: refuse, setItem: refuse, removeItem: refuse, keys: refuse } });
    visible('#btn-ios-note-ok')!.click();
    expect(visible(NOTE)).toBeNull();
  });

  it('knows an iPhone and an iPad from the rest', () => {
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
    const device = (userAgent: string, platform: string, maxTouchPoints: number) => isIos({ userAgent, platform, maxTouchPoints });
    expect(device('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15', 'iPhone', 5)).toBe(true);
    expect(device(mac, 'MacIntel', 5)).toBe(true); // an iPad
    expect(device(mac, 'MacIntel', 0)).toBe(false);
    expect(device('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Win32', 10)).toBe(false);
    expect(device('Mozilla/5.0 (Linux; Android 15; Pixel 9)', 'Linux armv81', 5)).toBe(false);
  });
});

it('is an item over the dialogs of the match screen: its way out is the lobby, its note is in localStorage', async () => {
  expect(Object.values(chromeItems)).toContain(connectionBanner);
  expect(connectionBanner.slot).toBe('result');
  const { ctx, navigate } = fakeContext();
  const session = new StatusSession();
  session.setConnected(false);
  const item = connectionBanner.mount({ ...ctx, session } as never);
  document.body.append(item.el!);
  item.update!();
  await wait(EXIT_AFTER_MS);
  visible('#btn-offline-lobby')!.click();
  expect(navigate).toHaveBeenCalledWith({ name: 'lobby' }, { replace: true });
  document.querySelector<HTMLElement>('#btn-ios-note-ok')!.click();
  expect(Object.keys(localStorage)).toEqual([IOS_NOTE_STORAGE_KEY]);
  item.dispose();
});

it('writes times as minutes and seconds, rounding up unless told otherwise', () => {
  expect([0, 1, 999, 1_000, 59_001, 90_000, 180_000].map((ms) => clockText(ms))).toEqual(['0:00', '0:01', '0:01', '0:01', '1:00', '1:30', '3:00']);
  expect([999, 12_999, 61_999].map((ms) => clockText(ms, Math.floor))).toEqual(['0:00', '0:12', '1:01']);
  expect(clockText(-500)).toBe('0:00');
});
