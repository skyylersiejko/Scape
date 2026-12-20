// Which of the lobby's sections are on screen, by the window's shape and by what the player opened.
//
//   wide    three columns: who is online | the tabs | the chat and friends
//   medium  two: the tabs | the chat, and below it friends or who is online, with a switch
//   narrow  one: the tabs, and one more of them, People, for the three parts, one at a time
//
// In a low window there is no room for two boxes on top of each other: the chat then shares its
// place with the others, behind the same switch. Pure: LobbyScreen applies the answer.

import { LOBBY_SIDES, type LobbySection, type LobbySide, type LobbyTab } from './panels';

export type LobbyLayout = 'wide' | 'medium' | 'narrow';
export const WIDE_QUERY = '(min-width: 1081px)';
export const NARROW_QUERY = '(max-width: 820.98px)';
export const LOW_QUERY = '(max-height: 760px)';

/** The tabs, and the one that only a narrow screen has. */
export type LobbyTabOrPeople = LobbyTab | 'people';

export interface LobbyView {
  readonly layout: LobbyLayout;
  readonly low: boolean;
  /** The tab that the player opened last. */
  readonly tab: LobbyTabOrPeople;
  /** The part that the player chose last with the switch. */
  readonly side: LobbySide;
}

export interface OnScreen {
  readonly tab: LobbyTabOrPeople;
  /** The parts that share one place. Fewer than two: nothing to switch. */
  readonly shared: readonly LobbySide[];
  /** The one of them that is in that place; null when there are none. */
  readonly side: LobbySide | null;
  readonly sections: ReadonlySet<LobbySection>;
}

/** `sides` are the parts that this lobby has. */
export function onScreen({ layout, low, tab: wanted, side: chosen }: LobbyView, sides: ReadonlySet<LobbySide>): OnScreen {
  const narrow = layout === 'narrow';
  const tab = wanted === 'people' && !(narrow && sides.size > 0) ? 'play' : wanted;
  const shares: Readonly<Record<LobbySide, boolean>> = { chat: narrow || low, friends: true, players: layout !== 'wide' };
  const shared = LOBBY_SIDES.filter((part) => sides.has(part) && shares[part]);
  const side = shared.includes(chosen) ? chosen : shared[0] ?? null;
  const sections = new Set<LobbySection>();
  if (tab !== 'people') sections.add(tab);
  if (!narrow || tab === 'people') {
    for (const part of sides) if (part === side || !shares[part]) sections.add(part);
  }
  return { tab, shared, side, sections };
}
