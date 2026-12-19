// The card back of whoever plays in this browser (docs/multiplayer/CONTRACT.md §4.16). Every game takes
// it from here, also one against Willow without a connection. For a guest it is all there is; an
// account has it in its profile, and this is a copy of that (account.ts).

import type { Uid } from '../game/actions/types';
import { browserStore } from '../match/online/storage';
import { isSkin } from './contract';

/** In localStorage, as JSON. */
export const DEVICE_SKIN_KEY = 'scape_card_back_v1';

export interface KeptSkin {
  /** The account whose profile this is a copy of; null for what a guest has chosen. */
  readonly of: Uid | null;
  /** contract.ts SKIN_RE; null for the game's own card back. */
  readonly skin: string | null;
}
export type SkinStore = Pick<Storage, 'getItem' | 'setItem'>;

export const NO_SKIN: KeptSkin = { of: null, skin: null };
/** This page's, for when the storage is missing, blocked or full. */
let ofPage = NO_SKIN;

export function keptSkin(store: SkinStore | null = browserStore()): KeptSkin {
  try {
    const { of, skin } = JSON.parse(store?.getItem(DEVICE_SKIN_KEY) ?? 'null') as Record<string, unknown>;
    return { of: typeof of === 'string' ? of : null, skin: isSkin(skin) ? skin : null };
  } catch {
    return ofPage; // nothing there, or nothing that can be read
  }
}

/** Keeps it for this page and the next ones. NO_SKIN: for the next player of this browser. */
export function keepSkin(kept: KeptSkin, store: SkinStore | null = browserStore()): void {
  ofPage = kept;
  try {
    store?.setItem(DEVICE_SKIN_KEY, JSON.stringify(kept));
  } catch {
    // Not persisted; it still works for this page.
  }
}
