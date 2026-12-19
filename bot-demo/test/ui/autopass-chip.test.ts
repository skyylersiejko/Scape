// @vitest-environment happy-dom
// Auto-pass as the player meets it (src/ui/match/AutoPassChip.ts): the switch and what this
// device remembers, the explanation the first time, the notice after a pass, and the presses
// that come just too late. When it passes at all is autopass.ts's business
// (test/match/online/autopass.test.ts); the item in real browsers: test/e2e/autopass.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryStore, type KeyValueStore } from '../../src/match/online/storage';
import * as chromeItems from '../../src/screens/match/chrome-items';
import { AUTO_PASS_STORAGE_KEY, LATE_PRESS_MS, autoPassChip, mountAutoPass } from '../../src/ui/match/AutoPassChip';
import { position } from '../legal/positions';
import { AutoSession, T0, headOf } from '../match/resilience/fixtures';
import { P2 } from '../reducer/fixtures';

const LATENCY = 100;
/** When the pass of a window shown at 0 is sent, and when it has landed. */
const SENT = 800;
const LANDED = SENT + LATENCY;
const NOTICE = 'Passed automatically: no response';

/** The opponent's Ignite on the stack; I have nothing, or an Ignite. */
const nothing = position({ stack: [['opp', 'ignite']] }, P2);
const answer = position({ stack: [['opp', 'ignite']], me: { hand: ['ignite'] } }, P2);

const $ = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const open: Array<() => void> = [];

/** The item on the page for a match in which `state` has just arrived. */
function mount({ store = memoryStore() as KeyValueStore, state = nothing } = {}) {
  const session = new AutoSession(P2, LATENCY);
  session.tip(state, 7, headOf(state, 7, T0));
  const item = mountAutoPass(session, store);
  item.update!();
  document.body.append(item.el!);
  const close = () => {
    item.dispose();
    item.el!.remove();
  };
  open.push(close);
  return { session, item, store, close, sent: () => session.calls.map((c) => [c.action.t, c.opts?.ifSeq, c.at - T0]) };
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  for (const close of open.splice(0)) close();
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
});

describe('the switch', () => {
  it('is on until it is switched off, and this device remembers it', async () => {
    const first = mount();
    const chip = $('#btn-auto-pass');
    expect(chip.textContent).toBe('Auto-pass: on');
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    chip.click();
    expect(chip.textContent).toBe('Auto-pass: off');
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    await wait(5_000);
    expect(first.sent()).toEqual([]);
    first.close();

    // The next match on this device.
    const second = mount({ store: first.store });
    expect($('#btn-auto-pass').textContent).toBe('Auto-pass: off');
    await wait(5_000);
    expect(second.sent()).toEqual([]);
    $('#btn-auto-pass').click();
    expect($('#btn-auto-pass').textContent).toBe('Auto-pass: on');
    second.close();
    mount({ store: first.store });
    expect($('#btn-auto-pass').textContent).toBe('Auto-pass: on');
  });

  it('switched off in the middle of a window, it does not pass it; switched on again, it does', async () => {
    const { sent } = mount();
    await wait(700);
    $('#btn-auto-pass').click();
    await wait(5_000);
    expect(sent()).toEqual([]);
    $('#btn-auto-pass').click();
    expect(sent()).toEqual([['passPriority', 7, 5_700]]);
  });

  it('lives in localStorage under its own key', () => {
    const ctx = { session: new AutoSession(P2, LATENCY) } as never;
    const item = autoPassChip.mount(ctx);
    (item.el!.querySelector('#btn-auto-pass') as HTMLElement).click();
    item.dispose();
    expect(Object.keys(localStorage)).toEqual(['scape.autopass.v1']);
    const next = autoPassChip.mount(ctx);
    expect(next.el!.querySelector('#btn-auto-pass')!.textContent).toBe('Auto-pass: off');
    next.dispose();
  });

  it('counts as on when what is stored cannot be read, and works where nothing can be stored', () => {
    for (const text of ['', 'off', '{', '[]', '"off"', '7', 'null', '{"on":"false"}']) {
      const { close } = mount({ store: memoryStore({ [AUTO_PASS_STORAGE_KEY]: text }) });
      expect($('#btn-auto-pass').textContent, text).toBe('Auto-pass: on');
      close();
    }
    const refuse = () => {
      throw new Error('storage is blocked');
    };
    const blocked: KeyValueStore = { getItem: refuse, setItem: refuse, removeItem: refuse, keys: refuse };
    mount({ store: blocked });
    $('#btn-auto-pass').click();
    expect($('#btn-auto-pass').textContent).toBe('Auto-pass: off');
  });

  it('is there only while the match is being played', () => {
    const { session, item } = mount();
    for (const [phase, hidden] of [['picking', true], ['playing', false], ['ended', true]] as const) {
      session.setPhase(phase);
      item.update!();
      expect(item.el!.hidden, phase).toBe(hidden);
    }
  });

  it('is never pressed with Space, which is the board\'s key; with Enter it is', () => {
    mount();
    const pressedBy = (code: string) => $('#btn-auto-pass').dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true, cancelable: true }));
    expect(pressedBy('Space')).toBe(false); // the browser presses a button on keyup, unless that is prevented
    expect(pressedBy('Enter')).toBe(true);
  });

  it('is an item in the corner of the match screen', () => {
    expect(Object.values(chromeItems)).toContain(autoPassChip);
    expect(autoPassChip.slot).toBe('corner');
  });
});

describe('the explanation', () => {
  const shown = () => !$('#auto-pass-hint').hidden;

  it('comes up the first time, until it is read; then never again on this device', () => {
    const { store, close } = mount();
    expect(shown()).toBe(true);
    expect($('#auto-pass-hint p').textContent)
      .toBe('When you have no response, the game passes for you. Turn this off to always stop.');
    close();
    const again = mount({ store }); // left without reading it
    expect(shown()).toBe(true);
    $('#btn-auto-pass-ok').click();
    expect(shown()).toBe(false);
    expect($('#btn-auto-pass').textContent).toBe('Auto-pass: on');
    again.close();
    mount({ store });
    expect(shown()).toBe(false);
  });

  it('is not needed any more by someone who has used the switch', () => {
    const { store, close } = mount();
    $('#btn-auto-pass').click();
    expect(shown()).toBe(false);
    close();
    mount({ store });
    expect(shown()).toBe(false);
  });
});

describe('the notice', () => {
  const notice = () => $('#auto-pass-notice').textContent;

  it('says so when a pass has landed, for two seconds, where a screen reader hears it', async () => {
    mount();
    expect($('#auto-pass-notice').getAttribute('aria-live')).toBe('polite');
    await wait(LANDED - 1);
    expect(notice()).toBe('');
    await wait(1);
    expect(notice()).toBe(NOTICE);
    await wait(1_999);
    expect(notice()).toBe(NOTICE);
    await wait(1);
    expect(notice()).toBe('');
  });

  it('stays for two seconds after the last of several passes', async () => {
    const { session } = mount();
    await wait(LANDED);
    session.tip(nothing, 9, headOf(nothing, 9, Date.now())); // the next window, at once
    await wait(LANDED + 1_999);
    expect(session.landed.map((l) => l.seq)).toEqual([8, 10]);
    expect(notice()).toBe(NOTICE);
    await wait(1);
    expect(notice()).toBe('');
  });

  it('says nothing when the player was faster, nor for a window that is theirs', async () => {
    const { session, sent, close } = mount();
    const said: string[] = [];
    new MutationObserver(() => said.push(notice()!)).observe($('#auto-pass-notice'), { childList: true });
    await wait(750);
    void session.submit({ t: 'passPriority' }, { ifSeq: 7 }); // lands at 850
    await wait(3_000);
    expect(sent()).toEqual([['passPriority', 7, 750], ['passPriority', 7, SENT]]);
    expect(session.landed).toHaveLength(1);
    expect(said).toEqual([]);
    close();

    mount({ state: answer });
    await wait(10_000);
    expect(notice()).toBe('');
  });
});

describe('after a missed deadline', () => {
  const PAUSED_TITLE = 'You missed a deadline. Auto-pass starts again after your next move.';
  const PAUSED_NOTICE = 'Auto-pass paused: you missed a deadline';
  /** The opponent's Ignite on the stack, nothing to answer it with, and `n` deadlines of mine missed. */
  const missed = (n: number) => position({ stack: [['opp', 'ignite']], over: { timeouts: { [P2]: n } } }, P2);
  /** The switch as the player sees it and as a screen reader names it. */
  const chip = () => {
    const button = $('#btn-auto-pass');
    return { text: button.textContent, pressed: button.getAttribute('aria-pressed'), name: button.getAttribute('aria-label'), title: button.title };
  };
  const PAUSED = { text: 'Auto-pass: paused', pressed: 'true', name: 'Auto-pass: paused', title: PAUSED_TITLE };
  const ON = { text: 'Auto-pass: on', pressed: 'true', name: 'Auto-pass', title: 'The game passes for you when you have no response. Click to always stop.' };

  /** Every text the notice has had since the item came up, in order. */
  function notices(): string[] {
    const notice = $('#auto-pass-notice');
    const said = notice.textContent ? [notice.textContent] : [];
    new MutationObserver(() => {
      if (notice.textContent) said.push(notice.textContent);
    }).observe(notice, { childList: true });
    return said;
  }

  /** The next window of the kind, after the last move that landed, with my count as the reducer left it. */
  function nextWindow(session: AutoSession): void {
    const last = session.landed.at(-1)!;
    const state = missed(last.timeouts);
    session.tip(state, last.seq + 1, headOf(state, last.seq + 1, Date.now()));
  }

  it('nothing is passed, and the switch says paused, to a screen reader too; the notice says it once per hold', async () => {
    const { session, sent } = mount({ state: missed(1) });
    const said = notices();
    await wait(0);
    expect(chip()).toEqual(PAUSED);
    expect(said).toEqual([PAUSED_NOTICE]);
    expect($('#auto-pass-notice').getAttribute('aria-live')).toBe('polite');
    await wait(5_000);
    expect(sent()).toEqual([]);
    expect([chip(), $('#auto-pass-notice').textContent]).toEqual([PAUSED, '']);

    // The window runs out (the player's own client claims it, deadlines.ts): one more missed deadline, the same hold.
    void session.submit({ t: 'claimTimeout' });
    await wait(LATENCY);
    nextWindow(session);
    await wait(5_000);
    expect(session.landed.map((l) => [l.t, l.timeouts])).toEqual([['claimTimeout', 2]]);
    expect(sent()).toEqual([['claimTimeout', undefined, 5_000]]);
    expect(chip()).toEqual(PAUSED);
    expect(said).toEqual([PAUSED_NOTICE]);
  });

  it('a pass by hand ends it: the switch says on again, and the next window is passed', async () => {
    const { session, sent } = mount({ state: missed(1) });
    const said = notices();
    await wait(1_000);
    void session.submit({ t: 'passPriority' }); // the player's own press
    await wait(LATENCY);
    expect(session.landed.map((l) => [l.t, l.timeouts])).toEqual([['passPriority', 0]]);
    expect(chip()).toEqual(ON);
    nextWindow(session);
    await wait(SENT + LATENCY);
    expect(sent().map(([t]) => t)).toEqual(['passPriority', 'passPriority']);
    expect(said).toEqual([PAUSED_NOTICE, NOTICE]);
  });

  it('switched off it says off, as always; switched on again during the hold, paused', async () => {
    mount({ state: missed(1) });
    $('#btn-auto-pass').click();
    expect(chip()).toEqual({
      text: 'Auto-pass: off', pressed: 'false', name: 'Auto-pass',
      title: 'The game always waits for you. Click to let it pass when you have no response.',
    });
    $('#btn-auto-pass').click();
    expect(chip()).toEqual(PAUSED);
  });

  it('a player who has missed nothing never sees it', async () => {
    const { sent } = mount();
    const said = notices();
    expect(chip()).toEqual(ON);
    await wait(LANDED);
    expect(sent()).toEqual([['passPriority', 7, SENT]]);
    expect(said).toEqual([NOTICE]);
  });
});

describe('a press that comes just too late', () => {
  /** The board's side of it: a pass button in the action bar, and the Space key. */
  function board() {
    const bar = document.createElement('button');
    bar.id = 'btn-pass-priority';
    bar.getBoundingClientRect = () => ({ left: 1073, top: 509, width: 176, height: 43 }) as DOMRect;
    document.body.append(bar);
    const spaces: number[] = [];
    const onSpace = (e: Event) => {
      if ((e as KeyboardEvent).code === 'Space') spaces.push(Date.now() - T0);
    };
    document.addEventListener('keydown', onSpace);
    open.push(() => document.removeEventListener('keydown', onSpace));
    return {
      spaces,
      /** Whether the Space reached the board. */
      space(target: HTMLElement = document.body): boolean {
        const before = spaces.length;
        target.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true }));
        return spaces.length > before;
      },
      shields: () => [...document.querySelectorAll<HTMLElement>('.auto-pass-shield')]
        .map((s) => [s.style.left, s.style.top, s.style.width, s.style.height]),
    };
  }

  it('does nothing from the moment the pass is sent until shortly after it has landed', async () => {
    const { space, shields } = board();
    mount();
    await wait(SENT - 1);
    expect(space()).toBe(true); // in time: the player's own pass
    expect(shields()).toEqual([]);
    await wait(1);
    expect(space()).toBe(false);
    // Over the button, but never all of it: what appears in its place can still be reached.
    expect(shields()).toEqual([['1076px', '512px', '170px', '37px']]);
    await wait(LATENCY + LATE_PRESS_MS - 1);
    expect(space()).toBe(false);
    expect(shields()).toHaveLength(1);
    await wait(1);
    expect(space()).toBe(true);
    expect(shields()).toEqual([]);
  });

  it('is the player\'s own again at once when the pass was not taken', async () => {
    const { space, shields } = board();
    const { session } = mount();
    await wait(SENT);
    expect(space()).toBe(false);
    session.setHead(headOf(nothing, 8, Date.now())); // the match moved on by itself
    await wait(LATENCY);
    expect(session.landed).toEqual([]);
    expect(space()).toBe(true);
    expect(shields()).toEqual([]);
  });

  it('is the player\'s own again when sending the pass failed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { space, shields } = board();
    const { session } = mount();
    session.submit = () => Promise.reject(new Error('no such session'));
    await wait(SENT);
    expect(space()).toBe(true);
    expect(shields()).toEqual([]);
    expect(warn.mock.calls).toEqual([['[scape] auto-pass:', 'no such session']]);
    warn.mockRestore();
  });

  it('still types a space in a text field', async () => {
    const { space } = board();
    mount();
    const chat = document.createElement('input');
    document.body.append(chat);
    await wait(SENT);
    expect(space(chat)).toBe(true);
    expect(space()).toBe(false);
  });

  it('other keys, and windows the player answers, are left alone', async () => {
    const { space, shields } = board();
    mount({ state: answer });
    await wait(SENT);
    expect(space()).toBe(true);
    expect(shields()).toEqual([]);

    mount();
    await wait(SENT);
    const enter = new KeyboardEvent('keydown', { code: 'Enter', bubbles: true, cancelable: true });
    expect(document.body.dispatchEvent(enter)).toBe(true);
  });
});

it('taken down, it stops: no pass, no notice, no listener, nothing over the board', async () => {
  const { session, sent, close } = mount();
  await wait(SENT - 1);
  close();
  await wait(5_000);
  expect(sent()).toEqual([]);
  expect(session.listeners()).toBe(0);

  const pass = document.createElement('button');
  pass.id = 'btn-pass-in-stack';
  document.body.append(pass);
  const second = mount();
  await wait(SENT);
  second.close();
  let space = 0;
  document.addEventListener('keydown', () => space++, { once: true });
  document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true }));
  expect(space).toBe(1);
  await wait(5_000);
  expect(second.item.el!.querySelector('.auto-pass-shield')).toBeNull();
  expect(second.item.el!.querySelector('#auto-pass-notice')!.textContent).toBe('');

  const third = mount();
  await wait(LANDED); // the notice is up, and presses still count as late
  third.close();
  expect(vi.getTimerCount()).toBe(0);
});
