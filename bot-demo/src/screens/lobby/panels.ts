// Lobby panels: the lobby's features besides Play Online and the list of who is online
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

/** The lobby's sections. A wide screen shows them together, a narrow one as tabs. */
export const LOBBY_TABS = ['play', 'players', 'chat', 'friends'] as const;
export type LobbyTab = (typeof LOBBY_TABS)[number];

/** What a panel gets: the page's online context with the matchmaker, and the lobby's own state. */
export interface LobbyPanelContext extends ShellContext {
  /** Who is online, as the lobby last read it; null while it has not or could not. Live. */
  readonly online: OnlineSnapshot | null;
  /** False while the lobby shows another tab. Live. */
  readonly visible: boolean;
}

/** One feature in the lobby, listed in panel-items.ts. */
export interface LobbyPanel {
  /** Unique among the panels, kebab-case. */
  readonly id: string;
  readonly tab: LobbyTab;
  /** Position within the tab, lowest first, after what the lobby itself shows there. */
  readonly order: number;
  /** update() follows the matchmaker, the connection, ctx.online and ctx.visible. */
  mount(ctx: LobbyPanelContext): MountedItem;
}

/** The lobby's panels. With an empty list it does nothing and adds nothing to the page. */
export class LobbyPanels {
  private readonly group = new ItemGroup('lobby panel');
  private readonly offs: Array<() => void> = [];
  private online: OnlineSnapshot | null = null;
  private shown: LobbyTab | null = null;

  constructor(private readonly panels: readonly LobbyPanel[], private readonly ctx: ShellContext) {
    if (panels.length === 0) return;
    const update = () => this.group.update();
    this.offs.push(ctx.mm.subscribe(update), ctx.presence.onConnectionChange(update));
  }

  /** Mounts the panels of `tabs`; returns their elements, tab by tab, for the lobby to place. */
  mount(...tabs: LobbyTab[]): HTMLElement[] {
    return tabs.flatMap((tab) => {
      const ctx = this.contextFor(tab);
      return inOrder(this.panels.filter((panel) => panel.tab === tab))
        .map((panel) => this.group.mount(panel.id, () => panel.mount(ctx)))
        .filter((holder) => holder !== null);
    });
  }

  /** The lobby read who is online, or (null) stopped or failed to. */
  setOnline(snapshot: OnlineSnapshot | null): void {
    this.online = snapshot;
    this.group.update();
  }

  /** The lobby shows only this tab, or (null, the default) every section. */
  show(tab: LobbyTab | null): void {
    if (this.shown === tab) return;
    this.shown = tab;
    this.group.update();
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    this.group.dispose();
  }

  private contextFor(tab: LobbyTab): LobbyPanelContext {
    const online = () => this.online;
    const visible = () => this.shown === null || this.shown === tab;
    return {
      ...this.ctx,
      get online() {
        return online();
      },
      get visible() {
        return visible();
      },
    };
  }
}
