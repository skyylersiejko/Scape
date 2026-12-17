// @vitest-environment happy-dom
// The online match screen (OnlineMatchScreen) with match chrome items, over fakes for the
// session, the controller, the resilience watchers and the game screen: items appear with the
// board and not before, leave before the game screen is destroyed (they may still use the
// controller while they close), and a failing one never takes the match down. Without items the
// screen is what it was. The screen itself: test/screens/online-match.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OnlineMatchScreen } from '../../src/screens/OnlineMatchScreen';
import type { MatchChromeContext, MatchChromeItem } from '../../src/screens/match/chrome';
import type { User } from '../../src/types';
import { MID, fakeContext } from '../screens/lobby-fakes';
import { boom, count, probe, type ProbeHooks } from './probes';

const fakes = vi.hoisted(() => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => { resolve = res; });
    return { promise, resolve };
  }

  class FakeSession {
    readonly viewerUid: string;
    phase = 'picking';
    error: string | null = null;
    outcome = { kind: 'open' };
    opponent = { uid: 'opp1', name: 'Guest-2042' };
    readonly started = deferred<void>();
    readonly listeners = new Set<() => void>();
    constructor(options: { uid: string }) {
      this.viewerUid = options.uid;
      state.session = this;
    }
    start() { return this.started.promise; }
    onChange(listener: () => void) {
      this.listeners.add(listener);
      return () => void this.listeners.delete(listener);
    }
    emit() { for (const listener of [...this.listeners]) listener(); }
    state() { return null; }
    seq() { return -1; }
    serverNow() { return 0; }
    async dispose() { state.log.push('dispose session'); }
  }

  class FakeResilience {
    view() { return { turn: {}, abandon: { opponentOff: false, offSince: null, claimAt: null, willClaim: false } }; }
    subscribe() { return () => {}; }
    dispose() {}
  }

  class FakeGame {
    readonly element = document.createElement('div');
    constructor() { this.element.id = 'fake-game'; }
    getElement() { return this.element; }
    destroy() { state.log.push('destroy game'); }
  }

  const controller = { dispose: () => void state.log.push('dispose controller') };

  const state = {
    log: [] as string[],
    session: null as FakeSession | null,
    ready: deferred<typeof controller | null>(),
    /** What the screen asks the controller to attach once the match is being played. */
    attach: null as ((session: unknown) => unknown) | null,
  };
  return { state, deferred, FakeSession, FakeResilience, FakeGame, controller };
});

vi.mock('../../src/match/online/session', () => ({ OnlineMatchSession: fakes.FakeSession }));
vi.mock('../../src/match/online/OnlineMatchController', () => ({
  OnlineMatchController: {
    whenReady: (_session: unknown, options: { attach: (session: unknown) => unknown }) => {
      fakes.state.attach = options.attach;
      return fakes.state.ready.promise;
    },
  },
}));
vi.mock('../../src/match/online/resilience', () => ({ attachResilience: () => new fakes.FakeResilience() }));
vi.mock('../../src/screens/BotGameScreen', () => ({ BotGameScreen: fakes.FakeGame }));

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const { state } = fakes;

let screen: OnlineMatchScreen | null = null;

function open(items?: readonly MatchChromeItem[]): void {
  screen = new OnlineMatchScreen(fakeContext().ctx, MID, { uid: 'guest_1' } as User, items);
  document.body.replaceChildren(screen.getElement());
}

/** The session has joined and the handshake is done: the board takes over. */
async function boardOpens(): Promise<void> {
  state.session!.started.resolve();
  await flush();
  state.ready.resolve(fakes.controller);
  await flush();
}

function item(id: string, hooks: ProbeHooks<MatchChromeContext> = {}): MatchChromeItem {
  return { id, slot: 'top', order: 10, mount: probe(state.log, id, hooks) };
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);

beforeEach(() => {
  state.log.length = 0;
  state.session = null;
  state.ready = fakes.deferred();
  state.attach = null;
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('OnlineMatchScreen with chrome items', () => {
  it('mounts them with the board, with this match and its watchers once they are attached', async () => {
    let ctx: MatchChromeContext | null = null;
    open([item('a', { mount: (c) => { ctx = c; } })]);
    expect(state.log).toEqual([]); // still connecting
    await boardOpens();
    expect($('#fake-game')).not.toBeNull();
    expect($('#a')).not.toBeNull();
    expect(ctx!.session).toBe(state.session);
    expect(ctx!.controller).toBe(fakes.controller);
    expect(ctx!.viewerUid).toBe('me1');

    expect(ctx!.resilience).toBeNull(); // the Ancient picks
    const watchers = state.attach!(state.session);
    expect(ctx!.resilience).toBe(watchers);

    state.log.length = 0;
    state.session!.emit();
    expect(state.log).toEqual(['update a']);
  });

  it('disposes them once, before the game screen', async () => {
    open([item('a'), item('b')]);
    await boardOpens();
    state.log.length = 0;
    screen!.destroy();
    screen!.destroy();
    expect(state.log).toEqual(['dispose a', 'dispose b', 'destroy game']);
    expect(state.session!.listeners.size).toBe(0);
  });

  it('never mounts them when the player leaves first, or when the match has no board', async () => {
    open([item('a')]);
    screen!.destroy();
    await boardOpens();

    state.ready = fakes.deferred();
    open([item('a')]);
    state.session!.started.resolve();
    await flush();
    state.ready.resolve(null); // ended before it could be played
    await flush();
    expect($('#match-message')).not.toBeNull();
    expect(count(state.log, 'mount a')).toBe(0);
  });

  it('keeps the board when an item fails at any point', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let broken = false;
    open([
      item('bad-mount', { mount: boom }),
      item('bad-update', { update: () => { if (broken) boom(); } }),
      item('bad-dispose', { dispose: boom }),
      item('good'),
    ]);
    await boardOpens();
    expect($('#fake-game')).not.toBeNull();
    broken = true;
    state.session!.emit();
    expect([$('#bad-mount'), $('#bad-update')]).toEqual([null, null]);
    expect($('#good')).not.toBeNull();
    screen!.destroy();
    expect(state.log.slice(-3)).toEqual(['dispose bad-dispose', 'dispose good', 'destroy game']);
    expect(errors).toHaveBeenCalledTimes(3);
  });

  it('copes with an item that leaves the match while it is being mounted', async () => {
    open([item('leaver', { mount: () => screen!.destroy() }), item('next')]);
    await boardOpens();
    expect(count(state.log, 'dispose leaver')).toBe(1);
    expect(count(state.log, 'mount next')).toBe(0);
    expect(count(state.log, 'destroy game')).toBe(1);
  });
});

it('without items the screen is the board and the away banner, and only it listens', async () => {
  open();
  await boardOpens();
  expect([...$('#online-match')!.children].map((child) => child.id)).toEqual(['fake-game', 'match-opponent-away']);
  expect(state.session!.listeners.size).toBe(1);
});
