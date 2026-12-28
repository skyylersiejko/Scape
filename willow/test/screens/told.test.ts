// @vitest-environment happy-dom
// What happened, until the player has read it (the owner, 24 Dec 2026: two Cancels on the stack, and a player who
// could not tell what had happened; "when the opponent uses an Ancient the player should be notified with a popup to
// press okay"). Once the stack is empty, after two cards or more, a window says what each card did, the last one first,
// and what came after them; the other player's Ancient gets one too, and so does their fall to 0 when they may still
// strike. Each stays until OK (or Enter, or Space), one at a time. Against Willow the game waits for it. One card
// alone, a catch-up, a game that ended and one's own Ancient show none.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { createInitialGameState, recordPriorityPass } from '../../src/game/engine';
import { finalBlowPlan } from '../../src/game/finalBlow';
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

  /**
   * Bo's Ignite at Ann; Ann's Cancel on it; Bo's Cancel on Ann's Cancel: whoever casts passes, so that the other one can
   * answer. Then both pass over each card in turn: Bo's Cancel, which takes Ann's, and the Ignite.
   */
  async function twoCancels(t: ReturnType<typeof open>) {
    await t.bo({ t: 'playCard', cardId: inHand(false, 1), target: 'opponent' });
    await t.bo(pass);
    await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: entry(t.ctl.state, inHand(false, 1)) });
    await t.ann(pass);
    await t.bo({ t: 'playCard', cardId: inHand(false, 2), target: entry(t.ctl.state, inHand(true, 1)) });
    await t.bo(pass);
    await t.ann(pass);
    expect(t.ctl.state.stack.map(e => e.cardDefId)).toEqual(['ignite']);
    await t.bo(pass);
    expect(told(t.el), 'nothing before the last card has resolved').toBeNull();
    await t.ann(pass);
  }
  const TWO_CANCELS = [
    '[stack] THE STACK RESOLVED',
    "3 · Bo's Cancel countered your Cancel.",
    "2 · Your Cancel was countered by Bo's Cancel.",
    "1 · Bo's Ignite resolved → You.",
  ];

  it('a Cancel on a Cancel: once the stack is empty, what each card did, the last one first, until OK', async () => {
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
    // Ann's turn: Ann's Ignite at Bo; Bo's Cancel on it; Ann's Cancel on Bo's Cancel. Then both pass over each card in turn.
    const mine = async () => {
      const t = open(game(ANN, ['ignite', 'cancel'], ['cancel']));
      await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: 'opponent' });
      await t.ann(pass);
      await t.bo({ t: 'playCard', cardId: inHand(false, 1), target: entry(t.ctl.state, inHand(true, 1)) });
      await t.bo(pass);
      await t.ann({ t: 'playCard', cardId: inHand(true, 2), target: entry(t.ctl.state, inHand(false, 1)) });
      for (const by of [t.ann, t.bo, t.ann, t.bo]) await by(pass);
      expect(told(t.el)).toEqual([
        '[stack] THE STACK RESOLVED',
        "3 · Your Cancel countered Bo's Cancel.",
        "2 · Bo's Cancel was countered by your Cancel.",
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
    // Bo's Grow; Ann's Cancel on it, which takes it: the two are a ritual all the same.
    const t = open(game(BO, ['cancel'], ['grow']));
    await t.bo({ t: 'playCard', cardId: inHand(false, 1) });
    await t.bo(pass);
    await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: entry(t.ctl.state, inHand(false, 1)) });
    await t.ann(pass);
    await t.bo(pass);
    expect(told(t.el)).toEqual([
      '[stack] THE STACK RESOLVED',
      "2 · Your Cancel countered Bo's Grow.",
      "1 · Bo's Grow was countered by your Cancel.",
      '[book] KNOWLEDGE DRAW: each player draws a card.',
    ]);
    expect(q(t.el, '.told-then')?.textContent).toBe('Then:');
    await vi.advanceTimersByTimeAsync(100);
    expect(q(t.el, '.ritual-toast'), 'the ritual is in the window, not in a toast as well').toBeNull();
  });

  it('a Cancel from outside the ritual breaks it: nothing under "Then:"', async () => {
    // Bo's Grow; Ann's Cancel on it; Bo's Cancel on Ann's Cancel: the Grow resolves, and nobody draws a card.
    const t = open(game(BO, ['cancel'], ['grow', 'cancel']));
    await t.bo({ t: 'playCard', cardId: inHand(false, 1) });
    await t.bo(pass);
    await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: entry(t.ctl.state, inHand(false, 1)) });
    await t.ann(pass);
    await t.bo({ t: 'playCard', cardId: inHand(false, 2), target: entry(t.ctl.state, inHand(true, 1)) });
    for (const by of [t.bo, t.ann, t.bo, t.ann]) await by(pass);
    expect(told(t.el)).toEqual([
      '[stack] THE STACK RESOLVED',
      "3 · Bo's Cancel countered your Cancel.",
      "2 · Your Cancel was countered by Bo's Cancel.",
      "1 · Bo's Grow resolved.",
    ]);
    expect(q(t.el, '.told-then')).toBeNull();
    expect([t.ctl.state.p1State.hand, t.ctl.state.p2State.hand]).toEqual([[], []]);
  });

  it('a being that died of one of the cards is still named as what that card was aimed at', async () => {
    // Bo's Grow, and on it Ann's Ignite at his Merfolk, which dies before the Grow resolves.
    const t = open(game(BO, ['ignite'], ['grow']));
    await t.bo({ t: 'playCard', cardId: inHand(false, 1) });
    await t.bo(pass);
    await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: 'c9400' });
    for (const by of [t.ann, t.bo, t.bo, t.ann]) await by(pass);
    expect(t.ctl.state.p2State.yard.map(c => c.id)).toContain('c9400');
    expect(told(t.el)).toEqual([
      '[stack] THE STACK RESOLVED',
      "2 · Your Ignite resolved → Bo's Merfolk.",
      "1 · Bo's Grow resolved.",
    ]);
  });

  it('one card alone shows no window: the board says what it did', async () => {
    const t = open(game(BO, [], ['ignite']));
    await t.bo({ t: 'playCard', cardId: inHand(false, 1), target: 'opponent' });
    await t.bo(pass);
    await t.ann(pass);
    expect(t.ctl.state.stack).toEqual([]);
    expect(told(t.el)).toBeNull();
  });

  it('a catch-up that finds the stack empty shows none: it is no move', async () => {
    const t = open(game(BO, ['cancel'], ['ignite', 'cancel']));
    await t.bo({ t: 'playCard', cardId: inHand(false, 1), target: 'opponent' });
    await t.bo(pass);
    await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: entry(t.ctl.state, inHand(false, 1)) });
    const resolved = moved(moved(t.ctl.state, ANN, pass, true), BO, pass, true);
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
    await t.bo(pass);
    await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: 'opponent' });
    for (const by of [t.ann, t.bo, t.bo, t.ann]) await by(pass); // the Ignite, then the Grow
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

  /**
   * Ann's turn, with two Ignites and `annsWp`; Bo has `bosWp`, an Ignite, and a landscape to pay for it: at 0 he can
   * strike once more, if that takes Ann to 0 as well.
   */
  const nearTheEnd = (annsWp: number, bosWp: number) => {
    const s = withPlayer(game(ANN, ['ignite', 'ignite'], ['ignite']), ANN, p => ({ ...p, willPower: annsWp }));
    return withPlayer(s, BO, p => ({ ...p, willPower: bosWp, battlefield: cards(['landscape'], 9500) }));
  };
  const BOS_LAST_STRIKE = [
    '[bolt] FINAL BLOW',
    'Bo is at 0 WP. Before the game ends, Bo may strike once more with an Ignite or a Spike.',
    'If the strike leaves you at 1 WP or more, you win. If it brings you below 1, whoever put the last card on the stack wins.',
    "You may answer the strike with your own Ignite or Spike, and then Bo may strike again. If Bo doesn't strike, you win.",
  ];

  /** Bo has fallen to 0 and may strike, and then his strike is on the stack. */
  const bosStrike = () => {
    let fallen = nearTheEnd(3, 2);
    for (const [by, action] of [[ANN, { t: 'playCard', cardId: inHand(true, 1), target: 'opponent' }], [ANN, pass], [BO, pass]] as const) fallen = moved(fallen, by, action, true);
    const struck = finalBlowPlan(fallen, BO)!.actions.reduce((at, action) => moved(at, BO, action, true), fallen);
    expect(struck.stack).toHaveLength(1);
    return { fallen, struck };
  };

  it('a page opened again while Bo may strike explains it too, but not once his strike is on the stack, or the game over', async () => {
    const { fallen, struck } = bosStrike();
    const t = open(fallen);
    expect(told(t.el)).toEqual(BOS_LAST_STRIKE);
    await ok(t.el);
    expect(told(t.el)).toBeNull();

    expect(told(open(struck).el)).toBeNull();
    expect(told(open(moved(fallen, BO, pass, true)).el)).toBeNull();
  });

  it('so does a match that is caught up in one go: nothing lies over the strike that Ann has to answer', async () => {
    const { fallen, struck } = bosStrike();
    const caughtUp = async (state: GameState) => {
      const t = open(nearTheEnd(3, 2));
      t.ctl.snapshot(state);
      await settle();
      return told(t.el);
    };
    expect(await caughtUp(fallen)).toEqual(BOS_LAST_STRIKE);
    expect(await caughtUp(struck)).toBeNull();
    const hers = moved(struck, BO, pass, true);
    expect(hers.priorityPlayer).toBe(ANN);
    expect(await caughtUp(hers)).toBeNull();
    expect(await caughtUp(moved(fallen, BO, pass, true))).toBeNull();
  });

  it.each([
    ['Ann has WP left', 3, BOS_LAST_STRIKE],
    ['Ann paid her last WP for it', 1, [
      '[bolt] FINAL BLOW',
      'You and Bo are both at 0 WP. Before the game ends, Bo may strike once more with an Ignite or a Spike.',
      'Whoever puts the last card on the stack wins.',
      "You may answer the strike with your own Ignite or Spike, and then Bo may strike again. If Bo doesn't strike, you win.",
    ]],
  ])('Bo falls to 0 and may strike before the game ends (%s): what that means, until OK, and only once', async (_case, annsWp, words) => {
    const t = open(nearTheEnd(annsWp, 2));
    await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: 'opponent' });
    await t.ann(pass);
    await t.bo(pass);
    expect(t.ctl.state.finalBlow).toEqual({ uid: BO, both: annsWp === 1 });
    expect(told(t.el)).toEqual(words);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(told(t.el), 'it stays until it is read').toEqual(words);
    await ok(t.el);
    expect(told(t.el)).toBeNull();
    expect(t.ctl.acts, 'OK is no move').toEqual([]);

    // Bo strikes, and it is Ann's to answer: nothing says it again.
    for (const action of [...finalBlowPlan(t.ctl.state, BO)!.actions, pass]) {
      await t.bo(action);
      expect(told(t.el), `after his ${action.t}`).toBeNull();
    }
    expect([t.ctl.state.stack.length, t.ctl.state.priorityPlayer]).toEqual([1, ANN]);
  });

  it('a stack of two cards that took Bo to 0: what each card did first, then what he may still do', async () => {
    const t = open(nearTheEnd(4, 3));
    await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: 'opponent' });
    await t.ann({ t: 'playCard', cardId: inHand(true, 2), target: 'opponent' });
    await t.ann(pass);
    await t.bo(pass);
    expect(t.ctl.state.finalBlow).toEqual({ uid: BO, both: false });
    expect(told(t.el)).toEqual([
      '[stack] THE STACK RESOLVED',
      '2 · Your Ignite resolved → Bo.',
      '1 · Your Ignite went to the yard without resolving.',
      '[bolt] Bo hit 0 WP: the stack is emptied (1 card to the yard).',
    ]);
    expect(t.el.querySelectorAll('.dialog.is-told').length).toBe(1);
    await ok(t.el);
    expect(told(t.el)).toEqual(BOS_LAST_STRIKE);
    await ok(t.el);
    expect(told(t.el)).toBeNull();
  });

  describe('for a screen reader, which is not in these windows: one place says what has opened by itself', () => {
    /** What it hears now, line by line. */
    const heard = (el: HTMLElement): string[] => [...q(el, '.announcer')!.children].map(line => line.textContent!);

    it('the title and the lines of the window, in a place that stays through every drawing; the keyboard stays where it was', async () => {
      const t = open(game(BO, ['cancel'], ['ignite', 'cancel']));
      const chat = document.body.appendChild(document.createElement('input'));
      chat.focus();
      const place = q(t.el, '.announcer')!;
      expect([place.getAttribute('role'), heard(t.el)]).toEqual(['status', []]);
      await twoCancels(t);
      expect(heard(t.el)).toEqual(TWO_CANCELS.map(line => line.replace('[stack] ', '')));
      const said = place.firstChild;
      await t.bo({ t: 'useAncient' }); // the board is drawn anew, the window stays: it is not said again
      expect([place.firstChild, place.childElementCount]).toEqual([said, 4]);
      await ok(t.el);
      expect(heard(t.el)).toEqual(['Bo used an Ancient', 'Misty Isle', 'SACRIFICE: Prevent all damage until end of turn.']);
      await ok(t.el);
      expect(heard(t.el)).toEqual([]);
      expect(q(t.el, '.announcer')).toBe(place);
      expect(document.activeElement).toBe(chat);
      chat.remove();
    });

    it('the final blow of either player, also on a page that is opened again', async () => {
      const ends = nearTheEnd(3, 2);
      // The place is on the page before its words are: words that came with it are not read out.
      const heardLater = async (el: HTMLElement): Promise<string[]> => {
        expect(heard(el)).toEqual([]);
        await vi.advanceTimersByTimeAsync(100);
        return heard(el).slice(0, 2);
      };
      const his = open({ ...ends, finalBlow: { uid: BO, both: false }, priorityPlayer: BO });
      expect(await heardLater(his.el)).toEqual(['FINAL BLOW', 'Bo is at 0 WP. Before the game ends, Bo may strike once more with an Ignite or a Spike.']);
      const hers = open({ ...ends, finalBlow: { uid: ANN, both: false } });
      expect(await heardLater(hers.el)).toEqual(['FINAL BLOW', 'You are at 0 WP. You have one last strike before the game ends.']);
    });

    it("a choice that the game asks for, the turn and the result; a window that the player opens takes no part in it", async () => {
      const attack = withPlayer(game(ANN, [], []), ANN, p => ({ ...p, battlefield: cards(['merfolk', 'merfolk'], 9300), attackers: ['c9300', 'c9301'] }));
      const t = open(game(ANN, [], []));
      q(t.el, '#btn-settings')!.click();
      expect(heard(t.el)).toEqual([]);
      q(t.el, '#btn-settings-close')!.click();
      t.ctl.snapshot({ ...attack, phase: 'combat', combatStep: 'pre-damage', pendingDamageChoice: true });
      expect(heard(t.el)[0]).toBe('UNBLOCKED DAMAGE');

      const u = open(game(ANN, [], []));
      await u.ann({ t: 'endTurn' });
      await u.bo(pass);
      expect(u.ctl.state.currentTurn).toBe(BO);
      expect(heard(u.el)).toEqual(["Bo's turn"]);
      await u.bo({ t: 'concede' });
      expect(heard(u.el)).toEqual(['VICTORY!', 'You defeated Bo!']);
    });
  });

  it('Bo gives up his strike before Ann has read it: the result, not this window', async () => {
    const t = open(nearTheEnd(3, 2));
    await t.ann({ t: 'playCard', cardId: inHand(true, 1), target: 'opponent' });
    await t.ann(pass);
    await t.bo(pass);
    expect(told(t.el)).toEqual(BOS_LAST_STRIKE);
    await t.bo(pass);
    expect(t.ctl.state.winner).toBe(ANN);
    expect(told(t.el)).toBeNull();
    expect(q(t.el, '#win-overlay')).not.toBeNull();
  });
});

describe('against Willow: the game waits for the OK', () => {
  beforeEach(() => {
    // The player passes by hand (auto-pass has its own test here).
    localStorage.setItem('scape.autopass.v1', '{"on":false,"explained":true}');
  });

  function open(state: GameState): { ctl: LocalController; el: HTMLElement } {
    screen?.destroy();
    const ctl = new LocalController(state, HUMAN, { now: () => Date.now() });
    screen = new GameScreen(() => {}, { controller: ctl });
    return { ctl, el: mount(screen.getElement()) };
  }
  /** `turn`'s first main phase; she holds `hers`, the player `mine`; she has no Ancient to answer with. */
  const game = (turn: Uid, mine: string[], hers: string[]) =>
    withPlayer(table(HUMAN, WILLOW, ['nest_of_swarm', 'misty_isle'], turn, [mine, hers], false), WILLOW, p => ({ ...p, ancient: null }));

  /** In `turn`'s turn: their Ignite at the other one, whose Cancel is on it, and their own Cancel on that. They have priority. */
  function twoCancels(turn: Uid): GameState {
    const first = turn === HUMAN;
    const other = first ? WILLOW : HUMAN;
    let s = first ? game(HUMAN, ['ignite', 'cancel'], ['cancel']) : game(WILLOW, ['cancel'], ['ignite', 'cancel']);
    s = moved(s, turn, { t: 'playCard', cardId: inHand(first, 1), target: 'opponent' }, false);
    s = moved(moved(s, turn, pass, false), other, { t: 'playCard', cardId: inHand(!first, 1), target: entry(s, inHand(first, 1)) }, false);
    return moved(moved(s, other, pass, false), turn, { t: 'playCard', cardId: inHand(first, 2), target: entry(s, inHand(!first, 1)) }, false);
  }
  const HER_TWO_CANCELS = [
    '[stack] THE STACK RESOLVED',
    "3 · Willow's Cancel countered your Cancel.",
    "2 · Your Cancel was countered by Willow's Cancel.",
    "1 · Willow's Ignite resolved → You.",
  ];

  // Whose turn it is passes first over each card, so the other one's pass empties the stack.
  it.each([
    ["on the player's pass in her turn", WILLOW, HER_TWO_CANCELS, 2_000],
    ["on her pass in the player's turn", HUMAN, [
      '[stack] THE STACK RESOLVED',
      "3 · Your Cancel countered Willow's Cancel.",
      "2 · Willow's Cancel was countered by your Cancel.",
      '1 · Your Ignite resolved → Willow.',
    ], 30_000],
  ])('the last card resolves %s: the window, and nothing moves until OK', async (_when, turn, words, next) => {
    const { ctl, el } = open(twoCancels(turn));
    // Two cards resolve, the second Cancel and the Ignite, each after two passes.
    for (const by of [turn, turn === HUMAN ? WILLOW : HUMAN, turn, turn === HUMAN ? WILLOW : HUMAN]) {
      expect(ctl.state.priorityPlayer).toBe(by);
      expect(told(el), 'nothing before the last card has resolved').toBeNull();
      if (by === HUMAN) expect(ctl.actNow(pass).ok).toBe(true);
      else await vi.advanceTimersByTimeAsync(1_200); // she passes, with nothing left to play
    }
    expect(ctl.state.stack).toEqual([]);
    expect(told(el)).toEqual(words);
    // Whoever's turn it is goes on after it, she or the player's clock: not while the window is open.
    const held = ctl.state;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ctl.state).toBe(held);
    await ok(el);
    await vi.advanceTimersByTimeAsync(next);
    expect(ctl.state).not.toBe(held);
  });

  it('the window comes where the game passes for the player too, and waits for their OK', async () => {
    localStorage.setItem('scape.autopass.v1', '{"on":true,"explained":true}');
    const { ctl, el } = open(twoCancels(WILLOW));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ctl.state.stack).toEqual([]);
    expect(told(el)).toEqual(HER_TWO_CANCELS);
    const held = ctl.state;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ctl.state).toBe(held);
    await ok(el);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ctl.state).not.toBe(held);
  });

  it('she falls to 0 and may strike: the window, and she strikes only after OK', async () => {
    // The player's Ignite at her, which she has passed over already. At 0 she has a landscape to give up and an Ignite, and the player 2 WP left.
    let s = withPlayer(game(HUMAN, ['ignite'], ['ignite']), HUMAN, p => ({ ...p, willPower: 3 }));
    s = withPlayer(s, WILLOW, p => ({ ...p, willPower: 2, battlefield: cards(['landscape'], 9500) }));
    s = moved(s, HUMAN, { t: 'playCard', cardId: inHand(true, 1), target: 'opponent' }, false);
    const { ctl, el } = open(recordPriorityPass(s, WILLOW).state);
    expect(ctl.actNow(pass).ok).toBe(true);
    expect(ctl.state.finalBlow).toEqual({ uid: WILLOW, both: false });
    expect(told(el)?.slice(0, 2)).toEqual(['[bolt] FINAL BLOW', 'Willow is at 0 WP. Before the game ends, Willow may strike once more with an Ignite or a Spike.']);
    const held = ctl.state;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ctl.state).toBe(held);

    await ok(el);
    expect(told(el)).toBeNull();
    await vi.advanceTimersByTimeAsync(1_200);
    expect(ctl.state.stack.map(e => [e.playerId, e.cardDefId])).toEqual([[WILLOW, 'ignite']]);
    // The rest of her strike says nothing more: her pass, and then it is the player's to answer.
    await vi.advanceTimersByTimeAsync(1_200);
    expect(ctl.state.priorityPlayer).toBe(HUMAN);
    expect(told(el)).toBeNull();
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
