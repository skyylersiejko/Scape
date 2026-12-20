// @vitest-environment happy-dom
// How an act runs on the staff page (src/admin/acts.ts): its controls, its line of text and the focus.

import { afterEach, describe, expect, it } from 'vitest';
import { ACT_TEXT, controlsOff, runAct } from '../../src/admin/acts';
import type { ModResult } from '../../src/net/mod';
import { el } from '../../src/ui/dom';

afterEach(() => {
  document.body.replaceChildren();
});

/** A form with a button, a field, and a field that is off, on the page; and an act that answers when it is told to. */
function form() {
  const [save, text, locked] = [el('button', null, 'Save'), el('input'), el('input', { attrs: { disabled: true } })];
  const [part, out, other] = [el('form', null, text, locked, save), el('p'), el('button', null, 'Elsewhere')];
  document.body.append(part, out, other);
  let answer!: (result: ModResult) => void;
  const act = () => new Promise<ModResult>((resolve) => { answer = resolve; });
  return { part, out, save, other, act, answer: (result: ModResult) => answer(result), off: () => [save, text, locked].map((control) => control.disabled) };
}

describe('running an act', () => {
  it('keeps the controls off until the answer, and says what goes on', async () => {
    const { part, out, off, act, answer } = form();
    const running = runAct(part, out, act);
    expect([off(), out.textContent]).toEqual([[true, true, true], ACT_TEXT.sending]);
    answer({ ok: false, text: 'That was refused.' });
    expect(await running).toEqual({ ok: false, text: 'That was refused.' });
    expect([off(), out.textContent]).toEqual([[false, false, true], 'That was refused.']);
  });

  it('gives the focus back to the control that had it', async () => {
    const { part, save, act, answer } = form();
    save.focus();
    const running = controlsOff(part, act);
    save.blur(); // as a browser does with a control that is turned off
    answer({ ok: true, text: '' });
    await running;
    expect(document.activeElement).toBe(save);
  });

  it('leaves the focus where it has gone meanwhile', async () => {
    const { part, save, other, act, answer } = form();
    save.focus();
    const running = controlsOff(part, act);
    other.focus();
    answer({ ok: true, text: '' });
    await running;
    expect(document.activeElement).toBe(other);
  });

  it('turns the controls on again when the act throws', async () => {
    const { part, off } = form();
    await expect(controlsOff(part, () => Promise.reject(new Error('broken')))).rejects.toThrow('broken');
    expect(off()).toEqual([false, false, true]);
  });
});
