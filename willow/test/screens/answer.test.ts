// @vitest-environment happy-dom
// A card that may answer the stack can always be cast (the owner, 28 Dec 2026: "a player should always be able to add to
// the stack when allowed"). Online a message stands aside: it lies over nothing, and goes with the player's next move. A
// spell that is pressed while the other player still goes first waits for their pass, and goes out by itself. It can be
// let go anywhere on the table, its box begins with casting it, and the opened pile has a button that casts. The game
// itself is the reducer's: these are the clicks, and what the screen says.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { createInitialGameState, getPlayerState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { LocalController } from '../../src/match/LocalController';
import { GameScreen } from '../../src/screens/GameScreen';
import { drag, mouse } from '../ui/drag';
import { seen } from '../ui/seen';
import { DESKTOP, FakeOnlineController, HUMAN, PASS_BUTTON, PHONE, SEED, T, TABLET, WILLOW, genesis, mount, windowSize, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';
const SIDEWAYS = [844, 390] as const;
/** So long a message has to be in view before a move takes it along, and so long no press counts after a card went out by itself. */
const SEEN_MS = 1000;
const LATE_PRESS_MS = 500;

/** The id of `owner`'s n-th card in the hand, from 1. */
const inHand = (owner: Uid, n: number): string => `c${(owner === ANN || owner === HUMAN ? 9100 : 9200) + n}`;
const cards = (defs: string[], from: number): CardInstance[] =>
  defs.map((defId, i) => ({ id: `c${from + i}`, defId, exhausted: false, counters: 0 }));

/** `turn`'s first main phase with priority, an empty stack, these hands and one Merfolk each (c9300 Ann's, c9400 Bo's). */
function table(s: GameState, turn: Uid, hands: Record<Uid, string[]>): GameState {
  for (const uid of [s.player1, s.player2]) {
    const first = uid === s.player1;
    s = withPlayer(s, uid, p => ({
      ...p, hand: cards(hands[uid] ?? [], first ? 9101 : 9201), battlefield: cards(['merfolk'], first ? 9300 : 9400),
    }));
  }
  return { ...s, currentTurn: turn, priorityPlayer: turn, phase: 'play1', combatStep: 'none', stack: [], p1TurnCount: 1, p2TurnCount: 1 };
}

function online(turn: Uid, ann: string[], bo: string[], bosAncient = 'misty_isle'): GameState {
  let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, bosAncient]] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  return table(s, turn, { [ANN]: ann, [BO]: bo });
}

let screen: GameScreen | null = null;

/** Ann's screen of the match against Bo; `bo` brings in a move of his as the database would. */
function open(state: GameState, opponentName = 'Bo') {
  screen?.destroy(); // a test that opens a second screen closes the first
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName });
  return {
    ctl,
    el: mount(screen.getElement()),
    async bo(...actions: GameAction[]) {
      for (const action of actions) {
        const r = ctl.arrive(BO, action);
        if (!r.ok) throw new Error(`Bo's ${action.t}: ${r.reason}`);
      }
      await settle();
    },
  };
}
type Opened = ReturnType<typeof open>;

const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);
const settle = () => vi.advanceTimersByTimeAsync(0);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** A click as the browser reports it: where, and the how-manieth of a quick run of clicks it is. */
async function click(el: HTMLElement, sel: string, at: [x: number, y: number] = [10, 10], detail = 1): Promise<void> {
  const target = q(el, sel);
  expect(target, sel).not.toBeNull();
  target!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail, clientX: at[0], clientY: at[1] }));
  await settle();
}
const key = async (code: 'Space' | 'Escape' | 'Enter') => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: code === 'Space' ? ' ' : code, code, bubbles: true, cancelable: true }));
  await settle();
};
const card = (id: string) => `#hand-cards .hand-card[data-id="${id}"]`;
/** Ann's first card, in her hand. */
const FIRST = card(inHand(ANN, 1));

const pass: GameAction = { t: 'passPriority' };
/** `owner` casts the n-th card of the hand, at the other player if it is aimed at anything. */
const cast = (owner: Uid, n: number, target?: string): GameAction => ({ t: 'playCard', cardId: inHand(owner, n), ...(target ? { target } : {}) });
/** The stack entry of that card. */
const entry = (s: GameState, cardId: string): string => s.stack.find(e => e.cardInstanceId === cardId)!.id;
/** Ann's n-th card, a Cancel, at that card of Bo's. */
const cancelOn = (t: Opened, n: number, bosCard: number): GameAction => cast(ANN, n, entry(t.ctl.state, inHand(BO, bosCard)));

const toast = (el: HTMLElement): string | undefined => q(el, '#notice-toast')?.textContent?.trim();
/** What the board says about the stack: a phone in the stack's popup, the wide board in the line between the two sides. */
const says = (el: HTMLElement): string =>
  seen(q(el, '.priority-banner-player') ?? q(el, '.priority-banner-theirs') ?? q(el, '.center-phase-desc')).trim();
/** The message that is shown: its title. Null: none. */
const message = (el: HTMLElement): string | null => {
  const o = q(el, '.dialog.is-told');
  return o && seen(o.querySelector('.dialog-title')).trim();
};
/** The wide board's pile, opened out for a Cancel: its cards from the top down, as their buttons name them. */
const picks = (el: HTMLElement): string[] => [...el.querySelectorAll('.stack-pick')].map(b => b.getAttribute('aria-label') ?? '');
const USED = '[ancient] Bo used an Ancient';

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  windowSize(DESKTOP);
  localStorage.clear();
  localStorage.setItem('scape.autopass.v1', '{"on":false,"explained":true}');
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.useRealTimers();
});

/** Bo's turn. He has used his Ancient, and the message of it is in view for `seenFor` ms; then he casts his cards and passes. */
async function underMessage(ann: string[], bo: GameAction[], seenFor = SEEN_MS): Promise<Opened> {
  const t = open(online(BO, ann, ['grow', 'ignite']));
  await t.bo({ t: 'useAncient' });
  expect(message(t.el)).toBe(USED);
  await wait(seenFor);
  await t.bo(...bo, pass);
  return t;
}

describe('online a message stands aside', () => {
  it('it is no window over the board, and the click on the Cancel under it counts and takes it along', async () => {
    const t = await underMessage(['cancel'], [cast(BO, 1)]);
    const box = q(t.el, '#their-ancient-overlay')!;
    expect(box.matches('.overlay.is-aside')).toBe(true);
    expect(box.querySelector('.dialog')!.getAttribute('aria-modal'), 'the board beside it can be used').toBeNull();
    const cancel = cancelOn(t, 1, 1);
    await click(t.el, FIRST);
    expect(t.ctl.acts).toEqual([cancel]);
    expect(message(t.el)).toBeNull();
  });

  it('one that has only just come stays until OK', async () => {
    const t = await underMessage(['cancel'], [cast(BO, 1)], SEEN_MS - 1);
    await click(t.el, FIRST);
    expect(t.ctl.acts).toHaveLength(1);
    expect(message(t.el)).toBe(USED);
    await click(t.el, '#btn-told-ok');
    expect(message(t.el)).toBeNull();
    expect(t.ctl.acts).toHaveLength(1);
  });

  it('a move that goes out by itself leaves it: her auto-pass, and a spell that waited for his pass', async () => {
    const t = await underMessage(['cancel'], [cast(BO, 1)]);
    t.ctl.arrive(ANN, pass); // auto-pass sends it past the screen (ui/match/AutoPassChip.ts)
    await settle();
    expect(message(t.el)).toBe(USED);

    const u = open(online(BO, ['cancel'], ['grow']));
    await u.bo({ t: 'useAncient' });
    await wait(SEEN_MS);
    await u.bo(cast(BO, 1));
    await click(u.el, FIRST);
    await u.bo(pass);
    expect(u.ctl.acts).toHaveLength(1);
    expect(message(u.el)).toBe(USED);
  });

  it('Escape puts a Cancel back that is aimed under it', async () => {
    const t = await underMessage(['cancel'], [cast(BO, 1), cast(BO, 2, 'opponent')]);
    await click(t.el, FIRST);
    expect(picks(t.el)).toHaveLength(2);
    expect(message(t.el), 'to open the pile is no move').toBe(USED);
    await key('Escape');
    expect([picks(t.el), message(t.el), t.ctl.acts]).toEqual([[], USED, []]);
  });

  it.each(['Space', 'Enter'] as const)('%s reads it first; Space passes only after that', async (code) => {
    const t = await underMessage(['cancel'], [cast(BO, 1)]);
    await key(code);
    expect([message(t.el), t.ctl.acts]).toEqual([null, []]);
    await key('Space');
    expect(t.ctl.acts).toEqual([pass]);
  });

  it('a window that Ann has opened lies over it: Escape closes that one, and Space is not its OK', async () => {
    const t = await underMessage(['cancel'], [cast(BO, 1)]);
    await click(t.el, '#btn-settings');
    expect(q(t.el, '.overlay:not(.is-aside)')).not.toBeNull();
    await key('Space');
    expect(message(t.el)).toBe(USED);
    await key('Escape');
    expect(q(t.el, '.overlay:not(.is-aside)')).toBeNull();
    expect([message(t.el), t.ctl.acts]).toEqual([USED, []]);
  });

  it('a phone that is turned under it gets its other board at once', async () => {
    windowSize(PHONE);
    // Her own turn, where the Rituals button stands behind the round one upright, and in the open sideways.
    const t = open(online(ANN, ['cancel'], []));
    t.ctl.arrive(ANN, { t: 'advancePhase' });
    await t.bo({ t: 'useAncient' }, pass);
    const behindTheRoundOne = () => q(t.el, '#btn-rituals')!.closest('.more-list') !== null;
    expect([message(t.el), behindTheRoundOne()]).toEqual([USED, true]);
    windowSize(SIDEWAYS);
    await settle();
    expect([message(t.el), behindTheRoundOne()]).toEqual([USED, false]);
  });

  it('the sign of the turn goes as soon as a card lies on the stack', async () => {
    const t = open(online(ANN, ['cancel'], []));
    t.ctl.snapshot(online(BO, ['cancel'], ['grow']));
    await settle();
    expect(q(t.el, '.turn-popup-overlay')).not.toBeNull();
    await t.bo(cast(BO, 1));
    expect(q(t.el, '.turn-popup-overlay')).toBeNull();
    await t.bo(pass);
    await click(t.el, FIRST);
    expect(t.ctl.acts).toHaveLength(1);
  });

  it('against Willow it lies over the board, as before', () => {
    const ctl = new LocalController(genesis(), HUMAN, { now: () => Date.now() });
    ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
    ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, WILLOW);
    const s = table(ctl.state, WILLOW, {});
    const local = new LocalController(s, HUMAN, { now: () => Date.now() });
    screen = new GameScreen(() => {}, { controller: local });
    const el = mount(screen.getElement());
    local.actNow({ t: 'useAncient' }, WILLOW);
    expect(message(el)).toBe('[ancient] Willow used an Ancient');
    expect(q(el, '.overlay.is-aside')).toBeNull();
    expect(q(el, '#their-ancient-overlay .dialog')!.getAttribute('aria-modal')).toBe('true');
  });
});

/** Bo's Grow lies on the stack in his turn, and he still goes first; Ann holds these cards. */
async function grown(ann: string[] = ['cancel'], bo: string[] = [], edit: (s: GameState) => GameState = s => s): Promise<Opened> {
  const t = open(edit(online(BO, ann, ['grow', ...bo])));
  await t.bo(cast(BO, 1));
  return t;
}
const BO_FIRST = "Bo's Grow is on the stack. You can answer when Bo passes.";
const WAITS = 'Your Cancel goes out as soon as Bo passes.';

describe('a spell pressed too early', () => {
  it.each([
    ['the wide board', DESKTOP, WAITS],
    ['the small board', TABLET, '[bolt] Your Cancel goes out when they pass.'],
    ["a phone's board", PHONE, '[bolt] Your Cancel goes out when they pass.'],
    ["a phone's board, sideways", SIDEWAYS, '[bolt] Your Cancel goes out when they pass.'],
  ] as const)('%s: it waits, marked, and goes out by itself when Bo passes', async (_board, size, line) => {
    windowSize(size);
    const t = await grown();
    await click(t.el, FIRST);
    expect([t.ctl.acts, says(t.el), toast(t.el)]).toEqual([[], line, undefined]);
    expect(q(t.el, FIRST)!.matches('.selected')).toBe(true);
    expect([...t.el.querySelectorAll('#btn-keep')].map(b => b.textContent)).toEqual(["Don't cast it"]);
    const cancel = cancelOn(t, 1, 1);
    await t.bo(pass);
    expect(t.ctl.acts).toEqual([cancel]);
    expect(q(t.el, '#btn-keep')).toBeNull();
    expect(getPlayerState(t.ctl.state, ANN).hand).toEqual([]);
  });

  it("goes out as well when Bo's time is over", async () => {
    const t = await grown();
    await click(t.el, FIRST);
    const cancel = cancelOn(t, 1, 1);
    vi.setSystemTime(t.ctl.state.deadline!.at);
    expect(t.ctl.arrive(ANN, { t: 'claimTimeout' }).ok).toBe(true);
    await settle();
    expect(t.ctl.acts).toEqual([cancel]);
  });

  it('with two cards there it opens the pile instead, and an Ignite asks what it is aimed at', async () => {
    const t = await grown(['cancel'], ['ignite']);
    await t.bo(cast(BO, 2, 'opponent'));
    await click(t.el, FIRST);
    await t.bo(pass);
    expect([t.ctl.acts, picks(t.el)]).toEqual([[], ["Cancel 2 · Bo's Ignite → You", "Cancel 1 · Bo's Grow"]]);

    const u = await grown(['ignite']);
    await click(u.el, FIRST);
    await u.bo(pass);
    expect(u.ctl.acts).toEqual([]);
    expect(seen(q(u.el, '#target-overlay .dialog-title'))).toBe('[bolt] Choose a Target');
  });

  it.each([
    ['Escape', () => key('Escape')],
    ["the button Don't cast it", (t: Opened) => click(t.el, '#btn-keep')],
  ] as const)('%s takes it back', async (_how, takeBack) => {
    const t = await grown();
    await click(t.el, FIRST);
    await takeBack(t);
    expect([says(t.el), q(t.el, FIRST)!.matches('.selected'), q(t.el, '#btn-keep')]).toEqual([BO_FIRST, false, null]);
    await t.bo(pass);
    expect(t.ctl.acts).toEqual([]);
  });

  it('another card takes its place; the same card again does not take it back', async () => {
    const t = await grown(['ignite', 'cancel']);
    await click(t.el, FIRST);
    expect(says(t.el)).toBe('Your Ignite goes out as soon as Bo passes.');
    await click(t.el, card(inHand(ANN, 2)), [200, 10]);
    expect(says(t.el)).toBe(WAITS);
    await wait(1_000);
    await click(t.el, card(inHand(ANN, 2)), [200, 10]);
    expect(says(t.el)).toBe(WAITS);
    const cancel = cancelOn(t, 2, 1);
    await t.bo(pass);
    expect(t.ctl.acts).toEqual([cancel]);
  });

  it('another card of his, or fewer WP than at the click: it stays in the hand, and a note says so', async () => {
    const t = await grown(['cancel'], ['ignite']);
    await click(t.el, FIRST);
    await t.bo(cast(BO, 2, 'opponent'));
    expect(toast(t.el)).toBe('The stack has changed: your Cancel stays with you.');
    await t.bo(pass);
    expect([t.ctl.acts, picks(t.el)]).toEqual([[], []]);

    const u = open(online(BO, ['cancel'], ['grow'], 'smoldering_volcano'));
    await u.bo(cast(BO, 1));
    await click(u.el, FIRST);
    await u.bo({ t: 'useAncient', target: 'opponent' });
    expect(toast(u.el)).toBe('You have fewer WP now: your Cancel stays with you.');
    await u.bo(pass);
    expect(u.ctl.acts).toEqual([]);
  });

  it.each([
    ['a card she cannot pay', ['cancel'], (s: GameState) => withPlayer(s, ANN, p => ({ ...p, willPower: 2 }))],
    ['a being', ['pondus'], (s: GameState) => s],
  ])('no wait for %s: a note, as before', async (_what, hand, edit) => {
    const t = await grown(hand, [], edit);
    await click(t.el, FIRST);
    expect([says(t.el), q(t.el, '#btn-keep')]).toEqual([BO_FIRST, null]);
    expect(toast(t.el)).toBeTruthy();
    await t.bo(pass);
    expect(t.ctl.acts).toEqual([]);
  });

  it('no wait with an empty stack, nor once Ann herself has passed: a pass of his would resolve the card', async () => {
    const t = open(online(BO, ['cancel'], []));
    await click(t.el, FIRST);
    expect([toast(t.el), q(t.el, '#btn-keep')]).toEqual(['Not yet: Bo has priority.', null]);

    const u = open(online(ANN, ['ignite', 'cancel'], []));
    await click(u.el, FIRST);
    await click(u.el, '#target-overlay .btn-target[data-target="opponent"]', [60, 60]);
    await wait(1_000);
    await click(u.el, PASS_BUTTON);
    await click(u.el, card(inHand(ANN, 2)), [200, 10]);
    expect([toast(u.el), q(u.el, '#btn-keep')]).toEqual(['Not yet: Bo has priority.', null]);
  });

  it('in a final blow only an Ignite or a Spike counts: such a card waits for his pass, a Cancel says why not', async () => {
    // Ann's Ignite takes Bo to 0. His own, which a landscape pays for, would take her there too: he may strike once more.
    const last = withPlayer(online(ANN, ['ignite', 'cancel', 'ignite'], ['ignite']), ANN, p => ({ ...p, willPower: 3 }));
    const t = open(withPlayer(last, BO, p => ({ ...p, willPower: 2, battlefield: cards(['landscape'], 9500) })));
    t.ctl.arrive(ANN, cast(ANN, 1, 'opponent'));
    t.ctl.arrive(ANN, pass);
    await t.bo(pass);
    expect(t.ctl.state.finalBlow?.uid).toBe(BO);
    await t.bo({ t: 'sacrificeLandscape', cardId: 'c9500' }, cast(BO, 1, 'opponent'));
    expect([t.ctl.state.stack.length, t.ctl.state.priorityPlayer]).toEqual([1, BO]);
    await click(t.el, card(inHand(ANN, 2)));
    expect([toast(t.el), q(t.el, '#btn-keep')]).toEqual(['Not yet: Bo has priority.', null]);
    await click(t.el, card(inHand(ANN, 3)), [200, 10]);
    expect(says(t.el)).toBe('Your Ignite goes out as soon as Bo passes.');
    await key('Escape');
    await t.bo(pass);
    await click(t.el, card(inHand(ANN, 2)), [400, 10]);
    expect([t.ctl.acts, toast(t.el)]).toEqual([[], 'During a final blow only an Ignite or a Spike from the hand can be cast.']);
  });

  it('for half a second after it no press counts: the cards of the hand have moved', async () => {
    const t = await grown(['cancel', 'ignite']);
    await click(t.el, FIRST);
    await t.bo(pass);
    expect(t.ctl.acts).toHaveLength(1);
    await wait(LATE_PRESS_MS - 1);
    await click(t.el, card(inHand(ANN, 2)), [200, 10]);
    expect(q(t.el, '#target-overlay')).toBeNull();
    await wait(1);
    await click(t.el, card(inHand(ANN, 2)), [200, 10]);
    expect(q(t.el, '#target-overlay')).not.toBeNull();
  });

  it('when the move is refused the card is back, and presses count at once', async () => {
    const t = await grown();
    await click(t.el, FIRST);
    t.ctl.mode = { refuse: 'it is not your turn' };
    await t.bo(pass);
    expect(t.ctl.acts).toHaveLength(1);
    expect(q(t.el, FIRST)).not.toBeNull();
    t.ctl.mode = 'apply';
    await click(t.el, FIRST, [200, 10]);
    expect(t.ctl.acts).toHaveLength(2);
  });

  it('against Willow too', async () => {
    const ctl = new LocalController(genesis(), HUMAN, { now: () => Date.now() });
    ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
    ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, WILLOW);
    const s = table(ctl.state, WILLOW, { [HUMAN]: ['cancel'], [WILLOW]: ['spike'] });
    const spike = applyAction(s, WILLOW, cast(WILLOW, 1, 'opponent'), { now: T, online: false });
    if (!spike.ok) throw new Error(spike.reason);
    const local = new LocalController(spike.state, HUMAN, { now: () => Date.now() });
    screen = new GameScreen(() => {}, { controller: local });
    const el = mount(screen.getElement());
    await click(el, FIRST);
    expect(says(el)).toBe('Your Cancel goes out as soon as Willow passes.');
    await wait(1_300); // she passes
    expect(local.state.stack.map(e => e.cardDefId)).toEqual(['spike', 'cancel']);
  });
});

describe('a spell let go on the table is cast', () => {
  /** `from` taken to `onto` and let go there. */
  const take = async (t: Opened, onto: string, from = FIRST) => {
    drag(q(t.el, from)!, q(t.el, onto)!);
    await settle();
  };
  const answered = async (ann = ['cancel'], bo: string[] = [], edit?: (s: GameState) => GameState) => {
    const t = await grown(ann, bo, edit);
    await t.bo(pass);
    return t;
  };

  it.each([
    ['the stack', DESKTOP, '.stack-col .stack-entry'],
    ['the middle', DESKTOP, '.center-phase-desc'],
    ["Bo's side", DESKTOP, '.opponent-area'],
    ["Bo's being", DESKTOP, '.card[data-id="c9400"]'],
    ['the ritual zone', DESKTOP, '#ritual-zone'],
    ['the stack of the small board', TABLET, '.stack-popup .stack-list'],
    ["the small board's ritual zone", TABLET, '#ritual-zone'],
  ] as const)('on %s', async (_where, size, onto) => {
    windowSize(size);
    const t = await answered();
    const cancel = cancelOn(t, 1, 1);
    await take(t, onto);
    expect(t.ctl.acts).toEqual([cancel]);
  });

  it('while Bo still goes first it waits there, as after a click', async () => {
    const t = await grown();
    await take(t, '.stack-col .stack-entry');
    expect([t.ctl.acts, says(t.el)]).toEqual([[], WAITS]);
    await t.bo(pass);
    expect(t.ctl.acts).toHaveLength(1);
  });

  it('the decks and the yards take nothing, and a being keeps to its own places', async () => {
    for (const [size, piles] of [[DESKTOP, ['.opp-piles', '.my-piles']], [TABLET, ['.opponent-area .piles', '.player-area .piles']]] as const) {
      windowSize(size);
      const t = await answered();
      for (const pile of piles) await take(t, pile);
      expect(t.ctl.acts).toEqual([]);
    }

    windowSize(DESKTOP);
    const u = open(withPlayer(online(ANN, ['insect'], []), ANN, p => ({ ...p, battlefield: cards(['landscape', 'landscape'], 9300) })));
    await take(u, '.opponent-area');
    await take(u, '.center-phase-desc');
    expect(u.ctl.acts).toEqual([]);
    await take(u, '#my-being-zone');
    expect(u.ctl.acts).toEqual([cast(ANN, 1)]);
  });

  it('the box of the stack lights up while the spell is over the table', async () => {
    windowSize(TABLET);
    const t = await answered();
    q(t.el, FIRST)!.dispatchEvent(mouse('pointerdown'));
    q(t.el, '.opponent-area')!.dispatchEvent(mouse('pointermove', 40, 40));
    expect(q(t.el, '.stack-popup')!.matches('.drag-over')).toBe(true);
    q(t.el, '.opponent-area .piles')!.dispatchEvent(mouse('pointermove', 60, 40));
    expect(q(t.el, '.stack-popup')!.matches('.drag-over')).toBe(false);
  });

  it('on a card of the opened pile it takes that one', async () => {
    const t = await grown(['cancel'], ['ignite']);
    await t.bo(cast(BO, 2, 'opponent'), pass);
    await click(t.el, FIRST);
    const grow = cancelOn(t, 1, 1);
    await take(t, `.stack-pick[data-cancel-at="${grow.t === 'playCard' ? grow.target : ''}"]`);
    expect(t.ctl.acts).toEqual([grow]);
  });

  it("on the ritual zone it still goes into a ritual that Ann has begun there, and with no card of Bo's on the stack", async () => {
    // Her own turn, with a Landscape in the zone: Ignite Surge is Ignite and a landscape.
    const begun = withPlayer(online(ANN, ['ignite'], []), ANN, p => ({ ...p, ritualZone: cards(['landscape'], 9500) }));
    const t = open(begun);
    await take(t, '#ritual-zone');
    expect(t.ctl.acts).toEqual([{ t: 'ritualAdd', cardId: inHand(ANN, 1) }]);
  });

  it('a click that slips by less than ten pixels is a click', async () => {
    const t = await answered();
    const cancel = cancelOn(t, 1, 1);
    const held = q(t.el, FIRST)!;
    held.dispatchEvent(mouse('pointerdown', 100, 100));
    held.dispatchEvent(mouse('pointermove', 106, 107));
    expect(t.el.querySelector('.dragging')).toBeNull();
    held.dispatchEvent(mouse('pointerup', 106, 107));
    await click(t.el, FIRST, [106, 107]);
    expect(t.ctl.acts).toEqual([cancel]);
  });
});

describe("a card's box begins with playing it", () => {
  /** The box of that card, opened as with the right button: its items. */
  const box = (el: HTMLElement, id: string): string[] => {
    q(el, `.card[data-id="${id}"]`)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    return [...el.querySelectorAll('#card-sheet .card-sheet-item')].map(i => seen(i).trim());
  };
  const PLAY = '#card-sheet .card-sheet-item[data-item="play"]';

  it("names Bo's card when only that one is there, and casts it", async () => {
    const t = await grown();
    await t.bo(pass);
    expect(box(t.el, inHand(ANN, 1))[0]).toBe("[play] Cast it on Bo's Grow");
    const cancel = cancelOn(t, 1, 1);
    await wait(1_000);
    await click(t.el, PLAY);
    expect(t.ctl.acts).toEqual([cancel]);
  });

  it('else it says what is done with that kind of card', async () => {
    const t = open(online(ANN, ['cancel', 'ignite', 'pondus', 'landscape'], []));
    expect([1, 2, 3, 4].map(n => box(t.el, inHand(ANN, n))[0])).toEqual(['[play] Cast it', '[play] Cast it', '[play] Play it', '[play] Play it']);
    // What is in play already, or Bo's, is not played.
    expect(box(t.el, 'c9300').filter(i => i.startsWith('[play]'))).toEqual([]);
    expect(box(t.el, 'c9400').filter(i => i.startsWith('[play]'))).toEqual([]);
  });

  it('too early, it waits as after a click', async () => {
    const t = await grown();
    box(t.el, inHand(ANN, 1));
    await wait(1_000);
    await click(t.el, PLAY);
    expect([t.ctl.acts, says(t.el)]).toEqual([[], WAITS]);
  });

  it('a spell in the ritual zone: a click opens its box, which takes it back and casts it', async () => {
    const zone = withPlayer(online(ANN, ['ignite', 'landscape'], ['grow']), ANN, p => ({ ...p, hand: cards(['ignite'], 9101), ritualZone: cards(['cancel'], 9500) }));
    const t = open(zone);
    await click(t.el, FIRST);
    await click(t.el, '#target-overlay .btn-target[data-target="opponent"]', [60, 60]);
    await wait(1_000);
    await click(t.el, PASS_BUTTON);
    await t.bo(cast(BO, 1), pass);
    const sent = t.ctl.acts.length;
    await click(t.el, '#ritual-zone .card[data-id="c9500"]', [300, 300]);
    expect(seen(q(t.el, PLAY)).trim()).toBe('[play] Take it back and cast it');
    await wait(1_000);
    await click(t.el, PLAY);
    expect(t.ctl.acts[sent]).toEqual({ t: 'ritualRemove', cardId: 'c9500' });
    // Two cards are there, Ann's own Ignite too: the pile asks which one.
    expect(picks(t.el)).toEqual(["Cancel 2 · Bo's Grow", 'Cancel 1 · your Ignite → Bo']);
  });
});

describe('the opened pile has a button that casts', () => {
  const TAKES = '.stack-col.is-choosing #btn-cancel-newest';

  it("Bo's newest card that no Cancel takes yet; the cards themselves can be pressed as before", async () => {
    const t = await grown(['cancel', 'cancel'], ['ignite']);
    await t.bo(cast(BO, 2, 'opponent'), pass);
    await click(t.el, FIRST);
    expect(q(t.el, TAKES)!.textContent).toBe("Cancel Bo's Ignite");
    expect(q(t.el, '#btn-exile-for-ancient'), 'the exile is in the box of the card').toBeNull();
    const first = cancelOn(t, 1, 2);
    await click(t.el, TAKES, [900, 500]);
    expect(t.ctl.acts).toEqual([first]);

    // Her Cancel takes the Ignite: the next one is for the Grow.
    await wait(1_000);
    await click(t.el, card(inHand(ANN, 2)), [200, 10]);
    expect(q(t.el, TAKES)!.textContent).toBe("Cancel Bo's Grow");
  });

  it('with nothing of his to take, the new Ancient stands there instead', async () => {
    const t = open(online(ANN, ['ignite', 'cancel'], []));
    await click(t.el, FIRST);
    await click(t.el, '#target-overlay .btn-target[data-target="opponent"]', [60, 60]);
    await wait(1_000);
    await click(t.el, card(inHand(ANN, 2)), [200, 10]);
    expect(q(t.el, TAKES)).toBeNull();
    expect(q(t.el, '#btn-exile-for-ancient')).not.toBeNull();
  });

  it('a long name is not said on it, and a hostile one is text', async () => {
    const named = async (name: string) => {
      const t = open(online(BO, ['cancel'], ['grow', 'ignite']), name);
      await t.bo(cast(BO, 1), cast(BO, 2, 'opponent'), pass);
      await click(t.el, FIRST);
      expect(t.el.querySelector('img[src="x"]')).toBeNull();
      return q(t.el, TAKES)!.textContent;
    };
    expect(await named('Bartholomew')).toBe('Cancel their Ignite');
    expect(await named('<img src=x')).toBe("Cancel <img src=x's Ignite");
  });

  it.each([['a phone', PHONE], ['a tablet', TABLET]] as const)('on %s the window has that card in green, and the new Ancient in plain letters', async (_board, size) => {
    windowSize(size);
    const t = await grown(['cancel'], ['ignite']);
    await t.bo(cast(BO, 2, 'opponent'), pass);
    await click(t.el, FIRST);
    expect([...t.el.querySelectorAll('#target-overlay .btn-green')].map(b => b.textContent)).toEqual(["2 · Bo's Ignite → You"]);
    expect(q(t.el, '#btn-exile-cancel .dialog-option')!.matches('.is-plain')).toBe(true);
  });

  it('the Cancel pressed again: back into the hand on the wide board; elsewhere its window opens again', async () => {
    const t = await grown(['cancel'], ['ignite']);
    await t.bo(cast(BO, 2, 'opponent'), pass);
    await click(t.el, FIRST);
    await wait(1_000);
    await click(t.el, FIRST);
    expect([picks(t.el), t.ctl.acts]).toEqual([[], []]);

    windowSize(PHONE);
    const u = await grown(['cancel'], ['ignite']);
    await u.bo(cast(BO, 2, 'opponent'), pass);
    await click(u.el, FIRST);
    u.ctl.snapshot({ ...u.ctl.state }); // a catch-up draws the board again, and the window is gone
    await wait(1_000);
    q(u.el, '#target-overlay')?.remove();
    await click(u.el, FIRST);
    expect(q(u.el, '#target-overlay')).not.toBeNull();
  });
});

describe('what glows', () => {
  const gold = (el: HTMLElement): string[] => [...el.querySelectorAll<HTMLElement>('#hand-cards .fits-ritual')].map(c => c.dataset.def ?? '');
  /** Ann's turn, five cards in her yard (Void Cancel is within reach), an Ignite there that three landscapes would pay for: her Ignite, and Bo's answer to it with a Spike. */
  const voidCancel = () => withPlayer(online(ANN, ['ignite', 'cancel'], ['spike']), ANN, p => ({
    ...p, yard: cards(['pondus', 'insect', 'shroon', 'cephalodon', 'ignite'], 9600), battlefield: [...p.battlefield, ...cards(['landscape', 'landscape', 'landscape'], 9700)],
  }));

  it("the Cancel is no card for the ritual zone while one of Bo's waits on the stack, and the Rituals button is plain", async () => {
    const t = open(voidCancel());
    expect(gold(t.el)).toContain('cancel');
    expect(q(t.el, '#btn-rituals')!.className).toMatch(/btn-gold/);
    await click(t.el, FIRST);
    await click(t.el, '#target-overlay .btn-target[data-target="opponent"]', [60, 60]);
    await wait(1_000);
    await click(t.el, PASS_BUTTON);
    await t.bo(cast(BO, 1, 'opponent'), pass);
    expect(gold(t.el)).toEqual([]);
    expect(q(t.el, card(inHand(ANN, 2)))!.matches('.can-play'), 'it glows green, as a card to cast').toBe(true);
    expect(q(t.el, '#btn-rituals')!.className).toBe('');
  });
});
