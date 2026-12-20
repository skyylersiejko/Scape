// @vitest-environment happy-dom
// ui/escape.ts: text that reaches innerHTML templates stays text (seam, Phase 0).
import { describe, expect, it } from 'vitest';
import { esc, setText } from '../../../src/ui/escape';

const HOSTILE = '<img src=x onerror=alert(1)>';

describe('esc', () => {
  it('escapes the five HTML metacharacters', () => {
    expect(esc(`<a href="x" title='y'>&amp;</a>`)).toBe('&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;amp;&lt;/a&gt;');
  });

  it('leaves ordinary text, emoji and game log lines alone', () => {
    const line = '⚡ FINAL BLOW: Both players at 0 WP! guest_17 wins! → opponent — on stack.';
    expect(esc(line)).toBe(line);
  });

  it('converts non-strings and treats null and undefined as empty', () => {
    expect(esc(12)).toBe('12');
    expect(esc(null)).toBe('');
    expect(esc(undefined)).toBe('');
  });

  it('a hostile name in element content renders as its own text', () => {
    const host = document.createElement('div');
    host.innerHTML = `<span class="name">${esc(HOSTILE)}</span>`;
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('.name')!.textContent).toBe(HOSTILE);
  });

  it('a hostile value in a quoted attribute stays inside it', () => {
    const host = document.createElement('div');
    const value = `"><img src=x onerror=alert(1)><b title='`;
    host.innerHTML = `<button data-x="${esc(value)}" title='${esc(value)}'>ok</button>`;
    expect(host.querySelector('img')).toBeNull();
    const btn = host.querySelector('button')!;
    expect(btn.dataset.x).toBe(value);
    expect(btn.title).toBe(value);
  });
});

describe('setText', () => {
  it('sets text without parsing it', () => {
    const el = document.createElement('div');
    setText(el, HOSTILE);
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toBe(HOSTILE);
  });
});
