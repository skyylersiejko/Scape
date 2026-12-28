// @vitest-environment happy-dom
// FINAL BLOW on the game screen: the popup and the lines for a player at 0 WP, what can be pressed
// in such a window, its clock, and how the game ends.
//
// A window can be set up by hand (`state.finalBlow`, as the engine sets it): `arrive` makes a
// staged state the result of the next move. All that follows is real, the moves and what Willow
// decides. In the last section the engine opens the player's windows itself.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { createInitialGameState, makeInstance, playCard } from '../../src/game/engine';
import { finalBlowPlan } from '../../src/game/finalBlow';
import { computeDeadline } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { LocalController } from '../../src/match/LocalController';
import { GameScreen } from '../../src/screens/GameScreen';
import { seen } from '../ui/seen';
import { WILLOW, DESKTOP, FakeOnlineController, HUMAN, PASS_BUTTON, PHONE, SEED, T, genesis, mount, windowSize, withPlayer } from '../match/local/fakes';

/** Test setup: `next` is the result of the next move, whatever it is (`arrive`). */
const engine = vi.hoisted(() => ({ next: null as GameState | null }));

vi.mock('../../src/game/reducer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/game/reducer')>();
  const applyAction: typeof real.applyAction = (state, actor, raw, ctx) => {
    const staged = engine.next;
    if (!staged) return real.applyAction(state, actor, raw, ctx);
    engine.next = null;
    return { ok: true, state: staged, events: [] };
  };
  return { ...real, applyAction };
});

const FINAL_BLOW_LINE = 'You are at 0 WP. Nobody can respond until you pass.';

// ── State setup ───────────────────────────────────────────────────────────

/** Test setup: `n` cards of `defId`, ids from c<from> on (above every id the game deals). */
const cards = (defId: string, n: number, from: number): CardInstance[] =>
  Array.from({ length: n }, (_, i) => makeInstance(defId, `c${from + i}`));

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
  const ctl = new LocalController(genesis(), HUMAN, { now: () => T });
  ctl.actNow({ t: 'selectAncient', defId: humanAncient });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, WILLOW);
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
  let s = setSide(localGame(turn), HUMAN, { wp: 0, lands: cards('landscape', 2, 9000), hand: cards('ignite', 2, 9100) });
  s = setSide(s, WILLOW, { wp: 2, lands: [], hand: [] });
  return openWindow(s, HUMAN);
}

/** Willow's side for its own window: 0 WP, one landscape, one Ignite; the player at 2 WP with an empty hand. */
function willowAtZero(s: GameState): GameState {
  s = setSide(s, WILLOW, { wp: 0, lands: cards('landscape', 1, 9200), hand: cards('ignite', 1, 9300) });
  return setSide(s, HUMAN, { wp: 2, lands: [], hand: [] });
}

/** Test setup: `uid` casts its hand card `cardId` at its opponent through the engine (ordinary priority: no window yet). */
function cast(s: GameState, uid: string, cardId: string): GameState {
  const next = playCard({ ...s, priorityPlayer: uid }, uid, cardId, 'opponent');
  if (next.stack.length <= s.stack.length) throw new Error(`test setup: ${uid} could not cast ${cardId}`);
  return next;
}

// ── The screen ────────────────────────────────────────────────────────────

let screen: GameScreen | null = null;
const navs: string[] = [];

interface Sent { by: string; action: GameAction; ok: boolean }

/**
 * A local game against Willow on `state`. `sent` records every move made through
 * the controller (the screen's, Willow's, and the test's own) with whether it was
 * accepted; `arrive` makes `next` the result of a move (not recorded).
 */
function openLocal(state: GameState) {
  const lc = new LocalController(state, HUMAN, { now: () => Date.now() });
  const sent: Sent[] = [];
  const actNow = lc.actNow.bind(lc);
  lc.actNow = (action: GameAction, by: string = HUMAN) => {
    const r = actNow(action, by);
    sent.push({ by, action, ok: r.ok });
    return r;
  };
  screen = new GameScreen((nav) => navs.push(nav), { controller: lc });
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
/** A right-click opens the landscape's box; its Sacrifice gives it up. */
const sacrifice = (root: HTMLElement, land: HTMLElement | null) => {
  rightClick(land);
  click(q(root, '#card-sheet .card-sheet-item[data-item="sacrifice-landscape"]'));
};
/** A click opens the Ancient's box; its Use Ancient uses it. */
const useAncient = (root: HTMLElement, ancient: HTMLElement | null) => {
  click(ancient);
  click(q(root, '#card-sheet .card-sheet-item[data-item="use-ancient"]'));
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
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ── The popup, the info line, the action bar ─────────────────────────────

describe('the striker\'s final-blow popup (local)', () => {
  it('drawn for the striker on its window\'s empty stack: the line, "Final blow: harvest N, cast ..." and "Accept defeat"', () => {
    const { el, arrive } = openLocal(localGame(HUMAN));
    arrive(humanWindow());
    expect(overlays(el)).toEqual(['final-blow-overlay']);
    expect(q(el, '#final-blow-overlay')!.classList.contains('overlay')).toBe(true);
    expect(q(el, '#final-blow-overlay .dialog-text')!.textContent).toBe(FINAL_BLOW_LINE);
    const buttons = [...el.querySelectorAll<HTMLElement>('#final-blow-overlay button')].map((b) => [b.id, b.textContent!.trim()]);
    expect(buttons).toEqual([
      ['final-blow-strike', 'Final blow: harvest 1, cast Ignite'],
      ['final-blow-decline', 'Accept defeat'],
    ]);
  });

  it('not for the other player: Willow\'s window shows the player the info line "Willow is at 0 WP: final blow?" instead', () => {
    const { el, arrive } = openLocal(localGame(HUMAN));
    arrive(openWindow(willowAtZero(localGame(HUMAN)), WILLOW));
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
    [HUMAN, 'play1', 'none'], [WILLOW, 'play1', 'none'], [HUMAN, 'combat', 'pre-damage'], [WILLOW, 'combat', 'blocks'], [HUMAN, 'play2', 'none'],
  ] as const) {
    it(`Willow's window (${turn === HUMAN ? 'the player\'s' : 'her own'} turn, ${combatStep === 'none' ? phase : combatStep}): the player's Space sends nothing and they have no buttons; she strikes, passes over her blow, and wins once the player passes`, async () => {
      const window: GameState = { ...openWindow(willowAtZero(localGame(turn)), WILLOW), phase, combatStep };
      const { lc, el, sent, arrive } = openLocal(localGame(turn));
      arrive(window);
      expect(q(el, '.action-bar')).toBeNull();
      expect(q(el, '#priority-timer')!.textContent).toBe('2s · Willow\'s final blow');
      space();
      await settle();
      expect(sent).toEqual([]);
      expect(q(el, '#notice-toast')).toBeNull();
      await vi.advanceTimersByTimeAsync(1_200);
      expect(sent).toEqual(accepted(WILLOW, finalBlowPlan(window, WILLOW)!.actions));
      await vi.advanceTimersByTimeAsync(1_200);
      const struck = accepted(WILLOW, [...finalBlowPlan(window, WILLOW)!.actions, { t: 'passPriority' }]);
      expect(sent).toEqual(struck);
      // The player's clock runs, and nothing else is sent meanwhile.
      await vi.advanceTimersByTimeAsync(29_000);
      expect(sent).toEqual(struck);
      click(q(el, PASS_BUTTON));
      expect([lc.state.winner, lc.state.endReason]).toEqual([WILLOW, 'finalBlow']);
      expect(lc.state.log).not.toContain('Combat resolved.');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(q(el, '#win-overlay .dialog-title')!.textContent).toContain('DEFEAT');
    });
  }

  it('the action bar is empty on a window\'s empty stack: no Pass Priority, Next Phase or End Turn (it would decline)', () => {
    const { el, arrive } = openLocal(localGame(HUMAN));
    expect(q(el, '.action-bar #btn-next-phase')).not.toBeNull();
    arrive(humanWindow());
    expect(q(el, '.action-bar')).toBeNull();
  });

  it('"Final blow" plays finalBlowPlan\'s moves in order; then the stack popup shows the line and its Pass, and more blows can be added from the board', () => {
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

    // The striker holds priority over its blow.
    expect(lc.state.priorityPlayer).toBe(HUMAN);
    expect(q(el, '#final-blow-stack-line')!.textContent).toBe(FINAL_BLOW_LINE);
    expect(q(el, PASS_BUTTON)).not.toBeNull();

    // Another blow from the board: harvest the other landscape, Ignite Willow again.
    sacrifice(el, q(el, '#my-landscapes .card[data-id="c9001"]'));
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
  // there and the window ends the game, so its chooser, which has no Close,
  // must not cover the striker's Pass or a racing player's hand.
  it('Grow\'s new Ancient, owed by the striker (its last 3 WP paid for Grow), is not drawn: only the popup, then the stack popup\'s line and Pass on top, and Space passes', async () => {
    const { lc, el, sent, arrive } = openLocal(localGame(HUMAN));
    const window = withPlayer(humanWindow(), HUMAN, (ps) => ({ ...ps, needsNewAncient: true }));
    arrive(window);
    expect(overlays(el)).toEqual(['final-blow-overlay']);

    click(q(el, '#final-blow-strike'));
    expect(lc.state.priorityPlayer).toBe(HUMAN);
    expect(overlays(el)).toEqual([]);
    expect(q(el, '#final-blow-stack-line')!.textContent).toBe(FINAL_BLOW_LINE);
    expect(q(el, PASS_BUTTON)).not.toBeNull();
    space();
    await settle();
    expect(moves(sent, HUMAN)).toEqual([...finalBlowPlan(window, HUMAN)!.actions, { t: 'passPriority' }]);
  });

  it('Grow\'s new Ancient, owed by the other player, is not drawn in Willow\'s window: the player can race Willow\'s blow from the board', async () => {
    // Willow at 0 WP with a landscape and an Ignite; the player at 2 WP with an Ignite to race.
    const s = withPlayer(setSide(willowAtZero(localGame(HUMAN)), HUMAN, { hand: cards('ignite', 1, 9100) }),
      HUMAN, (ps) => ({ ...ps, needsNewAncient: true }));
    const { lc, el, sent, arrive } = openLocal(localGame(HUMAN));
    arrive(openWindow(s, WILLOW));
    expect(overlays(el)).toEqual([]);

    // Willow strikes after her think time and passes; the player then holds priority over her blow.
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

describe('the popup and the lines online', () => {
  const A = 'alice';
  const B = 'bob';
  const other = (uid: string) => (uid === A ? B : A);

  /** Both Ancients chosen through the reducer with online rules, then (test setup) `turn`'s play 1 with priority. */
  function onlineGame(turn: string): GameState {
    let s = createInitialGameState('match1', A, B, { seed: SEED, now: Date.now() });
    for (const [by, defId] of [[A, 'nest_of_swarm'], [B, 'misty_isle']] as const) {
      const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
      if (!r.ok) throw new Error(r.reason);
      s = r.state;
    }
    return { ...s, currentTurn: turn, priorityPlayer: turn, phase: 'play1', combatStep: 'none' };
  }

  /** `striker` at 0 WP in its window on an empty stack (a landscape and an Ignite; the other player at 2), with its deadline. */
  function onlineWindow(striker: string, turn: string): GameState {
    let s = setSide(onlineGame(turn), striker, { wp: 0, lands: cards('landscape', 1, 9000), hand: cards('ignite', 1, 9100) });
    s = openWindow(setSide(s, other(striker), { wp: 2, hand: [] }), striker);
    return { ...s, deadline: computeDeadline(s, { now: Date.now(), online: true }) };
  }

  function openOnline(state: GameState, viewer: string) {
    const ctl = new FakeOnlineController(state, viewer);
    screen = new GameScreen((nav) => navs.push(nav), { controller: ctl, opponentName: 'Rival' });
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
          expect(q(el, '#priority-timer')!.textContent).toBe('30s · your final blow');
          space();
          await settle();
          expect(ctl.acts).toEqual([]);
        });

        it('the other player: no popup, the info line, the countdown names the striker\'s final blow, no action bar', () => {
          const { el } = openOnline(onlineWindow(striker, turn), other(striker));
          expect(overlays(el)).toEqual([]);
          expect(q(el, '#final-blow-info')!.textContent).toBe('Rival is at 0 WP: final blow?');
          expect(q(el, '#priority-timer')!.textContent).toBe('30s · Rival\'s final blow');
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
  // take the attacker to zero, and the step stays blocks. Outside a window the
  // defender's pass at blocks ends the step; in the attacker's window it would be refused.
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
    expect(striker.ctl.state.priorityPlayer).toBe(A); // the striker keeps priority over its blow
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
   * the striker holds priority over its blow. `racer`: the other player's hand.
   */
  function blowAtBlocks(striker: string, attacker: string, racer: CardInstance[] = []): GameState {
    const s = setSide(atBlocks(onlineWindow(striker, attacker)), other(striker), { hand: racer });
    return moved(s, striker, finalBlowPlan(s, striker)!.actions);
  }

  // With blows on a window's stack only the priority holder passes: Space is no
  // "Done Blocking" there, whoever defends.
  for (const striker of [A, B]) {
    it(`at blocks, ${striker === A ? 'player 1' : 'player 2'} strikes as the attacker: the defender's Space sends nothing while the striker holds priority over its blow, no refused pass, no toast; once the striker passes, its Space passes and the window's stack resolves: the striker wins by FINAL BLOW`, async () => {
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

    it(`at blocks, ${striker === A ? 'player 1' : 'player 2'} strikes as the defender: its Space over its blow passes; then, while the attacker holds priority, its Space sends nothing, no refused pass, no toast; the attacker passes: the striker wins by FINAL BLOW`, async () => {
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

  // With blows on a window's stack nobody can finish blocking, so nobody is offered it.
  for (const striker of [A, B]) {
    for (const attacker of [striker, other(striker)]) {
      const defender = other(attacker);
      it(`at blocks, ${striker === A ? 'player 1' : 'player 2'} strikes as the ${attacker === striker ? 'attacker' : 'defender'}, its blow on the stack: no Done Blocking for the defender, ${defender === striker ? 'the striker' : 'the other player'}, whoever holds priority; the action bar's Pass Priority and the stack popup's Pass go to the priority holder`, () => {
        const struck = blowAtBlocks(striker, attacker);
        // The wide board has one Pass button, at the foot of the stack's column; a phone has the stack popup's too.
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
      const s = moved(blowAtBlocks(striker, striker, cards('ignite', 1, 9400)), striker, [{ t: 'passPriority' }]);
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
    let s = setSide(setSide(onlineWindow(A, A), A, { wp: 1 }), B, { hand: cards('ignite', 1, 9400) });
    s = { ...owing(cast(s, A, 'c9100'), B), priorityPlayer: B };
    s = { ...s, deadline: computeDeadline(s, { now: Date.now(), online: true }) };
    const racer = openOnline(s, B);
    expect(overlays(racer.el)).toEqual([]);
    expect(q(racer.el, PASS_BUTTON)).not.toBeNull();
    expect(q(racer.el, '#hand-cards .hand-card[data-id="c9400"]')).not.toBeNull();
  });
});

// ── The local wait ────────────────────────────────────────────────────────

describe('the player\'s local final-blow wait', () => {
  it('30 s on the clock, then the player\'s own timeout is claimed (its default declines); nothing else is sent meanwhile (no advancePhase)', async () => {
    const { el, sent, arrive } = openLocal(localGame(HUMAN));
    arrive(humanWindow());
    expect(q(el, '#priority-timer')!.textContent).toBe('30s · your final blow');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(accepted(HUMAN, [{ t: 'claimTimeout' }]));
  });

  it('in the draw step too, where the turn goes on by itself otherwise', async () => {
    const { sent, arrive } = openLocal(localGame(HUMAN));
    arrive({ ...humanWindow(), phase: 'draw' });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(accepted(HUMAN, [{ t: 'claimTimeout' }]));
  });

  it('on Willow\'s turn too, and her turn does not go on meanwhile', async () => {
    const { sent, arrive } = openLocal(localGame(WILLOW));
    arrive(humanWindow(WILLOW));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toEqual(accepted(HUMAN, [{ t: 'claimTimeout' }]));
  });

  it('a window that opened while the game was paused has its whole wait when the game resumes', async () => {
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

// ── A local end ───────────────────────────────────────────────────────────

describe('nothing is drawn over a local result', () => {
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
      state: (s) => cast(setSide(s, HUMAN, { hand: cards('ignite', 1, 9100) }), HUMAN, 'c9100'),
      sel: '.stack-popup',
    },
    { name: 'the ritual-zone popup', state: (s) => withPlayer(s, HUMAN, (ps) => ({ ...ps, ritualZone: cards('landscape', 1, 9400) })), sel: '.ritual-zone-popup', size: PHONE },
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
      expect(lc.state.winner).toBe(WILLOW);
      expect(q(el, layer.sel)).toBeNull();
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(q(el, '.stack-popup')).toBeNull();
      expect(q(el, '.ritual-zone-popup')).toBeNull();
      click(q(el, '#win-overlay #btn-back-lobby'));
      expect(navs).toEqual(['lobby']);
    });
  }
});

describe('the fifth Field of Imagination use needs at least 1 WP', () => {
  /** The player's play 1 with Field of Imagination, used `uses` times, at `wp` WP. */
  const imagination = (uses: number, wp: number): GameState =>
    ({ ...setSide(localGame(HUMAN, 'field_of_imagination'), HUMAN, { wp }), p1FieldOfImaginationSacCount: uses });
  const ancient = (el: HTMLElement) => q(el, '.player-area .card[data-def="field_of_imagination"]');

  it('below 1 WP Use Ancient does not send the fifth use, and a toast says why', () => {
    const { el, sent } = openLocal(imagination(4, 0));
    useAncient(el, ancient(el));
    expect(sent).toEqual([]);
    expect(q(el, '#notice-toast .ritual-toast-msg')!.textContent).toBe('You need at least 1 WP for the fifth Field of Imagination.');
  });

  it('guard: at 1 WP the fifth use is sent, and wins', () => {
    const { lc, el, sent } = openLocal(imagination(4, 1));
    useAncient(el, ancient(el));
    expect(sent).toEqual(accepted(HUMAN, [{ t: 'useAncient' }]));
    expect([lc.state.winner, lc.state.endReason]).toEqual([HUMAN, 'imagination']);
  });

  it('guard: uses one to four are sent below 1 WP as before', () => {
    const { el, sent } = openLocal(imagination(3, 0));
    useAncient(el, ancient(el));
    expect(moves(sent, HUMAN)).toEqual([{ t: 'useAncient' }]);
  });
});

describe('the Rituals menu', () => {
  it('states the FINAL BLOW rule', () => {
    const { el } = openLocal(localGame(HUMAN));
    click(q(el, '#btn-rituals'));
    expect(q(el, '#ritual-modal-overlay')!.textContent).toContain(
      'who may have a last strike first (Final Blow). With both at 0 the last card on the stack decides',
    );
  });
});

// ── With the real engine and Willow ───────────────────────────────────────
//
// The engine opens every window of the player's. Willow saves herself from zero where she can, so
// hers are set up by hand, and what follows is real.

describe('with the real engine and Willow', () => {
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
    const s = setSide(localGame(HUMAN), HUMAN, { wp: 1, lands: cards('landscape', 1, 9000), hand: cards('ignite', 2, 9100) });
    return withDeck(setSide(s, WILLOW, { wp: 3, lands: [], hand: botHand }), WILLOW, []);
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
   * landscape (c9000) and one Ignite (c9100), no beings; Willow at `willowWp` WP
   * with one Ignite (c9300), no landscapes and an empty deck. On its turn
   * Willow casts the Ignite at the player, which takes the player to 0.
   */
  function willowsIgniteNext(willowWp: number): GameState {
    const s = setSide(localGame(HUMAN), HUMAN, { wp: 2, lands: cards('landscape', 1, 9000), hand: cards('ignite', 1, 9100) });
    return withDeck(setSide(s, WILLOW, { wp: willowWp, lands: [], hand: cards('ignite', 1, 9300) }), WILLOW, []);
  }

  /** Willow goes into combat: the player, with a spell in hand, has its answer before her attackers, and passes it. */
  async function passBeforeWillowsAttack(lc: LocalController, el: HTMLElement): Promise<void> {
    await until(() => lc.state.combatStep === 'pre' && lc.state.priorityPlayer === HUMAN && !!q(el, '#btn-pass-priority')
      && !q(el, '#turn-popup-overlay'), 10_000, 'the player\'s answer before Willow\'s attackers');
    click(q(el, '#btn-pass-priority'));
  }

  /** From the board: End Turn; Willow's turn casts its Ignite at the player; the player passes, Willow passes, it resolves. */
  async function endTurnIntoWillowsIgnite(lc: LocalController, el: HTMLElement): Promise<void> {
    click(q(el, '#btn-end-turn'));
    await until(() => lc.state.currentTurn === WILLOW && lc.state.stack.length > 0 && !!q(el, PASS_BUTTON)
      && !q(el, '#turn-popup-overlay'), 10_000, 'Willow\'s Ignite on the stack, the player to pass');
    click(q(el, PASS_BUTTON));
    await vi.advanceTimersByTimeAsync(1_200); // Willow passes over its own Ignite: it resolves
  }

  describe('the player\'s window on its own turn', () => {
    it('the popup and its 30 s wait, and no advancePhase meanwhile; the wait runs out: the decline ends the game, Willow wins by life', async () => {
      const { lc, el, sent } = openLocal(lastWpIgnite());
      await castIntoOwnWindow(el);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect(lastLog(lc.state)).toBe('⚡ guest_1 is at 0 WP and may strike a final blow.');
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '#final-blow-strike')!.textContent).toBe('Final blow: harvest 1, cast Ignite');
      expect(q(el, '.action-bar')).toBeNull();
      expect(q(el, '#priority-timer')!.textContent).toBe('30s · your final blow');

      const before = sent.length;
      await vi.advanceTimersByTimeAsync(29_999);
      expect(sent.slice(before)).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent.slice(before)).toEqual(accepted(HUMAN, [{ t: 'claimTimeout' }]));
      expect(result(lc.state)).toEqual([WILLOW, 'life']);
      expect(lc.state.finalBlow).toBeUndefined();
      expect(lastLog(lc.state)).toBe('willow_opponent WINS!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(q(el, '#win-overlay .dialog-title')!.textContent).toContain('DEFEAT');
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
      expect(result(lc.state)).toEqual([WILLOW, 'life']);
      expect(lastLog(lc.state)).toBe('willow_opponent WINS!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('strike and pass; Willow has no answer and passes; the window\'s stack resolves: the player wins by FINAL BLOW, no stall', async () => {
      const { lc, el, sent } = openLocal(lastWpIgnite());
      await castIntoOwnWindow(el);
      click(q(el, '#final-blow-strike'));
      await settle();
      expect(moves(sent, HUMAN).slice(-2)).toEqual([
        { t: 'sacrificeLandscape', cardId: 'c9000' },
        { t: 'playCard', cardId: 'c9101', target: 'opponent' },
      ]);
      // The striker keeps priority over its blow.
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      expect(overlays(el)).toEqual([]);
      expect(q(el, '#final-blow-stack-line')!.textContent).toBe(FINAL_BLOW_LINE);

      space();
      await settle();
      expect(lc.state.priorityPlayer).toBe(WILLOW);
      await vi.advanceTimersByTimeAsync(1_200); // Willow: no answer, so it passes, and the stack resolves
      expect(moves(sent, WILLOW)).toEqual([{ t: 'passPriority' }, { t: 'passPriority' }]);
      expect(result(lc.state)).toEqual([HUMAN, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: guest_1 put the last card on the stack and wins!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(q(el, '#win-overlay .dialog-title')!.textContent).toContain('VICTORY');
      expect(refused(sent)).toEqual([]);
    });

    it('strike and pass; Willow answers with its Ignite, priority comes back, the player passes: Willow put the last card and wins by FINAL BLOW', async () => {
      const { lc, el, sent } = openLocal(lastWpIgnite(cards('ignite', 1, 9300)));
      await castIntoOwnWindow(el);
      expect(moves(sent, WILLOW)).toEqual([{ t: 'passPriority' }]); // no answer before the window: the player is at 0 already
      click(q(el, '#final-blow-strike'));
      await settle();
      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow answers: the race
      expect(moves(sent, WILLOW).slice(1)).toEqual([{ t: 'playCard', cardId: 'c9300', target: 'opponent' }]);
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      expect(q(el, '#final-blow-stack-line')!.textContent).toBe(FINAL_BLOW_LINE);
      expect(q(el, PASS_BUTTON)).not.toBeNull();

      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow passes over its own answer: the stack resolves
      expect(moves(sent, WILLOW).slice(1)).toEqual([{ t: 'playCard', cardId: 'c9300', target: 'opponent' }, { t: 'passPriority' }]);
      expect(result(lc.state)).toEqual([WILLOW, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: willow_opponent put the last card on the stack and wins!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('a last-WP Grow opens it with a new Ancient owed: the chooser waits; strike, Willow answers, a second blow from the board puts the player\'s card last and wins', async () => {
      // The player at 3 WP with one landscape, a Grow and two Ignites, a landscape on top of its deck; Willow at 2 WP with one Ignite.
      let s = setSide(localGame(HUMAN), HUMAN, {
        wp: 3, lands: cards('landscape', 1, 9000), hand: [...cards('grow', 1, 9050), ...cards('ignite', 2, 9100)],
      });
      s = withDeck(s, HUMAN, cards('landscape', 1, 9060));
      s = withDeck(setSide(s, WILLOW, { wp: 2, lands: [], hand: cards('ignite', 1, 9300) }), WILLOW, []);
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
      expect(moves(sent, WILLOW).slice(-1)).toEqual([{ t: 'playCard', cardId: 'c9300', target: 'opponent' }]);
      expect(overlays(el)).toEqual([]);

      // The second blow from the board: harvest the other landscape, Ignite Willow again.
      const land = lc.state.p1State.battlefield.find((c) => c.defId === 'landscape')!;
      sacrifice(el, q(el, `#my-landscapes .card[data-id="${land.id}"]`));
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

    it('opened at pre-damage (the last-WP Ignite cast before damage): the popup, no Pass Priority; "Accept defeat" declines, it is not a combat pass: no damage, Willow wins by life', async () => {
      // The player's Merfolk attacks; Willow has no beings, so blocks are skipped.
      const s = withPlayer(lastWpIgnite(), HUMAN, (ps) => ({ ...ps, battlefield: [...ps.battlefield, ...cards('merfolk', 1, 9400)] }));
      const { lc, el, sent } = openLocal(s);
      click(q(el, '#btn-next-phase')); // play 1 → combat
      click(q(el, '#btn-next-phase')); // Choose Attackers: through pre-combat to the attackers
      await vi.advanceTimersByTimeAsync(1_200); // Willow may answer before the attackers: she passes
      expect(lc.state.combatStep).toBe('attackers');
      click(q(el, '#my-being-zone .card[data-id="c9400"]'));
      click(q(el, '#btn-done-attackers')); // → pre-damage, the player holding priority
      expect([lc.state.combatStep, lc.state.priorityPlayer]).toEqual(['pre-damage', HUMAN]);
      // The line says "Last answers before the damage."
      expect(seen(q(el, '#btn-pass-priority'))).toBe('[bolt] Pass Priority');

      await castIntoOwnWindow(el);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect([lc.state.phase, lc.state.combatStep, lc.state.priorityPlayer]).toEqual(['combat', 'pre-damage', HUMAN]);
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '.action-bar')).toBeNull();
      expect(q(el, '#btn-pass-priority')).toBeNull();
      await vi.advanceTimersByTimeAsync(5_000); // no auto-pass for Willow, nothing else runs
      // Her pass before the attackers, and over the Ignite.
      expect(moves(sent, WILLOW)).toEqual([{ t: 'passPriority' }, { t: 'passPriority' }]);

      click(q(el, '#final-blow-decline'));
      expect(result(lc.state)).toEqual([WILLOW, 'life']);
      expect(lc.state.p2State.willPower).toBe(1); // the Ignite's 2, and no combat damage
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('opened by its own Study (twice the spell\'s cost in damage to its caster): the popup and its 30 s clock; strike, Willow has no answer and passes: the player wins by FINAL BLOW', async () => {
      // The player at 2 WP with two landscapes, an Ignite in hand and one in its yard; Willow at 2 WP with nothing.
      let s = setSide(localGame(HUMAN), HUMAN, { wp: 2, lands: cards('landscape', 2, 9000), hand: cards('ignite', 1, 9100) });
      s = withPlayer(s, HUMAN, (ps) => ({ ...ps, yard: cards('ignite', 1, 9150) }));
      s = withDeck(setSide(s, WILLOW, { wp: 2, lands: [], hand: [] }), WILLOW, []);
      const { lc, el, sent } = openLocal(s);
      click(q(el, '#btn-rituals'));
      click(q(el, '#btn-ritual-study'));
      const sacrifice = el.querySelector<HTMLInputElement>('#study-overlay .sac-card-cb[value="c9000"]');
      expect(sacrifice).not.toBeNull();
      sacrifice!.checked = true;
      click(q(el, '#btn-study-confirm')); // the yard's Ignite, for one landscape: 2 damage to the player
      await settle();
      expect(moves(sent, HUMAN)).toEqual([{ t: 'study', yardSpellId: 'c9150', sacrificeIds: ['c9000'], target: 'opponent' }]);
      expect(lc.state.p1State.willPower).toBe(0);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '#priority-timer')!.textContent).toBe('30s · your final blow');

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
      const s = setSide(localGame(HUMAN), HUMAN, { wp: 2, lands: cards('landscape', 3, 9000), hand: cards('ignite', 1, 9100) });
      const { lc, el, sent } = openLocal(withDeck(setSide(s, WILLOW, { wp: 2, lands: [], hand: [] }), WILLOW, []));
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
      expect(result(lc.state)).toEqual([WILLOW, 'life']);
      expect(lastLog(lc.state)).toBe('willow_opponent WINS!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });
  });

  describe('the player\'s window on Willow\'s turn', () => {
    it('Willow\'s Ignite takes the player to 0: Willow\'s turn stops there and does not settle the player\'s wait; the player strikes at 29 s and wins', async () => {
      const { lc, el, sent } = openLocal(willowsIgniteNext(2));
      await endTurnIntoWillowsIgnite(lc, el);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect([lc.state.currentTurn, lc.state.phase]).toEqual([WILLOW, 'play1']);
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '#priority-timer')!.textContent).toBe('30s · your final blow');

      // The turn went no further (no advancePhase into combat) and did not end (no
      // turn popup); the player's wait runs on.
      const willowsTurn = moves(sent, WILLOW).length;
      await vi.advanceTimersByTimeAsync(29_250);
      expect(moves(sent, WILLOW).length).toBe(willowsTurn);
      expect([lc.state.currentTurn, lc.state.phase]).toEqual([WILLOW, 'play1']);
      expect(q(el, '#turn-popup-overlay')).toBeNull();
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '#priority-timer')!.textContent).toBe('1s · your final blow');

      click(q(el, '#final-blow-strike'));
      await settle();
      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow has no answer and passes
      expect(result(lc.state)).toEqual([HUMAN, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: guest_1 put the last card on the stack and wins!');
      expect([lc.state.currentTurn, lc.state.phase]).toEqual([WILLOW, 'play1']);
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
      expect(result(lc.state)).toEqual([WILLOW, 'life']);
      expect(lastLog(lc.state)).toBe('willow_opponent WINS!');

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
      expect(result(lc.state)).toEqual([WILLOW, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: willow_opponent put the last card on the stack and wins!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('both below 1 at once, and the player strikes: Willow, below 1 too, races with a harvest and an Ignite; both pass: Willow\'s card is last and wins by FINAL BLOW', async () => {
      // As willowsIgniteNext(1), and Willow also has one landscape (c9200) and a second Ignite (c9301).
      const { lc, el, sent } = openLocal(setSide(willowsIgniteNext(1), WILLOW, { lands: cards('landscape', 1, 9200), hand: cards('ignite', 2, 9300) }));
      await endTurnIntoWillowsIgnite(lc, el);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: true });
      expect(overlays(el)).toEqual(['final-blow-overlay']);

      click(q(el, '#final-blow-strike'));
      await settle();
      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow races: it harvests from 0 and Ignites the player
      expect(moves(sent, WILLOW).slice(-2)).toEqual([
        { t: 'sacrificeLandscape', cardId: 'c9200' },
        { t: 'playCard', cardId: 'c9301', target: 'opponent' },
      ]);
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      space();
      await vi.advanceTimersByTimeAsync(1_200); // Willow passes over its own answer: the stack resolves
      expect(result(lc.state)).toEqual([WILLOW, 'finalBlow']);
      expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: willow_opponent put the last card on the stack and wins!');
      expect(overlays(el)).toEqual(['win-overlay']);
      expect(refused(sent)).toEqual([]);
    });

    it('Willow\'s attack takes the player to 0: the turn stops after combat damage (no play 2 moves, no end of turn); the popup and wait; the player strikes and wins', async () => {
      // Willow at 2 WP with a Merfolk (power 2) ready to attack, an empty hand and deck;
      // the player at 2 WP with a landscape and an Ignite, no beings to block with and no Nest to make some.
      let s = setSide(localGame(HUMAN, 'misty_isle'), HUMAN, { wp: 2, lands: cards('landscape', 1, 9000), hand: cards('ignite', 1, 9100) });
      s = withDeck(setSide(s, WILLOW, { wp: 2, lands: cards('merfolk', 1, 9400), hand: [] }), WILLOW, []);
      const { lc, el, sent } = openLocal(s);
      click(q(el, '#btn-end-turn'));
      await passBeforeWillowsAttack(lc, el);
      // Willow attacks with the Merfolk; at pre-damage Willow passes, then the player.
      await until(() => lc.state.combatStep === 'pre-damage' && lc.state.priorityPlayer === HUMAN && !!q(el, '#btn-pass-priority')
        && !q(el, '#turn-popup-overlay'), 10_000, 'the player\'s pass before damage');
      expect(lc.state.p2State.attackers).toEqual(['c9400']);
      click(q(el, '#btn-pass-priority'));
      await vi.advanceTimersByTimeAsync(400); // she chooses how the damage counts
      expect(lc.state.p1State.willPower).toBe(0);
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect([lc.state.currentTurn, lc.state.phase, lc.state.combatStep]).toEqual([WILLOW, 'play2', 'none']);
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '#priority-timer')!.textContent).toBe('30s · your final blow');

      const willowsTurn = moves(sent, WILLOW).length;
      await vi.advanceTimersByTimeAsync(29_000);
      expect(moves(sent, WILLOW).length).toBe(willowsTurn);
      expect([lc.state.currentTurn, lc.state.phase]).toEqual([WILLOW, 'play2']);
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
        wp: 1, lands: [...cards('landscape', 1, 9000), ...cards('insect', 1, 9500)], hand: cards('ignite', 2, 9100),
      });
      s = withDeck(setSide(s, WILLOW, { wp: 3, lands: cards('merfolk', 1, 9400), hand: [] }), WILLOW, []);
      const { lc, el, sent } = openLocal(s);
      click(q(el, '#btn-end-turn'));
      await passBeforeWillowsAttack(lc, el);
      await until(() => lc.state.combatStep === 'blocks' && !!q(el, '#btn-done-blocks') && !q(el, '#turn-popup-overlay'),
        10_000, 'the player\'s blocks step');
      expect(lc.state.p2State.attackers).toEqual(['c9400']);

      castAtWillow(el, 'c9100'); // instead of blocking: the last WP
      await until(() => lc.state.stack.length > 0 && lc.state.priorityPlayer === HUMAN && !!q(el, PASS_BUTTON),
        10_000, 'the player to pass over its Ignite');
      click(q(el, PASS_BUTTON));
      await settle();
      expect(lc.state.finalBlow).toEqual({ uid: HUMAN, both: false });
      expect([lc.state.currentTurn, lc.state.phase, lc.state.combatStep]).toEqual([WILLOW, 'combat', 'blocks']);
      expect(overlays(el)).toEqual(['final-blow-overlay']);
      expect(q(el, '.action-bar')).toBeNull();

      const willowsTurn = moves(sent, WILLOW).length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(moves(sent, WILLOW).length).toBe(willowsTurn);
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
    for (const both of [false, true]) {
      it(`the player${both ? ', at 0 too,' : ''} races her blow with an Ignite from the board: she adds another, so her card is last again, and wins`, async () => {
        let s = setSide(localGame(HUMAN), WILLOW, { wp: 0, lands: cards('landscape', 2, 9200), hand: cards('ignite', 2, 9300) });
        s = setSide(s, HUMAN, { wp: both ? 0 : 2, lands: cards('landscape', 1, 9000), hand: cards('ignite', 1, 9101) });
        const { lc, el, sent } = openLocal({ ...openWindow(s, WILLOW), finalBlow: { uid: WILLOW, both } });
        await vi.advanceTimersByTimeAsync(2_400); // She strikes, then passes over her blow.
        expect(moves(sent, WILLOW)).toEqual([
          { t: 'sacrificeLandscape', cardId: 'c9200' },
          { t: 'playCard', cardId: 'c9300', target: 'opponent' },
          { t: 'passPriority' },
        ]);

        if (both) sacrifice(el, q(el, '#my-landscapes .card[data-id="c9000"]')); // 0 → 1 WP, to pay with
        castAtWillow(el, 'c9101');
        await settle();
        expect(lc.state.stack.map((e) => e.cardInstanceId)).toEqual(['c9300', 'c9101']);
        expect(lc.state.priorityPlayer).toBe(WILLOW); // The striker's again.
        await vi.advanceTimersByTimeAsync(2_400);
        expect(moves(sent, WILLOW).slice(3)).toEqual([
          { t: 'sacrificeLandscape', cardId: 'c9201' },
          { t: 'playCard', cardId: 'c9301', target: 'opponent' },
          { t: 'passPriority' },
        ]);
        click(q(el, PASS_BUTTON));
        await settle();
        expect(result(lc.state)).toEqual([WILLOW, 'finalBlow']);
        expect(lastLog(lc.state)).toBe('⚡ FINAL BLOW: willow_opponent put the last card on the stack and wins!');
        expect(overlays(el)).toEqual(['win-overlay']);
        expect(refused(sent)).toEqual([]);
      });
    }

    it('with no lethal blow (no Ignite) no window opens, and the game ends at once: the player wins by life', async () => {
      const s = setSide(localGame(HUMAN), HUMAN, { wp: 3, lands: [], hand: cards('ignite', 1, 9100) });
      // Without her Misty Isle she can't save herself.
      const { lc, el, sent } = openLocal(withPlayer(setSide(s, WILLOW, { wp: 2, lands: [], hand: [] }), WILLOW, (ps) => ({ ...ps, ancient: null })));
      castAtWillow(el, 'c9100');
      await vi.advanceTimersByTimeAsync(1_200);
      click(q(el, PASS_BUTTON));
      await settle();
      expect(result(lc.state)).toEqual([HUMAN, 'life']);
      expect(lastLog(lc.state)).toBe('guest_1 WINS!');
      expect(overlays(el)).toEqual(['win-overlay']);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(moves(sent, WILLOW)).toEqual([{ t: 'passPriority' }]);
      expect(refused(sent)).toEqual([]);
    });

    it('a phase stop at play 2, where her window has opened, halts her strike; Continue lets her go on', async () => {
      const { el, sent, arrive } = openLocal(localGame(HUMAN));
      click(q(el, '#btn-stop-auto'));
      click(q(el, '.bp-phase-btn[data-phase="play2"]'));
      arrive({ ...openWindow(willowAtZero(localGame(HUMAN)), WILLOW), phase: 'play2' });
      expect(overlays(el)).toEqual(['breakpoint-hit-overlay']);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sent).toEqual([]);
      click(q(el, '#btn-bp-hit-continue'));
      await vi.advanceTimersByTimeAsync(2_400);
      expect(sent).toEqual(accepted(WILLOW, [
        { t: 'sacrificeLandscape', cardId: 'c9200' },
        { t: 'playCard', cardId: 'c9300', target: 'opponent' },
        { t: 'passPriority' },
      ]));
    });
  });

  describe('panels close at a local end', () => {
    it('the graveyard, opened during Willow\'s window, closes when its blow ends the game (the player\'s stack clock runs out); Return to Lobby works', async () => {
      const { lc, el } = openLocal(openWindow(willowAtZero(localGame(HUMAN)), WILLOW));
      click(q(el, '#btn-my-yard'));
      expect(q(el, '#graveyard-overlay')).not.toBeNull();
      await vi.advanceTimersByTimeAsync(2_400); // Willow strikes, then passes over its blow
      expect(lc.state.priorityPlayer).toBe(HUMAN);
      expect(q(el, '#graveyard-overlay')).not.toBeNull();

      await vi.advanceTimersByTimeAsync(30_000); // the player's 30 s: its timeout passes, and the stack resolves
      expect(result(lc.state)).toEqual([WILLOW, 'finalBlow']);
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
      expect(result(lc.state)).toEqual([WILLOW, 'life']);
      expect(overlays(el)).toEqual(['win-overlay']);
      click(q(el, '#win-overlay #btn-back-lobby'));
      expect(navs).toEqual(['lobby']);
    });
  });

  it('one local screen game through a window, start to finish: the Ancient picker, Willow\'s turn, the player\'s turn, its last-WP Ignite, the final blow, the result, the lobby', async () => {
    // Test setup on the seeded game (Willow moves first): the player at 1 WP holding
    // a landscape and two Ignites, a landscape to draw; Willow at 3 WP with an empty
    // hand and one landscape to draw. The one Math.random call, for Willow's Ancient, is
    // held at misty_isle.
    let s = genesis();
    s = withDeck(setSide(s, HUMAN, { wp: 1, hand: [...cards('landscape', 1, 9000), ...cards('ignite', 2, 9100)] }),
      HUMAN, cards('landscape', 1, 9001));
    s = withDeck(setSide(s, WILLOW, { wp: 3, hand: [] }), WILLOW, cards('landscape', 1, 9301));
    expect(s.currentTurn).toBe(WILLOW);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.25);
    onTestFinished(() => random.mockRestore());
    const { lc, el, sent } = openLocal(s);
    await vi.advanceTimersByTimeAsync(0); // Willow has chosen hers.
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
    expect(q(el, '#win-overlay .dialog-title')!.textContent).toContain('VICTORY');
    expect(refused(sent)).toEqual([]);
    click(q(el, '#win-overlay #btn-back-lobby'));
    expect(navs).toEqual(['lobby']);
  });
});
