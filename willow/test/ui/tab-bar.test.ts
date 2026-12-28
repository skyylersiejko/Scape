// @vitest-environment happy-dom
// The row of tabs (ui/TabBar.ts): one is open, the keyboard moves along those that are there, and a
// bar with nothing to choose is not shown.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { iconUrl } from '../../src/ui/icons';
import { TabBar } from '../../src/ui/TabBar';

type Fruit = 'apple' | 'pear' | 'plum';

function setup(selected: Fruit = 'apple') {
  const onSelect = vi.fn<(id: Fruit) => void>();
  const bar = new TabBar<Fruit>({
    tabs: [{ id: 'apple', label: 'Apple', controls: 'box-apple' }, { id: 'pear', label: 'Pear' }, { id: 'plum', label: 'Plum' }],
    selected, onSelect, label: 'Fruit', class: 'fruit-tabs',
  });
  document.body.replaceChildren(bar.el);
  return { bar, onSelect };
}
const $ = (id: string) => document.getElementById(`lobby-tab-${id}`)!;
/** The labels of the tabs that are there; * is the open one. */
const tabs = () => [...document.querySelectorAll<HTMLElement>('[role="tab"]')].filter((tab) => !tab.hidden)
  .map((tab) => `${tab.textContent}${tab.getAttribute('aria-selected') === 'true' ? '*' : ''}`);
const key = (id: string, name: string) => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  $(id).dispatchEvent(event);
  return event.defaultPrevented;
};

afterEach(() => document.body.replaceChildren());

describe('TabBar', () => {
  it('is a tab list with a name, and only the open tab is in the Tab order', () => {
    const { bar } = setup('pear');
    expect([bar.el.getAttribute('role'), bar.el.getAttribute('aria-label'), bar.el.className]).toEqual(['tablist', 'Fruit', 'fruit-tabs']);
    expect(tabs()).toEqual(['Apple', 'Pear*', 'Plum']);
    expect(['apple', 'pear', 'plum'].map((id) => $(id).tabIndex)).toEqual([-1, 0, -1]);
    expect([$('apple').getAttribute('aria-controls'), $('pear').getAttribute('aria-controls')]).toEqual(['box-apple', null]);
  });

  it('a tab may have a short name beside its own: the stylesheet shows one of them', () => {
    const bar = new TabBar<Fruit>({ tabs: [{ id: 'apple', label: 'Crab apple', short: 'Crab' }, { id: 'pear', label: 'Pear' }], selected: 'pear', onSelect: () => {}, label: 'Fruit', class: 'fruit-tabs' });
    expect([...bar.el.children].map((tab) => [...tab.childNodes].map((node) => node.textContent))).toEqual([['Crab apple', 'Crab'], ['Pear']]);
  });

  it('a tab may have a picture before its word, which stays its name', () => {
    const bar = new TabBar<Fruit>({ tabs: [{ id: 'apple', label: 'Apple', icon: 'leaf' }, { id: 'pear', label: 'Pear' }], selected: 'pear', onSelect: () => {}, label: 'Fruit', class: 'fruit-tabs' });
    const [apple, pear] = [...bar.el.children];
    expect([apple!.firstElementChild?.getAttribute('src'), apple!.firstElementChild?.getAttribute('aria-hidden'), apple!.textContent]).toEqual([iconUrl('leaf'), 'true', 'Apple']);
    expect(pear!.children).toHaveLength(0);
  });

  it('a press opens a tab and says so once; the open one again says nothing', () => {
    const { onSelect } = setup();
    $('plum').click();
    $('plum').click();
    expect(tabs()).toEqual(['Apple', 'Pear', 'Plum*']);
    expect(onSelect.mock.calls).toEqual([['plum']]);
  });

  it('the arrow keys go around, Home and End to the ends, and the focus goes along', () => {
    const { onSelect } = setup();
    expect(key('apple', 'ArrowRight')).toBe(true);
    expect(document.activeElement).toBe($('pear'));
    key('pear', 'End');
    key('plum', 'ArrowRight');
    key('apple', 'ArrowLeft');
    key('plum', 'Home');
    expect(onSelect.mock.calls.flat()).toEqual(['pear', 'plum', 'apple', 'plum', 'apple']);
    expect(document.activeElement).toBe($('apple'));
    expect(key('apple', 'a')).toBe(false);
  });

  it('show() says which tabs there are: the keyboard passes the others by, and with one left there is no bar', () => {
    const { bar, onSelect } = setup();
    bar.show(['apple', 'plum']);
    expect(tabs()).toEqual(['Apple*', 'Plum']);
    key('apple', 'ArrowRight');
    expect(onSelect.mock.calls).toEqual([['plum']]);
    bar.show(['apple']);
    expect(bar.el.hidden).toBe(true);
    bar.show(['apple', 'pear', 'plum']);
    expect(bar.el.hidden).toBe(false);
  });

  it('select() is the lobby changing it itself: nothing is said', () => {
    const { bar, onSelect } = setup();
    bar.select('pear');
    expect(tabs()).toEqual(['Apple', 'Pear*', 'Plum']);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
