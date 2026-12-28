// @vitest-environment happy-dom
// The match route's screen (OnlineMatchScreen), with fakes for the match session, the
// controller's whenReady, match-resilience and the game screen: "Connecting to
// <opponent>…" while the session joins and the handshake runs, then the game screen over
// the controller, with the resilience watchers attached and their view reaching the items
// around the board; why a match ended or could not be joined, with Back to Lobby; and what
// leaving disposes at every stage. The items themselves: test/ui/match-status-*.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_WHYS, LIMITS, PROTOCOL_VERSION, SECRET_STORAGE_PREFIX, type ClaimWhy, type Outcome } from '../../src/net/contract';
import { onlineLimits } from '../../src/net/limits';
import { OnlineMatchScreen, connectingText, endedText } from '../../src/screens/OnlineMatchScreen';
import type { MatchChromeItem } from '../../src/screens/match/chrome';
import { opponentStatus } from '../../src/ui/match/OpponentStatus';
import type { SideTab } from '../../src/ui/RulesTab';
import { HOSTILE, MID, fakeContext } from './lobby-fakes';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

const fakes = vi.hoisted(() => {
  function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => { resolve = res; });
    return { promise, resolve };
  }

  class FakeSession {
    readonly viewerUid: string;
    phase = 'joining';
    error: string | null = null;
    outcome: Outcome = { kind: 'open' };
    opponent: { uid: string; name: string | null } = { uid: '', name: null };
    seqValue = -1;
    stateValue: { currentTurn: string; phase: string } | null = null;
    disposed = 0;
    readonly started = deferred<void>();
    private readonly listeners = new Set<() => void>();

    constructor(readonly options: { client: unknown; mid: string; uid: string; skin: unknown; presence: unknown; serverNow: unknown }) {
      if (options.mid === 'not-a-mid') throw new Error('matchPath: bad match id');
      this.viewerUid = options.uid;
      state.sessions.push(this);
    }

    start(): Promise<void> {
      return this.started.promise;
    }
    onChange(listener: () => void): () => void {
      this.listeners.add(listener);
      return () => void this.listeners.delete(listener);
    }
    emit(): void {
      for (const listener of [...this.listeners]) listener();
    }
    listenerCount(): number {
      return this.listeners.size;
    }
    state(): { currentTurn: string; phase: string } | null {
      return this.stateValue;
    }
    metaValue: { v: number } | null = null;
    meta(): { v: number } | null {
      return this.metaValue;
    }
    seq(): number {
      return this.seqValue;
    }
    dispose(): Promise<void> {
      this.disposed += 1;
      return Promise.resolve();
    }
    serverNow(): number {
      return NOW;
    }
    opponentPresence(): null {
      return null;
    }
    skins: Record<string, string> = {};
    skinOf(uid: string): string | null {
      return this.skins[uid] ?? null;
    }
  }

  type AbandonView = { opponentOff: boolean; claimAt: number | null; willClaim: boolean };
  const PRESENT: AbandonView = { opponentOff: false, claimAt: null, willClaim: false };

  /** attachResilience's result: the test sets the abandon view and it notifies. */
  class FakeResilience {
    private current = { abandon: PRESENT };
    readonly listeners = new Set<() => void>();
    view() {
      return this.current;
    }
    subscribe(listener: () => void): () => void {
      this.listeners.add(listener);
      return () => void this.listeners.delete(listener);
    }
    set(abandon: AbandonView): void {
      this.current = { abandon };
      for (const listener of [...this.listeners]) listener();
    }
    dispose(): void {}
  }

  class FakeController {
    disposed = 0;
    dispose(): void {
      this.disposed += 1;
    }
  }

  class FakeGame {
    readonly element = document.createElement('div');
    destroyed = 0;
    constructor(
      readonly onNav: (screen: string) => void,
      readonly opts: { controller: unknown; opponentName?: string },
    ) {
      if (state.gameFails) throw new Error('no board');
      this.element.id = 'fake-game';
      state.games.push(this);
    }
    getElement(): HTMLElement {
      return this.element;
    }
    destroy(): void {
      this.destroyed += 1;
    }
  }

  const state = {
    sessions: [] as FakeSession[],
    games: [] as FakeGame[],
    /** The next game screen throws when it is made. */
    gameFails: false,
    /** whenReady() resolves with what the test passes to ready.resolve(). */
    ready: deferred<FakeController | null>(),
    readyCalls: 0,
    /** whenReady()'s options. */
    readyOptions: null as { attach?: (session: unknown) => unknown } | null,
    /** attachResilience() calls, with what each returned. */
    attached: [] as Array<{ session: unknown; options: unknown; resilience: FakeResilience }>,
    /** What the screen tells the page's cover (net/budget.ts), as long as it is open. */
    shown: null as (() => { live: boolean; board: boolean }) | null,
  };
  /** The fake server clock. */
  const NOW = 1_000_000;
  return { state, deferred, FakeSession, FakeController, FakeGame, FakeResilience, PRESENT, NOW };
});

vi.mock('../../src/match/online/session', () => ({ OnlineMatchSession: fakes.FakeSession }));
vi.mock('../../src/match/online/OnlineMatchController', () => ({
  OnlineMatchController: {
    whenReady: (_session: unknown, options: { attach?: (session: unknown) => unknown }) => {
      fakes.state.readyCalls += 1;
      fakes.state.readyOptions = options;
      return fakes.state.ready.promise;
    },
  },
}));
vi.mock('../../src/match/online/resilience', () => ({
  attachResilience: (session: unknown, options: unknown) => {
    const resilience = new fakes.FakeResilience();
    fakes.state.attached.push({ session, options, resilience });
    return resilience;
  },
}));
vi.mock('../../src/screens/GameScreen', () => ({ GameScreen: fakes.FakeGame }));
vi.mock('../../src/net/budget', () => ({
  showingMatch: (view: () => { live: boolean; board: boolean }) => {
    fakes.state.shown = view;
    return () => { fakes.state.shown = null; };
  },
}));

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

let screen: OnlineMatchScreen | null = null;

function open(mid = MID, items: readonly MatchChromeItem[] = []) {
  const context = fakeContext();
  screen = new OnlineMatchScreen(context.ctx, mid, items);
  document.body.replaceChildren(screen.getElement());
  return { ...context, screen, session: fakes.state.sessions.at(-1)! };
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const message = () => $('#match-message')?.textContent;

beforeEach(() => {
  fakes.state.sessions.length = 0;
  fakes.state.games.length = 0;
  fakes.state.gameFails = false;
  fakes.state.ready = fakes.deferred();
  fakes.state.readyCalls = 0;
  fakes.state.readyOptions = null;
  fakes.state.attached.length = 0;
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  document.body.replaceChildren();
});

describe('OnlineMatchScreen', () => {
  it('connecting: the panel follows the opponent\'s name, as text; the root follows the session', async () => {
    const { ctx, session } = open();
    expect(session.options).toEqual({
      client: ctx.client, mid: MID, uid: ctx.uid, skin: null, presence: ctx.presence, serverNow: ctx.serverNow,
      limits: onlineLimits(), // the build's limits (net/limits.ts): LIMITS unless an emulator build asks for TEST_LIMITS or E2E_LIMITS
    });
    expect(message()).toBe('Connecting to your opponent…');
    expect($('#btn-match-lobby')?.textContent).toBe('Back to Lobby');
    const root = $('#online-match')!;
    expect(root.dataset).toMatchObject({ session: 'joining', seq: '-1' });

    session.phase = 'handshake';
    session.opponent = { uid: 'opp1', name: 'Guest-2042' };
    session.emit();
    expect(message()).toBe('Connecting to Guest-2042…');
    expect(root.dataset.session).toBe('handshake');

    session.opponent = { uid: 'opp1', name: HOSTILE };
    session.emit();
    expect(message()).toBe(`Connecting to ${HOSTILE}…`);
    expect(document.querySelector('img')).toBeNull();

    session.phase = 'picking';
    session.stateValue = { currentTurn: 'opp1', phase: 'replenish' };
    session.emit();
    expect(root.dataset).toMatchObject({ session: 'picking', seq: '-1', turn: 'opp1', phase: 'replenish' });
  });

  it('the page\'s cover leaves a running match alone, but not one that only a newer version can play', () => {
    const { session, screen: opened } = open();
    const live = (v: number | null) => {
      session.metaValue = v === null ? null : { v };
      return fakes.state.shown!().live;
    };
    expect(fakes.state.shown!()).toEqual({ live: true, board: false });
    // One of an older version ends by itself (the void `version`).
    expect([null, PROTOCOL_VERSION - 1, PROTOCOL_VERSION, PROTOCOL_VERSION + 1].map(live)).toEqual([true, true, true, false]);
    session.phase = 'ended';
    expect(live(PROTOCOL_VERSION)).toBe(false);
    opened.destroy();
    expect(fakes.state.shown).toBeNull();
  });

  it('the card backs: the opponent gets the one they may see, the board has the player\'s own and the opponent\'s', async () => {
    const context = fakeContext();
    screen = new OnlineMatchScreen(context.ctx, MID, [], { skin: '13463', shownSkin: null });
    const session = fakes.state.sessions.at(-1)!;
    expect(session.options).toMatchObject({ skin: null });
    session.opponent = { uid: 'opp1', name: 'Guest-2042' };
    session.skins = { opp1: '2cbe6', me1: '00000' };
    session.started.resolve();
    await flush();
    fakes.state.ready.resolve(new fakes.FakeController());
    await flush();
    expect(fakes.state.games[0].opts).toMatchObject({ cardBacks: { mine: '13463', theirs: '2cbe6' } });
    screen.destroy();
    screen = new OnlineMatchScreen(context.ctx, MID, [], { skin: '13469', shownSkin: '13469' });
    expect(fakes.state.sessions.at(-1)!.options).toMatchObject({ skin: '13469' });
  });

  /** A match on a page with the chat dock, whose Chats tab is made by `chats`, at the moment the opponent is known. */
  async function withChats(chats: () => SideTab) {
    screen = new OnlineMatchScreen(fakeContext().ctx, MID, [], undefined, chats);
    document.body.replaceChildren(screen.getElement());
    const session = fakes.state.sessions.at(-1)!;
    session.opponent = { uid: 'opp1', name: 'Guest-2042' };
    session.started.resolve();
    await flush();
  }

  it('the chat dock\'s Chats tab is made with the board and given to it, which disposes it with itself', async () => {
    const tab = { dispose: vi.fn() } as unknown as SideTab;
    const chats = vi.fn(() => tab);
    await withChats(chats);
    expect(chats).not.toHaveBeenCalled(); // nothing holds it before the board
    fakes.state.ready.resolve(new fakes.FakeController());
    await flush();
    expect(chats).toHaveBeenCalledTimes(1);
    expect(fakes.state.games[0].opts).toMatchObject({ side: tab });
    expect(tab.dispose).not.toHaveBeenCalled();
  });

  it('a board that fails to open takes its Chats tab away', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const tab = { dispose: vi.fn() } as unknown as SideTab;
    await withChats(() => tab);
    fakes.state.gameFails = true;
    const controller = new fakes.FakeController();
    fakes.state.ready.resolve(controller);
    await flush();
    expect([tab.dispose, controller.disposed, message()]).toEqual([expect.any(Function), 1, 'This match could not be shown.']);
    expect(tab.dispose).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it('ready: the game screen takes over with the controller and the name; its lobby button replaces the route', async () => {
    const { ctx, navigate, session } = open();
    session.opponent = { uid: 'opp1', name: 'Guest-2042' };
    session.started.resolve();
    await flush();
    expect(fakes.state.readyCalls).toBe(1);
    // The controller attaches match-resilience's watchers, with the client.
    const attach = fakes.state.readyOptions?.attach;
    expect(attach).toBeTypeOf('function');
    expect(attach!(session)).toBe(fakes.state.attached[0].resilience);
    expect(fakes.state.attached).toMatchObject([{ session, options: { client: ctx.client } }]);
    const controller = new fakes.FakeController();
    fakes.state.ready.resolve(controller);
    await flush();

    expect(fakes.state.games).toHaveLength(1);
    const game = fakes.state.games[0];
    expect(game.opts).toEqual({ controller, opponentName: 'Guest-2042', cardBacks: { mine: null, theirs: null }, side: null });
    expect($('#fake-game')).not.toBeNull();
    expect($('#match-message')).toBeNull();

    // Updates still reach the root, and no longer touch a panel.
    session.phase = 'playing';
    session.seqValue = 4;
    session.stateValue = { currentTurn: 'me1', phase: 'play1' };
    session.emit();
    expect($('#online-match')!.dataset).toMatchObject({ session: 'playing', seq: '4', turn: 'me1', phase: 'play1' });

    game.onNav('lobby');
    expect(navigate).toHaveBeenCalledWith({ name: 'lobby' }, { replace: true });

    // Leaving: the game screen disposes the controller (and so the session) itself.
    screen!.destroy();
    screen!.destroy();
    expect(game.destroyed).toBe(1);
    expect(session.disposed).toBe(0);
    expect(controller.disposed).toBe(0);
    expect(session.listenerCount()).toBe(0);
  });

  it('what the watchers see of the opponent reaches the item that shows it', async () => {
    const { session } = open(MID, [opponentStatus]);
    session.opponent = { uid: 'opp1', name: 'Guest-2042' };
    session.started.resolve();
    await flush();
    // The controller attaches once the session plays, here (a resume) before it is ready.
    fakes.state.readyOptions!.attach!(session);
    const resilience = fakes.state.attached[0].resilience;
    fakes.state.ready.resolve(new fakes.FakeController());
    await flush();
    const banner = $('#match-opponent-away')!;
    expect(banner.hidden).toBe(true);

    const away = { opponentOff: true, claimAt: fakes.NOW + 30_000, willClaim: true };
    resilience.set(away);
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toBe('Guest-2042 left the match. You win in 30s unless they come back.');
    resilience.set({ ...away, willClaim: false }); // e.g. this client went offline: no claim to count down to
    expect(banner.hidden).toBe(true);
    resilience.set(away);
    expect(banner.hidden).toBe(false);
    resilience.set(fakes.PRESENT); // back
    expect(banner.hidden).toBe(true);

    screen!.destroy();
    expect(resilience.listeners.size).toBe(0);
  });

  it('a name not read yet: the game screen says Opponent', async () => {
    const { session } = open();
    session.started.resolve();
    await flush();
    fakes.state.ready.resolve(new fakes.FakeController());
    await flush();
    expect(fakes.state.games[0].opts.opponentName).toBe('Opponent');
  });

  it('a match the player cannot join says why, disposes the session and offers the lobby', async () => {
    const { navigate, session } = open();
    session.phase = 'ended';
    session.error = 'you are not a player in this match';
    session.started.resolve();
    await flush();
    fakes.state.ready.resolve(null);
    await flush();

    expect(message()).toBe("Couldn't join this match: you are not a player in this match.");
    expect(session.disposed).toBe(1);
    expect(fakes.state.games).toHaveLength(0);
    // A later change of the session does not put "Connecting" back.
    session.opponent = { uid: 'opp1', name: 'Guest-2042' };
    session.emit();
    expect(message()).toBe("Couldn't join this match: you are not a player in this match.");
    $('#btn-match-lobby')!.click();
    expect(navigate).toHaveBeenCalledWith({ name: 'lobby' }, { replace: true });
  });

  it('a match that is gone or not the player\'s waits for nobody any more; one that could not be read does', async () => {
    const secret = `${SECRET_STORAGE_PREFIX}${MID}`;
    for (const [error, waits] of [
      ['the match does not exist', false],
      ['you are not a player in this match', false],
      ['could not read the match: Client is offline.', true],
    ] as const) {
      localStorage.setItem(secret, 'ab'.repeat(32));
      fakes.state.ready = fakes.deferred();
      const { session } = open();
      session.phase = 'ended';
      session.error = error;
      session.started.resolve();
      await flush();
      fakes.state.ready.resolve(null);
      await flush();
      expect(localStorage.getItem(secret) !== null, error).toBe(waits);
      screen!.destroy();
    }
    localStorage.clear();
  });

  it('a mid the session refuses says why', () => {
    open('not-a-mid');
    expect(message()).toBe("Couldn't join this match: matchPath: bad match id.");
  });

  it('leaving while the session joins disposes it; nothing is built afterwards', async () => {
    const { session } = open();
    screen!.destroy();
    expect(session.disposed).toBe(1);
    session.started.resolve();
    await flush();
    expect(fakes.state.readyCalls).toBe(0);
    expect(fakes.state.games).toHaveLength(0);
  });

  it('leaving during the handshake: a controller that arrives later is disposed, not shown', async () => {
    const { session } = open();
    session.started.resolve();
    await flush();
    screen!.destroy();
    expect(session.disposed).toBe(1);
    const controller = new fakes.FakeController();
    fakes.state.ready.resolve(controller);
    await flush();
    expect(controller.disposed).toBe(1);
    expect(fakes.state.games).toHaveLength(0);
  });
});

describe('the match panel texts', () => {
  const session = (over: Partial<{ error: string | null; outcome: Outcome }>) => ({
    viewerUid: 'me1', error: null, outcome: { kind: 'open' } as Outcome, limits: LIMITS, ...over,
  });

  it('connecting', () => {
    expect(connectingText(null)).toBe('Connecting to your opponent…');
    expect(connectingText('Guest-2042')).toBe('Connecting to Guest-2042…');
  });

  it('a match that cannot be joined, or that ended before it started', () => {
    expect(endedText(session({ error: 'the match does not exist' }))).toBe("Couldn't join this match: the match does not exist.");
    expect(endedText(session({}))).toBe('The match ended before it started.');
  });

  it('a match without a winner says what went wrong', () => {
    const text = (why: Extract<Outcome, { kind: 'nocontest' }>['why']) => endedText(session({ outcome: { kind: 'nocontest', why } }));
    expect(text('noshow')).toBe('No contest: a player did not connect in time.');
    expect(text('noancient')).toBe('No contest: an Ancient was not chosen in time.');
    expect(text('stale')).toBe('No contest: the match was not finished within a day.');
    expect(text('maxseq')).toBe('No contest: the match reached the most moves a match can have.');
    expect(text('dispute')).toBe('No contest: the two devices did not agree on what happened in the game.');
  });

  it('a match with a winner says why, to the winner and to the loser, confirmed or not', () => {
    const text = (w: string, why: ClaimWhy, kind: 'claimed' | 'final' = 'final') => endedText(session({ outcome: { kind, w, why } }));
    const table: Array<[ClaimWhy, string, string]> = [
      ['game', 'You win.', 'Your opponent wins.'],
      ['concede', 'You win: your opponent conceded.', 'Your opponent wins: you conceded.'],
      ['afk', 'You win: your opponent did not answer for 2:30 of playing time.', 'Your opponent wins: you did not answer for 2:30 of playing time.'],
      ['time', 'You win: your opponent used up the 15:00 of their game clock.', 'Your opponent wins: you used up the 15:00 of your game clock.'],
      ['abandon', 'You win: your opponent was away for more than 1:30.', 'Your opponent wins: you were away for more than 1:30.'],
      ['noreveal', 'You win: your opponent did not finish connecting.', 'Your opponent wins: this device did not finish connecting.'],
      ['noancient', 'You win: your opponent did not choose an Ancient in time.', 'Your opponent wins: you did not choose an Ancient in time.'],
    ];
    expect(table.map(([why]) => why).sort()).toEqual([...CLAIM_WHYS].sort());
    for (const [why, won, lost] of table) {
      expect([text('me1', why), text('opp1', why)]).toEqual([won, lost]);
      expect(text('me1', why, 'claimed')).toBe(won);
    }
  });
});
