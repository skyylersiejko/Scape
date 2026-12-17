// Online lobby (Phase 0): who is online, and Play Online through the Matchmaker.
//
// The router mounts it on #/lobby once the guest is signed in, after setting presence to
// 'lobby'. It shows the guest's name, the connection, the online list from the presence
// query (CONTRACT.md §6.1) and quick-match, driven by `mm` (§6.2):
//
//   idle --Play Online--> joining --> searching --paired--> "Opponent found" --1.5 s--> #/match/<mid>
//                                         |-- Cancel --> idle
//                                         '-- Play Willow while you wait --> #/willow, still queued
//
// While the player has an unfinished match (active/{me}, from the router's
// watchActiveMatch), Return to match replaces Play Online: the queue refuses a player
// with an active match.
//
// The queue belongs to mm. Leaving the lobby while queued leaves the queue, whichever way the
// player goes (Back, browser Back or Forward, an edited URL): destroy() cancels a search,
// except "Play Willow while you wait", which marks mm willow before it goes, and the match,
// which resets mm first. Names come from other players' presence rows: untrusted text,
// rendered as text nodes (ui/dom.ts), never as markup.
//
// Every other feature of the lobby (ranked, chat, friends, ...) is a panel of lobby/panels.ts.

import '../styles/lobby.css';
import type { AppScreen, OnlineContext } from '../main';
import type { FirebaseClient } from '../net/firebase';
import type { Matchmaker, MatchmakingState } from '../net/matchmaking';
import {
  ONLINE_QUERY_LIMIT,
  subscribeOnline,
  type OnlineSnapshot,
  type OnlineUser,
  type PresenceStatus,
  type SubscribeOnlineOptions,
} from '../net/presence';
import { el } from '../ui/dom';
import { LobbyPanels, type LobbyPanel } from './lobby/panels';

/** subscribeOnline of net/presence, or a stand-in (tests, the visual harness). */
export type SubscribeOnline = (
  client: FirebaseClient,
  listener: (snapshot: OnlineSnapshot) => void,
  options?: SubscribeOnlineOptions,
) => () => void;

export interface LobbyScreenOptions {
  /** The live online list. Default: subscribeOnline from net/presence. */
  readonly subscribeOnline?: SubscribeOnline;
  /** Most players the online list asks for, 1-200. Default ONLINE_QUERY_LIMIT (200). */
  readonly onlineLimit?: number;
  /** How long "Opponent found" shows before the match opens. Default PAIRED_DELAY_MS. */
  readonly pairedDelayMs?: number;
  /** With no connection this long after opening, say the servers are unreachable (D2 §5.8). Default 15000 ms. */
  readonly unreachableAfterMs?: number;
  /**
   * The player's unfinished match (active/{me}, CONTRACT.md §6.10): calls the listener with
   * its mid, or null, once read and on every change, and returns the unsubscribe function.
   * While it reports a mid, Return to match replaces Play Online. Default: none (the router
   * passes match-resilience's watchActiveMatch).
   */
  readonly watchActiveMatch?: (listener: (mid: string | null) => void) => () => void;
  /** The feature panels. Default: none (the router passes the listed ones, lobby/panel-items.ts). */
  readonly panels?: readonly LobbyPanel[];
}

/** How long "Opponent found: <name>" shows in the lobby before the match opens. */
export const PAIRED_DELAY_MS = 1500;
const UNREACHABLE_AFTER_MS = 15000;
const UNREACHABLE_TEXT = 'Servers are full or unreachable; play Willow offline';
/** Refresh rate of the searching clock; the shown value changes once a second. */
const ELAPSED_TICK_MS = 250;

const STATUS_TEXT: Readonly<Record<PresenceStatus, string>> = {
  lobby: 'in lobby',
  queue: 'searching',
  match: 'in a match',
  willow: 'playing Willow',
};

type PlayView = 'idle' | 'joining' | 'searching' | 'paired' | 'error' | 'active';
type Connection = 'connecting' | 'connected' | 'unreachable';

/** m:ss (h:mm:ss past an hour); negative or invalid input counts as 0. */
export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}

/** "N online", or "<limit>+ online" when the query hit its limit. */
export function onlineCountText(snapshot: OnlineSnapshot): string {
  return `${snapshot.capped ? `${snapshot.limit}+` : snapshot.count} online`;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : '';
  return message || "Couldn't join the queue. Try again.";
}

export class LobbyScreen implements AppScreen {
  private readonly root: HTMLElement;
  private readonly dotEl: HTMLElement;
  private readonly connectionEl: HTMLElement;
  private readonly countEl: HTMLElement;
  private readonly listEl: HTMLElement;
  private readonly cappedEl: HTMLElement;
  private readonly playEl: HTMLElement;
  private readonly panels: LobbyPanels;
  private readonly pairedDelayMs: number;
  private readonly cleanups: Array<() => void> = [];
  private destroyed = false;
  private state: MatchmakingState;
  private connection: Connection = 'connecting';
  /** A join() started here that has not settled. */
  private joinInFlight: Promise<void> | null = null;
  /** Why the last join() failed, shown while mm is idle (mm's own 'error' wins). */
  private joinError: string | null = null;
  private cancelling = false;
  private cancelError: string | null = null;
  /** This screen has asked mm to leave the queue (Back or destroy()); a new join resets it. */
  private leftQueue = false;
  private elapsedEl: HTMLElement | null = null;
  private elapsedTimer: ReturnType<typeof setInterval> | null = null;
  private pairedTimer: ReturnType<typeof setTimeout> | null = null;
  private pairedMid: string | null = null;
  /** The player's unfinished match, as watchActiveMatch last reported it. */
  private activeMid: string | null = null;

  constructor(
    private readonly ctx: OnlineContext,
    private readonly mm: Matchmaker,
    options: LobbyScreenOptions = {},
  ) {
    this.pairedDelayMs = options.pairedDelayMs ?? PAIRED_DELAY_MS;

    this.dotEl = el('span', { class: 'online-dot is-offline', attrs: { 'aria-hidden': 'true' } });
    this.connectionEl = el('span', { class: 'lobby-connection', attrs: { id: 'lobby-connection' } }, 'Connecting…');
    this.countEl = el('span', { class: 'lobby-online-count', attrs: { id: 'lobby-online-count' } }, '…');
    this.listEl = el('div', { class: 'lobby-panel-content lobby-player-list', attrs: { id: 'lobby-players' } },
      el('div', { class: 'lobby-empty' }, 'Loading players…'));
    this.cappedEl = el('div', { class: 'lobby-capped-note', attrs: { id: 'lobby-capped-note', hidden: true } });
    this.playEl = el('div', { class: 'lobby-matchmaking-area', attrs: { id: 'lobby-matchmaking', 'aria-live': 'polite' } });

    this.root = el('div', { class: 'lobby-screen lobby-online', attrs: { id: 'lobby-screen' } },
      el('nav', { class: 'navbar lobby-navbar' },
        el('button', {
          class: 'navbar-btn',
          attrs: { id: 'btn-lobby-back', type: 'button' },
          on: { click: () => this.back() },
        }, 'Back'),
        el('span', { class: 'navbar-brand' }, 'SCAPE'),
        el('h1', { class: 'lobby-title', attrs: { id: 'lobby-title' } }, 'Online Lobby'),
        el('div', { class: 'navbar-status lobby-status' },
          this.dotEl,
          el('span', { class: 'lobby-you', attrs: { id: 'lobby-you' } }, `You are ${ctx.name}`),
          this.connectionEl,
        ),
      ),
      el('div', { class: 'lobby-flex-body' },
        el('main', { class: 'lobby-main' },
          el('section', { class: 'lobby-panel lobby-play-panel', attrs: { 'aria-labelledby': 'lobby-play-heading' } },
            el('h2', { class: 'lobby-panel-header', attrs: { id: 'lobby-play-heading' } }, 'Play Online'),
            this.playEl,
          ),
        ),
        el('aside', { class: 'lobby-panel lobby-players-panel', attrs: { 'aria-labelledby': 'lobby-players-heading' } },
          el('h2', { class: 'lobby-panel-header', attrs: { id: 'lobby-players-heading' } },
            el('span', { class: 'online-dot', attrs: { 'aria-hidden': 'true' } }),
            'Online Players',
            this.countEl),
          this.listEl,
          this.cappedEl,
        ),
      ),
    );

    // Back from "Willow while you wait": the router has just set presence to 'lobby' and
    // the player is still queued, so mm puts them back to 'queue'.
    if (mm.state().phase === 'searching') {
      try {
        mm.setWillow(false);
      } catch (error) {
        console.warn('[scape] lobby: setWillow(false) failed:', error);
      }
    }
    this.state = mm.state();
    this.render();
    this.cleanups.push(mm.subscribe((state) => this.onState(state)));
    if (options.watchActiveMatch) {
      this.cleanups.push(options.watchActiveMatch((mid) => {
        if (this.destroyed) return;
        this.activeMid = mid;
        this.render();
      }));
    }

    // Feature panels: the Play tab's under Play Online, the others in a column on the right.
    this.panels = new LobbyPanels(options.panels ?? [], { ...ctx, mm });
    this.cleanups.push(() => this.panels.dispose());
    this.root.querySelector('.lobby-main')!.append(...this.panels.mount('play'));
    const side = this.panels.mount('players', 'chat', 'friends');
    if (side.length > 0) {
      this.root.querySelector('.lobby-flex-body')!.append(
        el('div', { class: 'lobby-sidebar', attrs: { style: 'flex:0 0 320px' } }, side));
    }

    const subscribe = options.subscribeOnline ?? subscribeOnline;
    this.cleanups.push(subscribe(ctx.client, (snapshot) => this.renderOnline(snapshot), {
      limit: options.onlineLimit ?? ONLINE_QUERY_LIMIT,
      onError: (error) => this.onlineFailed(error),
    }));

    const unreachable = setTimeout(() => {
      if (!ctx.presence.isConnected()) this.showConnection('unreachable');
    }, options.unreachableAfterMs ?? UNREACHABLE_AFTER_MS);
    this.cleanups.push(() => clearTimeout(unreachable));
    this.cleanups.push(ctx.presence.onConnectionChange((connected) => {
      if (connected) this.showConnection('connected');
      else if (this.connection !== 'unreachable') this.showConnection('connecting');
    }));
  }

  getElement(): HTMLElement {
    return this.root;
  }

  /**
   * Stops every listener and timer of this screen. A player still queued from here leaves the
   * queue, as with Back: only "Play Willow while you wait" (mm willow) keeps it, and opening the
   * match resets mm first.
   */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.queuedHere()) this.leaveQueue();
    for (const cleanup of this.cleanups.splice(0)) {
      try {
        cleanup();
      } catch (error) {
        console.warn('[scape] lobby: cleanup failed:', error);
      }
    }
    this.stopElapsedTimer();
    this.stopPairedTimer();
  }

  // ── Matchmaking ─────────────────────────────────────────────────────────────

  private onState(state: MatchmakingState): void {
    if (this.destroyed) return;
    this.state = state;
    if (state.phase !== 'idle') this.joinError = null;
    if (state.phase !== 'searching') this.cancelError = null;
    this.render();
  }

  private playOnline(): void {
    const { phase } = this.mm.state();
    if (this.joinInFlight || (phase !== 'idle' && phase !== 'error')) return;
    this.joinError = null;
    this.leftQueue = false;
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(this.mm.join());
    } catch (error) {
      pending = Promise.reject(error);
    }
    this.joinInFlight = pending;
    pending.then(
      () => this.joinSettled(pending, true),
      (error: unknown) => this.joinSettled(pending, false, error),
    );
    this.render();
  }

  private joinSettled(pending: Promise<void>, ok: boolean, error?: unknown): void {
    if (this.joinInFlight === pending) this.joinInFlight = null;
    if (this.destroyed) return;
    if (!ok) {
      console.warn('[scape] lobby: joining the queue failed:', error);
      // mm normally reports the failure as its 'error' phase; show it here if it did not.
      if (this.mm.state().phase === 'idle') this.joinError = errorText(error);
    }
    this.render();
  }

  private cancelSearch(): void {
    if (this.cancelling || this.mm.state().phase !== 'searching') return;
    this.cancelling = true;
    this.cancelError = null;
    this.render();
    this.callCancel().then(
      () => {
        this.cancelling = false;
        if (!this.destroyed) this.render();
      },
      (error: unknown) => {
        console.warn('[scape] lobby: leaving the queue failed:', error);
        this.cancelling = false;
        if (this.destroyed) return;
        this.cancelError = "Couldn't leave the queue. Try again.";
        this.render();
      },
    );
  }

  private willowWhileWaiting(): void {
    if (this.cancelling || this.mm.state().phase !== 'searching') return;
    this.mm.setWillow(true);
    this.ctx.navigate({ name: 'willow' });
  }

  private playWillow(): void {
    this.ctx.navigate({ name: 'willow' });
  }

  private back(): void {
    const { phase } = this.mm.state();
    if (phase === 'searching' || phase === 'joining' || this.joinInFlight) this.leaveQueue();
    this.ctx.navigate({ name: 'start' }, { replace: true });
  }

  /** Joining or searching (not into "Willow while you wait"), or a join from here still pending. */
  private queuedHere(): boolean {
    const state = this.mm.state();
    if (state.phase === 'searching') return !state.willow;
    return state.phase === 'joining' || this.joinInFlight !== null;
  }

  /** Leaves the queue once, including a join from this screen that has not landed yet. */
  private leaveQueue(): void {
    if (this.leftQueue) return;
    this.leftQueue = true;
    const warn = (error: unknown) => console.warn('[scape] lobby: leaving the queue failed:', error);
    this.callCancel().catch(warn);
    const pending = this.joinInFlight;
    if (!pending) return;
    pending.then(
      () => {
        if (this.mm.state().phase === 'searching') this.callCancel().catch(warn);
      },
      () => {},
    );
  }

  private callCancel(): Promise<void> {
    try {
      return Promise.resolve(this.mm.cancel());
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private openMatch(mid: string): void {
    this.pairedTimer = null;
    if (this.destroyed) return;
    const state = this.mm.state();
    if (state.phase !== 'paired' || state.mid !== mid) return;
    this.mm.reset();
    try {
      this.ctx.navigate({ name: 'match', mid });
    } catch (error) {
      console.error('[scape] lobby: could not open the match:', error);
      if (this.destroyed) return;
      this.joinError = "Couldn't open the match.";
      this.render();
    }
  }

  // ── Rendering ───────────────────────────────────────────────────────────────

  private render(): void {
    if (this.destroyed) return;
    this.syncTimers();
    const [view, node] = this.buildView();
    this.playEl.dataset.phase = view;
    this.playEl.replaceChildren(node);
    this.updateElapsed();
  }

  private buildView(): [PlayView, HTMLElement] {
    const state = this.state;
    if ((state.phase === 'idle' || state.phase === 'error') && this.joinInFlight) return ['joining', this.joiningView()];
    if ((state.phase === 'idle' || state.phase === 'error') && this.activeMid !== null) {
      return ['active', this.activeView(this.activeMid)];
    }
    switch (state.phase) {
      case 'idle':
        return this.joinError === null ? ['idle', this.idleView()] : ['error', this.errorView(this.joinError)];
      case 'joining':
        return ['joining', this.joiningView()];
      case 'searching':
        return ['searching', this.searchingView()];
      case 'paired':
        return ['paired', this.pairedView(state.opponent.name)];
      case 'error':
        return ['error', this.errorView(state.message)];
    }
  }

  private idleView(): HTMLElement {
    return el('div', { class: 'lobby-matchmaking-idle' },
      el('div', { class: 'lobby-matchmaking-title' }, 'Quick Play'),
      el('p', { class: 'lobby-matchmaking-subtitle' }, 'Get paired with the next player who presses Play Online.'),
      el('button', {
        class: 'btn-green lobby-play-btn',
        attrs: { id: 'btn-lobby-play', type: 'button' },
        on: { click: () => this.playOnline() },
      }, 'Play Online'),
      this.willowButton(),
    );
  }

  private activeView(mid: string): HTMLElement {
    return el('div', { class: 'lobby-matchmaking-idle' },
      el('div', { class: 'lobby-matchmaking-title' }, 'Match in progress'),
      el('p', { class: 'lobby-matchmaking-subtitle' }, 'Your online match is still on.'),
      el('button', {
        class: 'btn-green lobby-play-btn',
        attrs: { id: 'btn-lobby-return', type: 'button' },
        on: { click: () => this.ctx.navigate({ name: 'match', mid }) },
      }, 'Return to match'),
      this.willowButton(),
    );
  }

  private joiningView(): HTMLElement {
    return el('div', { class: 'lobby-matchmaking-searching' },
      el('div', { class: 'lobby-matchmaking-spinner', attrs: { 'aria-hidden': 'true' } }, '⚔'),
      el('div', { class: 'lobby-matchmaking-status', attrs: { id: 'lobby-mm-status' } }, 'Joining the queue…'),
    );
  }

  private searchingView(): HTMLElement {
    this.elapsedEl = el('div', { class: 'lobby-matchmaking-elapsed', attrs: { id: 'lobby-search-elapsed', role: 'timer' } });
    return el('div', { class: 'lobby-matchmaking-searching' },
      el('div', { class: 'lobby-matchmaking-spinner', attrs: { 'aria-hidden': 'true' } }, '⚔'),
      el('div', { class: 'lobby-matchmaking-status', attrs: { id: 'lobby-mm-status' } },
        this.cancelling ? 'Leaving the queue…' : 'Searching for an opponent…'),
      this.elapsedEl,
      el('p', { class: 'lobby-matchmaking-subtitle' }, this.state.phase === 'searching' && this.state.mode === 'ranked'
        ? 'You will be paired with a ranked player near your rating.'
        : 'You will be paired with the next player who presses Play Online.'),
      el('div', { class: 'lobby-matchmaking-actions' },
        el('button', {
          class: 'btn-danger',
          attrs: { id: 'btn-lobby-cancel', type: 'button', disabled: this.cancelling },
          on: { click: () => this.cancelSearch() },
        }, 'Cancel'),
        el('button', {
          class: 'btn-gold',
          attrs: { id: 'btn-lobby-willow-wait', type: 'button', disabled: this.cancelling },
          on: { click: () => this.willowWhileWaiting() },
        }, 'Play Willow while you wait'),
      ),
      this.cancelError === null
        ? null
        : el('p', { class: 'lobby-error-message', attrs: { id: 'lobby-cancel-error', role: 'alert' } }, this.cancelError),
    );
  }

  private pairedView(name: string | null): HTMLElement {
    return el('div', { class: 'lobby-matchmaking-searching lobby-matchmaking-paired' },
      el('div', { class: 'lobby-matchmaking-title', attrs: { id: 'lobby-opponent' } },
        'Opponent found: ',
        el('span', { class: 'lobby-opponent-name' }, name ?? 'another player')),
      el('div', { class: 'lobby-matchmaking-status', attrs: { id: 'lobby-mm-status' } }, 'Starting the match…'),
    );
  }

  private errorView(message: string): HTMLElement {
    return el('div', { class: 'lobby-matchmaking-idle lobby-matchmaking-error' },
      el('p', { class: 'lobby-error-message', attrs: { id: 'lobby-error', role: 'alert' } }, message),
      el('button', {
        class: 'btn-green lobby-play-btn',
        attrs: { id: 'btn-lobby-retry', type: 'button' },
        on: { click: () => this.playOnline() },
      }, 'Try again'),
      this.willowButton(),
    );
  }

  private willowButton(): HTMLElement {
    return el('button', {
      class: 'btn-gold lobby-willow-btn',
      attrs: { id: 'btn-lobby-willow', type: 'button' },
      on: { click: () => this.playWillow() },
    }, 'Play vs Willow');
  }

  private updateElapsed(): void {
    const state = this.state;
    if (!this.elapsedEl || state.phase !== 'searching') return;
    this.elapsedEl.textContent = formatElapsed(this.ctx.serverNow() - state.since);
  }

  private syncTimers(): void {
    const state = this.state;
    if (state.phase === 'searching') {
      if (this.elapsedTimer === null) this.elapsedTimer = setInterval(() => this.updateElapsed(), ELAPSED_TICK_MS);
    } else {
      this.stopElapsedTimer();
      this.elapsedEl = null;
    }
    if (state.phase === 'paired') {
      if (this.pairedMid !== state.mid) {
        this.stopPairedTimer();
        const mid = state.mid;
        this.pairedMid = mid;
        this.pairedTimer = setTimeout(() => this.openMatch(mid), this.pairedDelayMs);
      }
    } else {
      this.stopPairedTimer();
      this.pairedMid = null;
    }
  }

  private stopElapsedTimer(): void {
    if (this.elapsedTimer !== null) clearInterval(this.elapsedTimer);
    this.elapsedTimer = null;
  }

  private stopPairedTimer(): void {
    if (this.pairedTimer !== null) clearTimeout(this.pairedTimer);
    this.pairedTimer = null;
  }

  // ── Who is online ───────────────────────────────────────────────────────────

  private renderOnline(snapshot: OnlineSnapshot): void {
    if (this.destroyed) return;
    this.countEl.hidden = false;
    this.countEl.textContent = onlineCountText(snapshot);
    const me = snapshot.users.find((user) => user.uid === this.ctx.uid);
    const others = snapshot.users.filter((user) => user.uid !== this.ctx.uid);
    const rows = (me ? [me, ...others] : others).map((user) => this.playerRow(user, user === me));
    let empty: HTMLElement | null = null;
    if (others.length === 0) {
      empty = el('div', { class: 'lobby-empty', attrs: { id: 'lobby-players-empty' } },
        me ? 'No one else is online right now.' : 'No players online.');
    }
    this.listEl.replaceChildren(...rows, ...(empty ? [empty] : []));
    this.cappedEl.hidden = !snapshot.capped;
    this.cappedEl.textContent = snapshot.capped ? `Showing the first ${snapshot.limit} players online.` : '';
    this.panels.setOnline(snapshot);
  }

  private playerRow(user: OnlineUser, isMe: boolean): HTMLElement {
    const status = user.st;
    return el('div', { class: ['lobby-player-row', isMe && 'is-me'], attrs: { 'data-uid': user.uid } },
      el('span', { class: ['lobby-player-dot', status && `st-${status}`], attrs: { 'aria-hidden': 'true' } }),
      el('div', { class: 'lobby-player-info' },
        el('div', { class: 'lobby-player-name' },
          el('span', { class: 'lobby-player-name-text' }, user.name),
          isMe ? el('span', { class: 'lobby-player-you' }, ' (you)') : null),
        el('div', { class: 'lobby-player-status' }, status ? STATUS_TEXT[status] : 'online'),
      ),
    );
  }

  private onlineFailed(error: Error): void {
    console.warn('[scape] lobby: online list failed:', error);
    if (this.destroyed) return;
    this.countEl.hidden = true;
    this.cappedEl.hidden = true;
    this.listEl.replaceChildren(
      el('div', { class: 'lobby-empty lobby-online-error', attrs: { id: 'lobby-players-error' } }, "Couldn't load who is online."));
    this.panels.setOnline(null);
  }

  private showConnection(next: Connection): void {
    if (this.destroyed) return;
    this.connection = next;
    this.connectionEl.textContent = next === 'connected' ? 'Connected' : next === 'unreachable' ? UNREACHABLE_TEXT : 'Connecting…';
    this.connectionEl.classList.toggle('is-connected', next === 'connected');
    this.connectionEl.classList.toggle('is-unreachable', next === 'unreachable');
    this.dotEl.classList.toggle('is-offline', next !== 'connected');
  }
}
