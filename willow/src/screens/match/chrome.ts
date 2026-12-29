// Match chrome: what the online match screen shows around the board (connection and result
// status, auto-pass, in-match chat, ...). Each feature is an item in its own module, listed
// on one line of chrome-items.ts. OnlineMatchScreen mounts the list once the game screen is
// up, from the Ancient picks on, and disposes it when the player leaves the match.
//
// An item never breaks the match: one that throws while mounting or updating is logged and
// taken down until the screen is opened again, one that throws while disposing is logged, and
// the board and the other items go on. ItemGroup does this, for the lobby's panels
// (screens/lobby/panels.ts) and the admin tabs (admin/registry.ts) too.

import type { Uid } from '../../game/actions/types';
import type { OnlineContext } from '../../main';
import type { OnlineMatchController } from '../../match/online/OnlineMatchController';
import type { Resilience } from '../../match/online/resilience';
import type { OnlineMatchSession } from '../../match/online/session';
import { el } from '../../ui/dom';
import { giveBack } from '../../ui/keyboard';

// ── Items ─────────────────────────────────────────────────────────────────────

/** What the mount() of a chrome item, a lobby panel or an admin tab returns. */
export interface MountedItem {
  /** Shown in the item's place. Left out by an item that draws nothing. */
  readonly el?: HTMLElement | null;
  /** Redraws from ctx: called right after mount() and after every change of what ctx shows. */
  update?(): void;
  /** Stops everything the item started (timers, listeners, subscriptions). Called once. */
  dispose(): void;
}

/** By `order`, then by `id`, so the result never depends on the order of the list. */
export function inOrder<T extends { readonly id: string; readonly order: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
}

interface LiveItem {
  readonly id: string;
  readonly holder: HTMLElement;
  readonly item: MountedItem;
}

/**
 * Items that are on screen together, each isolated from the rest and from the screen: no
 * method here throws, whatever an item does.
 */
export class ItemGroup {
  private live: LiveItem[] = [];
  private closed = false;

  /** `kind` names the items in log messages, e.g. 'match chrome'. */
  constructor(private readonly kind: string) {}

  /**
   * Mounts one item and returns the element that holds it, for the screen to place; null when
   * the item failed or the group is disposed. The holder has no box of its own (display:
   * contents), so the item lays out as a child of wherever the holder is put.
   */
  mount(id: string, mount: () => MountedItem): HTMLElement | null {
    if (this.closed) return null;
    const holder = el('div', { attrs: { 'data-item': id, style: 'display:contents;pointer-events:auto' } });
    let live: LiveItem | null = null;
    try {
      live = { id, holder, item: mount() };
      this.live.push(live);
      if (live.item.el) holder.append(live.item.el);
      if (!this.closed) live.item.update?.();
    } catch (error) {
      console.error(`[scape] ${this.kind}: ${id} could not be opened:`, error);
      if (live) this.take(live);
      return null;
    }
    if (!this.closed) return holder;
    this.take(live); // it left the screen while it was being mounted
    return null;
  }

  /** Calls every item's update(). One that throws is taken down. */
  update(): void {
    for (const live of [...this.live]) {
      if (!this.live.includes(live)) continue; // taken down by an item before it
      try {
        live.item.update?.();
      } catch (error) {
        console.error(`[scape] ${this.kind}: ${live.id} failed and was taken down:`, error);
        this.take(live);
      }
    }
  }

  /** Takes every item down. Nothing can be mounted afterwards. */
  dispose(): void {
    this.closed = true;
    for (const live of [...this.live]) this.take(live);
  }

  /** Removes and disposes an item, unless that has happened already. */
  private take(live: LiveItem): void {
    if (!this.live.includes(live)) return;
    this.live = this.live.filter((other) => other !== live);
    live.holder.remove();
    try {
      live.item.dispose();
    } catch (error) {
      console.error(`[scape] ${this.kind}: ${live.id} did not close cleanly:`, error);
    }
  }
}

// ── Match chrome ──────────────────────────────────────────────────────────────

/**
 * Where items go, over the board:
 * - top: centred at the top edge, for banners. Over the board and its turn popup, under its
 *   dialogs (settings, the result).
 * - corner: a row of small controls at the top right, below the settings button.
 * - side: a column at the top left, below the opponent's name; the chat, in it while the match is being
 *   played, stands at the ritual zone instead (slate.css).
 * - result: centred at the top, over the Victory, Defeat and No Contest dialogs.
 * The boxes let clicks through to the board except on the items themselves. None has a
 * transform, so an item can cover the screen with position: fixed.
 */
export const CHROME_SLOTS = ['top', 'corner', 'side', 'result'] as const;
export type ChromeSlot = (typeof CHROME_SLOTS)[number];

const SLOT_STYLE: Readonly<Record<ChromeSlot, string>> = {
  top: 'top:calc(10px + env(safe-area-inset-top));left:0;right:0;flex-direction:column;align-items:center;z-index:900',
  corner: 'top:calc(88px + env(safe-area-inset-top));right:calc(12px + env(safe-area-inset-right));'
    + 'align-items:flex-start;justify-content:flex-end;z-index:600',
  side: 'top:calc(88px + env(safe-area-inset-top));left:calc(12px + env(safe-area-inset-left));'
    + 'flex-direction:column;align-items:flex-start;z-index:600',
  result: 'top:calc(10px + env(safe-area-inset-top));left:0;right:0;flex-direction:column;align-items:center;z-index:1100',
};

/** What an item may have on the board itself, which is drawn anew at every move. */
export interface MatchBoard {
  /**
   * `slate` lies in the player's ritual zone, behind its cards, from now on and through every drawing; null: nothing
   * does. It must take no click, no tap and no drop: those are the zone's. `moved` is called whenever the zone may
   * stand somewhere else on the screen, or have another size.
   */
  layInRitualZone(slate: HTMLElement | null, moved?: () => void): void;
}

/** What an item gets: the match, and the page's online context (client, uid, navigate, ...). */
export interface MatchChromeContext extends OnlineContext {
  readonly session: OnlineMatchSession;
  readonly controller: OnlineMatchController;
  /**
   * The turn-deadline and abandon watchers. Live: read it when you need it, do not keep it.
   * Null until the match is being played, so during the Ancient picks, and for a match that
   * was over when this screen opened.
   */
  readonly resilience: Resilience | null;
  /** The player this client plays as. */
  readonly viewerUid: Uid;
  /** The board under the items; left out where there is none. */
  readonly board?: MatchBoard;
}

/** One feature on the match screen, listed in chrome-items.ts. */
export interface MatchChromeItem {
  /** Unique among the items, kebab-case. */
  readonly id: string;
  readonly slot: ChromeSlot;
  /** Position within the slot, lowest first. */
  readonly order: number;
  /** update() follows every change of the session and of the resilience view. */
  mount(ctx: MatchChromeContext): MountedItem;
}

export interface MatchChromeSource extends Omit<MatchChromeContext, 'resilience' | 'viewerUid'> {
  /** The watchers, once the controller has attached them. */
  readonly resilience: () => Resilience | null;
}

/** The match screen's items. With an empty list it does nothing and adds nothing to the page. */
export class MatchChrome {
  private readonly group = new ItemGroup('match chrome');
  private readonly ctx: MatchChromeContext;
  private readonly offs: Array<() => void> = [];
  private watched: Resilience | null = null;

  constructor(private readonly items: readonly MatchChromeItem[], { resilience, ...source }: MatchChromeSource) {
    this.ctx = {
      ...source,
      viewerUid: source.session.viewerUid,
      get resilience() {
        return resilience();
      },
    };
    if (items.length === 0) return;
    this.watchResilience();
    this.offs.push(source.session.onChange(() => {
      this.watchResilience(); // the controller attaches it during a session change
      this.group.update();
    }));
  }

  /** Mounts the items; returns the slots that have any, for the screen to show over the board. */
  mount(): HTMLElement[] {
    return CHROME_SLOTS.flatMap((slot) => {
      const holders = inOrder(this.items.filter((item) => item.slot === slot))
        .map((item) => this.group.mount(item.id, () => item.mount(this.ctx)))
        .filter((holder) => holder !== null);
      if (holders.length === 0) return [];
      return [el('div', {
        class: `match-chrome match-chrome-${slot}`,
        attrs: { style: `position:fixed;display:flex;gap:8px;pointer-events:none;${SLOT_STYLE[slot]}` },
        on: { click: giveBack }, // after the mouse the space bar is the board's again
      }, ...holders)];
    });
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    this.group.dispose();
  }

  private watchResilience(): void {
    const resilience = this.ctx.resilience;
    if (!resilience || resilience === this.watched) return;
    this.watched = resilience;
    this.offs.push(resilience.subscribe(() => this.group.update()));
  }
}
