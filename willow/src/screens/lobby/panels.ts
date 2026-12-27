// Lobby panels: the lobby's features besides Quick play, Willow and the list of who is online
// (ranked, chat, friends, ...). Each feature is a panel in its own module, listed on one line
// of panel-items.ts; LobbyScreen mounts the list and disposes it when the player leaves.
//
// A panel never breaks the lobby: chrome.ts's ItemGroup isolates it, as it does the match
// chrome's items. So that this covers everything a panel reacts to, update() follows the
// matchmaker, the connection and the online list: read them from ctx there instead of
// subscribing to them.

import type { ShellContext } from '../../main';
import type { OnlineSnapshot } from '../../net/presence';
import { ItemGroup, inOrder, type MountedItem } from '../match/chrome';

/** The tabs in the middle of the lobby. Play is always there, the others when a panel fills them. */
export const LOBBY_TABS = ['play', 'cup', 'profile', 'achievements', 'skins', 'premium'] as const;
export type LobbyTab = (typeof LOBBY_TABS)[number];
/** What stands beside them: the lobby chat, the past games, friends and who is online (layout.ts says where and when). */
export const LOBBY_SIDES = ['chat', 'past', 'friends', 'players'] as const;
export type LobbySide = (typeof LOBBY_SIDES)[number];
/** What is on screen, or not. */
export type LobbySection = LobbyTab | LobbySide;
/** Where a panel stands: in a section, among the Play tab's big cards, or in the bar at the top, which is always on screen. */
export type LobbyPlace = LobbySection | 'card' | 'bar';

/** What a panel gets: the page's online context with the matchmaker, and the lobby's own state. */
export interface LobbyPanelContext extends ShellContext {
  /** Who is online, as the lobby last read it; null while it has not or could not. Live. */
  readonly online: OnlineSnapshot | null;
  /** Whether the lobby reads that now: it does while its list is on screen. Live. */
  readonly readsOnline: boolean;
  /** False while the panel's section is not on screen. Live. */
  readonly visible: boolean;
  /** Opens another tab. */
  openTab(tab: LobbyTab): void;
}

/** One feature in the lobby, listed in panel-items.ts. */
export interface LobbyPanel {
  /** Unique among the panels, kebab-case. */
  readonly id: string;
  readonly place: LobbyPlace;
  /** Position within the place, lowest first, after what the lobby itself shows there. */
  readonly order: number;
  /** update() follows the matchmaker, the connection, ctx.online, ctx.readsOnline and ctx.visible. */
  mount(ctx: LobbyPanelContext): MountedItem;
}

/**
 * A panel's item that is drawn from several things: by `draw` now, and again after a change of one of
 * `sources`. Off screen that waits until it is on screen again.
 */
export function drawnFrom(
  ctx: LobbyPanelContext,
  el: HTMLElement,
  sources: ReadonlyArray<{ subscribe(listener: () => void): () => void }>,
  draw: () => void,
): MountedItem {
  let changed = true;
  const update = () => {
    if (!changed || !ctx.visible) return;
    changed = false;
    draw();
  };
  const offs = sources.map((source) => source.subscribe(() => {
    changed = true;
    update();
  }));
  update();
  return { el, update, dispose: () => { for (const off of offs) off(); } };
}

/** The lobby's panels. With an empty list it does nothing and adds nothing to the page. */
export class LobbyPanels {
  private readonly group = new ItemGroup('lobby panel');
  private readonly offs: Array<() => void> = [];
  private online: OnlineSnapshot | null = null;
  /** Null until show() has been called: then everything counts as visible. */
  private shown: ReadonlySet<LobbySection> | null = null;

  constructor(
    private readonly panels: readonly LobbyPanel[],
    private readonly ctx: ShellContext,
    private readonly openTab: (tab: LobbyTab) => void = () => {},
  ) {
    if (panels.length === 0) return;
    const update = () => this.group.update();
    this.offs.push(ctx.mm.subscribe(update), ctx.presence.onConnectionChange(update));
  }

  /** Mounts the panels of `place`; returns their elements for the lobby to place. */
  mount(place: LobbyPlace): HTMLElement[] {
    const ctx = this.contextFor(place);
    return inOrder(this.panels.filter((panel) => panel.place === place))
      .map((panel) => this.group.mount(panel.id, () => panel.mount(ctx)))
      .filter((holder) => holder !== null);
  }

  /** The lobby read who is online, or (null) stopped or failed to. */
  setOnline(snapshot: OnlineSnapshot | null): void {
    this.online = snapshot;
    this.group.update();
  }

  /** The sections that are on screen now. */
  show(sections: ReadonlySet<LobbySection>): void {
    const before = this.shown;
    if (before?.size === sections.size && [...sections].every((section) => before.has(section))) return;
    this.shown = sections;
    this.group.update();
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    this.group.dispose();
  }

  private contextFor(place: LobbyPlace): LobbyPanelContext {
    const online = () => this.online;
    const isShown = (section: LobbySection) => this.shown === null || this.shown.has(section);
    const visible = () => place === 'bar' || isShown(place === 'card' ? 'play' : place);
    return {
      ...this.ctx,
      openTab: this.openTab,
      get online() {
        return online();
      },
      get readsOnline() {
        return isShown('players');
      },
      get visible() {
        return visible();
      },
    };
  }
}
