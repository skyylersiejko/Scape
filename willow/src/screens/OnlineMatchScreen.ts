// The online match route, #/match/<mid>.
//
// Opens the match session (match/online/session.ts) and shows "Connecting to
// <opponent>…" while it joins and the handshake runs. Once the session has a state
// to show (the joint seed is known), the game screen takes over, over an
// OnlineMatchController: the Ancient picker first, or the board when the match
// is resumed after a reload (or a result, when the match ended meanwhile). A match
// that ends before it has a state (nobody showed up, a forfeit in the handshake, a
// dispute) or that this player cannot join (no such match, not a player in it)
// shows why, with Back to Lobby.
//
// The controller carries the watchers of match/online/resilience (attachResilience): they send
// every claimTimeout (the viewer's own, and the waiting player's after the grace) and
// the abandon claim; the screen only paints the countdown. They stop with the controller.
//
// Every feature around the board is an item of match/chrome.ts, mounted with the game screen and
// disposed before it: what the player reads about the connection, the opponent and the result
// too (ui/match/ConnectionBanner.ts, OpponentStatus.ts, ResultStatus.ts). The Chats tab is no item:
// it stands under the board's Rules tab, so the game screen holds it (`chats`, ui/ChatDock.ts).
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
import { OnlineMatchController } from '../match/online/OnlineMatchController';
import { attachResilience, type Resilience } from '../match/online/resilience';
import { OnlineMatchSession } from '../match/online/session';
import { forgetSecret } from '../match/online/storage';
import type { Account } from '../net/account';
import { errorText } from '../net/answers';
import { showingMatch } from '../net/budget';
import { PROTOCOL_VERSION } from '../net/contract';
import { onlineLimits } from '../net/limits';
import { browserStore } from '../net/store';
import { el } from '../ui/dom';
import { claimReason, noContestReason } from '../ui/match/ResultStatus';
import type { SideTab } from '../ui/RulesTab';
import { GameScreen } from './GameScreen';
import { MatchChrome, type MatchChromeItem } from './match/chrome';

/** What the panel says while the session joins and the handshake runs. */
export function connectingText(opponentName: string | null): string {
  return `Connecting to ${opponentName ?? 'your opponent'}…`;
}

/** Why the match ended before it had a state to show, or could not be joined. */
export function endedText(session: Pick<OnlineMatchSession, 'error' | 'outcome' | 'viewerUid' | 'limits'>): string {
  if (session.error) return `Couldn't join this match: ${session.error}.`;
  const outcome = session.outcome;
  switch (outcome.kind) {
    case 'nocontest':
      return `No contest: ${noContestReason(outcome.why)}.`;
    case 'claimed':
    case 'final': {
      const won = outcome.w === session.viewerUid;
      const why = claimReason(outcome.why, won, session.limits);
      return `${won ? 'You win' : 'Your opponent wins'}${why === '' ? '' : `: ${why}`}.`;
    }
    default:
      return 'The match ended before it started.';
  }
}

/** session.error for a match that is gone, or that belongs to other players. */
const NOT_OURS = ['the match does not exist', 'you are not a player in this match'];

const PAGE_STYLE = 'display:flex;align-items:center;justify-content:center;height:100vh;background:rgba(51, 0, 51);';
const BOX_STYLE = 'display:flex;flex-direction:column;align-items:center;gap:16px;padding:32px 40px;'
  + 'min-width:min(420px,90vw);text-align:center;';

export class OnlineMatchScreen implements AppScreen {
  private readonly ctx: OnlineContext;
  private readonly mid: string;
  private readonly chromeItems: readonly MatchChromeItem[];
  private chrome: MatchChrome | null = null;
  private readonly root: HTMLElement;
  /** The panel's text while a panel shows; null once the game screen took over. */
  private message: HTMLElement | null = null;
  /** True while the panel says "Connecting to …" (it follows the opponent's name). */
  private connecting = false;
  private session: OnlineMatchSession | null = null;
  private game: GameScreen | null = null;
  private offChange: (() => void) | null = null;
  private destroyed = false;
  private resilience: Resilience | null = null;
  /** Tells the page's cover (net/budget.ts) to leave a running match alone, unless only a newer version can play it. */
  private readonly offShowing = showingMatch(() => ({
    live: this.session?.phase !== 'ended' && (this.session?.meta()?.v ?? 0) <= PROTOCOL_VERSION,
    board: this.game !== null,
  }));

  /**
   * `chromeItems` go around the board; the router passes the listed ones (chrome-items.ts).
   * `skins`: the player's card back, as they and as their opponent see it (net/account.ts).
   * `chats` makes the Chats tab when the board is made (the page's chat dock); the board disposes it.
   */
  constructor(
    ctx: OnlineContext, mid: string, chromeItems: readonly MatchChromeItem[] = [],
    private readonly skins: Pick<Account, 'skin' | 'shownSkin'> = { skin: null, shownSkin: null },
    private readonly chats: (() => SideTab) | null = null,
  ) {
    this.ctx = ctx;
    this.mid = mid;
    this.chromeItems = chromeItems;
    // display: contents lays the game screen out as a child of #app, as on the Willow route.
    this.root = el('div', {
      attrs: { id: 'online-match', style: 'display:contents', 'data-session': 'joining', 'data-seq': -1 },
    });
    this.showPanel(connectingText(null), true);
    void this.open();
  }

  getElement(): HTMLElement {
    return this.root;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.offShowing();
    this.offChange?.();
    this.offChange = null;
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
        skin: this.skins.shownSkin,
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
      attach: (s) => (this.resilience = attachResilience(s, { client })),
    });
    if (this.destroyed) {
      controller?.dispose();
      return;
    }
    if (!controller) {
      this.showPanel(endedText(session));
      // Such a match waits for nobody: without its secret the start screen no longer says so.
      if (session.error && NOT_OURS.includes(session.error)) forgetSecret(browserStore(), this.mid);
      void session.dispose();
      return;
    }
    const side = this.chats?.() ?? null;
    try {
      this.game = new GameScreen((nav) => {
        if (nav === 'lobby') this.toLobby();
      }, {
        controller,
        opponentName: session.opponent.name ?? 'Opponent',
        cardBacks: { mine: this.skins.skin, theirs: session.skinOf(session.opponent.uid) },
        side,
      });
    } catch (error) {
      console.error('[scape] the match screen failed to open:', error);
      side?.dispose();
      controller.dispose();
      this.showPanel('This match could not be shown.');
      return;
    }
    this.message = null;
    this.connecting = false;
    this.chrome = new MatchChrome(this.chromeItems, { ...this.ctx, session, controller, board: this.game, resilience: () => this.resilience });
    this.root.replaceChildren(this.game.getElement(), ...this.chrome.mount());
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
