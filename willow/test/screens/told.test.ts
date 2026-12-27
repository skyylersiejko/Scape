// @vitest-environment happy-dom
// What happened, until the player has read it (the owner, 24 Dec 2026: two Cancels on the stack, and a player who
// could not tell what had happened; "when the opponent uses an Ancient the player should be notified with a popup to
// press okay"). After a stack of two cards or more has resolved, a window says what each card did, the top one first,
// and what came after it; the other player's Ancient gets one too. Each stays until OK (or Enter, or Space), one at
// a time. Against Willow the game waits for it. One card alone, a catch-up, a game that ended and one's own Ancient
// show none.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { LocalController } from '../../src/match/LocalController';
import { GameScreen } from '../../src/screens/GameScreen';
import { seen } from '../ui/seen';
import { WILLOW, DESKTOP, FakeOnlineController, HUMAN, SEED, T, mount, windowSize, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';

const cards = (defs: string[], from: number): CardInstance[] =>
  defs.map((defId, i) => ({ id: `c${from + i}`, defId, exhausted: false, counters: 0 }));
/** The id of the n-th card, from 1, of the hand of the first player (Ann, or the player against Willow) or the second. */
const inHand = (first: boolean, n: number): string => `c${(first ? 9100 : 9200) + n}`;

/** Both Ancients chosen through the reducer; then `turn`'s first main phase with priority, these hands, one Merfolk each (c9300, c9400). */
function table(p1: Uid, p2: Uid, ancients: [string, string], turn: Uid, hands: [string[], string[]], online: boolean): GameState {
  let s = createInitialGameState(online ? 'match1' : 'local_game', p1, p2, { seed: SEED, now: T });
  for (const [by, defId] of [[p1, ancients[0]], [p2, ancients[1]]] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: T, online });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  for (const [uid, first] of [[p1, true], [p2, false]] as const) {
    s = withPlayer(s, uid, p => ({ ...p, hand: cards(hands[first ? 0 : 1], first ? 9101 : 9201), battlefield: cards(['merfolk'], first ? 9300 : 9400) }));
  }
  return { ...s, currentTurn: turn, priorityPlayer: turn, phase: 'play1', combatStep: 'none', stack: [], p1TurnCount: 1, p2TurnCount: 1 };
}

/** A move through the reducer, for setting up a table. */
function moved(s: GameState, by: Uid, action: GameAction, online: boolean): GameState {
  const r = applyAction(s, by, action, { now: T, online });
  if (!r.ok) throw new Error(`${by}'s ${action.t}: ${r.reason}`);
  return r.state;
}

/** The stack entry of that card. */
const entry = (s: GameState, cardId: string): string => s.stack.find(e => e.cardInstanceId === cardId)!.id;
const pass: GameAction = { t: 'passPriority' };

let screen: GameScreen | null = null;
const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);
const settle = () => vi.advanceTimersByTimeAsync(0);
/** The window with OK that is shown: its title, then its lines. Null: none. */
const told = (el: HTMLElement): string[] | null => {
  const o = q(el, '.dialog.is-told');
  return o && [seen(o.querySelector('.dialog-title')).trim(), ...[...o.querySelectorAll('li, .dialog-text')].map(e => seen(e).trim())];
};
const ok = async (el: HTMLElement) => {
  const button = q(el, '#btn-told-ok');
  expect(button, 'the OK of the window').not.toBeNull();
  button!.click();
  await settle();
};
const key = async (code: 'Enter' | 'Space') => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: code === 'Enter' ? 'Enter' : ' ', code, bubbles: true }));
  await settle();
};

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  windowSize(DESKTOP);
  localStorage.clear();
  vi.stubGlobal('confirm', () => true);
  vi.stubGlobal('alert', () => {});
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('online: Ann against Bo', () => {
  /** Ann's screen of the match; `bo` and `ann` bring in a move of each as the database would. */
  function open(state: GameState) {
    screen?.destroy(); // a test that opens a second screen closes the first
    const ctl = new FakeOnlineController(state, ANN);
    screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
    const el = mount(screen.getElement());
    const by = (uid: Uid) => async (action: GameAction) => {
      const r = ctl.arrive(uid, action);
      if (!r.ok) throw new Error(`${uid}'s ${action.t}: ${r.reason}`);
      await settle();
    };
    return { ctl, el, bo: by(BO), ann: by(ANN) };
  }
  const game = (turn: Uid, ann: string[], bo: string[]) => table(ANN, BO, ['nest_of_swarm', 'misty_isle'], turn, [ann, bo], true);

  /** Bo's Ignite at Ann; Ann's Cancel on it; Bo's Cancel on Ann's Cancel. Then Ann passes, and Bo: the stack resolves. */
  async function twoCancels(t: ReturnType<typeof open>) {
    await t.bo({ t: 'playCard', cardId: inHand(false, 1), target: 'opponent' });
    await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: entry(t.ctl.state, inHand(false, 1)) });
    await t.bo({ t: 'playCard', cardId: inHand(false, 2), target: entry(t.ctl.state, inHand(true, 1)) });
    await t.ann(pass);
    expect(told(t.el), 'nothing before the stack has resolved').toBeNull();
    await t.bo(pass);
  }
  const TWO_CANCELS = [
    '[stack] THE STACK RESOLVED',
    "3 · Bo's Cancel took your Cancel.",
    "2 · Your Cancel did nothing: Bo's Cancel took it.",
    "1 · Bo's Ignite resolved → You.",
  ];

  it('a Cancel on a Cancel: after the stack, what each card did, the top one first, until OK', async () => {
    const t = open(game(BO, ['cancel'], ['ignite', 'cancel']));
    await twoCancels(t);
    expect(t.ctl.state.stack).toEqual([]);
    expect(told(t.el)).toEqual(TWO_CANCELS);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(told(t.el), 'it stays until it is read').toEqual(TWO_CANCELS);
    await ok(t.el);
    expect(told(t.el)).toBeNull();
    expect(t.ctl.acts, 'OK is no move').toEqual([]);
  });

  it('Enter and Space read it too; Space does nothing else then, though Ann holds priority', async () => {
    // Ann's turn: Ann's Ignite at Bo; Bo's Cancel on it; Ann's Cancel on Bo's Cancel. Bo passes, then Ann.
    const mine = async () => {
      const t = open(game(ANN, ['ignite', 'cancel'], ['cancel']));
      await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: 'opponent' });
      await t.bo({ t: 'playCard', cardId: inHand(false, 1), target: entry(t.ctl.state, inHand(true, 1)) });
      await t.ann({ t: 'playCard', cardId: inHand(true, 2), target: entry(t.ctl.state, inHand(false, 1)) });
      await t.bo(pass);
      await t.ann(pass);
      expect(told(t.el)).toEqual([
        '[stack] THE STACK RESOLVED',
        "3 · Your Cancel took Bo's Cancel.",
        "2 · Bo's Cancel did nothing: your Cancel took it.",
        '1 · Your Ignite resolved → Bo.',
      ]);
      expect(t.ctl.state.priorityPlayer).toBe(ANN);
      return t;
    };
    const t = await mine();
    await key('Space');
    expect(told(t.el)).toBeNull();
    expect(t.ctl.acts).toEqual([]);
    await key('Space');
    expect(t.ctl.acts.length, 'with no window, Space plays on').toBe(1);

    const u = await mine();
    await key('Enter');
    expect(told(u.el)).toBeNull();
    expect(u.ctl.acts).toEqual([]);
  });

  it('a stack ritual after it: the window says it under "Then:", and no toast besides', async () => {
    // Bo's Grow; Ann's Cancel on it; Bo's Cancel on Ann's Cancel: the Grow resolves, then the ritual (A1).
    const t = open(game(BO, ['cancel'], ['grow', 'cancel']));
    await t.bo({ t: 'playCard', cardId: inHand(false, 1) });
    await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: entry(t.ctl.state, inHand(false, 1)) });
    await t.bo({ t: 'playCard', cardId: inHand(false, 2), target: entry(t.ctl.state, inHand(true, 1)) });
    await t.ann(pass);
    await t.bo(pass);
    const shown = told(t.el)!;
    expect(shown.slice(0, 4)).toEqual([
      '[stack] THE STACK RESOLVED',
      "3 · Bo's Cancel took your Cancel.",
      "2 · Your Cancel did nothing: Bo's Cancel took it.",
      "1 · Bo's Grow resolved.",
    ]);
    expect(q(t.el, '.told-then')?.textContent).toBe('Then:');
    expect(shown.length).toBeGreaterThan(4);
    await vi.advanceTimersByTimeAsync(100);
    expect(q(t.el, '.ritual-toast'), 'the ritual is in the window, not in a toast as well').toBeNull();
  });

  it('one card alone shows no window: the board says what it did', async () => {
    const t = open(game(BO, [], ['ignite']));
    await t.bo({ t: 'playCard', cardId: inHand(false, 1), target: 'opponent' });
    await t.ann(pass);
    await t.bo(pass);
    expect(t.ctl.state.stack).toEqual([]);
    expect(told(t.el)).toBeNull();
  });

  it('a catch-up that finds the stack empty shows none: it is no move', async () => {
    const t = open(game(BO, ['cancel'], ['ignite', 'cancel']));
    await t.bo({ t: 'playCard', cardId: inHand(false, 1), target: 'opponent' });
    await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: entry(t.ctl.state, inHand(false, 1)) });
    const resolved = moved(moved(t.ctl.state, BO, pass, true), ANN, pass, true);
    expect(resolved.stack).toEqual([]);
    t.ctl.snapshot(resolved);
    await settle();
    expect(told(t.el)).toBeNull();
  });

  it('a stack that ends the game shows its result, not this window', async () => {
    // Bo has nine landscapes: his Grow brings the tenth, under Ann's Ignite.
    const nine = (s: GameState) => withPlayer(s, BO, p => ({
      ...p, battlefield: [...p.battlefield, ...cards(Array(9).fill('landscape'), 9500)], deck: [...cards(['landscape'], 9600), ...p.deck],
    }));
    const t = open(nine(game(BO, ['ignite'], ['grow'])));
    await t.bo({ t: 'playCard', cardId: inHand(false, 1) });
    await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: 'opponent' });
    await t.bo(pass);
    await t.ann(pass);
    expect(t.ctl.state.winner).toBe(BO);
    expect(told(t.el)).toBeNull();
  });

  it("Bo's Ancient: which, and what it does in the rule book's words, until OK; Ann's own shows none", async () => {
    const t = open(game(BO, [], []));
    await t.bo({ t: 'useAncient' });
    expect(told(t.el)).toEqual(['[ancient] Bo used an Ancient', 'Misty Isle', 'SACRIFICE: Prevent all damage until end of turn.']);
    await ok(t.el);
    expect(told(t.el)).toBeNull();

    const u = open(game(ANN, [], []));
    await u.ann({ t: 'useAncient' });
    expect(told(u.el)).toBeNull();
  });

  it('Smoldering Volcano: what it was aimed at', async () => {
    const volcano = (s: GameState) => withPlayer(s, BO, p => ({ ...p, ancient: { id: 'c9700', defId: 'smoldering_volcano', exhausted: false, counters: 0 } }));
    const t = open(volcano(game(BO, [], [])));
    await t.bo({ t: 'useAncient', target: 'c9300' });
    expect(told(t.el)).toEqual(['[ancient] Bo used an Ancient', 'Smoldering Volcano → your Merfolk', 'SACRIFICE: Deal 3 damage to any target.']);
  });

  it('one window at a time: the stack first, then the Ancient that came while it was open', async () => {
    const t = open(game(BO, ['cancel'], ['ignite', 'cancel']));
    await twoCancels(t);
    await t.bo({ t: 'useAncient' });
    expect(told(t.el)).toEqual(TWO_CANCELS);
    expect(t.el.querySelectorAll('.dialog.is-told').length).toBe(1);
    await ok(t.el);
    expect(told(t.el)?.[0]).toBe('[ancient] Bo used an Ancient');
    await ok(t.el);
    expect(told(t.el)).toBeNull();
  });
});

describe('against Willow: the game waits for the OK', () => {
  function open(state: GameState): { ctl: LocalController; el: HTMLElement } {
    screen?.destroy();
    const ctl = new LocalController(state, HUMAN, { now: () => Date.now() });
    screen = new GameScreen(() => {}, { controller: ctl });
    return { ctl, el: mount(screen.getElement()) };
  }
  /** Willow's turn, her priority; she holds `hers`, the player `mine`; she has no Ancient to answer with. */
  const game = (mine: string[], hers: string[]) =>
    withPlayer(table(HUMAN, WILLOW, ['nest_of_swarm', 'misty_isle'], WILLOW, [mine, hers], false), WILLOW, p => ({ ...p, ancient: null }));

  it('the stack resolves on her pass: the window, and nothing moves until OK', async () => {
    let s = game(['cancel'], ['ignite', 'cancel']);
    s = moved(s, WILLOW, { t: 'playCard', cardId: inHand(false, 1), target: 'opponent' }, false);
    s = moved(s, HUMAN, { t: 'playCard', cardId: inHand(true, 1), target: entry(s, inHand(false, 1)) }, false);
    s = moved(s, WILLOW, { t: 'playCard', cardId: inHand(false, 2), target: entry(s, inHand(true, 1)) }, false);
    const { ctl, el } = open(s);
    expect(ctl.actNow(pass).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(1500); // she answers the stack: a pass, with nothing left to play
    expect(ctl.state.stack).toEqual([]);
    expect(told(el)).toEqual([
      '[stack] THE STACK RESOLVED',
      "3 · Willow's Cancel took your Cancel.",
      "2 · Your Cancel did nothing: Willow's Cancel took it.",
      "1 · Willow's Ignite resolved → You.",
    ]);
    // Her turn goes on after it: not while the window is open.
    const held = ctl.state;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ctl.state).toBe(held);
    await ok(el);
    await vi.advanceTimersByTimeAsync(2000);
    expect(ctl.state).not.toBe(held);
  });

  it('her Ancient: the window, and nothing moves until OK', async () => {
    const s = table(HUMAN, WILLOW, ['nest_of_swarm', 'misty_isle'], WILLOW, [[], []], false);
    const { ctl, el } = open(s);
    expect(ctl.actNow({ t: 'useAncient' }, WILLOW).ok).toBe(true);
    await settle();
    expect(told(el)).toEqual(['[ancient] Willow used an Ancient', 'Misty Isle', 'SACRIFICE: Prevent all damage until end of turn.']);
    const held = ctl.state;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ctl.state).toBe(held);
    await ok(el);
    await vi.advanceTimersByTimeAsync(2000);
    expect(ctl.state).not.toBe(held);
  });
});
