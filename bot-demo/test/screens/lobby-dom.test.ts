// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { append, el, isScriptUrl, setAttr, type SafeTag } from '../../src/ui/dom';

const HOSTILE = '<img src=x onerror=alert(1)>';

describe('el', () => {
  it('creates the element with class, attributes and children', () => {
    const node = el('a', { class: 'btn primary', attrs: { id: 'go', href: '#/lobby', title: 'Go' } }, 'Play ', 2);
    expect(node.tagName).toBe('A');
    expect(node.className).toBe('btn primary');
    expect(node.id).toBe('go');
    expect(node.getAttribute('href')).toBe('#/lobby');
    expect(node.getAttribute('title')).toBe('Go');
    expect(node.textContent).toBe('Play 2');
  });

  it('renders strings as text, never as markup', () => {
    const node = el('div', null, HOSTILE, el('span', null, HOSTILE));
    expect(node.querySelector('img')).toBeNull();
    expect(node.children).toHaveLength(1); // only the span
    expect(node.textContent).toBe(HOSTILE + HOSTILE);
    expect(node.innerHTML).toContain('&lt;img');
  });

  it('keeps attribute values as values', () => {
    const node = el('div', { attrs: { title: `"><script>alert(1)</script>`, 'data-name': HOSTILE } });
    expect(node.getAttribute('title')).toBe(`"><script>alert(1)</script>`);
    expect(node.dataset.name).toBe(HOSTILE);
    expect(node.children).toHaveLength(0);
  });

  it('takes class lists, skipping falsy entries', () => {
    expect(el('div', { class: ['a', false, null, undefined, '', 'b'] }).className).toBe('a b');
    expect(el('div', { class: [] }).hasAttribute('class')).toBe(false);
  });

  it('sets boolean attributes and leaves out false, null and undefined', () => {
    const node = el('button', { attrs: { disabled: true, hidden: false, title: null, 'aria-label': undefined } });
    expect(node.disabled).toBe(true);
    expect(node.getAttribute('disabled')).toBe('');
    expect(node.hasAttribute('hidden')).toBe(false);
    expect(node.hasAttribute('title')).toBe(false);
    expect(node.hasAttribute('aria-label')).toBe(false);
  });

  it('adds listeners from `on`', () => {
    const click = vi.fn();
    const node = el('button', { on: { click } }, 'Go');
    node.click();
    expect(click).toHaveBeenCalledTimes(1);
    expect(click.mock.calls[0][0]).toBeInstanceOf(Event);
  });

  it('flattens arrays and skips null, undefined and false', () => {
    const node = el('ul', null, ['a', null, ['b', false, undefined], el('li', null, 'c')], 0);
    expect(node.textContent).toBe('abc0');
    expect(node.childNodes).toHaveLength(4);
  });

  it('refuses event-handler attributes', () => {
    expect(() => el('img', { attrs: { onerror: 'alert(1)' } })).toThrow(/event-handler/);
    expect(() => el('div', { attrs: { ONCLICK: 'alert(1)' } })).toThrow(/event-handler/);
  });

  it('refuses script URLs in URL attributes, however they are disguised', () => {
    expect(() => el('a', { attrs: { href: 'javascript:alert(1)' } })).toThrow(/script URL/);
    expect(() => el('a', { attrs: { href: ' JaVaScRiPt:alert(1)' } })).toThrow(/script URL/);
    expect(() => el('a', { attrs: { href: 'java\tscript:alert(1)' } })).toThrow(/script URL/);
    expect(() => el('a', { attrs: { href: '\u0001javascript:alert(1)' } })).toThrow(/script URL/);
    expect(() => el('form', { attrs: { action: 'vbscript:x' } })).toThrow(/script URL/);
    expect(() => el('button', { attrs: { formaction: 'javascript:x' } })).toThrow(/script URL/);
    expect(el('a', { attrs: { href: 'https://example.com/a?javascript:1' } }).getAttribute('href')).toBe('https://example.com/a?javascript:1');
    expect(el('div', { attrs: { title: 'javascript:is just text here' } }).title).toBe('javascript:is just text here');
  });

  it('refuses srcdoc and malformed attribute names', () => {
    expect(() => setAttr(document.createElement('div'), 'srcdoc', '<b>x</b>')).toThrow(/srcdoc/);
    expect(() => el('div', { attrs: { 'a b': 'x' } })).toThrow(/bad attribute name/);
    expect(() => el('div', { attrs: { '"><x': 'x' } })).toThrow(/bad attribute name/);
  });

  it('refuses tags that run or embed code', () => {
    for (const tag of ['script', 'style', 'iframe', 'object', 'embed', 'base', 'link', 'meta', 'SCRIPT']) {
      expect(() => el(tag as SafeTag), tag).toThrow(/not allowed/);
    }
  });

  it('append() follows the same rules', () => {
    const parent = document.createElement('p');
    append(parent, [HOSTILE, null, [1, el('b', null, 'x')]]);
    expect(parent.querySelector('img')).toBeNull();
    expect(parent.textContent).toBe(`${HOSTILE}1x`);
  });

  it('isScriptUrl', () => {
    expect(isScriptUrl('javascript:x')).toBe(true);
    expect(isScriptUrl('  vbscript:x')).toBe(true);
    expect(isScriptUrl('#/match/abc')).toBe(false);
    expect(isScriptUrl('data:image/png;base64,AAAA')).toBe(false);
    expect(isScriptUrl('/bot-demo/cards/x.png')).toBe(false);
  });
});
