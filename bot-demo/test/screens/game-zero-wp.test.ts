// @vitest-environment happy-dom
// FINAL BLOW on the game screen: the owner's rules for 0 WP (Thu 3 Dec 2026),
// zero-WP plan U1-U6 and W1, with the wiring of W2 and W3.
//
// The engine rules that open, gate and decide a window (zw-engine) and Willow's
// two decisions (zw-willow) are not on this branch yet, so these tests build
// their windows by hand (`state.finalBlow`, as the engine will set it) and
// check what the screen draws and which moves it sends:
//  - a mock of the reducer stands in for the engine where a window has to open
//    in the middle of play: `arrive` makes a staged state the result of the
//    next move, and `engine.after` rewrites the result of one matching move;
//  - Willow's chooseFinalBlow and answerFinalBlow are mocks (null, like the
//    stubs, unless a test gives them a plan).
// Each test sends only moves that are legal both on this branch and under the
// plan's rules (R1, E6), so they keep their meaning once the engine is merged.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { answerFinalBlow, chooseFinalBlow } from '../../src/game/ai';
import { createInitialGameState, makeInstance, playCard } from '../../src/game/engine';
import { cheapestBlows, finalBlowPlan } from '../../src/game/finalBlow';
import { computeDeadline } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { LocalBotController } from '../../src/match/LocalBotController';
import { BotGameScreen } from '../../src/screens/BotGameScreen';
import { BOT, FakeOnlineController, HUMAN, SEED, T, genesis, mount, user, withPlayer } from '../match/local/fakes';

/**
 * Test setup standing in for the engine's window rules: `next` is the result of
 * the next move, whatever it is (`arrive`); `after` rewrites the result of the
 * first accepted move it matches (return null to let a move through as it is).
 */
const engine = vi.hoisted(() => ({
  next: null as GameState | null,
  after: null as null | ((state: GameState, by: string, action: { t: string }) => GameState | null),
}));

vi.mock('../../src/game/reducer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/game/reducer')>();
  const applyAction: typeof real.applyAction = (state, actor, raw, ctx) => {
    const staged = engine.next;
    if (staged) {
      engine.next = null;
      return { ok: true, state: staged, events: [] };
    }
    const r = real.applyAction(state, actor, raw, ctx);
    if (!r.ok || !engine.after) return r;
    const rewritten = engine.after(r.state, actor, raw as { t: string });
    if (!rewritten) return r;
    engine.after = null;
    return { ...r, state: rewritten };
  };
  return { ...real, applyAction };
});

vi.mock('../../src/game/ai', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/game/ai')>();
  return { ...real, chooseFinalBlow: vi.fn(), answerFinalBlow: vi.fn() };
});

const FINAL_BLOW_LINE = 'You are at 0 WP. Nobody can respond until you pass.';

// ── State setup ───────────────────────────────────────────────────────────

/** Test setup: `n` cards of `defId` owned by `owner`, ids from c<from> on (above every id the game deals). */
const cards = (defId: string, owner: string, n: number, from: number): CardInstance[] =>
  Array.from({ length: n }, (_, i) => makeInstance(defId, owner, `c${from + i}`));

/** Test setup: a player's WP, their landscapes (their whole battlefield) and their hand. */
function setSide(s: GameState, uid: string, side: { wp?: number; lands?: CardInstance[]; hand?: CardInstance[] }): GameState {
  return withPlayer(s, uid, (ps) => ({
    ...ps,
    willPower: side.wp ?? ps.willPower,
    battlefield: side.lands ?? ps.battlefield,
    hand: side.hand ?? ps.hand,
  }));
}

/** Both Ancients chosen through the reducer (local), then (test setup) `turn`'s play 1 with priority. */
function localGame(turn: string, humanAncient = 'nest_of_swarm'): GameState {
  const ctl = new LocalBotController(genesis(), HUMAN, { now: () => T });
  ctl.actNow({ t: 'selectAncient', defId: humanAncient });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, BOT);
  return { ...ctl.state, currentTurn: turn, priorityPlayer: turn, phase: 'play1', combatStep: 'none' };
}

/** Test setup: `striker`'s final-blow window opens, the striker holding priority (as the engine opens one). */
const openWindow = (s: GameState, striker: string): GameState =>
  ({ ...s, finalBlow: { uid: striker, both: false }, priorityPlayer: striker });

/**
 * The player at 0 WP in their own window on an empty stack, on `turn`: two
 * landscapes and two Ignites; Willow at 2 WP with an empty hand. Their cheapest
 * lethal blow: harvest one landscape, Ignite Willow.
 */
function humanWindow(turn: string = HUMAN): GameState {
  let s = setSide(localGame(turn), HUMAN, { wp: 0, lands: cards('landscape', HUMAN, 2, 9000), hand: cards('ignite', HUMAN, 2, 9100) });
  s = setSide(s, BOT, { wp: 2, lands: [], hand: [] });
  return openWindow(s, HUMAN);
}

/** Willow's side for its own window: 0 WP, one landscape, one Ignite; the player at 2 WP with an empty hand. */
function botAtZero(s: GameState): GameState {
  s = setSide(s, BOT, { wp: 0, lands: cards('landscape', BOT, 1, 9200), hand: cards('ignite', BOT, 1, 9300) });
  return setSide(s, HUMAN, { wp: 2, lands: [], hand: [] });
}

/** Test setup: `uid` casts its hand card `cardId` at its opponent through the engine (ordinary priority: no window yet). */
function cast(s: GameState, uid: string, cardId: string): GameState {
  const next = playCard({ ...s, priorityPlayer: uid }, uid, cardId, 'opponent');
  if (next.stack.length <= s.stack.length) throw new Error(`test setup: ${uid} could not cast ${cardId}`);
  return next;
}

// ── The screen ────────────────────────────────────────────────────────────

let screen: BotGameScreen | null = null;
const navs: string[] = [];

interface Sent { by: string; action: GameAction; ok: boolean }

/**
 * A local game against Willow on `state`. `sent` records every move made through
 * the controller (the screen's, Willow's, and the test's own) with whether it was
 * accepted; `arrive` makes `next` the result of a move (not recorded), the way
 * the engine will produce a window, so setState takes it in.
 */
function openLocal(state: GameState) {
  const lc = new LocalBotController(state, HUMAN, { now: () => Date.now() });
  const sent: Sent[] = [];
  const actNow = lc.actNow.bind(lc);
  lc.actNow = (action: GameAction, by: string = HUMAN) => {
    const r = actNow(action, by);
    sent.push({ by, action, ok: r.ok });
    return r;
  };
  screen = new BotGameScreen(user(), (nav) => navs.push(nav), { controller: lc });
  const el = mount(screen.getElement());
  const arrive = (next: GameState) => {
    engine.next = next;
    if (!actNow({ t: 'passPriority' }, HUMAN).ok) throw new Error('test setup: the staged state did not arrive');
  };
  return { lc, el, sent, arrive };
}

const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);
const click = (el: HTMLElement | null) => { expect(el, 'element to click').not.toBeNull(); el!.click(); };
const rightClick = (el: HTMLElement | null) => {
  expect(el, 'element to right-click').not.toBeNull();
  el!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
};
const doubleClick = (el: HTMLElement | null) => {
  expect(el, 'element to double-click').not.toBeNull();
  el!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
};
const space = () => document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true }));
/** Every full-screen layer on the screen, in drawing order (the last one is on top). */
const overlays = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('.overlay, .turn-popup-overlay')].map((o) => o.id);
const moves = (sent: Sent[], by: string) => sent.filter((m) => m.by === by).map((m) => m.action);
const accepted = (by: string, actions: GameAction[]): Sent[] => actions.map((action) => ({ by, action, ok: true }));
/** Let a chain of online moves come back (each is one more microtask hop). */
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  vi.stubGlobal('confirm', () => true);
  vi.stubGlobal('alert', () => {});
  localStorage.clear();
  navs.length = 0;
  engine.next = null;
  engine.after = null;
  vi.mocked(chooseFinalBlow).mockReset();
  vi.mocked(chooseFinalBlow).mockImplementation(() => null);
  vi.mocked(answerFinalBlow).mockReset();
  vi.mocked(answerFinalBlow).mockImplementation(() => null);
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ── U1, U2: the popup, the info line, the action bar ─────────────────────

describe('U1: the striker\'s final-blow popup (local)', () => {
  it('drawn for the striker on its window\'s empty stack: the line, "Final blow: harvest N, cast ..." and "Accept defeat"', () => {
    const { el, arrive } = openLocal(localGame(HUMAN));
    arrive(humanWindow());
    expect(overlays(el)).toEqual(['final-blow-overlay']);
    expect(q(el, '#final-blow-overlay')!.classList.contains('overlay')).toBe(true);
    expect(q(el, '#final-blow-overlay .final-blow-line')!.textContent).toBe(FINAL_BLOW_LINE);
    const buttons = [...el.querySelectorAll<HTMLElement>('#final-blow-overlay button')].map((b) => [b.id, b.textContent!.trim()]);
    expect(buttons).toEqual([
      ['final-blow-strike', 'Final blow: harvest 1, cast Ignite'],
      ['final-blow-decline', 'Accept defeat'],
    ]);
  });

  it('not for the other player: Willow\'s window shows the player the info line "ScapeBot is at 0 WP: final blow?" instead', () => {
    const { el, arrive } = openLocal(localGame(HUMAN));
    arrive(openWindow(botAtZero(localGame(HUMAN)), BOT));
    expect(overlays(el)).toEqual([]);
    expect(q(el, '#final-blow-info')!.textContent).toBe('ScapeBot is at 0 WP: final blow?');
  });

  it('Space does nothing while the popup is up (an overlay: hasOpenModal)', () => {
    const { sent, arrive } = openLocal(localGame(HUMAN));
    arrive(humanWindow());
    space();
    expect(sent).toEqual([]);
  });

  it('the action bar is empty on a window\'s empty stack: no Pass Priority, Next Phase or End Turn (it would decline)', () => {
    const { el, arrive } = openLocal(localGame(HUMAN));
    expect(q(el, '.action-bar #btn-next-phase')).not.toBeNull();
    arrive(humanWindow());
    expect(q(el, '.action-bar')).toBeNull();
  });

  it('"Final blow" plays finalBlowPlan\'s moves in order; then the stack popup shows the line and its Pass, and more blows can be added from the board', async () => {
    const { lc, el, sent, arrive } = openLocal(localGame(HUMAN));
    const window = humanWindow();
    arrive(window);
    const plan = finalBlowPlan(window, HUMAN)!;
    expect(plan.actions).toEqual([
      { t: 'sacrificeLandscape', cardId: 'c9000' },
      { t: 'playCard', cardId: 'c9100', target: 'opponent' },
    ]);

    click(q(el, '#final-blow-strike'));
    expect(sent).toEqual(accepted(HUMAN, plan.actions));
    expect(q(el, '#final-blow-overlay')).toBeNull();
    expect(q(el, '.stack-popup')).not.toBeNull();

    // The striker holds priority over its blow: at once under the plan's rules
    // (E6), on this branch once Willow has passed over it.
    await vi.advanceTimersByTimeAsync(1_300);
    expect(lc.state.priorityPlayer).toBe(HUMAN);
    expect(q(el, '#final-blow-stack-line')!.textContent).toBe(FINAL_BLOW_LINE);
    expect(q(el, '#btn-pass-in-stack')).not.toBeNull();

    // Another blow from the board: harvest the other landscape, Ignite Willow again.
    rightClick(q(el, '#my-landscapes .card[data-id="c9001"]'));
    click(q(el, '#hand-cards .hand-card[data-id="c9101"]'));
    click(q(el, '#target-overlay .btn-target[data-target="opponent"]'));
    expect(sent.slice(-2)).toEqual(accepted(HUMAN, [
      { t: 'sacrificeLandscape', cardId: 'c9001' },
      { t: 'playCard', cardId: 'c9101', target: 'opponent' },
    ]));
  });

  it('"Accept defeat" sends a pass, the striker\'s decline', () => {
    const { el, sent, arrive } = openLocal(localGame(HUMAN));
    arrive(humanWindow());
    click(q(el, '#final-blow-decline'));
    expect(sent).toEqual(accepted(HUMAN, [{ t: 'passPriority' }]));
  });

  // Grow's new Ancient (needsNewAncient) in a window: the engine refuses the pick
  // there (R1) and the window ends the game, so its chooser, which has no Close,
  // must not cover the striker's Pass or a racing player's hand.
  it('Grow\'s new Ancient, owed by the striker (its last 3 WP paid for Grow), is not drawn: only the popup, then the stack popup\'s line and Pass on top, and Space passes', async () => {
    const { lc, el, sent, arrive } = openLocal(localGame(HUMAN));
    const window = withPlayer(humanWindow(), HUMAN, (ps) => ({ ...ps, needsNewAncient: true }));
    arrive(window);
    expect(overlays(el)).toEqual(['final-blow-overlay']);

    click(q(el, '#final-blow-strike'));
    // The striker holds priority over its blow: at once under the plan's rules
    // (E6), on this branch once Willow has passed over it.
    await vi.advanceTimersByTimeAsync(1_300);
    expect(lc.state.priorityPlayer).toBe(HUMAN);
    expect(overlays(el)).toEqual([]);
    expect(q(el, '#final-blow-stack-line')!.textContent).toBe(FINAL_BLOW_LINE);
    expect(q(el, '#btn-pass-in-stack')).not.toBeNull();
    space();
    await settle();
    expect(moves(sent, HUMAN)).toEqual([...finalBlowPlan(window, HUMAN)!.actions, { t: 'passPriority' }]);
  });

  it('Grow\'s new Ancient, owed by the other player, is not drawn in Willow\'s window: the player can race Willow\'s blow from the board', async () => {
    vi.mocked(chooseFinalBlow).mockImplementation((s, uid) => finalBlowPlan(s, uid));
    // Willow at 0 WP with a landscape and an Ignite; the player at 2 WP with an Ignite to race.
    const s = withPlayer(setSide(botAtZero(localGame(HUMAN)), HUMAN, { hand: cards('ignite', HUMAN, 1, 9100) }),
      HUMAN, (ps) => ({ ...ps, needsNewAncient: true }));
    const { lc, el, sent, arrive } = openLocal(localGame(HUMAN));
    arrive(openWindow(s, BOT));
    expect(overlays(el)).toEqual([]);

    // Willow strikes after its think delay; the player then holds priority over its
    // blow (at once on this branch; under E6 once the stack loop has passed for Willow).
    await vi.advanceTimersByTimeAsync(2_400);
    expect(lc.state.stack.map((e) => e.cardInstanceId)).toEqual(['c9300']);
    expect(lc.state.priorityPlayer).toBe(HUMAN);
    expect(overlays(el)).toEqual([]);
    expect(q(el, '#btn-pass-in-stack')).not.toBeNull();

    // The race: the player's Ignite at Willow.
    click(q(el, '#hand-cards .hand-card[data-id="c9100"]'));
    click(q(el, '#target-overlay .btn-target[data-target="opponent"]'));
    expect(moves(sent, HUMAN)).toEqual([{ t: 'playCard', cardId: 'c9100', target: 'opponent' }]);
  });
});

describe('U1, U2 online', () => {
  const A = 'alice';
  const B = 'bob';
  const other = (uid: string) => (uid === A ? B : A);

  /** Both Ancients chosen through the reducer with online rules, then (test setup) `turn`'s play 1 with priority. */
  function onlineGame(turn: string): GameState {
    let s = createInitialGameState('match1', A, B, 100, 100, { seed: SEED, now: Date.now() });
    for (const [by, defId] of [[A, 'nest_of_swarm'], [B, 'misty_isle']] as const) {
      const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
      if (!r.ok) throw new Error(r.reason);
      s = r.state;
    }
    return { ...s, currentTurn: turn, priorityPlayer: turn, phase: 'play1', combatStep: 'none' };
  }

  /** `striker` at 0 WP in its window on an empty stack (a landscape and an Ignite; the other player at 2), with its deadline. */
  function onlineWindow(striker: string, turn: string): GameState {
    let s = setSide(onlineGame(turn), striker, { wp: 0, lands: cards('landscape', striker, 1, 9000), hand: cards('ignite', striker, 1, 9100) });
    s = openWindow(setSide(s, other(striker), { wp: 2, hand: [] }), striker);
    return { ...s, deadline: computeDeadline(s, { now: Date.now(), online: true }) };
  }

  function openOnline(state: GameState, viewer: string) {
    const ctl = new FakeOnlineController(state, viewer, { claimsTimeouts: true });
    screen = new BotGameScreen(user(viewer), (nav) => navs.push(nav), { controller: ctl, opponentName: 'Rival' });
    return { ctl, el: mount(screen.getElement()) };
  }

  for (const striker of [A, B]) {
    for (const turn of [striker, other(striker)]) {
      describe(`${striker === A ? 'player 1' : 'player 2'} strikes, on ${turn === striker ? 'its own' : 'the other player\'s'} turn`, () => {
        it('the striker: the popup, an empty action bar, Space sends nothing, and the countdown says "your final blow"', async () => {
          const { ctl, el } = openOnline(onlineWindow(striker, turn), striker);
          expect(ctl.state.deadline?.kind).toBe('finalBlow');
          expect(overlays(el)).toEqual(['final-blow-overlay']);
          expect(q(el, '#final-blow-strike')!.textContent).toBe('Final blow: harvest 1, cast Ignite');
          expect(q(el, '.action-bar')).toBeNull();
          expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 30s · your final blow');
          space();
          await settle();
          expect(ctl.acts).toEqual([]);
        });

        it('the other player: no popup, the info line, the countdown names the striker\'s final blow, no action bar', () => {
          const { el } = openOnline(onlineWindow(striker, turn), other(striker));
          expect(overlays(el)).toEqual([]);
          expect(q(el, '#final-blow-info')!.textContent).toBe('Rival is at 0 WP: final blow?');
          expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 30s · Rival\'s final blow');
          expect(q(el, '.action-bar')).toBeNull();
        });

        it('"Final blow" sends finalBlowPlan\'s moves one after another; "Accept defeat" sends a pass', async () => {
          const s = onlineWindow(striker, turn);
          const { ctl, el } = openOnline(s, striker);
          click(q(el, '#final-blow-strike'));
          await settle();
          expect(ctl.acts).toEqual(finalBlowPlan(s, striker)!.actions);
          expect(ctl.state.stack.map((e) => e.cardInstanceId)).toEqual(['c9100']);

          screen!.destroy();
          const again = openOnline(s, striker);
          click(q(again.el, '#final-blow-decline'));
          await settle();
          expect(again.ctl.acts).toEqual([{ t: 'passPriority' }]);
        });
      });
    }
  }

  it('Grow\'s new Ancient is not drawn in a window: not over the striker\'s popup, not over the stack of the player racing its blow', () => {
    const owing = (s: GameState, uid: string) => withPlayer(s, uid, (ps) => ({ ...ps, needsNewAncient: true }));
    // A's window on its empty stack; A owes a new Ancient.
    const striker = openOnline(owing(onlineWindow(A, A), A), A);
    expect(overlays(striker.el)).toEqual(['final-blow-overlay']);
    screen!.destroy();

    // A's blow on the stack (A paid its last WP); B holds priority over it with an
    // Ignite to race, and owes a new Ancient.
    let s = setSide(setSide(onlineWindow(A, A), A, { wp: 1 }), B, { hand: cards('ignite', B, 1, 9400) });
    s = { ...owing(cast(s, A, 'c9100'), B), priorityPlayer: B };
    s = { ...s, deadline: computeDeadline(s, { now: Date.now(), online: true }) };
    const racer = openOnline(s, B);
    expect(overlays(racer.el)).toEqual([]);
    expect(q(racer.el, '#btn-pass-in-stack')).not.toBeNull();
    expect(q(racer.el, '#hand-cards .hand-card[data-id="c9400"]')).not.toBeNull();
  });
});

// ── U3: the local wait ────────────────────────────────────────────────────

describe('U3: the player\'s local final-blow wait', () => {
  it('30 s on the clock, then the player\'s own timeout is claimed (its default declines); nothing else is sent meanwhile (no advancePhase)', async () => {
    const { el, sent, arrive } = openLocal(localGame(HUMAN));
    arrive(humanWindow());
    expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 30s · you');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(accepted(HUMAN, [{ t: 'claimTimeout' }]));
  });

  it('the inactivity timer itself stands down in a window, with no final-blow wait open: no clock of its own, no advancePhase', async () => {
    // A second line of defence. setState and resumeAfterHalt hand an open window to
    // its own flows first; in a window only the stack loop's and the blocks driver's
    // finally call this timer, and there a later check returns too (the window's own
    // wait is open, or Willow holds priority). No path depends on the guard today,
    // hence the direct call of the screen's private method, on a screen opened on
    // the window (nothing has armed the window's wait).
    const { el, sent } = openLocal(humanWindow());
    const clock = () => q(el, '#priority-timer')!.textContent;
    const before = clock();
    (screen as unknown as { startPlayerInactivityTimer(): void }).startPlayerInactivityTimer();
    expect(clock()).toBe(before);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(moves(sent, HUMAN).filter((a) => a.t === 'advancePhase')).toEqual([]);
  });

  it('in the draw step too: the 1 s auto-advance stands down, and the claim comes at 30 s', async () => {
    const { sent, arrive } = openLocal(localGame(HUMAN));
    arrive({ ...humanWindow(), phase: 'draw' });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(accepted(HUMAN, [{ t: 'claimTimeout' }]));
  });

  it('on Willow\'s turn too, where nothing else runs a clock for the player, and Willow\'s turn does not start', async () => {
    const { sent, arrive } = openLocal(localGame(BOT));
    arrive(humanWindow(BOT));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toEqual(accepted(HUMAN, [{ t: 'claimTimeout' }]));
  });

  it('a window that opened while the game was paused starts its wait when the game resumes (resumeAfterHalt)', async () => {
    const { el, sent, arrive } = openLocal(localGame(HUMAN));
    click(q(el, '#btn-settings'));
    click(q(el, '#btn-settings-pause'));
    arrive(humanWindow());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([]);
    click(q(el, '#btn-settings'));
    click(q(el, '#btn-settings-pause')); // resume
    await vi.advanceTimersByTimeAsync(29_999);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(accepted(HUMAN, [{ t: 'claimTimeout' }]));
  });
});

// ── W1-W3: Willow's driver ────────────────────────────────────────────────

describe('W1: the driver respects the window', () => {
  it('a window that opens during Willow\'s turn stops the turn loop there, and its end does not settle the player\'s final-blow wait', async () => {
    // Willow's play 1: one Ignite to cast at the player (3 WP each). The player
    // has a landscape and an Ignite for a final blow.
    let start = setSide(localGame(BOT), BOT, { wp: 3, lands: [], hand: cards('ignite', BOT, 1, 9300) });
    start = setSide(start, HUMAN, { wp: 3, lands: cards('landscape', HUMAN, 1, 9000), hand: cards('ignite', HUMAN, 1, 9100) });
    const { lc, el, sent, arrive } = openLocal(start);
    // Stands in for the engine: when Willow's pass resolves its Ignite, the player
    // has hit zero and their window opens.
    engine.after = (next, by, action) => (by === BOT && action.t === 'passPriority' && next.stack.length === 0
      ? openWindow(setSide(next, HUMAN, { wp: 0 }), HUMAN)
      : null);
    arrive(start);

    // Willow casts and the stack loop hands the player priority.
    await vi.advanceTimersByTimeAsync(1_400);
    expect(moves(sent, BOT)).toEqual([{ t: 'playCard', cardId: 'c9300', target: 'opponent' }]);
    expect(lc.state.priorityPlayer).toBe(HUMAN);
    click(q(el, '#btn-pass-in-stack'));
    // Willow passes too; the stack resolves into the player's window.
    await vi.advanceTimersByTimeAsync(1_200);
    expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
    expect(overlays(el)).toEqual(['final-blow-overlay']);
    expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 30s · you');

    // The turn went no further (no advancePhase into combat), and did not end:
    // no turn popup. The player's wait still runs its full 30 s.
    await vi.advanceTimersByTimeAsync(29_999);
    expect(moves(sent, BOT)).toEqual([{ t: 'playCard', cardId: 'c9300', target: 'opponent' }, { t: 'passPriority' }]);
    expect(q(el, '#turn-popup-overlay')).toBeNull();
    expect(moves(sent, HUMAN)).toEqual([{ t: 'passPriority' }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(moves(sent, HUMAN)).toEqual([{ t: 'passPriority' }, { t: 'claimTimeout' }]);
  });

  it('guard: the stack loop still drives a window\'s stack and passes for Willow over the player\'s blow', async () => {
    let s = setSide(localGame(HUMAN), HUMAN, { wp: 1, lands: [], hand: cards('ignite', HUMAN, 1, 9100) });
    s = setSide(s, BOT, { wp: 10, lands: [], hand: [] });
    s = { ...openWindow(cast(s, HUMAN, 'c9100'), HUMAN), priorityPlayer: BOT };
    const { sent, arrive } = openLocal(localGame(HUMAN));
    arrive(s);
    await vi.advanceTimersByTimeAsync(1_199);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(accepted(BOT, [{ t: 'passPriority' }]));
  });

  it('the auto-pass scheduled before Willow\'s window opened does not pass in it (a pass there declines)', async () => {
    vi.mocked(chooseFinalBlow).mockImplementation((s, uid) => finalBlowPlan(s, uid));
    // The player's turn; Willow holds priority on an empty stack (after an Ancient's use, say).
    const start: GameState = { ...setSide(botAtZero(localGame(HUMAN)), BOT, { wp: 5 }), priorityPlayer: BOT };
    const window = openWindow(setSide(start, BOT, { wp: 0 }), BOT);
    const { el, sent, arrive } = openLocal(start);
    arrive(start); // the auto-pass is due 1.5 s later
    await vi.advanceTimersByTimeAsync(500);
    arrive(window); // Willow's strike driver is due 1.2 s later
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toEqual([]);
    expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 1s · bot'); // the strike's clock, left alone
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toEqual(accepted(BOT, finalBlowPlan(window, BOT)!.actions));
  });

  it('the watchdog never passes in Willow\'s window: with nothing driving Willow, it restarts the strike driver', async () => {
    vi.mocked(chooseFinalBlow).mockImplementation((s, uid) => finalBlowPlan(s, uid));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const window = openWindow(botAtZero(localGame(HUMAN)), BOT);
    const { sent } = openLocal(window); // opened on the window: nothing has armed Willow's part
    await vi.advanceTimersByTimeAsync(3_000 + 1_200);
    expect(sent).toEqual(accepted(BOT, finalBlowPlan(window, BOT)!.actions));
    expect(warn).toHaveBeenCalledWith('[SanityCheck] Final-blow window with nothing driving Willow — restarting its flow');
    warn.mockRestore();
  });
});

describe('W2: Willow at zero', () => {
  it('after its think delay Willow plays chooseFinalBlow\'s plan whole, and the stack loop takes over and passes for it', async () => {
    vi.mocked(chooseFinalBlow).mockImplementation((s, uid) => finalBlowPlan(s, uid));
    const window = openWindow(botAtZero(localGame(BOT)), BOT);
    const plan = finalBlowPlan(window, BOT)!;
    expect(plan.actions).toEqual([
      { t: 'sacrificeLandscape', cardId: 'c9200' },
      { t: 'playCard', cardId: 'c9300', target: 'opponent' },
    ]);
    const { lc, el, sent, arrive } = openLocal(localGame(BOT));
    arrive(window);
    expect(q(el, '#final-blow-info')!.textContent).toBe('ScapeBot is at 0 WP: final blow?');
    await vi.advanceTimersByTimeAsync(1_199);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(accepted(BOT, plan.actions));
    expect(vi.mocked(chooseFinalBlow)).toHaveBeenCalledTimes(1);
    expect(q(el, '.stack-popup')).not.toBeNull();

    // The stack loop passes for Willow over its own blow (on this branch once the
    // player has passed back; under E6 Willow keeps priority and passes at once).
    if (lc.state.priorityPlayer === HUMAN) click(q(el, '#btn-pass-in-stack'));
    await vi.advanceTimersByTimeAsync(1_200);
    expect(moves(sent, BOT).slice(plan.actions.length)).toEqual([{ t: 'passPriority' }]);
    expect(vi.mocked(chooseFinalBlow)).toHaveBeenCalledTimes(1);
  });

  it('its strike clock stays on show when its window opens from the stack loop (the player\'s closing pass resolves the stack)', async () => {
    vi.mocked(chooseFinalBlow).mockImplementation((s, uid) => finalBlowPlan(s, uid));
    // The player's Ignite at Willow on the stack, Willow to answer (5 WP: the Ignite leaves 3).
    let s = setSide(localGame(HUMAN), HUMAN, { wp: 3, lands: [], hand: cards('ignite', HUMAN, 1, 9100) });
    s = setSide(s, BOT, { wp: 5, lands: cards('landscape', BOT, 1, 9200), hand: cards('ignite', BOT, 1, 9300) });
    const start: GameState = { ...cast(s, HUMAN, 'c9100'), priorityPlayer: BOT };
    const { lc, el, sent, arrive } = openLocal(localGame(HUMAN));
    // Stands in for the engine: the player's closing pass resolves the Ignite, Willow
    // has hit zero and its window opens.
    engine.after = (next, by, action) => (by === HUMAN && action.t === 'passPriority' && next.stack.length === 0
      ? openWindow(setSide(next, BOT, { wp: 0 }), BOT)
      : null);
    arrive(start);

    await vi.advanceTimersByTimeAsync(1_200); // Willow passes over the Ignite
    expect(lc.state.priorityPlayer).toBe(HUMAN);
    click(q(el, '#btn-pass-in-stack'));
    await settle(); // the stack loop resolves the stack into Willow's window and ends
    expect(lc.state.finalBlow).toEqual({ uid: BOT, both: false });
    expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 2s · bot');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 1s · bot');
    await vi.advanceTimersByTimeAsync(200);
    expect(moves(sent, BOT)).toEqual([
      { t: 'passPriority' },
      { t: 'sacrificeLandscape', cardId: 'c9200' },
      { t: 'playCard', cardId: 'c9300', target: 'opponent' },
    ]);
  });

  it('no plan: after its think delay Willow passes, which declines (and its turn does not run)', async () => {
    const { sent, arrive } = openLocal(localGame(BOT));
    arrive(openWindow(botAtZero(localGame(BOT)), BOT));
    await vi.advanceTimersByTimeAsync(1_199);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(accepted(BOT, [{ t: 'passPriority' }]));
  });

  it('over the player\'s answer in its own window, Willow asks chooseFinalBlow again and plays its plan, so its card is last', async () => {
    vi.mocked(chooseFinalBlow).mockImplementation((s, uid) => finalBlowPlan(s, uid));
    // Willow's Ignite at the player, then the player's answer on top.
    let s = setSide(localGame(HUMAN), BOT, { wp: 1, lands: cards('landscape', BOT, 1, 9200), hand: cards('ignite', BOT, 2, 9300) });
    s = setSide(s, HUMAN, { wp: 3, lands: [], hand: cards('ignite', HUMAN, 1, 9100) });
    s = cast(cast(s, BOT, 'c9300'), HUMAN, 'c9100');
    const window = { ...openWindow(s, BOT), priorityPlayer: BOT };
    const plan = finalBlowPlan(window, BOT)!;
    expect(plan.actions).toEqual([
      { t: 'sacrificeLandscape', cardId: 'c9200' },
      { t: 'playCard', cardId: 'c9301', target: 'opponent' },
    ]);
    const { sent, arrive } = openLocal(localGame(HUMAN));
    arrive(window);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(sent).toEqual(accepted(BOT, plan.actions));
    expect(vi.mocked(chooseFinalBlow)).toHaveBeenCalledWith(expect.objectContaining({ finalBlow: { uid: BOT, both: false } }), BOT);
  });
});

describe('W3: Willow facing the player\'s final blow', () => {
  /** The player's window: their Ignite at Willow on the stack, Willow holding priority over it. */
  function overPlayersBlow(bot: { wp: number; lands?: CardInstance[]; hand: CardInstance[] }): GameState {
    let s = setSide(localGame(HUMAN), HUMAN, { wp: 1, lands: [], hand: cards('ignite', HUMAN, 1, 9100) });
    s = setSide(s, BOT, { wp: bot.wp, lands: bot.lands ?? [], hand: bot.hand });
    return { ...openWindow(cast(s, HUMAN, 'c9100'), HUMAN), priorityPlayer: BOT };
  }

  it('botTryRespond asks answerFinalBlow before any Cancel, and plays the answer\'s moves', async () => {
    vi.mocked(answerFinalBlow).mockImplementation((s, uid) => cheapestBlows(s, uid, { needed: 0, harvestOnlyBelow1: true, maxCasts: 1 }));
    const window = overPlayersBlow({ wp: 2, hand: [...cards('ignite', BOT, 1, 9300), ...cards('cancel', BOT, 1, 9310)] });
    const { sent, arrive } = openLocal(localGame(HUMAN));
    arrive(window);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(vi.mocked(answerFinalBlow)).toHaveBeenCalledWith(window, BOT);
    expect(sent).toEqual(accepted(BOT, [{ t: 'playCard', cardId: 'c9300', target: 'opponent' }]));
  });

  it('no answer: Willow passes, even holding a Cancel it could pay for (Cancel is no answer to a final blow)', async () => {
    const { sent, arrive } = openLocal(localGame(HUMAN));
    arrive(overPlayersBlow({ wp: 3, hand: cards('cancel', BOT, 1, 9310) }));
    await vi.advanceTimersByTimeAsync(1_200);
    expect(sent).toEqual(accepted(BOT, [{ t: 'passPriority' }]));
  });
});

// ── U4: a local end ───────────────────────────────────────────────────────

describe('U4: nothing is drawn over a local result', () => {
  /** Every layer drawn after the result's overlay: how it comes up, and where it shows. */
  const LAYERS: Array<{ name: string; state?: (s: GameState) => GameState; open?: (el: HTMLElement) => void; sel: string }> = [
    { name: 'the graveyard', open: (el) => click(q(el, '#btn-my-yard')), sel: '#graveyard-overlay' },
    { name: 'the Rituals menu', open: (el) => click(q(el, '#btn-rituals')), sel: '#ritual-modal-overlay' },
    { name: 'the settings', open: (el) => click(q(el, '#btn-settings')), sel: '#settings-overlay' },
    { name: 'the breakpoint picker', open: (el) => click(q(el, '#btn-stop-auto')), sel: '#breakpoint-picker-overlay' },
    {
      name: 'the breakpoint hit',
      open: (el) => {
        click(q(el, '#btn-stop-auto'));
        click(q(el, '.bp-phase-btn[data-phase="play2"]'));
        click(q(el, '#btn-next-phase')); // play 1 → play 2 (no attackers: combat is skipped)
      },
      sel: '#breakpoint-hit-overlay',
    },
    {
      name: 'the pause',
      open: (el) => {
        click(q(el, '#btn-settings'));
        click(q(el, '#btn-settings-pause'));
      },
      sel: '#pause-overlay',
    },
    {
      name: 'the stack popup',
      state: (s) => cast(setSide(s, HUMAN, { hand: cards('ignite', HUMAN, 1, 9100) }), HUMAN, 'c9100'),
      sel: '.stack-popup',
    },
    { name: 'the ritual-zone popup', state: (s) => withPlayer(s, HUMAN, (ps) => ({ ...ps, ritualZone: cards('landscape', HUMAN, 1, 9400) })), sel: '.ritual-zone-popup' },
    { name: 'Grow\'s new Ancient', state: (s) => withPlayer(s, HUMAN, (ps) => ({ ...ps, needsNewAncient: true })), sel: '#ancient-choice-overlay' },
    { name: 'a ritual target', state: (s) => ({ ...s, pendingRitualTarget: { ritualName: 'Flock Control', uid: HUMAN } }), sel: '#ritual-target-overlay' },
    { name: 'the damage choice', state: (s) => ({ ...s, pendingDamageChoice: true }), sel: '#damage-choice-overlay' },
    { name: 'the final-blow popup', state: () => humanWindow(), sel: '#final-blow-overlay' },
  ];

  for (const layer of LAYERS) {
    it(`${layer.name}, up when the game ends: closed, the win overlay alone, and its Return to Lobby works`, () => {
      const start = localGame(HUMAN);
      const { lc, el } = openLocal(layer.state ? layer.state(start) : start);
      layer.open?.(el);
      expect(q(el, layer.sel), `${layer.name} before the end`).not.toBeNull();

      lc.actNow({ t: 'concede' }); // stands in for Willow's winning move
      expect(lc.state.winner).toBe(BOT);
      expect(q(el, layer.sel)).toBeNull();
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(q(el, '.stack-popup')).toBeNull();
      expect(q(el, '.ritual-zone-popup')).toBeNull();
      click(q(el, '#win-overlay #btn-back-lobby'));
      expect(navs).toEqual(['lobby']);
    });
  }

  it('guard: the end of a game does not cancel Willow\'s delay() timers, so its turn loop still runs to its end', async () => {
    const start = setSide(localGame(BOT), BOT, { hand: [] });
    const { lc, el, arrive } = openLocal(start);
    arrive(start); // Willow's turn loop starts 600 ms later
    await vi.advanceTimersByTimeAsync(700); // ... and waits on its first delay()
    expect(q(el, '.bot-thinking')).not.toBeNull();
    lc.actNow({ t: 'concede' });
    expect(lc.state.winner).toBe(BOT);
    expect(q(el, '.bot-thinking')).not.toBeNull(); // the loop is still in its delay()
    await vi.advanceTimersByTimeAsync(5_000);
    expect(q(el, '.bot-thinking')).toBeNull();
  });
});

// ── U5, U6 ────────────────────────────────────────────────────────────────

describe('U5: the fifth Field of Imagination use needs at least 1 WP', () => {
  /** The player's play 1 with Field of Imagination, used `uses` times, at `wp` WP. */
  const imagination = (uses: number, wp: number): GameState =>
    ({ ...setSide(localGame(HUMAN, 'field_of_imagination'), HUMAN, { wp }), p1FieldOfImaginationSacCount: uses });
  const ancient = (el: HTMLElement) => q(el, '.player-area .card[data-def="field_of_imagination"]');

  it('below 1 WP the double-click does not send the fifth use, and a toast says why', () => {
    const { el, sent } = openLocal(imagination(4, 0));
    doubleClick(ancient(el));
    expect(sent).toEqual([]);
    expect(q(el, '#notice-toast .ritual-toast-msg')!.textContent).toBe('You need at least 1 WP for the fifth Field of Imagination.');
  });

  it('guard: at 1 WP the fifth use is sent, and wins', () => {
    const { lc, el, sent } = openLocal(imagination(4, 1));
    doubleClick(ancient(el));
    expect(sent).toEqual(accepted(HUMAN, [{ t: 'useAncient' }]));
    expect([lc.state.winner, lc.state.endReason]).toEqual([HUMAN, 'imagination']);
  });

  it('guard: uses one to four are sent below 1 WP as before', () => {
    const { el, sent } = openLocal(imagination(3, 0));
    doubleClick(ancient(el));
    expect(moves(sent, HUMAN)).toEqual([{ t: 'useAncient' }]);
  });
});

describe('U6: the Rituals menu', () => {
  it('states the FINAL BLOW rule', () => {
    const { el } = openLocal(localGame(HUMAN));
    click(q(el, '#btn-rituals'));
    expect(q(el, '#ritual-modal-overlay')!.textContent).toContain(
      'FINAL BLOW: at 0 WP, one last strike if you can; both below 1 → last card on the stack wins',
    );
  });
});
