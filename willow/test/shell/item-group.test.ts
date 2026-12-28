// @vitest-environment happy-dom
// ItemGroup (screens/match/chrome.ts), which keeps match chrome items, lobby panels and admin
// tabs from breaking each other or their screen: an item that throws while mounting, updating
// or disposing is logged, the others go on, and every item that was mounted is disposed once.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { ItemGroup, inOrder } from '../../src/screens/match/chrome';
import { boom, count, probe, type ProbeHooks } from './probes';

let errors: MockInstance<typeof console.error>;
let log: string[];
let group: ItemGroup;

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  log = [];
  group = new ItemGroup('test item');
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

/** Mounts a probe and puts it on the page. */
function add(id: string, hooks: ProbeHooks<undefined> = {}): HTMLElement | null {
  const holder = group.mount(id, () => probe(log, id, hooks)(undefined));
  if (holder) document.body.append(holder);
  return holder;
}

const onPage = () => [...document.body.querySelectorAll('[data-item]')].map((holder) => holder.firstElementChild?.id);
const logged = () => errors.mock.calls.map(([message]) => String(message));

describe('mounting', () => {
  it('shows the item and lets it draw itself once', () => {
    add('a');
    expect(onPage()).toEqual(['a']);
    expect(log).toEqual(['mount a', 'update a']);
  });

  it('leaves out an item that throws, and says which one', () => {
    add('a');
    expect(add('bad', { mount: boom })).toBeNull();
    add('b');
    expect(onPage()).toEqual(['a', 'b']);
    expect(logged()).toEqual([expect.stringContaining('test item: bad')]);
    expect(errors.mock.calls[0][1]).toEqual(new Error('boom'));
  });

  it('disposes an item that mounted but failed to draw itself', () => {
    expect(add('bad', { update: boom })).toBeNull();
    expect(log).toEqual(['mount bad', 'update bad', 'dispose bad']);
    group.update();
    group.dispose();
    expect(log).toHaveLength(3);
  });

  it('takes an item that draws nothing', () => {
    const dispose = vi.fn();
    expect(group.mount('silent', () => ({ dispose }))).not.toBeNull();
    group.update();
    group.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe('updating', () => {
  it('takes down an item that throws and goes on with the others', () => {
    let broken = false;
    add('a');
    add('bad', { update: () => { if (broken) boom(); } });
    add('b');
    log.length = 0;

    broken = true;
    group.update();
    expect(log).toEqual(['update a', 'update bad', 'dispose bad', 'update b']);
    expect(onPage()).toEqual(['a', 'b']);
    expect(logged()).toEqual([expect.stringContaining('test item: bad')]);

    log.length = 0;
    group.update();
    group.dispose();
    expect(log).toEqual(['update a', 'update b', 'dispose a', 'dispose b']);
  });
});

describe('disposing', () => {
  it('disposes every item once, also when one of them throws', () => {
    add('a');
    add('bad', { dispose: boom });
    add('b');
    group.dispose();
    group.dispose();
    expect(['a', 'bad', 'b'].map((id) => count(log, `dispose ${id}`))).toEqual([1, 1, 1]);
    expect(onPage()).toEqual([]);
    expect(logged()).toEqual([expect.stringContaining('test item: bad')]);
  });

  it('then mounts and updates nothing', () => {
    add('a');
    group.dispose();
    log.length = 0;
    expect(add('late')).toBeNull();
    group.update();
    expect(log).toEqual([]);
  });
});

// An item may leave the screen from any of its calls: a "go to the lobby" item, for one.
describe('an item that leaves the screen', () => {
  it('while mounting is disposed and never shown', () => {
    add('a');
    expect(add('leaver', { mount: () => group.dispose() })).toBeNull();
    expect(log).toEqual(['mount a', 'update a', 'mount leaver', 'dispose a', 'dispose leaver']);
    expect(onPage()).toEqual([]);
  });

  it('while drawing itself for the first time is disposed once', () => {
    expect(add('leaver', { update: () => group.dispose() })).toBeNull();
    expect(log).toEqual(['mount leaver', 'update leaver', 'dispose leaver']);
  });

  it('in an update is disposed once even if it then throws, and the rest are not updated', () => {
    let leave = false;
    add('a', { update: () => { if (leave) { group.dispose(); boom(); } } });
    add('b');
    log.length = 0;
    leave = true;
    group.update();
    expect(log).toEqual(['update a', 'dispose a', 'dispose b']);
  });
});

describe('inOrder', () => {
  it('sorts by order, then id, whatever the order of the list, which it leaves alone', () => {
    const items = [{ id: 'c', order: 20 }, { id: 'b', order: 10 }, { id: 'a', order: 20 }];
    expect(inOrder(items).map((item) => item.id)).toEqual(['b', 'a', 'c']);
    expect(inOrder([...items].reverse()).map((item) => item.id)).toEqual(['b', 'a', 'c']);
    expect(items.map((item) => item.id)).toEqual(['c', 'b', 'a']);
  });
});
