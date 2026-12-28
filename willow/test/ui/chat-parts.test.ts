// @vitest-environment happy-dom
// chat-parts.ts: the messages of a chat and the box to type in, without a server. What real
// browsers make of them is in test/e2e/social/chat.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActResult } from '../../src/net/rate';
import { ChatInput, ChatLog, inputWithDraft, type ChatInputState, type ChatLogOptions, type LogMessage } from '../../src/ui/chat-parts';
import { LONG_WORD, MARKUP, ROW_PX, TURNED, TURNED_SHOWN, UNSEEN, layOut, nothingRan, pressKey } from './chat-fixtures';

const NOON = Date.UTC(2026, 11, 17, 12, 0);

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function message(s: number, rest: Partial<LogMessage> = {}): LogMessage {
  return { s, name: 'Eve', by: 'eve', text: `m${s}`, at: NOON - 60_000, mine: false, ...rest };
}
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => message(from + i));

describe('the messages', () => {
  function openLog(options: Partial<ChatLogOptions<LogMessage>> = {}) {
    const log = new ChatLog<LogMessage>({ id: 'talk', label: 'Talk', empty: 'Nothing yet', now: () => Date.now(), ...options });
    document.body.append(log.el);
    const find = <T extends HTMLElement>(selector: string) => log.el.querySelector<T>(selector)!;
    return {
      log,
      find,
      scroller: find('#talk'),
      rows: () => [...log.el.querySelectorAll<HTMLElement>('.chatlog-row')],
      texts: () => [...log.el.querySelectorAll('.chatlog-text')].map((text) => text.textContent),
    };
  }

  it('shows each message once, oldest first, and leaves the rows alone that stay', () => {
    const { log, rows, texts } = openLog();
    log.show(range(3, 5));
    const [, four, five] = rows();
    log.show([...range(1, 2), ...range(4, 7)]); // two older ones, 3 was deleted, two new ones
    expect(texts()).toEqual(['m1', 'm2', 'm4', 'm5', 'm6', 'm7']);
    expect(rows().slice(2, 4)).toEqual([four, five]);
    log.show(range(1, 7));
    expect(texts()).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']);
    log.show([]);
    expect(rows()).toEqual([]);
  });

  it('shows what people wrote as text, whatever it is', () => {
    const { log, texts, rows } = openLog();
    log.show([
      message(1, { text: MARKUP, name: MARKUP }), message(2, { text: TURNED, name: TURNED }),
      message(3, { text: UNSEEN, name: UNSEEN }), message(4, { text: LONG_WORD }),
    ]);
    expect(texts()).toEqual([MARKUP, TURNED_SHOWN, '(empty)', LONG_WORD]);
    expect(rows().map((row) => row.querySelector('.chatlog-name')!.textContent)).toEqual([MARKUP, TURNED_SHOWN, '(empty)', 'Eve']);
    nothingRan(log.el);
    // A name is apart from the text after it, in whatever direction either runs.
    const name = rows()[1].querySelector<HTMLElement>('.chatlog-name')!;
    expect([name.tagName, name.dataset.nameOf]).toEqual(['BDI', 'eve']);
    expect(rows()[1].querySelector('.chatlog-text')!.getAttribute('dir')).toBe('auto');
  });

  it('a badge comes from the message and from nothing that can be typed', () => {
    const { log, rows } = openLog();
    log.show([message(1, { name: 'Staff', text: 'Staff' }), message(2, { staff: true }), message(3, { mine: true })]);
    expect(rows().map((row) => row.querySelectorAll('.chatlog-staff').length)).toEqual([0, 1, 0]);
    expect(rows().map((row) => row.classList.contains('is-mine'))).toEqual([false, false, true]);
  });

  it('says so when nobody has said anything', () => {
    const { log, find } = openLog();
    log.show([]);
    expect([find('.chatlog-empty').hidden, find('.chatlog-empty').textContent]).toEqual([false, 'Nothing yet']);
    log.show([], 'some'); // everybody here is blocked, but there is more
    expect(find('.chatlog-empty').hidden).toBe(true);
    log.show(range(1, 1));
    expect(find('.chatlog-empty').hidden).toBe(true);
  });

  it('offers older messages while there are any', () => {
    const onOlder = vi.fn();
    const { log, find } = openLog({ onOlder });
    const button = find<HTMLButtonElement>('#btn-talk-older');
    log.show(range(5, 9));
    expect(button.hidden).toBe(true);
    log.show(range(5, 9), 'some');
    expect([button.hidden, button.textContent]).toEqual([false, 'Load more']);
    button.click();
    expect(onOlder).toHaveBeenCalledTimes(1);
    log.show(range(5, 9), 'loading');
    button.click();
    expect([button.disabled, button.textContent, onOlder.mock.calls.length]).toEqual([true, 'Loading…', 1]);
    log.show(range(5, 9), 'failed');
    expect([button.disabled, button.textContent]).toEqual([false, "Couldn't load more. Try again"]);
  });

  it('a screen reader hears what people say now, and not the twenty messages before that', () => {
    const { log, scroller } = openLog();
    const live = () => scroller.getAttribute('aria-live');
    log.show(range(5, 9));
    expect(live()).toBe('off');
    log.show(range(5, 10));
    expect(live()).toBe('polite');
    log.show(range(1, 10));
    expect(live()).toBe('off');
  });

  describe('with a layout', () => {
    /** Tells every log on the page that something has a new size, as the browser does after a layout. */
    let sized: Array<() => void> = [];
    beforeEach(() => {
      sized = [];
      vi.stubGlobal('ResizeObserver', class {
        constructor(tell: () => void) { sized.push(tell); }
        observe() {}
        disconnect() {}
      });
    });
    afterEach(() => void vi.unstubAllGlobals());

    function openScrolled(messages: LogMessage[]) {
      const open = openLog();
      const { resize } = layOut(open.scroller);
      const laidOut = () => sized.forEach((tell) => tell());
      open.log.show(messages);
      laidOut();
      return {
        ...open,
        newest: open.find<HTMLButtonElement>('#btn-talk-newest'),
        top: () => open.scroller.scrollTop / ROW_PX,
        show(next: LogMessage[], older?: 'some') {
          open.log.show(next, older);
          laidOut();
        },
        resize(viewPx: number, to: number) {
          resize(viewPx, to);
          laidOut();
        },
      };
    }

    it('keeps the newest in sight while the reader is there', () => {
      const { show, top, newest } = openScrolled(range(1, 10));
      expect(top()).toBe(5); // five of ten fit in
      show(range(1, 12));
      expect([top(), newest.hidden]).toEqual([7, true]);
    });

    it('leaves a reader alone who looks back, and shows the way to the newest', () => {
      const { show, top, newest, scroller } = openScrolled(range(1, 10));
      scroller.scrollTop = ROW_PX;
      show(range(1, 10));
      expect([top(), newest.hidden]).toEqual([1, true]);
      show(range(1, 11));
      expect([top(), newest.hidden]).toEqual([1, false]);
      newest.click();
      expect([top(), newest.hidden]).toEqual([6, true]);
      show(range(1, 12)); // and from there on it follows again
      expect(top()).toBe(7);
    });

    it('a new layout is not the reader: the phone is turned, and the newest stays in sight', () => {
      const { resize, show, top, scroller } = openScrolled(range(1, 20));
      resize(2 * ROW_PX, 9 * ROW_PX); // far from the end, where the browser has put it
      expect(top()).toBe(18);
      show(range(1, 21));
      expect(top()).toBe(19);
      scroller.scrollTop = 3 * ROW_PX; // this is the reader
      resize(5 * ROW_PX, 2 * ROW_PX);
      expect(top()).toBe(2);
    });

    it('nor is it when the log comes into sight together with what takes room from it', () => {
      const { log, scroller } = openLog();
      const { resize } = layOut(scroller);
      log.show(range(1, 20));
      resize(2 * ROW_PX, 15 * ROW_PX); // the box to type in has appeared below it
      sized.forEach((tell) => tell());
      expect(scroller.scrollTop).toBe(18 * ROW_PX);
    });

    it('the way to the newest goes away when the reader gets there alone', () => {
      const { show, newest, scroller } = openScrolled(range(1, 10));
      scroller.scrollTop = 0;
      show(range(1, 11));
      expect(newest.hidden).toBe(false);
      scroller.scrollTop = 6 * ROW_PX;
      expect(newest.hidden).toBe(true);
    });

    it('whatever comes or goes above, the same message stays where the reader looks', () => {
      const { show, top, scroller } = openScrolled(range(11, 20));
      scroller.scrollTop = 2 * ROW_PX; // 13 is at the top
      show(range(1, 20)); // ten older ones
      expect(top()).toBe(12);
      show([...range(3, 12), ...range(14, 20)]); // two are pushed out, and 13 itself is deleted
      expect(top()).toBe(9); // 14 is the second row that can be seen, as before
    });

    it('asking for older ones keeps the place, also in a chat so short that its top is near its end', () => {
      const { show, top, find, scroller } = openScrolled(range(11, 16));
      show(range(11, 16), 'some');
      scroller.scrollTop = 0;
      find('#btn-talk-older').click();
      show(range(1, 16));
      expect(top()).toBe(10); // 11 is at the top, as before
    });
  });
});

describe('what can be done with a message', () => {
  const run = vi.fn();
  beforeEach(() => run.mockClear());

  /** Every message but the player's own has Report, and 2 has Delete too. */
  function openLog() {
    const log = new ChatLog<LogMessage>({
      id: 'talk', label: 'Talk', empty: '', now: () => NOON,
      actionsFor: ({ s, mine }) => mine ? [] : [
        { id: 'report', label: 'Report', run: () => run(`report ${s}`) },
        ...(s === 2 ? [{ id: 'delete', label: 'Delete', run: () => run(`delete ${s}`) }] : []),
      ],
    });
    document.body.append(log.el);
    log.show([message(1), message(2), message(3, { mine: true }), message(4)]);
    const menus = () => [...log.el.querySelectorAll<HTMLButtonElement>('.chatlog-more')];
    return { log, menus, actions: () => [...log.el.querySelectorAll<HTMLButtonElement>('[data-action]')] };
  }

  it('is behind a button at each message that has something', () => {
    const { menus, actions } = openLog();
    expect(menus().map((menu) => menu.closest<HTMLElement>('.chatlog-row')!.dataset.s)).toEqual(['1', '2', '4']);
    expect(actions()).toEqual([]);
    menus()[1].click();
    expect(actions().map((button) => button.textContent)).toEqual(['Report', 'Delete']);
    expect(menus()[1].getAttribute('aria-expanded')).toBe('true');
    actions()[1].click();
    expect(run.mock.calls).toEqual([['delete 2']]);
    expect(actions()).toEqual([]);
    expect(menus()[1].getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(menus()[1]);
  });

  it('one message at a time; pressed again, the button closes it', () => {
    const { menus, actions } = openLog();
    menus()[1].click();
    menus()[0].click();
    expect(actions().map((button) => button.textContent)).toEqual(['Report']);
    expect(menus().map((menu) => menu.getAttribute('aria-expanded'))).toEqual(['true', 'false', 'false']);
    menus()[0].click();
    expect(actions()).toEqual([]);
  });

  it('Escape closes it, and nothing around it', () => {
    const outside = vi.fn();
    document.body.addEventListener('keydown', outside, { once: true });
    const { menus, actions } = openLog();
    menus()[0].click();
    actions()[0].focus();
    pressKey('Escape');
    expect(actions()).toEqual([]);
    expect(document.activeElement).toBe(menus()[0]);
    expect(outside).not.toHaveBeenCalled();
  });

  it('the keyboard stops at the newest one and goes from message to message with the arrows', () => {
    const { log, menus } = openLog();
    const stops = () => menus().map((menu) => menu.tabIndex);
    expect(stops()).toEqual([-1, -1, 0]);
    menus()[2].focus();
    expect(pressKey('ArrowUp')).toBe(false); // it doesn't scroll as well
    expect(document.activeElement).toBe(menus()[1]);
    expect(stops()).toEqual([-1, 0, -1]);
    pressKey('ArrowDown');
    pressKey('ArrowDown'); // no further
    expect(document.activeElement).toBe(menus()[2]);
    log.show([message(1), message(2), message(4), message(5)]);
    expect(stops()).toEqual([-1, -1, -1, 0]);
  });

  it('is asked for again when a feature says so', () => {
    let staff = false;
    const log = new ChatLog<LogMessage>({
      id: 'talk', label: 'Talk', empty: '', now: () => NOON,
      actionsFor: () => (staff ? [{ id: 'delete', label: 'Delete', run() {} }] : []),
    });
    log.show(range(1, 2));
    const row = log.el.querySelector('.chatlog-row');
    expect(log.el.querySelectorAll('.chatlog-more')).toHaveLength(0);
    staff = true;
    log.refreshActions();
    expect(log.el.querySelectorAll('.chatlog-more')).toHaveLength(2);
    expect(log.el.querySelector('.chatlog-row')).toBe(row);
    log.el.querySelector<HTMLButtonElement>('.chatlog-more')!.click();
    staff = false;
    log.refreshActions();
    expect(log.el.querySelectorAll('.chatlog-more, [data-action]')).toHaveLength(0);
  });

  it('names the author as text', () => {
    const log = new ChatLog<LogMessage>({
      id: 'talk', label: 'Talk', empty: '', now: () => NOON, actionsFor: () => [{ id: 'x', label: MARKUP, run() {} }],
    });
    log.show([message(1, { name: TURNED })]);
    const menu = log.el.querySelector<HTMLButtonElement>('.chatlog-more')!;
    expect(menu.getAttribute('aria-label')).toBe(`What to do with the message of ${TURNED_SHOWN}`);
    menu.click();
    expect(log.el.querySelector('[data-action]')!.textContent).toBe(MARKUP);
    nothingRan(log.el);
  });
});

describe('the box to type in', () => {
  const REFUSED: ActResult = { ok: false, why: 'refused', text: "Couldn't send" };

  /** The box with an owner that says what it shows, as a chat does: a message is on its way until answer(). */
  function openBox(maxLen = 60) {
    let state: ChatInputState = { maxLen, sending: null, connected: true };
    let answered: ((result: ActResult) => void) | null = null;
    const sent: string[] = [];
    const typed: string[] = [];
    const cancel = vi.fn();
    const show = (rest: Partial<ChatInputState>) => input.show((state = { ...state, ...rest }));
    const input = new ChatInput({
      id: 'talk', label: 'Message', now: () => Date.now(), cancel, onType: (text) => void typed.push(text),
      send: (text) => {
        sent.push(text);
        show({ sending: { wait: null } });
        return new Promise((resolve) => { answered = resolve; });
      },
    });
    show({});
    document.body.append(input.el);
    const find = <T extends HTMLElement>(selector: string) => input.el.querySelector<T>(selector)!;
    const box = find<HTMLInputElement>('#talk-input');
    const type = (text: string) => {
      box.value = text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const seen = (selector: string) => (find(selector).hidden ? null : find(selector).textContent);
    return {
      input, box, sent, typed, cancel, show, type, seen, find,
      /** False: the page stays, as it should. */
      enter: () => input.el.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
      async answer(result: ActResult) {
        show({ sending: null });
        answered!(result);
        await vi.advanceTimersByTimeAsync(0);
      },
      note: () => find('#talk-note').textContent,
    };
  }

  it('keeps the text until the server has taken it', async () => {
    const { box, type, enter, sent, answer, find, typed } = openBox();
    type('hello');
    expect(enter()).toBe(false);
    expect([sent, box.value, box.readOnly, find<HTMLButtonElement>('#btn-talk-send').disabled]).toEqual([['hello'], 'hello', true, true]);
    enter(); // pressed twice, sent once
    expect(sent).toEqual(['hello']);
    await answer({ ok: true });
    expect([box.value, box.readOnly, typed]).toEqual(['', false, ['hello', '']]);
  });

  it('keeps it and says why when nothing came of it, until the player goes on', async () => {
    const { box, type, enter, answer, note } = openBox();
    type('hello');
    enter();
    await answer(REFUSED);
    expect([box.value, note()]).toEqual(['hello', "Couldn't send"]);
    enter();
    expect(note()).toBe('');
    await answer(REFUSED);
    type('hello!');
    expect(note()).toBe('');
    enter();
    await answer({ ok: false, why: 'cancelled', text: '' });
    expect([box.value, note()]).toEqual(['hello!', '']);
  });

  it('what the server has taken is gone, and what was put there meanwhile stays', async () => {
    const { input, box, type, enter, answer } = openBox();
    type('hello');
    enter();
    input.text = 'a draft';
    await answer({ ok: true });
    expect(box.value).toBe('a draft');
  });

  it('sends what can be sent of it', () => {
    const { type, enter, sent } = openBox();
    type(`  gg\u202e at 3:45\u202fPM\t`);
    enter();
    expect(sent).toEqual(['gg at 3:45 PM']);
  });

  it('sends nothing that nobody could see', () => {
    const { box, type, enter, sent, note } = openBox(1_000);
    type('   ');
    enter();
    expect([box.value, note()]).toEqual(['', '']);
    type(UNSEEN);
    enter();
    expect([sent, box.value, note()]).toEqual([[], UNSEEN, 'There is nothing to see in that message']);
  });

  it('holds no more than fits in, and says when it gets close', () => {
    const { box, type, enter, sent, note, seen } = openBox(60);
    expect(box.maxLength).toBe(60);
    type('x'.repeat(20));
    expect(seen('.chatline-left')).toBeNull();
    type('x'.repeat(21));
    expect(seen('.chatline-left')).toBe('39');
    type('x'.repeat(61)); // a draft from before the limit was lowered
    expect(seen('.chatline-left')).toBe('-1');
    enter();
    expect([sent, note()]).toEqual([[], 'A message has at most 60 characters']);
  });

  it('counts a wait down, and can call it off', async () => {
    const { type, enter, show, seen, cancel, find, box } = openBox();
    type('hello');
    enter();
    show({ sending: { wait: { until: NOON + 5_000, everybody: false } } });
    expect([seen('#talk-wait'), seen('#btn-talk-send'), seen('#btn-talk-cancel')]).toEqual(['Sending in 5 s', null, 'Cancel']);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(seen('#talk-wait')).toBe('Sending in 3 s');
    await vi.advanceTimersByTimeAsync(2_500); // Cancel stays to the end of it, under the finger
    expect([seen('#talk-wait'), seen('#btn-talk-cancel')]).toEqual(['Sending in 1 s', 'Cancel']);
    find('#btn-talk-cancel').click();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(box.value).toBe('hello');
    show({ sending: { wait: { until: NOON + 60_000, everybody: true } } });
    expect(seen('#talk-wait')).toBe('Slow mode: sending in 56 s');
  });

  it('a wait that is over before it can be read is not mentioned', async () => {
    const { type, enter, show, seen } = openBox();
    type('hello');
    enter();
    show({ sending: { wait: { until: NOON + 1_000, everybody: false } } });
    expect([seen('#talk-wait'), seen('#btn-talk-cancel'), seen('#btn-talk-send')]).toEqual([null, null, 'Send']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seen('#talk-wait')).toBeNull();
  });

  it('says so when the server takes its time, or the connection is gone', async () => {
    const { type, enter, show, seen, answer } = openBox();
    type('hello');
    enter();
    expect(seen('#talk-wait')).toBeNull();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(seen('#talk-wait')).toBe('Sending…');
    show({ connected: false });
    expect(seen('#talk-wait')).toBe('The connection is gone. Once it is back, you will see whether this was sent');
    await answer({ ok: true });
    expect(seen('#talk-wait')).toBeNull();
  });

  it('leaves nothing running', async () => {
    const { type, enter, input, show } = openBox();
    type('hello');
    enter();
    show({ connected: false });
    show({ connected: true });
    expect(vi.getTimerCount()).toBe(1);
    input.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a message that was not sent', () => {
  /** No update restarts the app by itself while the page says that (ui/UpdateBar.ts). */
  const isUnfinished = () => document.documentElement.hasAttribute('data-unfinished');
  const owner = {};
  let answer: ActResult = { ok: true };
  function open(key: string) {
    const input = inputWithDraft(owner, key, { id: 'draft', label: 'Message', now: () => Date.now(), send: async () => answer, cancel() {} });
    input.show({ maxLen: 60, sending: null, connected: true });
    document.body.replaceChildren(input.el);
    const box = input.el.querySelector('input')!;
    return {
      box,
      type(text: string) {
        box.value = text;
        box.dispatchEvent(new Event('input'));
      },
      async enter() {
        input.el.dispatchEvent(new Event('submit', { cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
      },
    };
  }

  it('is there again when its box is, and the page is not finished until it is sent or taken out, whichever box is on screen', async () => {
    const first = open('dm bob');
    expect(isUnfinished()).toBe(false);
    first.type('   ');
    expect(isUnfinished()).toBe(false);
    first.type('are you');
    expect(isUnfinished()).toBe(true);
    const other = open('dm cat'); // Bob's window is closed
    expect([other.box.value, isUnfinished()]).toEqual(['', true]);
    other.type('hi');
    other.type('');
    expect(isUnfinished()).toBe(true);
    const again = open('dm bob');
    expect(again.box.value).toBe('are you');
    answer = { ok: false, why: 'offline', text: 'No connection' } as ActResult;
    await again.enter();
    expect([again.box.value, isUnfinished()]).toEqual(['are you', true]);
    answer = { ok: true };
    await again.enter();
    expect([again.box.value, isUnfinished()]).toEqual(['', false]);
  });
});
