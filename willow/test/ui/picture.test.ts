// @vitest-environment happy-dom
// A player's picture (ui/portrait.ts) and the choice of it (ui/PicturePicker.ts).
import { describe, expect, it, vi } from 'vitest';
import { PICTURE_RE } from '../../src/net/contract';
import { AccountError } from '../../src/net/account';
import { PICTURE_FACES, PICTURE_FRAMES, picture, pictureOf } from '../../src/ui/portrait';
import { picturePicker } from '../../src/ui/PicturePicker';

const ALL = PICTURE_FACES.flatMap(([face]) => PICTURE_FRAMES.map(([frame]) => face + frame));
const face = (node: HTMLElement) => node.querySelector<HTMLElement>('.portrait')!.dataset.face;

describe('a picture', () => {
  it('every one that the rules take can be drawn, and no other is offered', () => {
    const chars = 'abcdefghijklmnopqrstuvwxyzABCDEF0123456789'.split('');
    expect(chars.flatMap((a) => chars.map((b) => a + b)).filter((code) => PICTURE_RE.test(code)).sort()).toEqual([...ALL].sort());
    expect(new Set(ALL.map((code) => `${face(picture(code, 24))} ${picture(code, 24).style.borderColor}`)).size).toBe(42);
  });

  it('is decoration, with a thicker frame when it is big', () => {
    const [small, big] = [picture('c3', 24), picture('c3', 96)];
    expect([small.getAttribute('aria-hidden'), face(small), small.style.borderWidth, big.style.borderWidth]).toEqual(['true', 'insect', '2px', '4px']);
  });

  it('a player who has not chosen one still has one, the same on every screen; not everybody the same', () => {
    expect(pictureOf('u1', 'b3')).toBe('b3');
    const uids = Array.from({ length: 400 }, (_, i) => `uid${i}${'x'.repeat(i % 7)}`);
    const given = uids.map((uid) => pictureOf(uid, null));
    expect(given.every((code) => PICTURE_RE.test(code))).toBe(true);
    expect(uids.map((uid) => pictureOf(uid, null))).toEqual(given);
    expect(new Set(given).size).toBe(42);
  });
});

describe('the choice', () => {
  const pressed = (root: HTMLElement) => [...root.querySelectorAll('[aria-pressed="true"]')].map((button) => button.getAttribute('aria-label'));
  const button = (root: HTMLElement, label: string) => root.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;

  it('shows the picture of now; a press keeps the other half', () => {
    const choose = vi.fn(async () => {});
    const picker = picturePicker(choose);
    picker.show('b2');
    expect(pressed(picker.el)).toEqual(['Wasp', 'Gold frame']);
    button(picker.el, 'Pondus').click();
    button(picker.el, 'Red frame').click();
    expect(choose.mock.calls).toEqual([['f2'], ['b3']]); // nothing has been shown since
    button(picker.el, 'Wasp').click();
    expect(choose).toHaveBeenCalledTimes(2); // already chosen
    picker.show('f3');
    expect(pressed(picker.el)).toEqual(['Pondus', 'Red frame']);
  });

  it('says why a picture could not be saved, until the next try', async () => {
    const choose = vi.fn<(code: string) => Promise<void>>(async () => { throw new AccountError('offline'); });
    const picker = picturePicker(choose);
    picker.show('a0');
    const note = picker.el.querySelector('[role="alert"]')!;
    button(picker.el, 'Shroon').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(note.textContent).toBe(new AccountError('offline').message);
    choose.mockResolvedValueOnce(undefined);
    button(picker.el, 'Shroon').click();
    expect(note.textContent).toBe('');
  });
});
