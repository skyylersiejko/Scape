// @vitest-environment happy-dom
// Casting from the yard (the owner, 26 Dec 2026: "make it easier to recast spells from the yard by highlighting the
// cards that you can cast and if you need to sac beings asking which being you want to sac"): the pile has a ring, the
// open yard shows what each card can do or why not, and a press on one asks for its target and what is given up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../src/types';
import { getPlayerState } from '../../src/game/engine';
import { canStillPay, onlyWay } from '../../src/screens/board/payment';
import { GameScreen } from '../../src/screens/GameScreen';
import { powerOf } from '../../src/game/rules';
import { legalOf, yardCasts } from '../../src/game/legal';
import { P1, P2, card } from '../reducer/fixtures';
import { ONLINE, idOf, position, times, type Spec } from '../legal/positions';
import { FakeOnlineController, T, mount } from '../match/local/fakes';

let screen: GameScreen | null = null;
function open(spec: Spec) {
  const ctl = new FakeOnlineController(JSON.parse(JSON.stringify(position({ turn: 'me', ...spec }, P1))) as GameState, P1);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  const el = mount(screen.getElement());
  return { ctl, el, state: () => ctl.state, me: () => getPlayerState(ctl.state, P1), mine: (name: string) => idOf(ctl.state, P1, name) };
}
type Game = ReturnType<typeof open>;
const q = <E extends HTMLElement = HTMLElement>(t: Game, sel: string) => t.el.querySelector<E>(sel);
const tick = () => vi.advanceTimersByTimeAsync(0);
async function click(t: Game, sel: string) {
  expect(q(t, sel), sel).not.toBeNull();
  q(t, sel)!.click();
  await tick();
}
const press = (t: Game, name: string) => click(t, `.yard-press[data-yard-card="${t.mine(name)}"]`);
const overlays = (t: Game) => [...t.el.querySelectorAll('.overlay')].map(o => o.id);
const boxes = (t: Game) => [...t.el.querySelectorAll<HTMLInputElement>('.give-cb')];
const ticked = (t: Game) => boxes(t).filter(b => b.checked).map(b => b.value);
const hint = (t: Game) => q(t, '#yard-cast-overlay .dialog-hint')!.textContent!;
const badges = (t: Game) => Object.fromEntries([...t.el.querySelectorAll<HTMLElement>('.graveyard-grid > .card')]
  .map(c => [c.dataset.def, c.querySelector('.yard-badge')?.textContent ?? null]));
async function redraw() {
  (screen as unknown as { render(): void }).render();
  await tick();
}
const key = (t: Game, sel: string, k: string) => q(t, sel)!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  localStorage.clear();
});
afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.useRealTimers();
});

describe('the pile on the board', () => {
  const FIELD = ['landscape', 'landscape', 'landscape'];
  it.each<[string, boolean, Spec]>([
    ['a spell that can be paid for', true, { me: { yard: ['spike'], field: FIELD } }],
    ['a being that can come back', true, { me: { yard: ['merfolk'], field: ['insect', 'insect'] } }],
    ['nothing that adds up', false, { me: { yard: ['spike', 'merfolk'], field: ['pondus*', 'shroon'].slice(1) } }],
    ['a Cancel with nothing on the stack', false, { me: { yard: ['cancel'], field: FIELD } }],
    ['only a landscape, which nearly always can come back', false, { me: { yard: ['landscape'], field: ['insect'] } }],
    ['without priority', false, { turn: 'opp', holder: 'opp', me: { yard: ['spike'], field: FIELD } }],
  ])('%s: lit is %s', (_what, lit, spec) => {
    const t = open({ opp: { yard: ['ignite'] }, ...spec });
    expect(q(t, '#btn-my-yard')!.classList.contains('can-cast')).toBe(lit);
    expect(q(t, '#btn-my-yard')!.getAttribute('aria-label')!.includes('can be cast now')).toBe(lit);
    expect(q(t, '#btn-opp-yard')!.classList.contains('can-cast')).toBe(false);
  });
});

describe('the open yard', () => {
  it('lights what can be used and says what it does; a press on another card says why not', async () => {
    const t = open({ me: { yard: ['spike', 'ignite', 'cancel', 'merfolk', 'shroon', 'landscape'], field: ['insect', 'insect', 'landscape'] } });
    await click(t, '#btn-my-yard');
    expect(badges(t)).toEqual({ spike: 'Cast 3', ignite: 'Cast 1', cancel: null, merfolk: 'Summon', shroon: null, landscape: 'To hand' });
    expect(document.activeElement?.className).toBe('yard-press');
    for (const [name, why] of [['cancel', 'no card on the stack'], ['shroon', 'exactly 5 power']] as const) {
      await press(t, name);
      expect(q(t, '#yard-why')!.textContent).toContain(why);
      expect(overlays(t)).toEqual(['graveyard-overlay']);
    }
  });

  it('the other player\'s yard stays a plain list', async () => {
    const t = open({ me: { field: ['landscape'] }, opp: { yard: ['ignite'] } });
    await click(t, '#btn-opp-yard');
    expect([q(t, '.yard-press'), q(t, '#yard-why')]).toEqual([null, null]);
  });

  it('Escape closes the window on top alone', async () => {
    const t = open({ me: { yard: ['grow'], field: times(4, 'landscape') } });
    await click(t, '#btn-my-yard');
    await press(t, 'grow');
    expect(overlays(t)).toEqual(['graveyard-overlay', 'yard-cast-overlay']);
    key(t, '#yard-cast-overlay .dialog', 'Escape');
    expect(overlays(t)).toEqual(['graveyard-overlay']);
    expect((document.activeElement as HTMLElement).dataset.yardCard).toBe(t.mine('grow'));
    key(t, '.yard-press', 'Escape');
    expect(overlays(t)).toEqual([]);
  });
});

describe('a card pressed there', () => {
  it('a Spike: its target, then what is given up, only what still adds up; it goes onto the stack and the yard closes', async () => {
    const t = open({ me: { wp: 20, yard: ['spike'], field: ['merfolk', 'insect', 'shroon', 'landscape', 'landscape'] }, opp: { field: ['pondus'] } });
    const [spike, merfolk, insect, shroon] = ['spike', 'merfolk', 'insect', 'shroon'].map(t.mine);
    const target = idOf(t.state(), P2, 'pondus');
    await click(t, '#btn-my-yard');
    await press(t, 'spike');
    await click(t, `#yard-aim-overlay [data-target="${target}"]`);
    expect(q(t, '.dialog-title.is-purple')!.textContent).toContain('Cast Spike → Pondus');
    expect(ticked(t)).toEqual([]); // there are several ways
    expect(boxes(t).filter(b => b.disabled).map(b => b.value)).toEqual([shroon]);
    boxes(t).find(b => b.value === merfolk)!.click();
    expect(hint(t)).toBe('Given up: 2 of 3. You take 6 damage.');
    await click(t, '#btn-yard-cast-confirm');
    expect(hint(t)).toBe('It costs 3, and you have given up 2.');
    boxes(t).find(b => b.value === insect)!.click();
    await click(t, '#btn-yard-cast-confirm');
    expect(t.state().stack).toMatchObject([{ cardInstanceId: spike, target, studied: true }]);
    expect(overlays(t).filter(o => /yard/.test(o))).toEqual([]);
    expect(t.me().willPower).toBe(14);
  });

  it('the newest of two copies is the one that is cast, and every price is offered for it', async () => {
    const t = open({ me: { yard: ['grow', 'grow'], field: ['pondus', 'landscape', 'landscape', 'landscape'] } });
    await click(t, '#btn-my-yard');
    await press(t, 'grow#2');
    expect(boxes(t).every(b => !b.disabled)).toBe(true);
    const id = t.mine('grow#2');
    boxes(t)[0].click();
    await click(t, '#btn-yard-cast-confirm');
    expect(t.state().stack[0].cardInstanceId).toBe(id);
  });

  it('one way only is ticked already, and waits for the press', async () => {
    const t = open({ me: { yard: ['merfolk'], field: ['insect', 'insect', 'pondus'] } });
    await click(t, '#btn-my-yard');
    await press(t, 'merfolk');
    expect(ticked(t)).toEqual([t.mine('insect'), t.mine('insect#2')]);
    await click(t, '#btn-yard-cast-confirm');
    expect(t.me().battlefield.map(c => c.defId)).toEqual(['pondus', 'merfolk']);
  });

  it('a landscape comes back to the hand for the one being chosen', async () => {
    const t = open({ me: { yard: ['landscape'], field: ['insect', 'pondus'] } });
    await click(t, '#btn-my-yard');
    await press(t, 'landscape');
    boxes(t)[0].click();
    expect(boxes(t)[1].disabled).toBe(true);
    await click(t, '#btn-yard-cast-confirm');
    expect([t.me().hand.map(c => c.defId), t.me().battlefield.map(c => c.defId)]).toEqual([['landscape'], ['pondus']]);
  });

  it('a being that blocks is marked, and it says that it deals no damage; its idle twin is another way', async () => {
    const t = open({
      turn: 'opp', at: 'pre-damage', me: { wp: 20, yard: ['grow'], field: ['pondus', 'pondus'] },
      opp: { field: ['shroon'] }, attackers: ['shroon'], blocks: [['pondus', 'shroon']],
    });
    await click(t, '#btn-my-yard');
    await press(t, 'grow');
    expect([ticked(t), [...t.el.querySelectorAll('.give-doing')].map(d => d.textContent)]).toEqual([[], ['blocking']]);
    boxes(t)[0].click();
    expect(hint(t)).toContain('deals no damage once it is given up. Its attacker stays blocked.');
  });

  it('while the blockers are chosen nothing can be cast, and the card says when it can', async () => {
    const t = open({
      turn: 'opp', at: 'blocks', me: { wp: 20, yard: ['grow'], field: ['pondus', 'pondus'] },
      opp: { field: ['shroon'] }, attackers: ['shroon'], blocks: [['pondus', 'shroon']],
    });
    await click(t, '#btn-my-yard');
    await press(t, 'grow');
    expect([overlays(t), q(t, '#yard-why')!.textContent]).toEqual([['graveyard-overlay'], 'Not while the blockers are chosen: cast it once they are.']);
  });

  it.each<[string, Spec]>([
    ['while the blockers are chosen', { at: 'blocks', opp: { field: ['shroon'] }, attackers: ['shroon'] }],
    ['while the other player has priority', { holder: 'opp' }],
  ])('%s a being and a landscape don\'t say that they can be used once that is over: they come back only on one\'s own turn', async (_when, spec) => {
    const t = open({ turn: 'opp', me: { yard: ['merfolk', 'landscape'], field: ['insect', 'insect'] }, ...spec });
    await click(t, '#btn-my-yard');
    for (const name of ['merfolk', 'landscape']) {
      q(t, '#yard-why')!.textContent = '';
      await press(t, name);
      expect(q(t, '#yard-why')!.textContent, name).toBe('You can do that only on your own turn.');
    }
  });

  it('warns before the last landscape goes, in either player\'s turn', async () => {
    for (const turn of ['me', 'opp'] as const) {
      const t = open({ turn, stack: [['opp', 'pondus']], me: { wp: 20, yard: ['ignite'], field: ['landscape'] } });
      await click(t, '#btn-my-yard');
      await press(t, 'ignite');
      expect(q(t, '#yard-aim-overlay')).toBeNull(); // there is one target only: the other player
      expect(q(t, '#yard-cast-overlay .dialog-title')!.textContent).toContain('Cast Ignite → Bo');
      expect(hint(t)).toContain('leaves you without a landscape');
      screen!.destroy();
    }
  });

  it('says nothing of losing when the other player has none either: the turn\'s end wins then', async () => {
    const t = open({ me: { wp: 20, yard: ['ignite'], field: ['landscape'] }, opp: { had: true } });
    await click(t, '#btn-my-yard');
    await press(t, 'ignite');
    expect([ticked(t).length, hint(t)]).toEqual([1, 'Given up: 1 of 1. You take 2 damage.']);
  });

  it.each([[6, 'You take 6 damage, all the WP you have.'], [7, 'You take 6 damage.']])('at %i WP a Spike says: %s', async (wp, words) => {
    const t = open({ me: { wp, yard: ['spike'], field: ['pondus'] } });
    await click(t, '#btn-my-yard');
    await press(t, 'spike');
    await click(t, '#yard-aim-overlay [data-target="opponent"]');
    expect(hint(t)).toBe(`Given up: 3 of 3. ${words}`);
  });

  it('during a final blow a card says that only the hand can answer', async () => {
    const t = open({
      turn: 'opp', me: { wp: 5, yard: ['spike'], field: ['landscape', 'landscape', 'landscape'] }, opp: { wp: 0 },
      stack: [['opp', 'spike']], over: { finalBlow: { uid: P2 } } as Partial<GameState>,
    });
    await click(t, '#btn-my-yard');
    await press(t, 'spike');
    expect(q(t, '#yard-why')!.textContent).toBe('During a final blow only an Ignite or a Spike from the hand can be cast.');
  });

  it('a drawing of the board keeps target and ticks; when the card can\'t be used any more its dialog goes', async () => {
    const t = open({ me: { wp: 20, yard: ['spike'], field: ['merfolk', 'insect', 'landscape', 'landscape'] } });
    await click(t, '#btn-my-yard');
    await press(t, 'spike');
    await redraw();
    expect(overlays(t)).toEqual(['graveyard-overlay', 'yard-aim-overlay']);
    await click(t, '#yard-aim-overlay [data-target="opponent"]');
    boxes(t)[0].click();
    const before = ticked(t);
    t.ctl.snapshot({ ...t.state(), log: [...t.state().log, 'more'] });
    await tick();
    expect([overlays(t), ticked(t)]).toEqual([['graveyard-overlay', 'yard-cast-overlay'], before]);
    t.ctl.snapshot({ ...t.state(), priorityPlayer: P2 });
    await tick();
    expect(overlays(t)).toEqual(['graveyard-overlay']);
    expect(badges(t)).toEqual({ spike: null });
  });
});

describe('the sums', () => {
  const cards = [card('a', 'insect'), card('b', 'insect'), card('c', 'pondus'), card('d', 'merfolk')];
  it('what can still be ticked', () => {
    expect([...canStillPay(cards, [], 3, powerOf)]).toEqual(['a', 'b', 'c', 'd']);
    expect([...canStillPay(cards, ['a'], 3, powerOf)]).toEqual(['a', 'd']);
    expect([...canStillPay(cards, ['a', 'd'], 3, powerOf)]).toEqual(['a', 'd']);
    expect([...canStillPay(cards, [], 9, powerOf)]).toEqual([]);
  });
  it('the only way', () => {
    const kind = (c: { defId: string }) => c.defId;
    expect(onlyWay(cards, 1, powerOf, kind)).toEqual(['a']);
    expect(onlyWay(cards, 2, powerOf, kind)).toBeNull(); // two Insects, or the Merfolk
    expect(onlyWay(cards, 7, powerOf, kind)).toEqual(['a', 'b', 'c', 'd']);
    expect(onlyWay(cards, 8, powerOf, kind)).toBeNull();
  });
  it('yardCasts names the cards that the legal moves are about', () => {
    const s = position({ turn: 'me', me: { yard: ['spike', 'spike', 'merfolk', 'landscape', 'shroon', 'cancel'], field: ['merfolk', 'insect', 'landscape'] } }, P1);
    const legal = [
      ...legalOf(s, P1, 'study', ONLINE).map(a => a.yardSpellId), ...legalOf(s, P1, 'cultivate', ONLINE).map(a => a.yardBeingId),
      ...legalOf(s, P1, 'nourish', ONLINE).map(a => a.yardLandscapeId),
    ];
    expect(new Set(yardCasts(s, P1, ONLINE).keys())).toEqual(new Set(legal));
  });
});
