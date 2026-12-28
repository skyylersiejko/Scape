// Which of the lobby's sections are on screen, by the window's shape and by what the player opened.
//
//   wide    three columns: who is online | the tabs | the chat and the past games; in a window as tall
//           as the drawing's (lobby.css), the chat under the tabs and the past games alone on the right
//   medium  two: the tabs | the chat, and below it the past games or who is online, with a switch
//   narrow  one: the tabs, and one more of them, People, for the chat, friends and who is online, one
//           at a time; the past games are in the Profile tab. A phone on its side is this too, whatever
//           its width: its height is what there is little of, so there the tabs stand in the bar
//
// In a low window there is no room for the chat as a box of its own: it then shares the place at the
// right with the others, behind the same switch. Friends are in the chat dock (ui/ChatDock.ts) except in a
// narrow window, which has them in People. Pure: LobbyScreen applies the answer.

import { LOBBY_SIDES, type LobbySection, type LobbySide, type LobbyTab } from './panels';

export type LobbyLayout = 'wide' | 'medium' | 'narrow';
export const WIDE_QUERY = '(min-width: 1081px)';
export const NARROW_QUERY = '(max-width: 820.98px), (max-height: 500px)';
export const LOW_QUERY = '(max-height: 760px)';
/** A phone on its side. */
export const SIDEWAYS_QUERY = '(min-width: 600px) and (max-height: 500px)';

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
  const beside = LOBBY_SIDES.filter((part) => sides.has(part) && (part === 'past' ? !narrow : part === 'friends' ? narrow : true));
  const tab = wanted === 'people' && !(narrow && beside.length > 0) ? 'play' : wanted;
  const shares: Readonly<Record<LobbySide, boolean>> = { chat: narrow || low, past: layout === 'medium' || low, friends: true, players: layout !== 'wide' };
  const shared = beside.filter((part) => shares[part]);
  const side = shared.includes(chosen) ? chosen : shared[0] ?? null;
  const sections = new Set<LobbySection>();
  if (tab !== 'people') sections.add(tab);
  if (!narrow || tab === 'people') {
    for (const part of beside) if (part === side || !shares[part]) sections.add(part);
  }
  if (narrow && tab === 'profile' && sides.has('past')) sections.add('past');
  return { tab, shared, side, sections };
}
