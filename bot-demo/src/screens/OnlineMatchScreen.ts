// The online match route, #/match/<mid> (Phase 0, `integrate`).
//
// Opens the match session (match/online/session.ts) and shows "Connecting to
// <opponent>…" while it joins and the handshake runs. Once the session has a state
// to show (the joint seed is known), BotGameScreen takes over in online mode, over
// an OnlineMatchController: the Ancient picker first, or the board when the match
// is resumed after a reload (or a result, when the match ended meanwhile). A match
// that ends before it has a state (nobody showed up, a forfeit in the handshake, a
// dispute) or that this player cannot join (no such match, not a player in it)
// shows why, with Back to Lobby.
//
// The controller carries match-resilience's watchers (attachResilience): they send
// every claimTimeout (the viewer's own, the early replenish and draw steps, and the
// waiting player's after turnMs) and the abandon claim, so the screen only paints
// the countdown (claimsTimeouts). They stop with the controller. While the opponent
// is away and this client will claim the win, a banner (#match-opponent-away) counts
// down to that claim.
//
// Every other feature around the board is an item of match/chrome.ts, mounted with the game
// screen and disposed before it.
//
// Leaving the route destroys this screen. Once the game screen exists, its
// destroy() disposes the controller, which disposes the session (match presence
// off, lobby status back, the session's connection hold released); before that,
// destroy() disposes the session itself. All three disposals are idempotent.
//
// For tests and debugging, the root element (#online-match) carries the session's
// progress: data-session (joining, handshake, picking, playing, ended), data-seq
// (the applied log seq, -1 before the start state), and from the shown state
// data-turn (whose turn it is) and data-phase (the game phase).
import type { AppScreen, OnlineContext } from '../main';
import type { User } from '../types';
import { OnlineMatchController } from '../match/online/OnlineMatchController';
import { attachResilience, type Resilience } from '../match/online/resilience';
import { OnlineMatchSession } from '../match/online/session';
import { onlineLimits } from '../net/limits';
import { el } from '../ui/dom';
import { BotGameScreen } from './BotGameScreen';
import { MatchChrome, type MatchChromeItem } from './match/chrome';

/** What the panel says while the session joins and the handshake runs. */
export function connectingText(opponentName: string | null): string {
  return `Connecting to ${opponentName ?? 'your opponent'}…`;
}

/** Why the match ended before it had a state to show, or could not be joined. */
export function endedText(session: Pick<OnlineMatchSession, 'error' | 'outcome' | 'viewerUid'>): string {
  if (session.error) return `Couldn't join this match: ${session.error}.`;
  const outcome = session.outcome;
  switch (outcome.kind) {
    case 'nocontest':
      return outcome.why === 'noshow'
        ? 'No contest: a player did not connect in time.'
        : `No contest: the match was called off (${outcome.why}).`;
    case 'claimed':
    case 'final':
      // Before the start state only a setup forfeit (noreveal) names a winner.
      return outcome.w === session.viewerUid
        ? 'You win: your opponent did not finish connecting.'
        : 'Your opponent wins: this device did not finish connecting.';
    default:
      return 'The match ended before it started.';
  }
}

const PAGE_STYLE = 'display:flex;align-items:center;justify-content:center;height:100vh;background:rgba(51, 0, 51);';
const BOX_STYLE = 'display:flex;flex-direction:column;align-items:center;gap:16px;padding:32px 40px;'
  + 'min-width:min(420px,90vw);text-align:center;';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The away banner's text: `secondsLeft` until this client claims the win by abandon. */
export function awayText(opponentName: string | null, secondsLeft: number): string {
  return `${opponentName ?? 'Your opponent'} left the match. You win in ${secondsLeft}s unless they come back. Your turn clock still runs.`;
}

const AWAY_STYLE = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:900;padding:8px 14px;'
  + 'background:rgba(51,0,51,0.92);border:1px solid var(--gold);color:var(--gold);font-size:11px;text-align:center;';

export class OnlineMatchScreen implements AppScreen {
  private readonly ctx: OnlineContext;
  private readonly mid: string;
  private readonly user: User;
  private readonly chromeItems: readonly MatchChromeItem[];
  private chrome: MatchChrome | null = null;
  private readonly root: HTMLElement;
  /** The panel's text while a panel shows; null once the game screen took over. */
  private message: HTMLElement | null = null;
  /** True while the panel says "Connecting to …" (it follows the opponent's name). */
  private connecting = false;
  private session: OnlineMatchSession | null = null;
  private game: BotGameScreen | null = null;
  private offChange: (() => void) | null = null;
  private destroyed = false;
  /** Counts down to this client's abandon claim while the opponent is away. */
  private readonly away: HTMLElement;
  private resilience: Resilience | null = null;
  private offAway: (() => void) | null = null;
  private awayTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * `user` is the guest the game screen is given (online it plays as the session's uid).
   * `chromeItems` go around the board; the router passes the listed ones (chrome-items.ts).
   */
  constructor(ctx: OnlineContext, mid: string, user: User, chromeItems: readonly MatchChromeItem[] = []) {
    this.ctx = ctx;
    this.mid = mid;
    this.user = user;
    this.chromeItems = chromeItems;
    // display: contents lays the game screen out as a child of #app, as on the Willow route.
    this.root = el('div', {
      attrs: { id: 'online-match', style: 'display:contents', 'data-session': 'joining', 'data-seq': -1 },
    });
    this.away = el('div', { attrs: { id: 'match-opponent-away', role: 'status', style: AWAY_STYLE, hidden: true } });
    this.showPanel(connectingText(null), true);
    void this.open();
  }

  getElement(): HTMLElement {
    return this.root;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.offChange?.();
    this.offChange = null;
    this.offAway?.();
    this.offAway = null;
    this.stopAwayTimer();
    this.chrome?.dispose();
    if (this.game) this.game.destroy(); // disposes the controller and, through it, the session
    else void this.session?.dispose();
  }

  private async open(): Promise<void> {
    let session: OnlineMatchSession;
    try {
      session = new OnlineMatchSession({
        client: this.ctx.client,
        mid: this.mid,
        uid: this.ctx.uid,
        presence: this.ctx.presence,
        serverNow: this.ctx.serverNow,
        limits: onlineLimits(),
      });
    } catch (error) {
      this.showPanel(`Couldn't join this match: ${errorText(error)}.`);
      return;
    }
    // Held before start(), so leaving the route during the join disposes it too.
    this.session = session;
    this.offChange = session.onChange(() => this.onSessionChange());
    await session.start();
    if (this.destroyed) return;
    this.onSessionChange();

    const client = this.ctx.client;
    const controller = await OnlineMatchController.whenReady(session, {
      // client: the watchers re-arm at once when the server time offset changes.
      attach: (s) => {
        const resilience = attachResilience(s, { client });
        this.watchAway(resilience);
        return resilience;
      },
    });
    if (this.destroyed) {
      controller?.dispose();
      return;
    }
    if (!controller) {
      this.showPanel(endedText(session));
      void session.dispose();
      return;
    }
    try {
      this.game = new BotGameScreen(this.user, (nav) => {
        if (nav === 'lobby') this.toLobby();
      }, { controller, opponentName: session.opponent.name ?? 'Opponent' });
    } catch (error) {
      console.error('[scape] the match screen failed to open:', error);
      controller.dispose();
      this.showPanel('This match could not be shown.');
      return;
    }
    this.message = null;
    this.connecting = false;
    this.chrome = new MatchChrome(this.chromeItems, { ...this.ctx, session, controller, resilience: () => this.resilience });
    this.root.replaceChildren(this.game.getElement(), this.away, ...this.chrome.mount());
  }

  private watchAway(resilience: Resilience): void {
    if (this.destroyed) return;
    this.resilience = resilience;
    this.offAway = resilience.subscribe(() => this.paintAway());
    this.paintAway();
  }

  /** Shows the away banner while the opponent is off and this client will claim; hides it otherwise. */
  private paintAway(): void {
    const view = this.resilience?.view().abandon;
    const session = this.session;
    if (this.destroyed || !view || !session || !view.opponentOff || !view.willClaim || view.claimAt === null) {
      this.away.hidden = true;
      this.stopAwayTimer();
      return;
    }
    const secondsLeft = Math.max(0, Math.ceil((view.claimAt - session.serverNow()) / 1000));
    this.away.textContent = awayText(session.opponent.name, secondsLeft);
    this.away.hidden = false;
    this.awayTimer ??= setInterval(() => this.paintAway(), 1000);
  }

  private stopAwayTimer(): void {
    if (this.awayTimer !== null) clearInterval(this.awayTimer);
    this.awayTimer = null;
  }

  private onSessionChange(): void {
    const session = this.session;
    if (!session || this.destroyed) return;
    const data = this.root.dataset;
    data.session = session.phase;
    data.seq = String(session.seq());
    const state = session.state();
    if (state) {
      data.turn = state.currentTurn;
      data.phase = state.phase;
    } else {
      delete data.turn;
      delete data.phase;
    }
    if (this.connecting && this.message) this.message.textContent = connectingText(session.opponent.name);
  }

  private showPanel(text: string, connecting = false): void {
    this.connecting = connecting;
    this.message = el('p', { attrs: { id: 'match-message' } }, text);
    this.root.replaceChildren(
      el('div', { attrs: { style: PAGE_STYLE } },
        el('div', { class: 'pixel-box', attrs: { style: BOX_STYLE } },
          el('h1', { attrs: { id: 'match-title' } }, 'Online Match'),
          this.message,
          el('button', { attrs: { id: 'btn-match-lobby', type: 'button' }, on: { click: () => this.toLobby() } },
            'Back to Lobby'),
        ),
      ),
    );
  }

  private toLobby(): void {
    this.ctx.navigate({ name: 'lobby' }, { replace: true });
  }
}
