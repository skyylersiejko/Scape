// @vitest-environment happy-dom
// FINAL BLOW on the game screen: the owner's rules for 0 WP (Thu 3 Dec 2026),
// zero-WP plan U1-U6 and W1, with the wiring of W2 and W3.
//
// Most tests here were written before the engine rules that open, gate and
// decide a window (zw-engine) and Willow's two decisions (zw-willow) were
// merged, so they build their windows by hand (`state.finalBlow`, as the
// engine sets it) and check what the screen draws and which moves it sends:
//  - a mock of the reducer stands in for the engine where a window has to open
//    in the middle of play: `arrive` makes a staged state the result of the
//    next move, and `engine.after` rewrites the result of one matching move;
//  - Willow's chooseFinalBlow and answerFinalBlow are mocks (null, like the
//    stubs, unless a test gives them a plan).
// Each of them sends only moves that are legal both before the merge and under
// the plan's rules (R1, E6), so they keep their meaning with the engine merged;
// where a comment speaks of "this branch", it means the branch before the merge.
// The last section ("with the real engine and Willow") uses no stand-ins.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { WillowAI, answerFinalBlow, chooseFinalBlow } from '../../src/game/ai';
import { createInitialGameState, makeInstance, playCard } from '../../src/game/engine';
import { cheapestBlows, finalBlowPlan } from '../../src/game/finalBlow';
import { computeDeadline } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { LocalBotController } from '../../src/match/LocalBotController';
import { BotGameScreen } from '../../src/screens/BotGameScreen';
import { BOT, DESKTOP, FakeOnlineController, HUMAN, PASS_BUTTON, PHONE, SEED, T, genesis, mount, user, windowSize, withPlayer } from '../match/local/fakes';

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
  windowSize(DESKTOP);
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

  it('not for the other player: Willow\'s window shows the player the info line "Willow is at 0 WP: final blow?" instead', () => {
    const { el, arrive } = openLocal(localGame(HUMAN));
    arrive(openWindow(botAtZero(localGame(HUMAN)), BOT));
    expect(overlays(el)).toEqual([]);
    expect(q(el, '#final-blow-info')!.textContent).toBe('Willow is at 0 WP: final blow?');
  });

  it('Space does nothing while the popup is up (an overlay: hasOpenModal)', () => {
    const { sent, arrive } = openLocal(localGame(HUMAN));
    arrive(humanWindow());
    space();
    expect(sent).toEqual([]);
  });

  // On a window's empty stack only the striker passes (its decline). The other
  // player has no pass to make there, in any step: its Space sends nothing.
  for (const [turn, phase, combatStep] of [
    [HUMAN, 'play1', 'none'], [BOT, 'play1', 'none'], [HUMAN, 'combat', 'pre-damage'], [BOT, 'combat', 'blocks'],
  ] as const) {
    it(`the player's Space sends nothing in Willow's window on its empty stack (${turn === HUMAN ? 'the player\'s' : 'Willow\'s'} turn, ${combatStep === 'none' ? phase : combatStep}); Willow then strikes as usual`, async () => {
      vi.mocked(chooseFinalBlow).mockImplementation((s, uid) => finalBlowPlan(s, uid));
      const window: GameState = { ...openWindow(botAtZero(localGame(turn)), BOT), phase, combatStep };
      const { el, sent, arrive } = openLocal(localGame(turn));
      arrive(window);
      space();
      await settle();
      expect(sent).toEqual([]);
      expect(q(el, '#notice-toast')).toBeNull();
      await vi.advanceTimersByTimeAsync(1_200);
      expect(sent).toEqual(accepted(BOT, finalBlowPlan(window, BOT)!.actions));
    });
  }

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
    expect(q(el, PASS_BUTTON)).not.toBeNull();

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
    expect(q(el, PASS_BUTTON)).not.toBeNull();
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
    expect(q(el, PASS_BUTTON)).not.toBeNull();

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

        it('the other player\'s Space sends nothing: only the striker passes on the window\'s empty stack (no refused pass, no toast)', async () => {
          const { ctl, el } = openOnline(onlineWindow(striker, turn), other(striker));
          space();
          await settle();
          expect(ctl.acts).toEqual([]);
          expect(q(el, '#notice-toast')).toBeNull();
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

  /** Test setup: the same window in the combat blocks step instead (its turn player attacks, the other defends), with its deadline. */
  function atBlocks(s: GameState): GameState {
    const b: GameState = { ...s, phase: 'combat', combatStep: 'blocks' };
    return { ...b, deadline: computeDeadline(b, { now: Date.now(), online: true }) };
  }

  // Online a window can open at blocks: a defender's spell that resolves there can
  // take the attacker to zero, and the step stays blocks. The defender's pass at
  // blocks ends the step, so Space sent one for the defender in the attacker's
  // window too, which the reducer refused with a toast ("nobody can respond to a
  // final blow until its striker passes").
  for (const striker of [A, B]) {
    for (const attacker of [striker, other(striker)]) {
      it(`at blocks, ${striker === A ? 'player 1' : 'player 2'} strikes as the ${attacker === striker ? 'attacker' : 'defender'}: the other player's Space sends nothing (no refused pass, no toast)`, async () => {
        const { ctl, el } = openOnline(atBlocks(onlineWindow(striker, attacker)), other(striker));
        expect(q(el, '.action-bar')).toBeNull();
        space();
        await settle();
        expect(ctl.acts).toEqual([]);
        expect(q(el, '#notice-toast')).toBeNull();
      });
    }
  }

  it('guard: at blocks the striker\'s Space over its blow passes, then the defender\'s, now holding priority: the window\'s stack resolves', async () => {
    const s = atBlocks(onlineWindow(A, A));
    const striker = openOnline(s, A);
    click(q(striker.el, '#final-blow-strike'));
    await settle();
    expect(striker.ctl.state.priorityPlayer).toBe(A); // E6: the striker keeps priority over its blow
    space();
    await settle();
    expect(striker.ctl.acts).toEqual([...finalBlowPlan(s, A)!.actions, { t: 'passPriority' }]);
    expect(striker.ctl.state.priorityPlayer).toBe(B);

    screen!.destroy();
    const defender = openOnline(striker.ctl.state, B);
    space();
    await settle();
    expect(defender.ctl.acts).toEqual([{ t: 'passPriority' }]);
    expect([defender.ctl.state.winner, defender.ctl.state.endReason]).toEqual([A, 'finalBlow']);
    expect(q(defender.el, '#notice-toast')).toBeNull();
  });

  /** Test setup through the reducer (online rules): `by`'s moves from `s`, each one accepted (the reducer sets each deadline). */
  function moved(s: GameState, by: string, actions: GameAction[]): GameState {
    for (const action of actions) {
      const r = applyAction(s, by, action, { now: Date.now(), online: true });
      if (!r.ok) throw new Error(`test setup: ${by}'s ${action.t} was refused: ${r.reason}`);
      s = r.state;
    }
    return s;
  }

  /**
   * The window at blocks (`attacker`'s attack) with `striker`'s blow on the stack:
   * finalBlowPlan's moves (harvest, Ignite the other player) through the reducer, so
   * the striker holds priority over its blow (E6). `racer`: the other player's hand.
   */
  function blowAtBlocks(striker: string, attacker: string, racer: CardInstance[] = []): GameState {
    const s = setSide(atBlocks(onlineWindow(striker, attacker)), other(striker), { hand: racer });
    return moved(s, striker, finalBlowPlan(s, striker)!.actions);
  }

  // With blows on a window's stack only the priority holder passes. The defender's
  // Space sent the pass that ends the blocks step outside a window whoever held
  // priority, which the reducer refused with a toast: "nobody can respond to a final
  // blow until its striker passes" while the striker holds priority over its blow
  // (E6), and "you do not hold priority" for a defending striker that has passed.
  for (const striker of [A, B]) {
    it(`at blocks, ${striker === A ? 'player 1' : 'player 2'} strikes as the attacker: the defender's Space sends nothing while the striker holds priority over its blow (E6), no refused pass, no toast; once the striker passes, its Space passes and the window's stack resolves: the striker wins by FINAL BLOW`, async () => {
      const { ctl, el } = openOnline(blowAtBlocks(striker, striker), other(striker));
      expect([ctl.state.combatStep, ctl.state.stack.length, ctl.state.priorityPlayer]).toEqual(['blocks', 1, striker]);
      space();
      await settle();
      expect(ctl.acts).toEqual([]);
      expect(q(el, '#notice-toast')).toBeNull();

      expect(ctl.arrive(striker, { t: 'passPriority' }).ok).toBe(true);
      await settle();
      expect(ctl.state.priorityPlayer).toBe(other(striker));
      space();
      await settle();
      expect(ctl.acts).toEqual([{ t: 'passPriority' }]);
      expect([ctl.state.winner, ctl.state.endReason]).toEqual([striker, 'finalBlow']);
      expect(q(el, '#notice-toast')).toBeNull();
    });

    it(`at blocks, ${striker === A ? 'player 1' : 'player 2'} strikes as the defender: its Space over its blow passes (E6); then, while the attacker holds priority, its Space sends nothing, no refused pass, no toast; the attacker passes: the striker wins by FINAL BLOW`, async () => {
      const { ctl, el } = openOnline(blowAtBlocks(striker, other(striker)), striker);
      expect([ctl.state.combatStep, ctl.state.stack.length, ctl.state.priorityPlayer]).toEqual(['blocks', 1, striker]);
      space();
      await settle();
      expect(ctl.acts).toEqual([{ t: 'passPriority' }]);
      expect(ctl.state.priorityPlayer).toBe(other(striker));
      space();
      await settle();
      expect(ctl.acts).toEqual([{ t: 'passPriority' }]);
      expect(q(el, '#notice-toast')).toBeNull();

      expect(ctl.arrive(other(striker), { t: 'passPriority' }).ok).toBe(true);
      await settle();
      expect([ctl.state.winner, ctl.state.endReason]).toEqual([striker, 'finalBlow']);
    });
  }

  // With blows on a window's stack the action bar offered the defender Done Blocking
  // all the same. Its finishBlocks is refused there (R1), with a toast: "nobody can
  // respond to a final blow until its striker passes" or "answer a final blow only
  // with an Ignite or Spike at its striker, or pass" for the other player, "you are
  // below 1 WP: only a final blow" for a defending striker.
  for (const striker of [A, B]) {
    for (const attacker of [striker, other(striker)]) {
      const defender = other(attacker);
      it(`at blocks, ${striker === A ? 'player 1' : 'player 2'} strikes as the ${attacker === striker ? 'attacker' : 'defender'}, its blow on the stack: no Done Blocking for the defender, ${defender === striker ? 'the striker' : 'the other player'}, whoever holds priority; the action bar's Pass Priority and the stack popup's Pass go to the priority holder`, () => {
        const struck = blowAtBlocks(striker, attacker);
        // The wide board has one Pass button, between the two sides; a phone has the stack popup's too.
        for (const [size, both] of [[DESKTOP, ['#btn-pass-priority']], [PHONE, ['#btn-pass-priority', '#btn-pass-in-stack']]] as const) {
          windowSize(size);
          const passes = (el: HTMLElement) => ['#btn-pass-priority', '#btn-pass-in-stack'].filter((sel) => q(el, sel));
          const holding = openOnline(struck, defender);
          expect(holding.ctl.state.priorityPlayer).toBe(striker);
          expect(q(holding.el, '#btn-done-blocks')).toBeNull();
          expect(passes(holding.el)).toEqual(defender === striker ? both : []);

          screen!.destroy();
          const passed = openOnline(moved(struck, striker, [{ t: 'passPriority' }]), defender);
          expect(passed.ctl.state.priorityPlayer).toBe(other(striker));
          expect(q(passed.el, '#btn-done-blocks')).toBeNull();
          expect(passes(passed.el)).toEqual(defender !== striker ? both : []);
          screen!.destroy();
        }
      });
    }

    it(`at blocks, ${striker === A ? 'player 1' : 'player 2'} strikes as the attacker and passes: the defender, holding priority over the blow, has no Done Blocking and races with an Ignite from the board; the striker passes, and the defender's Space passes: its card is last and wins by FINAL BLOW`, async () => {
      const defender = other(striker);
      const s = moved(blowAtBlocks(striker, striker, cards('ignite', defender, 1, 9400)), striker, [{ t: 'passPriority' }]);
      const { ctl, el } = openOnline(s, defender);
      expect(ctl.state.priorityPlayer).toBe(defender);
      expect(q(el, '#btn-done-blocks')).toBeNull();
      expect(q(el, PASS_BUTTON)).not.toBeNull();
      click(q(el, '#hand-cards .hand-card[data-id="c9400"]'));
      click(q(el, '#target-overlay .btn-target[data-target="opponent"]'));
      await settle();
      expect(ctl.state.stack.map((e) => e.cardInstanceId)).toEqual(['c9100', 'c9400']);
      expect(ctl.state.priorityPlayer).toBe(striker);

      expect(ctl.arrive(striker, { t: 'passPriority' }).ok).toBe(true);
      await settle();
      expect(ctl.state.priorityPlayer).toBe(defender);
      expect(q(el, '#btn-done-blocks')).toBeNull();
      space();
      await settle();
      expect(ctl.acts).toEqual([{ t: 'playCard', cardId: 'c9400', target: 'opponent' }, { t: 'passPriority' }]);
      expect([ctl.state.winner, ctl.state.endReason]).toEqual([defender, 'finalBlow']);
      expect(q(el, '#notice-toast')).toBeNull();
    });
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
    expect(q(racer.el, PASS_BUTTON)).not.toBeNull();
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
    (screen as unknown as { driver: { startPlayerInactivityTimer(): void } }).driver.startPlayerInactivityTimer();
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
    click(q(el, PASS_BUTTON));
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
    expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 1s · Willow'); // the strike's clock, left alone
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
    expect(q(el, '#final-blow-info')!.textContent).toBe('Willow is at 0 WP: final blow?');
    await vi.advanceTimersByTimeAsync(1_199);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(accepted(BOT, plan.actions));
    expect(vi.mocked(chooseFinalBlow)).toHaveBeenCalledTimes(1);
    expect(q(el, '.stack-popup')).not.toBeNull();

    // The stack loop passes for Willow over its own blow (on this branch once the
    // player has passed back; under E6 Willow keeps priority and passes at once).
    if (lc.state.priorityPlayer === HUMAN) click(q(el, PASS_BUTTON));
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
    click(q(el, PASS_BUTTON));
    await settle(); // the stack loop resolves the stack into Willow's window and ends
    expect(lc.state.finalBlow).toEqual({ uid: BOT, both: false });
    expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 2s · Willow');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 1s · Willow');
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
  const LAYERS: Array<{ name: string; state?: (s: GameState) => GameState; open?: (el: HTMLElement) => void; sel: string; size?: typeof PHONE }> = [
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
    { name: 'the ritual-zone popup', state: (s) => withPlayer(s, HUMAN, (ps) => ({ ...ps, ritualZone: cards('landscape', HUMAN, 1, 9400) })), sel: '.ritual-zone-popup', size: PHONE },
    { name: 'Grow\'s new Ancient', state: (s) => withPlayer(s, HUMAN, (ps) => ({ ...ps, needsNewAncient: true })), sel: '#ancient-choice-overlay' },
    { name: 'a ritual target', state: (s) => ({ ...s, pendingRitualTarget: { ritualName: 'Flock Control', uid: HUMAN } }), sel: '#ritual-target-overlay' },
    { name: 'the damage choice', state: (s) => ({ ...s, pendingDamageChoice: true }), sel: '#damage-choice-overlay' },
    { name: 'the final-blow popup', state: () => humanWindow(), sel: '#final-blow-overlay' },
  ];

  for (const layer of LAYERS) {
    it(`${layer.name}, up when the game ends: closed, the win overlay alone, and its Return to Lobby works`, () => {
      if (layer.size) windowSize(layer.size);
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
    windowSize(PHONE); // its board says "Willow is thinking" under the result too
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

// ── With the real engine and Willow ───────────────────────────────────────
//
// zw-engine and zw-willow are merged, so these games use no stand-ins:
// `engine.next` and `engine.after` stay null (every move goes through the real
// reducer) and chooseFinalBlow and answerFinalBlow are Willow's real decisions.
// The engine opens every window. Each game starts before anyone is at zero,
// except 'opened at pre-damage on its own turn' under 'Willow at zero': as test
// setup, Willow starts that game at 0 WP on its own turn, and the engine opens
// its window when the player's Ignite hits it.

describe('with the real engine and Willow', () => {
  beforeEach(async () => {
    const real = await vi.importActual<typeof import('../../src/game/ai')>('../../src/game/ai');
    vi.mocked(chooseFinalBlow).mockImplementation(real.chooseFinalBlow);
    vi.mocked(answerFinalBlow).mockImplementation(real.answerFinalBlow);
  });

  /** The player casts its hand card `cardId` at Willow from the board: the card, then the target picker. */
  const castAtWillow = (el: HTMLElement, cardId: string) => {
    click(q(el, `#hand-cards .hand-card[data-id="${cardId}"]`));
    click(q(el, '#target-overlay .btn-target[data-target="opponent"]'));
  };
  const lastLog = (s: GameState) => s.log[s.log.length - 1];
  const refused = (sent: Sent[]) => sent.filter((m) => !m.ok);
  const result = (s: GameState) => [s.winner, s.endReason];
  /** Test setup: `uid`'s deck. */
  const withDeck = (s: GameState, uid: string, deck: CardInstance[]) => withPlayer(s, uid, (ps) => ({ ...ps, deck }));
  /** What Willow records for its learning from here on (W5: nothing of its final-blow decisions). */
  function willowRecords() {
    const spy = vi.spyOn(WillowAI.prototype, 'recordBotAction');
    onTestFinished(() => spy.mockRestore());
    return spy;
  }

  /** Run the clock in 100 ms steps until `done()` holds, for at most `ms`. */
  async function until(done: () => boolean, ms: number, what: string): Promise<void> {
    for (let t = 0; t < ms && !done(); t += 100) await vi.advanceTimersByTimeAsync(100);
    expect(done(), what).toBe(true);
  }

  /**
   * The player's play 1, nobody at zero yet: the player at 1 WP with one
   * landscape (c9000) and two Ignites (c9100, c9101); Willow at 3 WP with
   * `botHand`, no landscapes and an empty deck. The player's Ignite at Willow
   * takes its last WP (paying is not hitting zero); once it resolves, Willow is
   * at 1 and the player at 0 on an empty stack: the player hits zero, and its
   * window opens (harvest the landscape, Ignite Willow).
   */
  function lastWpIgnite(botHand: CardInstance[] = []): GameState {
    const s = setSide(localGame(HUMAN), HUMAN, { wp: 1, lands: cards('landscape', HUMAN, 1, 9000), hand: cards('ignite', HUMAN, 2, 9100) });
    return withDeck(setSide(s, BOT, { wp: 3, lands: [], hand: botHand }), BOT, []);
  }

  /** From the board: the player's last-WP Ignite c9100 at Willow; Willow passes over it, the player passes, it resolves. */
  async function castIntoOwnWindow(el: HTMLElement): Promise<void> {
    castAtWillow(el, 'c9100');
    await vi.advanceTimersByTimeAsync(1_200); // Willow passes over the Ignite
    click(q(el, PASS_BUTTON));
    await settle();
  }

  /**
   * The player's play 1, to be ended at once: the player at 2 WP with one
   * landscape (c9000) and one Ignite (c9100), no beings; Willow at `botWp` WP
   * with one Ignite (c9300), no landscapes and an empty deck. On its turn
   * Willow casts the Ignite at the player, which takes the player to 0.
   */
  function willowsIgniteNext(botWp: number): GameState {
    const s = setSide(localGame(HUMAN), HUMAN, { wp: 2, lands: cards('landscape', HUMAN, 1, 9000), hand: cards('ignite', HUMAN, 1, 9100) });
    return withDeck(setSide(s, BOT, { wp: botWp, lands: [], hand: cards('ignite', BOT, 1, 9300) }), BOT, []);
  }

  /** From the board: End Turn; Willow's turn casts its Ignite at the player; the player passes, Willow passes, it resolves. */
  async function endTurnIntoWillowsIgnite(lc: LocalBotController, el: HTMLElement): Promise<void> {
    click(q(el, '#btn-end-turn'));
    await until(() => lc.state.currentTurn === BOT && lc.state.stack.length > 0 && !!q(el, PASS_BUTTON)
      && !q(el, '#turn-popup-overlay'), 10_000, 'Willow\'s Ignite on the stack, the player to pass');
    click(q(el, PASS_BUTTON));
    await vi.advanceTimersByTimeAsync(1_200); // Willow passes over its own Ignite: it resolves
  }

  /**
   * The player's play 1, nobody at zero yet: the player at 3 WP with one Ignite
   * (c9100) and no landscapes; Willow at 2 WP with one landscape (c9200) and
   * `botHand`. The player's Ignite takes Willow to 0: Willow hits zero.
   */
  function willowToZero(botHand: CardInstance[]): GameState {
    const s = setSide(localGame(HUMAN), HUMAN, { wp: 3, lands: [], hand: cards('ignite', HUMAN, 1, 9100) });
    return setSide(s, BOT, { wp: 2, lands: cards('landscape', BOT, 1, 9200), hand: botHand });
  }

  /**
   * The player's play 1: the player at `wp` WP with a Merfolk (c9400, power 2) and
   * `hand`; Willow at 2 WP with one landscape (c9200), one Ignite (c9300), no
   * beings and an empty deck.
   */
  function merfolkAttackNext(wp: number, hand: CardInstance[]): GameState {
    const s = setSide(localGame(HUMAN), HUMAN, { wp, lands: cards('merfolk', HUMAN, 1, 9400), hand });
    return withDeck(setSide(s, BOT, { wp: 2, lands: cards('landscape', BOT, 1, 9200), hand: cards('ignite', BOT, 1, 9300) }), BOT, []);
  }

  /** From the board: on to combat, the Merfolk attacks; Willow has no beings, so blocks are skipped and the player holds priority at pre-damage. */
  function attackWithMerfolk(lc: LocalBotController, el: HTMLElement): void {
    click(q(el, '#btn-next-phase')); // play 1 → combat
    click(q(el, '#btn-next-phase')); // → pre-combat
    click(q(el, '#btn-next-phase')); // → attackers
    click(q(el, '#my-being-zone .card[data-id="c9400"]'));
    click(q(el, '#btn-done-attackers')); // → pre-damage
    expect([lc.state.combatStep, lc.state.priorityPlayer]).toEqual(['pre-damage', HUMAN]);
  }

  /** The player's moves of attackWithMerfolk, as sent. */
  const MERFOLK_ATTACK: GameAction[] = [
    { t: 'advancePhase' }, { t: 'advancePhase' }, { t: 'advancePhase' },
    { t: 'declareAttackers', cardIds: ['c9400'], on: true },
    { t: 'advancePhase' },
  ];

  describe('the player\'s window on its own turn', () => {
    it('the popup and its 30 s wait, and no advancePhase meanwhile; the wait runs out: the decline ends the game, Willow wins by life', async () => {
      const { lc, el, sent } = openLocal(lastWpIgnite());
      await castIntoOwnWindow(el);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect(lastLog(lc.state)).toBe('⚡ guest_1 is at 0 WP and may strike a final blow.');
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '#final-blow-strike')!.textContent).toBe('Final blow: harvest 1, cast Ignite');
      expect(q(el, '.action-bar')).toBeNull();
      expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 30s · you');

      const before = sent.length;
      await vi.advanceTimersByTimeAsync(29_999);
      expect(sent.slice(before)).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent.slice(before)).toEqual(accepted(HUMAN, [{ t: 'claimTimeout' }]));
      expect(result(lc.state)).toEqual([BOT, 'life']);
      expect(lc.state.finalBlow).toBeUndefined();
      expect(lastLog(lc.state)).toBe('bot_opponent WINS!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(q(el, '#win-overlay .modal-title')!.textContent).toContain('DEFEAT');
      expect(q(el, '#priority-timer')!.textContent).toBe('');

      // Nothing runs on after the end.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent.slice(before)).toEqual(accepted(HUMAN, [{ t: 'claimTimeout' }]));
      expect(refused(sent)).toEqual([]);
    });

    it('"Accept defeat": the decline ends the game at once, Willow wins by life', async () => {
      const { lc, el, sent } = openLocal(lastWpIgnite());
      await castIntoOwnWindow(el);
      click(q(el, '#final-blow-decline'));
      expect(result(lc.state)).toEqual([BOT, 'life']);
      expect(lastLog(lc.state)).toBe('bot_opponent WINS!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('strike and pass; Willow has no answer and passes; the window\'s stack resolves: the player wins by FINAL BLOW, no stall', async () => {
      const { lc, el, sent } = openLocal(lastWpIgnite());
      await castIntoOwnWindow(el);
      const records = willowRecords();
      click(q(el, '#final-blow-strike'));
      await settle();
      expect(moves(sent, HUMAN).slice(-2)).toEqual([
        { t: 'sacrificeLandscape', cardId: 'c9000' },
        { t: 'playCard', cardId: 'c9101', target: 'opponent' },
      ]);
      // E6: the striker keeps priority over its blow.
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      expect(overlays(el)).toEqual([]);
      expect(q(el, '#final-blow-stack-line')!.textContent).toBe(FINAL_BLOW_LINE);

      space();
      await settle();
      expect(lc.state.priorityPlayer).toBe(BOT);
      await vi.advanceTimersByTimeAsync(1_200); // Willow: no answer, so it passes, and the stack resolves
      expect(moves(sent, BOT)).toEqual([{ t: 'passPriority' }, { t: 'passPriority' }]);
      expect(records).not.toHaveBeenCalled(); // no respond_pass recorded in the window (W5)
      expect(result(lc.state)).toEqual([HUMAN, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: guest_1 put the last card on the stack and wins!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(q(el, '#win-overlay .modal-title')!.textContent).toContain('VICTORY');
      expect(refused(sent)).toEqual([]);
    });

    it('strike and pass; Willow answers with its Ignite, priority comes back, the player passes: Willow put the last card and wins by FINAL BLOW', async () => {
      const { lc, el, sent } = openLocal(lastWpIgnite(cards('ignite', BOT, 1, 9300)));
      await castIntoOwnWindow(el);
      expect(moves(sent, BOT)).toEqual([{ t: 'passPriority' }]); // no answer before the window: Willow answers only with Cancel
      const records = willowRecords();
      click(q(el, '#final-blow-strike'));
      await settle();
      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow answers: the race
      expect(moves(sent, BOT).slice(1)).toEqual([{ t: 'playCard', cardId: 'c9300', target: 'opponent' }]);
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      expect(q(el, '#final-blow-stack-line')!.textContent).toBe(FINAL_BLOW_LINE);
      expect(q(el, PASS_BUTTON)).not.toBeNull();

      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow passes over its own answer: the stack resolves
      expect(moves(sent, BOT).slice(1)).toEqual([{ t: 'playCard', cardId: 'c9300', target: 'opponent' }, { t: 'passPriority' }]);
      expect(records).not.toHaveBeenCalled(); // the answer is a fixed rule, not recorded (W5)
      expect(result(lc.state)).toEqual([BOT, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: bot_opponent put the last card on the stack and wins!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('a last-WP Grow opens it with a new Ancient owed: the chooser waits; strike, Willow answers, a second blow from the board puts the player\'s card last and wins', async () => {
      // The player at 3 WP with one landscape, a Grow and two Ignites, a landscape on top of its deck; Willow at 2 WP with one Ignite.
      let s = setSide(localGame(HUMAN), HUMAN, {
        wp: 3, lands: cards('landscape', HUMAN, 1, 9000), hand: [...cards('grow', HUMAN, 1, 9050), ...cards('ignite', HUMAN, 2, 9100)],
      });
      s = withDeck(s, HUMAN, cards('landscape', HUMAN, 1, 9060));
      s = withDeck(setSide(s, BOT, { wp: 2, lands: [], hand: cards('ignite', BOT, 1, 9300) }), BOT, []);
      const { lc, el, sent } = openLocal(s);
      click(q(el, '#hand-cards .hand-card[data-id="c9050"]')); // Grow, with the last 3 WP
      await vi.advanceTimersByTimeAsync(1_200); // Willow passes
      click(q(el, PASS_BUTTON)); // Grow resolves: the player at 0 on an empty stack
      await settle();
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect(lc.state.p1State.needsNewAncient).toBe(true);
      expect(overlays(el)).toEqual(['final-blow-overlay']);

      click(q(el, '#final-blow-strike'));
      await settle();
      expect(overlays(el)).toEqual([]);
      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow answers
      expect(moves(sent, BOT).slice(-1)).toEqual([{ t: 'playCard', cardId: 'c9300', target: 'opponent' }]);
      expect(overlays(el)).toEqual([]);

      // The second blow from the board: harvest the other landscape, Ignite Willow again.
      const land = lc.state.p1State.battlefield.find((c) => c.defId === 'landscape')!;
      rightClick(q(el, `#my-landscapes .card[data-id="${land.id}"]`));
      castAtWillow(el, 'c9101');
      await settle();
      expect(moves(sent, HUMAN).slice(-2)).toEqual([
        { t: 'sacrificeLandscape', cardId: land.id },
        { t: 'playCard', cardId: 'c9101', target: 'opponent' },
      ]);
      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow has no card left: it passes, and the stack resolves
      expect(result(lc.state)).toEqual([HUMAN, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: guest_1 put the last card on the stack and wins!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('opened at pre-damage (the last-WP Ignite cast before damage): the popup, no "Pass Priority (before damage)"; "Accept defeat" declines, it is not a combat pass: no damage, Willow wins by life', async () => {
      // The player's Merfolk attacks; Willow has no beings, so blocks are skipped.
      const s = withPlayer(lastWpIgnite(), HUMAN, (ps) => ({ ...ps, battlefield: [...ps.battlefield, ...cards('merfolk', HUMAN, 1, 9400)] }));
      const { lc, el, sent } = openLocal(s);
      click(q(el, '#btn-next-phase')); // play 1 → combat
      click(q(el, '#btn-next-phase')); // → pre-combat
      click(q(el, '#btn-next-phase')); // → attackers
      click(q(el, '#my-being-zone .card[data-id="c9400"]'));
      click(q(el, '#btn-done-attackers')); // → pre-damage, the player holding priority
      expect([lc.state.combatStep, lc.state.priorityPlayer]).toEqual(['pre-damage', HUMAN]);
      expect(q(el, '#btn-pass-priority')!.textContent).toBe('⚡ Pass Priority (before damage)');

      await castIntoOwnWindow(el);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect([lc.state.phase, lc.state.combatStep, lc.state.priorityPlayer]).toEqual(['combat', 'pre-damage', HUMAN]);
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '.action-bar')).toBeNull();
      expect(q(el, '#btn-pass-priority')).toBeNull();
      await vi.advanceTimersByTimeAsync(5_000); // no auto-pass for Willow, nothing else runs
      expect(moves(sent, BOT)).toEqual([{ t: 'passPriority' }]);

      click(q(el, '#final-blow-decline'));
      expect(result(lc.state)).toEqual([BOT, 'life']);
      expect(lc.state.p2State.willPower).toBe(1); // the Ignite's 2, and no combat damage
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('opened by its own Study (twice the spell\'s cost in damage to its caster): the popup and its 30 s clock; strike, Willow has no answer and passes: the player wins by FINAL BLOW', async () => {
      // The player at 2 WP with two landscapes, an Ignite in hand and one in its yard; Willow at 2 WP with nothing.
      let s = setSide(localGame(HUMAN), HUMAN, { wp: 2, lands: cards('landscape', HUMAN, 2, 9000), hand: cards('ignite', HUMAN, 1, 9100) });
      s = withPlayer(s, HUMAN, (ps) => ({ ...ps, yard: cards('ignite', HUMAN, 1, 9150) }));
      s = withDeck(setSide(s, BOT, { wp: 2, lands: [], hand: [] }), BOT, []);
      const { lc, el, sent } = openLocal(s);
      click(q(el, '#btn-rituals'));
      click(q(el, '#btn-ritual-study'));
      const sacrifice = el.querySelector<HTMLInputElement>('#study-overlay .sac-card-cb[value="c9000"]');
      expect(sacrifice).not.toBeNull();
      sacrifice!.checked = true;
      click(q(el, '#btn-study-confirm')); // the yard's Ignite, for one landscape: 2 damage to the player
      await settle();
      expect(moves(sent, HUMAN)).toEqual([{ t: 'study', yardSpellId: 'c9150', sacrificeIds: ['c9000'] }]);
      expect(lc.state.p1State.willPower).toBe(0);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 30s · you');

      click(q(el, '#final-blow-strike'));
      await settle();
      click(q(el, PASS_BUTTON));
      await vi.advanceTimersByTimeAsync(1_200); // Willow has no answer and passes: the stack resolves
      expect(moves(sent, HUMAN).slice(1)).toEqual([
        { t: 'sacrificeLandscape', cardId: 'c9001' },
        { t: 'playCard', cardId: 'c9100', target: 'opponent' },
        { t: 'passPriority' },
      ]);
      expect(result(lc.state)).toEqual([HUMAN, 'finalBlow']);
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('opened by its own Evolve, paid with all its WP (no stack, so judged at once): the popup; the 30 s wait runs out and declines: Willow wins by life', async () => {
      // The player at 2 WP with three landscapes and an Ignite; Willow at 2 WP with nothing.
      const s = setSide(localGame(HUMAN), HUMAN, { wp: 2, lands: cards('landscape', HUMAN, 3, 9000), hand: cards('ignite', HUMAN, 1, 9100) });
      const { lc, el, sent } = openLocal(withDeck(setSide(s, BOT, { wp: 2, lands: [], hand: [] }), BOT, []));
      click(q(el, '#btn-rituals'));
      click(q(el, '#btn-ritual-evolve'));
      el.querySelector<HTMLInputElement>('#evolve-wp-input')!.value = '2';
      click(q(el, '#btn-evolve-confirm'));
      await settle();
      expect(moves(sent, HUMAN)).toEqual([{ t: 'evolve', wp: 2, landscapeId: 'c9000' }]);
      expect(lc.state.p1State.willPower).toBe(0);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect(overlays(el)).toEqual(['final-blow-overlay']);

      const before = sent.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sent.slice(before)).toEqual(accepted(HUMAN, [{ t: 'claimTimeout' }]));
      expect(result(lc.state)).toEqual([BOT, 'life']);
      expect(lastLog(lc.state)).toBe('bot_opponent WINS!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });
  });

  describe('the player\'s window on Willow\'s turn', () => {
    it('Willow\'s Ignite takes the player to 0: Willow\'s turn stops there and does not settle the player\'s wait; the player strikes at 29 s and wins', async () => {
      const { lc, el, sent } = openLocal(willowsIgniteNext(2));
      await endTurnIntoWillowsIgnite(lc, el);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect([lc.state.currentTurn, lc.state.phase]).toEqual([BOT, 'play1']);
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 30s · you');

      // The turn went no further (no advancePhase into combat) and did not end (no
      // turn popup); the player's wait runs on.
      const botMoves = moves(sent, BOT).length;
      await vi.advanceTimersByTimeAsync(29_000);
      expect(moves(sent, BOT).length).toBe(botMoves);
      expect([lc.state.currentTurn, lc.state.phase]).toEqual([BOT, 'play1']);
      expect(q(el, '#turn-popup-overlay')).toBeNull();
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 1s · you');

      click(q(el, '#final-blow-strike'));
      await settle();
      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow has no answer and passes
      expect(result(lc.state)).toEqual([HUMAN, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: guest_1 put the last card on the stack and wins!');
      expect([lc.state.currentTurn, lc.state.phase]).toEqual([BOT, 'play1']);
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('its 30 s wait runs out on Willow\'s turn: one claimTimeout, whose decline gives Willow the game by life; nothing is sent after the end; Return to Lobby works', async () => {
      const { lc, el, sent } = openLocal(willowsIgniteNext(2));
      await endTurnIntoWillowsIgnite(lc, el);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      const before = sent.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sent.slice(before)).toEqual(accepted(HUMAN, [{ t: 'claimTimeout' }]));
      expect(result(lc.state)).toEqual([BOT, 'life']);
      expect(lastLog(lc.state)).toBe('bot_opponent WINS!');

      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent.slice(before)).toEqual(accepted(HUMAN, [{ t: 'claimTimeout' }]));
      expect(overlays(el)).toEqual(['win-overlay']);
      click(q(el, '#win-overlay #btn-back-lobby'));
      expect(navs).toEqual(['lobby']);
    });

    it('both below 1 at once (Willow paid its last WP for that Ignite): the popup goes to the player, who did not put the last card; its decline gives Willow the game by the last card', async () => {
      const { lc, el, sent } = openLocal(willowsIgniteNext(1));
      await endTurnIntoWillowsIgnite(lc, el);
      expect([lc.state.p1State.willPower, lc.state.p2State.willPower]).toEqual([0, 0]);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: true });
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '#final-blow-strike')!.textContent).toBe('Final blow: harvest 1, cast Ignite');

      click(q(el, '#final-blow-decline'));
      expect(result(lc.state)).toEqual([BOT, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: bot_opponent put the last card on the stack and wins!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('both below 1 at once, and the player strikes: Willow, below 1 too, races with a harvest and an Ignite; both pass: Willow\'s card is last and wins by FINAL BLOW', async () => {
      // As willowsIgniteNext(1), and Willow also has one landscape (c9200) and a second Ignite (c9301).
      const { lc, el, sent } = openLocal(setSide(willowsIgniteNext(1), BOT, { lands: cards('landscape', BOT, 1, 9200), hand: cards('ignite', BOT, 2, 9300) }));
      await endTurnIntoWillowsIgnite(lc, el);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: true });
      expect(overlays(el)).toEqual(['final-blow-overlay']);

      click(q(el, '#final-blow-strike'));
      await settle();
      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow races: it harvests from 0 and Ignites the player
      expect(moves(sent, BOT).slice(-2)).toEqual([
        { t: 'sacrificeLandscape', cardId: 'c9200' },
        { t: 'playCard', cardId: 'c9301', target: 'opponent' },
      ]);
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow passes over its own answer: the stack resolves
      expect(result(lc.state)).toEqual([BOT, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: bot_opponent put the last card on the stack and wins!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('Willow\'s attack takes the player to 0: the turn stops after combat damage (no play 2 moves, no end of turn); the popup and wait; the player strikes and wins', async () => {
      // Willow at 2 WP with a Merfolk (power 2) ready to attack, an empty hand and deck;
      // the player at 2 WP with a landscape and an Ignite, and no beings to block with.
      let s = setSide(localGame(HUMAN), HUMAN, { wp: 2, lands: cards('landscape', HUMAN, 1, 9000), hand: cards('ignite', HUMAN, 1, 9100) });
      s = withDeck(setSide(s, BOT, { wp: 2, lands: cards('merfolk', BOT, 1, 9400), hand: [] }), BOT, []);
      const { lc, el, sent } = openLocal(s);
      click(q(el, '#btn-end-turn'));
      // Willow attacks with the Merfolk; at pre-damage Willow passes, then the player.
      await until(() => lc.state.combatStep === 'pre-damage' && lc.state.priorityPlayer === HUMAN && !!q(el, '#btn-pass-priority')
        && !q(el, '#turn-popup-overlay'), 10_000, 'the player\'s pass before damage');
      expect(lc.state.p2State.attackers).toEqual(['c9400']);
      click(q(el, '#btn-pass-priority'));
      await settle();
      expect(lc.state.p1State.willPower).toBe(0);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect([lc.state.currentTurn, lc.state.phase, lc.state.combatStep]).toEqual([BOT, 'play2', 'none']);
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 30s · you');

      const botMoves = moves(sent, BOT).length;
      await vi.advanceTimersByTimeAsync(29_000);
      expect(moves(sent, BOT).length).toBe(botMoves);
      expect([lc.state.currentTurn, lc.state.phase]).toEqual([BOT, 'play2']);
      expect(q(el, '#turn-popup-overlay')).toBeNull();
      expect(overlays(el)).toEqual(['final-blow-overlay']);

      click(q(el, '#final-blow-strike'));
      await settle();
      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow has no answer and passes
      expect(result(lc.state)).toEqual([HUMAN, 'finalBlow']);
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('a last-WP Ignite cast while blocking Willow\'s attack: the stack resolves into the player\'s window, still at blocks; the turn stops; the player strikes and wins, with no combat damage', async () => {
      // Willow at 3 WP with a Merfolk to attack, an empty hand and deck; the player at
      // 1 WP with an Insect that could block, a landscape and two Ignites.
      let s = setSide(localGame(HUMAN), HUMAN, {
        wp: 1, lands: [...cards('landscape', HUMAN, 1, 9000), ...cards('insect', HUMAN, 1, 9500)], hand: cards('ignite', HUMAN, 2, 9100),
      });
      s = withDeck(setSide(s, BOT, { wp: 3, lands: cards('merfolk', BOT, 1, 9400), hand: [] }), BOT, []);
      const { lc, el, sent } = openLocal(s);
      click(q(el, '#btn-end-turn'));
      await until(() => lc.state.combatStep === 'blocks' && !!q(el, '#btn-done-blocks') && !q(el, '#turn-popup-overlay'),
        10_000, 'the player\'s blocks step');
      expect(lc.state.p2State.attackers).toEqual(['c9400']);

      castAtWillow(el, 'c9100'); // instead of blocking: the last WP
      await until(() => lc.state.stack.length > 0 && lc.state.priorityPlayer === HUMAN && !!q(el, PASS_BUTTON),
        10_000, 'the player to pass over its Ignite');
      click(q(el, PASS_BUTTON));
      await settle();
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect([lc.state.currentTurn, lc.state.phase, lc.state.combatStep]).toEqual([BOT, 'combat', 'blocks']);
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '.action-bar')).toBeNull();

      const botMoves = moves(sent, BOT).length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(moves(sent, BOT).length).toBe(botMoves);
      click(q(el, '#final-blow-strike'));
      await settle();
      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow has no answer and passes
      expect(result(lc.state)).toEqual([HUMAN, 'finalBlow']);
      expect(lc.state.p1State.willPower).toBe(0); // no combat damage was dealt
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });
  });

  describe('Willow at zero', () => {
    it('strikes when it has a lethal blow: after its think delay it harvests and Ignites the player, keeps priority and passes; the player passes: Willow wins by FINAL BLOW', async () => {
      const { lc, el, sent } = openLocal(willowToZero(cards('ignite', BOT, 1, 9300)));
      castAtWillow(el, 'c9100');
      await vi.advanceTimersByTimeAsync(1_200); // Willow passes over the Ignite
      click(q(el, PASS_BUTTON)); // it resolves: Willow 2 → 0
      await settle();
      expect(lc.state.finalBlow).toEqual({ uid: BOT, both: false });
      expect(lastLog(lc.state)).toBe('⚡ bot_opponent is at 0 WP and may strike a final blow.');
      expect(overlays(el)).toEqual([]);
      expect(q(el, '#final-blow-info')!.textContent).toBe('Willow is at 0 WP: final blow?');
      expect(q(el, '#priority-timer')!.textContent).toBe('⏱ 2s · Willow');
      const records = willowRecords();

      await vi.advanceTimersByTimeAsync(1_200); // Willow strikes
      expect(moves(sent, BOT).slice(1)).toEqual([
        { t: 'sacrificeLandscape', cardId: 'c9200' },
        { t: 'playCard', cardId: 'c9300', target: 'opponent' },
      ]);
      await vi.advanceTimersByTimeAsync(1_200); // Willow keeps priority (E6) and passes over its blow
      expect(moves(sent, BOT).slice(3)).toEqual([{ t: 'passPriority' }]);
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      click(q(el, PASS_BUTTON));
      await settle();
      expect(records).not.toHaveBeenCalled(); // the strike is a fixed rule, not recorded (W5)
      expect(result(lc.state)).toEqual([BOT, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: bot_opponent put the last card on the stack and wins!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(q(el, '#win-overlay .modal-title')!.textContent).toContain('DEFEAT');
      expect(refused(sent)).toEqual([]);
    });

    it('on its own turn: the player answers its Ignite with one that takes Willow to 0; its turn stops there, and it strikes with its second Ignite and wins', async () => {
      // Willow at 3 WP with a landscape, two Ignites and an empty deck; the player at 3 WP with one Ignite.
      let s = setSide(localGame(HUMAN), HUMAN, { wp: 3, lands: [], hand: cards('ignite', HUMAN, 1, 9100) });
      s = withDeck(setSide(s, BOT, { wp: 3, lands: cards('landscape', BOT, 1, 9200), hand: cards('ignite', BOT, 2, 9300) }), BOT, []);
      const { lc, el, sent } = openLocal(s);
      click(q(el, '#btn-end-turn'));
      await until(() => lc.state.currentTurn === BOT && lc.state.stack.length > 0 && !!q(el, PASS_BUTTON)
        && !q(el, '#turn-popup-overlay'), 10_000, 'Willow\'s Ignite on the stack, the player to answer');
      castAtWillow(el, 'c9100');
      await vi.advanceTimersByTimeAsync(1_200); // Willow passes over the answer
      click(q(el, PASS_BUTTON)); // it resolves first: Willow 2 → 0, and its own Ignite goes to the yard
      await settle();
      expect([lc.state.p1State.willPower, lc.state.p2State.willPower]).toEqual([2, 0]);
      expect(lc.state.finalBlow).toEqual({ uid: BOT, both: false });
      expect([lc.state.currentTurn, lc.state.phase]).toEqual([BOT, 'play1']);
      expect(q(el, '#final-blow-info')!.textContent).toBe('Willow is at 0 WP: final blow?');
      const before = moves(sent, BOT).length;

      await vi.advanceTimersByTimeAsync(1_200); // its strike: the turn's spell loop did not cast the second Ignite
      expect(moves(sent, BOT).slice(before)).toEqual([
        { t: 'sacrificeLandscape', cardId: 'c9200' },
        { t: 'playCard', cardId: 'c9301', target: 'opponent' },
      ]);
      await vi.advanceTimersByTimeAsync(1_200); // Willow passes over its blow
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      click(q(el, PASS_BUTTON));
      await settle();
      expect(result(lc.state)).toEqual([BOT, 'finalBlow']);
      expect([lc.state.currentTurn, lc.state.phase]).toEqual([BOT, 'play1']);
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('guard: with no lethal blow (no Ignite), no window opens and the game ends at once: the player wins by life', async () => {
      const { lc, el, sent } = openLocal(willowToZero([]));
      castAtWillow(el, 'c9100');
      await vi.advanceTimersByTimeAsync(1_200);
      click(q(el, PASS_BUTTON));
      await settle();
      expect(result(lc.state)).toEqual([HUMAN, 'life']);
      expect(lastLog(lc.state)).toBe('guest_1 WINS!');
      expect(overlays(el)).toEqual(['win-overlay']);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(moves(sent, BOT)).toEqual([{ t: 'passPriority' }]);
      expect(refused(sent)).toEqual([]);
    });

    it('the player races Willow\'s blow with an Ignite: priority goes back to Willow, which adds another blow so that its card is last again, and wins by FINAL BLOW', async () => {
      // The player at 3 WP with two Ignites; Willow at 2 WP with two landscapes and two Ignites.
      let s = setSide(localGame(HUMAN), HUMAN, { wp: 3, lands: [], hand: cards('ignite', HUMAN, 2, 9100) });
      s = setSide(s, BOT, { wp: 2, lands: cards('landscape', BOT, 2, 9200), hand: cards('ignite', BOT, 2, 9300) });
      const { lc, el, sent } = openLocal(s);
      castAtWillow(el, 'c9100');
      await vi.advanceTimersByTimeAsync(1_200);
      click(q(el, PASS_BUTTON)); // Willow 2 → 0: its window
      await settle();
      expect(lc.state.finalBlow).toEqual({ uid: BOT, both: false });
      const records = willowRecords();
      await vi.advanceTimersByTimeAsync(2_400); // Willow strikes, then passes over its blow
      expect(moves(sent, BOT).slice(1)).toEqual([
        { t: 'sacrificeLandscape', cardId: 'c9200' },
        { t: 'playCard', cardId: 'c9300', target: 'opponent' },
        { t: 'passPriority' },
      ]);

      // The race: the player's Ignite at Willow; priority goes back to the striker (E6).
      castAtWillow(el, 'c9101');
      await settle();
      expect(lc.state.priorityPlayer).toBe(BOT);
      await vi.advanceTimersByTimeAsync(1_200); // Willow adds another blow
      expect(moves(sent, BOT).slice(4)).toEqual([
        { t: 'sacrificeLandscape', cardId: 'c9201' },
        { t: 'playCard', cardId: 'c9301', target: 'opponent' },
      ]);
      await vi.advanceTimersByTimeAsync(1_200); // and passes over it
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      click(q(el, PASS_BUTTON));
      await settle();
      expect(records).not.toHaveBeenCalled(); // the added blow is a fixed rule, not recorded (W5 for W2)
      expect(result(lc.state)).toEqual([BOT, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: bot_opponent put the last card on the stack and wins!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('both below 1 at once, Willow\'s window (the player put the last card): Willow strikes; the player, below 1 too, races with a harvest and an Ignite from the board; Willow adds another blow, so its card is last and wins', async () => {
      // The player at 1 WP with one landscape and two Ignites; Willow at 2 WP with two landscapes, two Ignites and an empty deck.
      let s = setSide(localGame(HUMAN), HUMAN, { wp: 1, lands: cards('landscape', HUMAN, 1, 9000), hand: cards('ignite', HUMAN, 2, 9100) });
      s = withDeck(setSide(s, BOT, { wp: 2, lands: cards('landscape', BOT, 2, 9200), hand: cards('ignite', BOT, 2, 9300) }), BOT, []);
      const { lc, el, sent } = openLocal(s);
      castAtWillow(el, 'c9100'); // the player's last WP
      await vi.advanceTimersByTimeAsync(1_200); // Willow passes over it
      click(q(el, PASS_BUTTON)); // it resolves: Willow 2 → 0, the player already at 0
      await settle();
      expect([lc.state.p1State.willPower, lc.state.p2State.willPower]).toEqual([0, 0]);
      expect(lc.state.finalBlow).toEqual({ uid: BOT, both: true });
      expect(overlays(el)).toEqual([]);
      await vi.advanceTimersByTimeAsync(2_400); // Willow strikes, then passes over its blow
      expect(moves(sent, BOT).slice(1)).toEqual([
        { t: 'sacrificeLandscape', cardId: 'c9200' },
        { t: 'playCard', cardId: 'c9300', target: 'opponent' },
        { t: 'passPriority' },
      ]);
      expect(lc.state.priorityPlayer).toBe(HUMAN);

      // The race from the board: below 1, the player harvests (0 → 1), then Ignites Willow.
      rightClick(q(el, '#my-landscapes .card[data-id="c9000"]'));
      expect(lc.state.p1State.willPower).toBe(1);
      castAtWillow(el, 'c9101');
      await settle();
      expect(lc.state.stack.map((e) => e.cardInstanceId)).toEqual(['c9300', 'c9101']);
      expect(lc.state.priorityPlayer).toBe(BOT);
      await vi.advanceTimersByTimeAsync(2_400); // Willow adds another blow, then passes over it
      expect(moves(sent, BOT).slice(4)).toEqual([
        { t: 'sacrificeLandscape', cardId: 'c9201' },
        { t: 'playCard', cardId: 'c9301', target: 'opponent' },
        { t: 'passPriority' },
      ]);
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      click(q(el, PASS_BUTTON));
      await settle();
      expect(result(lc.state)).toEqual([BOT, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: bot_opponent put the last card on the stack and wins!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('opened by the player\'s attack (its damage choice, then play 2): no action bar, and nothing from the player\'s clocks while Willow strikes and passes; the player passes: Willow wins by FINAL BLOW', async () => {
      const { lc, el, sent } = openLocal(merfolkAttackNext(2, []));
      attackWithMerfolk(lc, el);
      click(q(el, '#btn-pass-priority'));
      await vi.advanceTimersByTimeAsync(1_500); // Willow's auto-pass at pre-damage: the damage choice opens
      expect(lc.state.pendingDamageChoice).toBe(true);
      click(q(el, '#btn-damage-additive')); // the Merfolk's 2: Willow 2 → 0
      await settle();
      expect(lc.state.finalBlow).toEqual({ uid: BOT, both: false });
      expect([lc.state.phase, lc.state.combatStep]).toEqual(['play2', 'none']);
      expect(q(el, '.action-bar')).toBeNull();
      await vi.advanceTimersByTimeAsync(2_400); // Willow strikes, then passes over its blow
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      expect(q(el, PASS_BUTTON)).not.toBeNull();

      // The player's stack clock runs nearly out, and nothing is sent meanwhile.
      const before = sent.length;
      await vi.advanceTimersByTimeAsync(29_000);
      expect(sent.slice(before)).toEqual([]);
      click(q(el, PASS_BUTTON));
      await settle();
      expect(moves(sent, HUMAN)).toEqual([
        ...MERFOLK_ATTACK, { t: 'passPriority' }, { t: 'chooseDamageMode', mode: 'additive' }, { t: 'passPriority' },
      ]);
      expect(result(lc.state)).toEqual([BOT, 'finalBlow']);
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('opened at pre-damage on the player\'s turn (its Ignite cast before damage): Willow strikes; the player passes; the window\'s stack resolves before any combat damage: Willow wins by FINAL BLOW', async () => {
      const { lc, el, sent } = openLocal(merfolkAttackNext(3, cards('ignite', HUMAN, 1, 9100)));
      attackWithMerfolk(lc, el);
      castAtWillow(el, 'c9100');
      await vi.advanceTimersByTimeAsync(1_200); // Willow passes over it
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      click(q(el, PASS_BUTTON)); // it resolves: Willow 2 → 0, before damage
      await settle();
      expect(lc.state.finalBlow).toEqual({ uid: BOT, both: false });
      expect([lc.state.phase, lc.state.combatStep]).toEqual(['combat', 'pre-damage']);
      await vi.advanceTimersByTimeAsync(2_400); // Willow strikes, then passes over its blow
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      expect(lc.state.stack.map((e) => e.cardInstanceId)).toEqual(['c9300']);
      click(q(el, PASS_BUTTON));
      await settle();
      expect(result(lc.state)).toEqual([BOT, 'finalBlow']);
      expect([lc.state.phase, lc.state.combatStep]).toEqual(['combat', 'pre-damage']);
      expect(lc.state.log).not.toContain('Combat resolved.');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('a phase stop at play 2 halts its strike (its window opened by the player\'s combat damage): nothing moves while the stop is up; Continue resumes it, and Willow strikes and wins', async () => {
      const { lc, el, sent } = openLocal(merfolkAttackNext(2, []));
      click(q(el, '#btn-stop-auto'));
      click(q(el, '.bp-phase-btn[data-phase="play2"]'));
      attackWithMerfolk(lc, el);
      click(q(el, '#btn-pass-priority'));
      await vi.advanceTimersByTimeAsync(1_500); // Willow's auto-pass at pre-damage: the damage choice opens
      click(q(el, '#btn-damage-additive')); // Willow 2 → 0, and the turn moves on to play 2
      await settle();
      expect(lc.state.finalBlow).toEqual({ uid: BOT, both: false });
      expect(lc.state.phase).toBe('play2');
      expect(overlays(el)).toEqual(['breakpoint-hit-overlay']);

      const before = sent.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sent.slice(before)).toEqual([]);
      click(q(el, '#btn-bp-hit-continue'));
      await vi.advanceTimersByTimeAsync(2_400); // Willow strikes, then passes over its blow
      expect(sent.slice(before)).toEqual(accepted(BOT, [
        { t: 'sacrificeLandscape', cardId: 'c9200' },
        { t: 'playCard', cardId: 'c9300', target: 'opponent' },
        { t: 'passPriority' },
      ]));
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      click(q(el, PASS_BUTTON));
      await settle();
      expect(result(lc.state)).toEqual([BOT, 'finalBlow']);
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('opened at blocks on its own turn (the player\'s Ignite cast while blocking): its turn loop stays stopped; Willow strikes; the player passes: Willow wins by FINAL BLOW, with no combat damage', async () => {
      // Test setup: Willow at 0 WP, so it casts nothing on its turn (none of its moves
      // there runs the win check: it is judged when the player's Ignite hits it), with
      // three landscapes, a Merfolk to attack, an Ignite and an empty deck; the player
      // at 2 WP with a landscape, an Insect that could block, and an Ignite.
      let s = setSide(localGame(HUMAN), HUMAN, {
        wp: 2, lands: [...cards('landscape', HUMAN, 1, 9000), ...cards('insect', HUMAN, 1, 9500)], hand: cards('ignite', HUMAN, 1, 9100),
      });
      s = withDeck(setSide(s, BOT, {
        wp: 0, lands: [...cards('landscape', BOT, 3, 9200), ...cards('merfolk', BOT, 1, 9400)], hand: cards('ignite', BOT, 1, 9300),
      }), BOT, []);
      const { lc, el, sent } = openLocal(s);
      click(q(el, '#btn-end-turn'));
      await until(() => lc.state.combatStep === 'blocks' && !!q(el, '#btn-done-blocks') && !q(el, '#turn-popup-overlay'),
        15_000, 'the player\'s blocks step');
      expect(lc.state.p2State.attackers).toEqual(['c9400']);

      castAtWillow(el, 'c9100'); // instead of blocking
      await until(() => lc.state.stack.length > 0 && lc.state.priorityPlayer === HUMAN && !!q(el, PASS_BUTTON),
        10_000, 'the player to pass over its Ignite');
      click(q(el, PASS_BUTTON)); // it resolves at blocks: Willow is damaged below 1
      await settle();
      expect(lc.state.finalBlow).toEqual({ uid: BOT, both: false });
      expect([lc.state.currentTurn, lc.state.phase, lc.state.combatStep]).toEqual([BOT, 'combat', 'blocks']);
      await vi.advanceTimersByTimeAsync(2_400); // Willow strikes, then passes over its blow
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      expect(lc.state.stack.map((e) => e.cardInstanceId)).toEqual(['c9300']);

      const botMoves = moves(sent, BOT).length;
      click(q(el, PASS_BUTTON));
      await settle();
      expect(result(lc.state)).toEqual([BOT, 'finalBlow']);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(moves(sent, BOT).length).toBe(botMoves); // the turn loop sent nothing more
      expect(lc.state.log).not.toContain('Combat resolved.');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });
  });

  describe('U4: panels close at a local end', () => {
    it('the graveyard, opened during Willow\'s window, closes when its blow ends the game (the player\'s stack clock runs out); Return to Lobby works', async () => {
      const { lc, el } = openLocal(willowToZero(cards('ignite', BOT, 1, 9300)));
      castAtWillow(el, 'c9100');
      await vi.advanceTimersByTimeAsync(1_200);
      click(q(el, PASS_BUTTON)); // Willow's window opens
      await settle();
      click(q(el, '#btn-my-yard'));
      expect(q(el, '#graveyard-overlay')).not.toBeNull();
      await vi.advanceTimersByTimeAsync(2_400); // Willow strikes, then passes over its blow
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      expect(q(el, '#graveyard-overlay')).not.toBeNull();

      await vi.advanceTimersByTimeAsync(30_000); // the player's 30 s: its timeout passes, and the stack resolves
      expect(result(lc.state)).toEqual([BOT, 'finalBlow']);
      expect(q(el, '#graveyard-overlay')).toBeNull();
      expect(overlays(el)).toEqual(['win-overlay']);
      click(q(el, '#win-overlay #btn-back-lobby'));
      expect(navs).toEqual(['lobby']);
    });

    it('the settings, opened while the player\'s last-WP Ignite is on the stack, stay up as its window opens and close when the window\'s 30 s run out and the decline ends the game; Return to Lobby works', async () => {
      const { lc, el } = openLocal(lastWpIgnite());
      castAtWillow(el, 'c9100');
      click(q(el, '#btn-settings'));
      await vi.advanceTimersByTimeAsync(1_200); // Willow passes over the Ignite; the settings cover the player's Pass
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      await vi.advanceTimersByTimeAsync(30_000); // the player's stack clock runs out: its pass resolves the Ignite
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect(overlays(el)).toEqual(['final-blow-overlay', 'settings-overlay']);

      await vi.advanceTimersByTimeAsync(30_000); // the window's own 30 s
      expect(result(lc.state)).toEqual([BOT, 'life']);
      expect(overlays(el)).toEqual(['win-overlay']);
      click(q(el, '#win-overlay #btn-back-lobby'));
      expect(navs).toEqual(['lobby']);
    });
  });

  it('one local screen game through a window, start to finish: the Ancient picker, Willow\'s turn, the player\'s turn, its last-WP Ignite, the final blow, the result, the lobby', async () => {
    // Test setup on the seeded game (Willow moves first): the player at 1 WP holding
    // a landscape and two Ignites, a landscape to draw; Willow at 3 WP with an empty
    // hand and one landscape to draw. The screen's one Math.random call, Willow's
    // Ancient pick, is held at misty_isle.
    let s = genesis();
    s = withDeck(setSide(s, HUMAN, { wp: 1, hand: [...cards('landscape', HUMAN, 1, 9000), ...cards('ignite', HUMAN, 2, 9100)] }),
      HUMAN, cards('landscape', HUMAN, 1, 9001));
    s = withDeck(setSide(s, BOT, { wp: 3, hand: [] }), BOT, cards('landscape', BOT, 1, 9301));
    expect(s.currentTurn).toBe(BOT);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.25);
    onTestFinished(() => random.mockRestore());
    const { lc, el, sent } = openLocal(s);
    expect(q(el, '.ancient-selection-screen')).not.toBeNull();
    click(q(el, '.ancient-select-card[data-id="nest_of_swarm"]'));
    expect([lc.state.p1State.ancient?.defId, lc.state.p2State.ancient?.defId]).toEqual(['nest_of_swarm', 'misty_isle']);

    // Willow's turn runs and ends; the player's turn comes up, through replenish and draw to play 1.
    await until(() => lc.state.currentTurn === HUMAN && lc.state.phase === 'play1', 30_000, 'the player\'s play 1');
    click(q(el, '#btn-turn-popup-okay'));
    expect(lc.state.p1State.hand.map((c) => c.id)).toEqual(['c9000', 'c9100', 'c9101', 'c9001']);

    // The player plays its landscape, then pays its last WP for an Ignite at Willow.
    click(q(el, '#hand-cards .hand-card[data-id="c9000"]'));
    expect(lc.state.p1State.battlefield.map((c) => c.id)).toEqual(['c9000']);
    await castIntoOwnWindow(el);
    expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
    expect([lc.state.p1State.willPower, lc.state.p2State.willPower]).toEqual([0, 1]);
    expect(overlays(el)).toEqual(['final-blow-overlay']);

    // The final blow: harvest the landscape, Ignite Willow; pass; Willow has no answer.
    click(q(el, '#final-blow-strike'));
    await settle();
    space();
    await vi.advanceTimersByTimeAsync(1_200);
    expect(result(lc.state)).toEqual([HUMAN, 'finalBlow']);
    expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: guest_1 put the last card on the stack and wins!');
    expect(overlays(el)).toEqual(['win-overlay']);
    expect(q(el, '#win-overlay .modal-title')!.textContent).toContain('VICTORY');
    expect(refused(sent)).toEqual([]);
    click(q(el, '#win-overlay #btn-back-lobby'));
    expect(navs).toEqual(['lobby']);
  });
});
