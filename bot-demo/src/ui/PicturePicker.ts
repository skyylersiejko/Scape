// The choice of the player's own picture (ui/portrait.ts): the six beings, and the seven colors of the
// frame. A press is the choice, so there is nothing to save afterwards.

import { accountErrorOf } from '../net/account';
import { el } from './dom';
import { PICTURE_FACES, PICTURE_FRAMES, portrait } from './portrait';

export interface PicturePicker {
  readonly el: HTMLElement;
  /** The picture that the player has now. */
  show(code: string): void;
}

/** `choose` saves a picture, and rejects with the reason when it could not. */
export function picturePicker(choose: (code: string) => Promise<void>): PicturePicker {
  let now = '';
  const note = el('p', { class: 'picker-note', attrs: { id: 'pf-picture-note', role: 'alert' } });
  const press = (code: string) => {
    if (code === now) return;
    note.textContent = '';
    choose(code).catch((error: unknown) => { note.textContent = accountErrorOf(error).message; });
  };
  const choice = (label: string, attrs: Readonly<Record<string, string>>, pressed: () => string, child?: HTMLElement) => el('button', {
    attrs: { type: 'button', 'aria-label': label, title: label, ...attrs },
    on: { click: () => press(pressed()) },
  }, child);
  const faces = PICTURE_FACES.map(([id, face]) =>
    choice(face[0].toUpperCase() + face.slice(1), { 'data-face-id': id }, () => id + now[1], portrait(face, 48)));
  const frames = PICTURE_FRAMES.map(([id, name, color]) =>
    choice(`${name[0].toUpperCase()}${name.slice(1)} frame`, { 'data-frame-id': id, style: `background:${color}` }, () => now[0] + id));
  return {
    el: el('div', { class: 'picker', attrs: { id: 'pf-picker' } },
      el('div', { class: 'picker-row', attrs: { role: 'group', 'aria-label': 'Being' } }, faces),
      el('div', { class: 'picker-row is-frames', attrs: { role: 'group', 'aria-label': 'Frame' } }, frames),
      note),
    show(code) {
      now = code;
      for (const button of faces) button.setAttribute('aria-pressed', String(button.dataset.faceId === code[0]));
      for (const button of frames) button.setAttribute('aria-pressed', String(button.dataset.frameId === code[1]));
    },
  };
}
