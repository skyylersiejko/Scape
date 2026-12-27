// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MOTION_KEY, SOUND_KEY, VOLUME_KEY, fxSettings, nextVolume, setMotion, setSound } from '../../src/fx/settings';

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());
const lessMotion = (on: boolean) => vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: on } as MediaQueryList);

it('at first: sound at 2 of 4, and the animations as the system wants them', () => {
  expect(fxSettings()).toEqual({ sound: true, volume: 2, motion: true });
  lessMotion(true);
  expect(fxSettings().motion).toBe(false);
  setMotion(true); // the player's own word counts for more
  expect(fxSettings().motion).toBe(true);
});

it('each is kept on this device; the volume goes round', () => {
  setSound(false);
  setMotion(false);
  expect(fxSettings()).toEqual({ sound: false, volume: 2, motion: false });
  const heard = [1, 2, 3, 4].map(() => { nextVolume(); return fxSettings().volume; });
  expect(heard).toEqual([3, 4, 1, 2]);
  expect([SOUND_KEY, MOTION_KEY, VOLUME_KEY].map(k => localStorage.getItem(k))).toEqual(['off', 'off', '2']);
});

it('nonsense in the storage, or none at all, is the first setting', () => {
  localStorage.setItem(VOLUME_KEY, '11');
  expect(fxSettings().volume).toBe(2);
  vi.stubGlobal('localStorage', { getItem: () => { throw new Error('off'); }, setItem: () => { throw new Error('off'); } });
  expect(() => { setSound(false); nextVolume(); }).not.toThrow();
  expect(fxSettings()).toEqual({ sound: true, volume: 2, motion: true });
  vi.unstubAllGlobals();
});
