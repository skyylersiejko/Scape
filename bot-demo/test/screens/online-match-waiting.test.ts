// @vitest-environment happy-dom
// The start screen when a match is waiting (src/screens/StartScreen.ts): the page opens there
// after a restart, and the secret of a match whose result this browser has not seen tells it,
// without going online. Without one the screen is what it was. That a match which is gone stops
// waiting is in online-match.test.ts, and with a real server in test/e2e/reconnect.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SECRET_STORAGE_PREFIX } from '../../src/net/contract';
import { StartScreen, waitingMatch } from '../../src/screens/StartScreen';

const DAY = 86_400_000;
const NOW = 1_797_500_000_000;

/** A push id made at `ms`. */
function mid(ms: number, tail = 'abcdefghijkl'): string {
  const chars = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
  let id = '';
  for (let i = 0, rest = ms; i < 8; i++, rest = Math.floor(rest / 64)) id = chars[rest % 64] + id;
  return id + tail;
}

const keep = (id: string) => localStorage.setItem(SECRET_STORAGE_PREFIX + id, 'ab'.repeat(32));
const actions = { onStart: vi.fn(), onPlayOnline: vi.fn() };
let screen: StartScreen | null = null;

function open(): HTMLElement {
  screen = new StartScreen(actions);
  document.body.replaceChildren(screen.getElement());
  return screen.getElement();
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.stubEnv('VITE_FB_MODE', 'emulator');
  vi.stubEnv('VITE_FB_PROJECT_ID', 'demo-scape-start');
  actions.onStart.mockClear();
  actions.onPlayOnline.mockClear();
  location.hash = '';
});
afterEach(() => {
  screen?.destroy();
  screen = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('the start screen with a match that is waiting', () => {
  it('says so first, and leads back to it', () => {
    const id = mid(NOW - 60_000);
    keep(id);
    const page = open();
    expect(page.firstElementChild).toBe($('#match-waiting'));
    expect($('#match-waiting p')!.textContent).toBe('A match is waiting for you. After about 1:30 away your opponent can claim the win.');
    expect($('#btn-return-match')!.textContent).toBe('Return to match');
    $('#btn-return-match')!.click();
    expect(location.hash).toBe(`#/match/${id}`);
  });

  it('keeps everything else as it is', () => {
    const before = open();
    const plain = before.outerHTML;
    screen!.destroy();
    keep(mid(NOW - 60_000));
    const rest = open().lastElementChild as HTMLElement;
    rest.style.height = '100vh';
    rest.style.removeProperty('flex');
    const same = document.createElement('div');
    same.innerHTML = plain;
    expect(rest.innerHTML).toBe((same.firstElementChild as HTMLElement).innerHTML);
    $('#btn-play')!.click();
    $('#btn-play-online')!.click();
    expect([actions.onStart.mock.calls.length, actions.onPlayOnline.mock.calls.length]).toEqual([1, 1]);
  });

  it('is there without a wait: nothing is asked of a server, and no timer runs', () => {
    keep(mid(NOW - 60_000));
    const fetched = vi.spyOn(globalThis, 'fetch');
    open();
    expect($('#match-waiting')).not.toBeNull();
    expect(fetched).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('follows another tab: the note comes when a match starts there and goes when it is over', () => {
    open();
    expect($('#match-waiting')).toBeNull();
    const id = mid(NOW);
    keep(id);
    window.dispatchEvent(new Event('storage'));
    expect($('#match-waiting')).not.toBeNull();
    const shown = $('#match-waiting');
    localStorage.setItem('scape.autopass.v1', '{}'); // something else changes
    window.dispatchEvent(new Event('storage'));
    expect($('#match-waiting')).toBe(shown);
    localStorage.removeItem(SECRET_STORAGE_PREFIX + id);
    window.dispatchEvent(new Event('storage'));
    expect($('#match-waiting')).toBeNull();
    expect($('#btn-play')).not.toBeNull();
  });

  it('a screen that was left no longer follows', () => {
    open();
    screen!.destroy();
    keep(mid(NOW));
    window.dispatchEvent(new Event('storage'));
    expect($('#match-waiting')).toBeNull();
  });
});

describe('without one', () => {
  it('the markup is untouched, but for the landscape behind it', () => {
    const root = open();
    expect(root.getAttribute('style')).toBe('position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;gap:24px;background:rgba(51, 0, 51);');
    expect([...root.children].map((child) => child.id || child.tagName)).toEqual(['CANVAS', 'willow-widget', 'IMG', 'btn-play', 'btn-play-online']);
  });

  it('a build without online play never offers one', () => {
    vi.stubEnv('VITE_FB_MODE', '');
    keep(mid(NOW - 60_000));
    open();
    expect($('#match-waiting')).toBeNull();
  });
});

describe('waitingMatch', () => {
  const store = (...keys: string[]) => ({ keys: () => keys.map((key) => (key.startsWith('scape') ? key : SECRET_STORAGE_PREFIX + key)) });

  it('is the newest match of the last day', () => {
    const [old, newer, newest] = [mid(NOW - DAY - 1), mid(NOW - 2 * 3_600_000), mid(NOW - 3_600_000)];
    expect(waitingMatch(store(newer, newest, old), NOW)).toBe(newest);
    expect(waitingMatch(store(old), NOW)).toBeNull();
    expect(waitingMatch(store(mid(NOW - DAY + 1)), NOW)).not.toBeNull();
  });

  it('looks at nothing but the secrets of matches', () => {
    expect(waitingMatch(store('scape.mp.debug.-Nx_9abcdefghijklmno', 'scape_account_v1', 'not-a-match'), NOW)).toBeNull();
    expect(waitingMatch(store(), NOW)).toBeNull();
    expect(waitingMatch(null, NOW)).toBeNull();
  });
});
