// The sounds and the animations, as this device has them (the owner, 26 Dec 2026: "sound effects library to add to the
// game, and animations, both that you can turn on and off in the game settings"). Sound is on at volume 2 of 4 until the
// player changes it; the animations are on, unless the system asks for less motion. Where nothing can be stored, so it stays.
import { browserStore } from '../net/store';

export const SOUND_KEY = 'scape.sound.v1';
export const VOLUME_KEY = 'scape.volume.v1';
export const MOTION_KEY = 'scape.motion.v1';

export const VOLUMES = [1, 2, 3, 4] as const;
export type Volume = (typeof VOLUMES)[number];
const VOLUME: Volume = 2;

export interface FxSettings {
  readonly sound: boolean;
  readonly volume: Volume;
  readonly motion: boolean;
}

function read(key: string): string | null {
  try {
    return browserStore()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    browserStore()?.setItem(key, value);
  } catch {
    // Storage switched off or full: the setting lasts as it is.
  }
}

const lessMotion = (): boolean => {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
};

export function fxSettings(): FxSettings {
  const motion = read(MOTION_KEY);
  return {
    sound: read(SOUND_KEY) !== 'off',
    volume: VOLUMES.find(v => String(v) === read(VOLUME_KEY)) ?? VOLUME,
    motion: motion === 'on' || (motion !== 'off' && !lessMotion()),
  };
}

export const setSound = (on: boolean): void => write(SOUND_KEY, on ? 'on' : 'off');
export const setMotion = (on: boolean): void => write(MOTION_KEY, on ? 'on' : 'off');
/** One step louder; after the loudest the quietest again. */
export const nextVolume = (): void => write(VOLUME_KEY, String((fxSettings().volume % VOLUMES.length) + 1));
