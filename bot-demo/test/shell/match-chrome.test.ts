// @vitest-environment happy-dom
// MatchChrome (screens/match/chrome.ts) with a fake session and fake resilience watchers: where
// items go, what they get, when they are told to redraw, and that an empty list does nothing.
// OnlineMatchScreen mounting it: match-screen.test.ts. Isolation of failing items:
// item-group.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MatchChrome,
  type ChromeSlot,
  type MatchChromeContext,
  type MatchChromeItem,
  type MatchChromeSource,
} from '../../src/screens/match/chrome';
import { fakeContext } from '../screens/lobby-fakes';
import { boom, count, probe, type ProbeHooks } from './probes';

/** What a session and the resilience watchers share: listeners, and something to call them. */
class Emitter {
  private readonly listeners = new Set<() => void>();
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
  get size(): number {
    return this.listeners.size;
  }
}

let log: string[];
let session: Emitter;
let watchers: Emitter;
let attached: MatchChromeSource['resilience'];
let chrome: MatchChrome | null;

beforeEach(() => {
  log = [];
  session = new Emitter();
  watchers = new Emitter();
  attached = () => null;
  chrome = null;
});

afterEach(() => {
  chrome?.dispose();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function source(): MatchChromeSource {
  return {
    ...fakeContext().ctx,
    session: { viewerUid: 'me1', onChange: session.subscribe } as unknown as MatchChromeSource['session'],
    controller: { name: 'the controller' } as unknown as MatchChromeSource['controller'],
    resilience: () => attached(),
  };
}

/** The controller attaches the watchers once the match is being played. */
function attachWatchers(): void {
  const resilience = { subscribe: watchers.subscribe } as unknown as ReturnType<MatchChromeSource['resilience']>;
  attached = () => resilience;
}

function item(id: string, slot: ChromeSlot, order = 10, hooks: ProbeHooks<MatchChromeContext> = {}): MatchChromeItem {
  return { id, slot, order, mount: probe(log, id, hooks) };
}

function show(...items: MatchChromeItem[]): HTMLElement[] {
  chrome = new MatchChrome(items, source());
  const boxes = chrome.mount();
  document.body.append(...boxes);
  return boxes;
}

describe('slots', () => {
  it('hold their items by order, whatever the order of the list', () => {
    const boxes = show(
      item('result-b', 'result', 20), item('corner-b', 'corner', 20), item('top-a', 'top'),
      item('corner-a', 'corner', 10), item('side-a', 'side'), item('result-a', 'result', 10),
    );
    expect(boxes.map((box) => [...box.querySelectorAll('[id]')].map((node) => node.id))).toEqual([
      ['top-a'], ['corner-a', 'corner-b'], ['side-a'], ['result-a', 'result-b'],
    ]);
  });

  it('exist only for items that are there: none for an empty slot or one whose item failed', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const boxes = show(item('bad', 'top', 10, { mount: boom }), item('good', 'corner'));
    expect(boxes).toHaveLength(1);
    expect(boxes[0].querySelector('#good')).not.toBeNull();
  });
});

describe('what an item gets', () => {
  it('is the match, the viewer and the online context', () => {
    let ctx: MatchChromeContext | null = null;
    const given = source();
    chrome = new MatchChrome([item('a', 'top', 10, { mount: (c) => { ctx = c; } })], given);
    chrome.mount();
    expect(ctx).toMatchObject({ viewerUid: 'me1', uid: given.uid, name: given.name });
    for (const key of ['session', 'controller', 'client', 'presence', 'navigate', 'serverNow'] as const) {
      expect(ctx![key], key).toBe(given[key]);
    }
  });

  it('includes the resilience watchers as soon as they are attached', () => {
    const seen: boolean[] = [];
    show(item('a', 'top', 10, { update: (ctx) => { seen.push(ctx.resilience !== null); } }));
    session.emit();
    attachWatchers();
    session.emit();
    expect(seen).toEqual([false, false, true]);
  });
});

describe('updates', () => {
  it('follow the session, and the watchers once they are attached', () => {
    show(item('a', 'top'), item('b', 'result'));
    log.length = 0;
    session.emit();
    expect(log).toEqual(['update a', 'update b']);

    watchers.emit(); // not attached yet
    attachWatchers();
    session.emit();
    log.length = 0;
    watchers.emit();
    expect(log).toEqual(['update a', 'update b']);

    session.emit();
    session.emit();
    expect(watchers.size).toBe(1); // one subscription, however often the session changes
  });

  it('follow watchers that were attached before the items were mounted', () => {
    attachWatchers();
    show(item('a', 'top'));
    log.length = 0;
    watchers.emit();
    expect(log).toEqual(['update a']);
  });

  it('end on dispose, which disposes every item once', () => {
    attachWatchers();
    show(item('a', 'top'), item('b', 'side'));
    chrome!.dispose();
    chrome!.dispose();
    expect([count(log, 'dispose a'), count(log, 'dispose b')]).toEqual([1, 1]);
    expect([session.size, watchers.size]).toEqual([0, 0]);
    expect(document.querySelector('#a, #b')).toBeNull();
  });
});

it('with no items adds nothing and listens to nothing', () => {
  attachWatchers();
  expect(show()).toEqual([]);
  expect([session.size, watchers.size]).toEqual([0, 0]);
});

// On the board, Space anywhere on the page passes priority (BotGameScreen listens on document).
describe('the Space key', () => {
  const reachesTheBoard = (target: Element, code: string): boolean => {
    let reached = false;
    const board = () => { reached = true; };
    document.addEventListener('keydown', board);
    target.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true }));
    document.removeEventListener('keydown', board);
    return reached;
  };

  it('typed in an item stays in the item; on its buttons it still reaches the board', () => {
    show(item('chat', 'corner'));
    const add = <K extends keyof HTMLElementTagNameMap>(tag: K): HTMLElementTagNameMap[K] => {
      const node = document.createElement(tag);
      document.querySelector('#chat')!.append(node);
      return node;
    };
    const editable = add('div');
    editable.setAttribute('contenteditable', 'true');
    expect(reachesTheBoard(add('input'), 'Space')).toBe(false);
    expect(reachesTheBoard(add('textarea'), 'Space')).toBe(false);
    expect(reachesTheBoard(editable, 'Space')).toBe(false);
    expect(reachesTheBoard(add('button'), 'Space')).toBe(true);
    expect(reachesTheBoard(add('input'), 'Escape')).toBe(true);
  });
});
