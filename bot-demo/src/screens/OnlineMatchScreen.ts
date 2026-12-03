// The online match route, #/match/<mid> (Phase 0, `integrate`).
//
// Opens the match session (match/online/session.ts) and shows "Connecting to
// <opponent>…" while it joins and the handshake runs. Once the session has a state
// to show (the joint seed is known), BotGameScreen takes over in online mode, over
// an OnlineMatchController: the Ancient picker first, or the board when the match
// is resumed after a reload. A match that ends before it has a state (nobody
// showed up, a forfeit in the handshake, a dispute) or that this player cannot
// join (no such match, not a player in it) shows why, with Back to Lobby.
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
import { OnlineMatchSession } from '../match/online/session';
import { el } from '../ui/dom';
import { BotGameScreen } from './BotGameScreen';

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

export class OnlineMatchScreen implements AppScreen {
  private readonly ctx: OnlineContext;
  private readonly mid: string;
  private readonly user: User;
  private readonly root: HTMLElement;
  /** The panel's text while a panel shows; null once the game screen took over. */
  private message: HTMLElement | null = null;
  /** True while the panel says "Connecting to …" (it follows the opponent's name). */
  private connecting = false;
  private session: OnlineMatchSession | null = null;
  private game: BotGameScreen | null = null;
  private offChange: (() => void) | null = null;
  private destroyed = false;

  /** `user` is the guest the game screen is given (online it plays as the session's uid). */
  constructor(ctx: OnlineContext, mid: string, user: User) {
    this.ctx = ctx;
    this.mid = mid;
    this.user = user;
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
    this.offChange?.();
    this.offChange = null;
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

    const controller = await OnlineMatchController.whenReady(session);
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
    this.root.replaceChildren(this.game.getElement());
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
