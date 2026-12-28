// How strong Willow plays on this device (N29; the owner, 28 Dec 2026: "make the base willow AI better"). Strong: she
// plays her options on in her head first (game/lookahead.ts). Normal: as she always has. A game begins with the level that
// was chosen last, strong the first time; a placement game is always normal (parts/willow.ts).
import { browserStore, type KeyValueStore } from '../../net/store';

export type WillowLevel = 'normal' | 'strong';

export const WILLOW_LEVEL_KEY = 'scape.willow.level.v1';

/** What a blocked or full store didn't keep lasts until the page is closed. */
let unsaved: WillowLevel | null = null;

export function readWillowLevel(store: KeyValueStore | null = browserStore()): WillowLevel {
  if (unsaved) return unsaved;
  try {
    return store?.getItem(WILLOW_LEVEL_KEY) === 'normal' ? 'normal' : 'strong';
  } catch {
    return 'strong';
  }
}

export function writeWillowLevel(level: WillowLevel, store: KeyValueStore | null = browserStore()): void {
  unsaved = null;
  try {
    if (!store) throw new Error('no store');
    store.setItem(WILLOW_LEVEL_KEY, level);
  } catch {
    unsaved = level;
  }
}
