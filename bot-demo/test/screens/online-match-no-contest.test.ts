// @vitest-environment happy-dom
// The match route when the match ends as no contest during the Ancient picks,
// e.g. the void noancient that the picking player's own session writes when the
// opponent never picks. The REAL OnlineMatchScreen, OnlineMatchController
// (whenReady) and BotGameScreen; only the session is a stand-in, driven the way
// session.ts drives its listeners: state() stays the pregame, then phase turns
// 'ended' and outcome 'nocontest' when the result arrives, and emitChange().
// The player gets the no-contest overlay, and Return to Lobby leaves the route
// (before, the picker stayed up with no message and no way back).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../src/types';
import { TEST_LIMITS } from '../../src/net/contract';
import { applyAction } from '../../src/game/reducer';
import { buildGenesis } from '../../src/match/online/replay';
import { OnlineMatchScreen } from '../../src/screens/OnlineMatchScreen';
import { SEED, user } from '../match/local/fakes';
import { MID, fakeContext } from './lobby-fakes';

const h = vi.hoisted(() => {
  const state = { initial: null as unknown, sessions: [] as Array<InstanceType<typeof FakeSession>> };

  /** The parts of OnlineMatchSession the route and the controller use, at the picks. */
  class FakeSession {
    readonly viewerUid: string;
    phase = 'picking';
    error: string | null = null;
    outcome: { kind: string; why?: string } = { kind: 'open' };
    readonly opponent = { uid: 'dave0000', name: 'Dave' as string | null };
    private readonly current: unknown;
    private readonly changes = new Set<() => void>();

    constructor(options: { uid: string }) {
      this.viewerUid = options.uid;
      this.current = state.initial;
      state.sessions.push(this);
    }

    async start(): Promise<void> {}
    state(): unknown { return this.current; }
    seq(): number { return -1; }
    serverNow(): number { return Date.now(); }
    skinOf(): null { return null; }
    subscribe(): () => void { return () => {}; }
    onChange(listener: () => void): () => void {
      this.changes.add(listener);
      return () => void this.changes.delete(listener);
    }
    /** session.ts: the result listener evaluates, settles, finishes, then emits the change. */
    emitChange(): void {
      for (const listener of [...this.changes]) listener();
    }
    async opponentNameRead(): Promise<string | null> { return this.opponent.name; }
    async pick(): Promise<{ ok: false; reason: string }> { return { ok: false, reason: 'the Ancient pick is not open' }; }
    async submit(): Promise<{ ok: false; code: string; reason: string }> {
      return { ok: false, code: 'not-playing', reason: 'the match is over' };
    }
    async dispose(): Promise<void> {}
  }

  return { state, FakeSession };
});

vi.mock('../../src/match/online/session', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../src/match/online/session')>();
  return { ...orig, OnlineMatchSession: h.FakeSession };
});

const T0 = 1_764_770_000_000;
const DAVE = 'dave0000';
let screen: OnlineMatchScreen | null = null;

const flush = () => vi.advanceTimersByTimeAsync(0);

function setup(initial: (me: string) => GameState) {
  const { ctx, navigate } = fakeContext();
  h.state.initial = initial(ctx.uid);
  screen = new OnlineMatchScreen(ctx, MID, user(ctx.uid));
  const root = screen.getElement();
  document.body.replaceChildren(root);
  return { navigate, root };
}

function genesisFor(me: string): GameState {
  return buildGenesis({ mid: MID, meta: { a: me, b: DAVE, at: T0 }, seed: SEED, limits: TEST_LIMITS });
}

/** session.withMyPick(): the genesis and the viewer's own pick. */
function pickedFor(me: string): GameState {
  const r = applyAction(genesisFor(me), me, { t: 'selectAncient', defId: 'misty_isle' }, { now: T0 + 5_000, online: true });
  if (!r.ok) throw new Error(r.reason);
  return r.state;
}

function view(root: HTMLElement) {
  return {
    picker: root.querySelector('.ancient-selection-screen') !== null,
    noContest: root.querySelector('#no-contest-overlay .modal-title')?.textContent?.trim() ?? null,
    why: root.querySelector('#no-contest-overlay p')?.textContent?.trim() ?? null,
    lobbyButtons: root.querySelectorAll('#btn-back-lobby').length,
    session: root.dataset.session ?? null,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 + 70_000 });
  vi.stubGlobal('confirm', () => true);
  vi.stubGlobal('alert', () => {});
  localStorage.clear();
  h.state.sessions.length = 0;
  document.body.innerHTML = '';
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a no contest during the Ancient picks, on the match route', () => {
  for (const [name, initial] of [['the viewer picked', pickedFor], ['the viewer did not pick', genesisFor]] as const) {
    it(`${name}, the opponent never did: the void noancient shows NO CONTEST, and Return to Lobby leaves the route`, async () => {
      const { navigate, root } = setup(initial);
      await flush();
      expect(view(root)).toMatchObject({ picker: true, noContest: null, lobbyButtons: 0, session: 'picking' });

      const session = h.state.sessions[0]!;
      session.phase = 'ended';
      session.outcome = { kind: 'nocontest', why: 'noancient' };
      session.emitChange();
      await flush();
      expect(view(root)).toEqual({ picker: false, noContest: 'NO CONTEST', why: 'noancient', lobbyButtons: 1, session: 'ended' });

      root.querySelector<HTMLElement>('#btn-back-lobby')!.click();
      expect(navigate).toHaveBeenCalledWith({ name: 'lobby' }, { replace: true });
    });
  }
});
