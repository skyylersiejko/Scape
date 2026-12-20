// @vitest-environment happy-dom
// The local game screen: a new game against Willow, and the inputs the Willow
// golden never reaches (the ritual zone, the Rituals menu, Last Breath, the
// landscape sacrifice and the forced discard), which go through the controller
// and give exactly the state that the engine's own calls give.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CardInstance, GameState } from '../../../src/types';
import {
  addToRitualZone, cultivate, evolve, getPlayerState, lastBreath, nourish, removeFromRitualZone,
  ritualDraw, sacAncientAndLandscapes, sacrificeLandscape, study,
} from '../../../src/game/engine';
import { LocalBotController } from '../../../src/match/LocalBotController';
import { BotGameScreen } from '../../../src/screens/BotGameScreen';
import { BOT, HOSTILE, HUMAN, T, genesis, mount, stripBookkeeping, withPlayer } from './fakes';

type Zone = 'hand' | 'battlefield' | 'yard' | 'ritualZone';

/** Test setup: move the first `defId` card from `uid`'s deck into `zone`. Returns the new state and the card. */
function take(s: GameState, uid: string, defId: string, zone: Zone): [GameState, CardInstance] {
  const ps = getPlayerState(s, uid);
  const card = ps.deck.find(c => c.defId === defId);
  if (!card) throw new Error(`no ${defId} left in the deck`);
  const next = withPlayer(s, uid, p => ({ ...p, deck: p.deck.filter(c => c.id !== card.id), [zone]: [...p[zone], card] }));
  return [next, card];
}

/** Both Ancients chosen through the reducer, then (test setup) the human's play 1 with priority. */
function humanMainPhase(): GameState {
  const ctl = new LocalBotController(genesis(), HUMAN, { now: () => T });
  ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, BOT);
  return { ...ctl.state, currentTurn: HUMAN, priorityPlayer: HUMAN, phase: 'play1', combatStep: 'none' };
}

let screen: BotGameScreen | null = null;

function open(state: GameState): { ctl: LocalBotController; el: HTMLElement } {
  const ctl = new LocalBotController(state, HUMAN, { now: () => Date.now() });
  screen = new BotGameScreen(() => {}, { controller: ctl });
  return { ctl, el: mount(screen.getElement()) };
}

const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);
const click = (el: HTMLElement | null) => { expect(el, 'element to click').not.toBeNull(); el!.click(); };
const rightClick = (el: HTMLElement | null) => {
  expect(el, 'element to right-click').not.toBeNull();
  el!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
};

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  vi.stubGlobal('confirm', () => true);
  vi.stubGlobal('alert', () => {});
  localStorage.clear();
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the local screen', () => {
  it('a new game against Willow: the choice of an Ancient, then the board from the player\'s side', () => {
    const { el } = open(genesis());
    const picks = el.querySelectorAll<HTMLElement>('.ancient-select-card');
    expect(picks.length).toBe(5);
    picks[1].click();
    // Both Ancients are in and the board is up, from the player's side.
    expect(q(el, '.ancient-selection-screen')).toBeNull();
    expect(q(el, '.center-turn-label')).not.toBeNull();
    expect(el.querySelectorAll('#hand-cards .card').length).toBeGreaterThanOrEqual(7);
    expect(q(el, '.wp-label-opp')!.textContent).toBe('Willow');
  });

  it('right-clicking a landscape sacrifices it (sacrificeLandscape)', () => {
    let s = humanMainPhase();
    let land: CardInstance;
    [s, land] = take(s, HUMAN, 'landscape', 'battlefield');
    [s] = take(s, HUMAN, 'landscape', 'battlefield');
    const { ctl, el } = open(s);
    const before = ctl.state;
    rightClick(q(el, `#my-landscapes .card[data-id="${land.id}"]`));
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(sacrificeLandscape(before, HUMAN, land.id)));
    expect(el.querySelectorAll('#my-landscapes .card').length).toBe(1);
  });

  it('the ritual zone: a dropped landscape goes in, a right-click takes it back, a completed ritual pops up once', () => {
    let s = humanMainPhase();
    let a: CardInstance;
    let b: CardInstance;
    [s, a] = take(s, HUMAN, 'landscape', 'battlefield');
    [s, b] = take(s, HUMAN, 'landscape', 'battlefield');
    [s] = take(s, HUMAN, 'landscape', 'battlefield');
    const { ctl, el } = open(s);
    const drop = (cardId: string) => {
      q(el, `#my-landscapes .card[data-id="${cardId}"]`)!.dispatchEvent(new Event('dragstart', { bubbles: true }));
      q(el, '#ritual-zone')!.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }));
    };

    let before = ctl.state;
    drop(a.id);
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(addToRitualZone(before, HUMAN, a)));
    expect(getPlayerState(ctl.state, HUMAN).ritualZone.map(c => c.id)).toEqual([a.id]);

    before = ctl.state;
    rightClick(q(el, `#ritual-zone .card[data-id="${a.id}"]`));
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(removeFromRitualZone(before, HUMAN, a.id)));
    expect(getPlayerState(ctl.state, HUMAN).ritualZone).toEqual([]);

    // Two landscapes wait for what else may join them, until the button takes the card for both:
    // Landscape Draw, whose popup shows once, as a toast.
    drop(a.id);
    expect(q(el, '#btn-ritual-draw')).toBeNull();
    drop(b.id);
    expect(getPlayerState(ctl.state, HUMAN).ritualZone.map(c => c.id)).toEqual([a.id, b.id]);
    expect(q(el, '#ritual-toast')).toBeNull();
    before = ctl.state;
    click(q(el, '#btn-ritual-draw'));
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(ritualDraw(before, HUMAN)));
    expect(getPlayerState(ctl.state, HUMAN).hand).toHaveLength(getPlayerState(before, HUMAN).hand.length + 1);
    expect(q(el, '#btn-ritual-draw')).toBeNull();
    const toast = q(el, '#ritual-toast .ritual-toast-msg');
    expect(toast?.textContent).toBe(ctl.state.pendingRitualPopup!.replace(HUMAN, 'You'));
    toast!.closest('#ritual-toast')!.remove();
    // The next move does not raise it again (master's state-held popup could).
    rightClick(q(el, `#my-landscapes .card`));
    expect(q(el, '#ritual-toast')).toBeNull();
  });

  it('Last Breath exiles the yard (lastBreath)', () => {
    let s = humanMainPhase();
    for (let i = 0; i < 10; i++) [s] = take(s, HUMAN, 'landscape', 'yard');
    const { ctl, el } = open(s);
    const before = ctl.state;
    click(q(el, '#btn-last-breath'));
    click(q(el, '#btn-question-confirm')); // the in-app question (p1-mobile)
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(lastBreath(before, HUMAN)));
    expect(getPlayerState(ctl.state, HUMAN).willPower).toBe(1);
  });

  it('the Rituals menu: cultivate, study, evolve and nourish', () => {
    let s = humanMainPhase();
    let yardMerfolk: CardInstance;
    let insect1: CardInstance;
    let insect2: CardInstance;
    let yardIgnite: CardInstance;
    let land1: CardInstance;
    let yardLand: CardInstance;
    let pondus: CardInstance;
    [s, yardMerfolk] = take(s, HUMAN, 'merfolk', 'yard');
    [s, insect1] = take(s, HUMAN, 'insect', 'battlefield');
    [s, insect2] = take(s, HUMAN, 'insect', 'battlefield');
    [s, yardIgnite] = take(s, HUMAN, 'ignite', 'yard');
    [s, land1] = take(s, HUMAN, 'landscape', 'battlefield');
    [s] = take(s, HUMAN, 'landscape', 'battlefield');
    [s] = take(s, HUMAN, 'landscape', 'battlefield');
    [s, yardLand] = take(s, HUMAN, 'landscape', 'yard');
    [s, pondus] = take(s, HUMAN, 'pondus', 'battlefield');
    const { ctl, el } = open(s);
    const menu = (id: string) => { click(q(el, '#btn-rituals')); click(q(el, `#${id}`)); };
    const pick = (sel: string, value: string) => { (q(el, sel) as unknown as HTMLSelectElement).value = value; };
    const check = (cls: string, ids: string[]) => {
      for (const id of ids) (q(el, `.${cls}[value="${id}"]`) as unknown as HTMLInputElement).checked = true;
    };

    // Cultivate: two 1-power insects summon the 2-power merfolk from the yard.
    let before = ctl.state;
    menu('btn-ritual-cultivate');
    pick('#cultivate-yard-select', yardMerfolk.id);
    check('sac-being-cb', [insect1.id, insect2.id]);
    click(q(el, '#btn-cultivate-confirm'));
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(cultivate(before, HUMAN, yardMerfolk.id, [insect1.id, insect2.id])));
    expect(q(el, '#cultivate-overlay')).toBeNull();

    // Evolve: 1 WP turns a landscape into a 1/1.
    before = ctl.state;
    menu('btn-ritual-evolve');
    (q(el, '#evolve-wp-input') as unknown as HTMLInputElement).value = '1';
    pick('#evolve-land-select', land1.id);
    click(q(el, '#btn-evolve-confirm'));
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(evolve(before, HUMAN, 1, land1.id)));

    // Nourish: Pondus brings a landscape back from the yard.
    before = ctl.state;
    menu('btn-ritual-nourish');
    pick('#nourish-being-select', pondus.id);
    pick('#nourish-land-select', yardLand.id);
    click(q(el, '#btn-nourish-confirm'));
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(nourish(before, HUMAN, pondus.id, yardLand.id)));
    expect(getPlayerState(ctl.state, HUMAN).hand.some(c => c.id === yardLand.id)).toBe(true);

    // A bad number is refused and changes nothing.
    before = ctl.state;
    menu('btn-ritual-evolve');
    (q(el, '#evolve-wp-input') as unknown as HTMLInputElement).value = 'x';
    click(q(el, '#btn-evolve-confirm'));
    expect(ctl.state).toBe(before);
    click(q(el, '#btn-evolve-cancel'));
    click(q(el, '#btn-close-ritual-modal'));

    // Study: Ignite (cost 1) from the yard for one landscape, onto the stack.
    const land2 = getPlayerState(before, HUMAN).battlefield.find(c => c.defId === 'landscape')!;
    menu('btn-ritual-study');
    pick('#study-spell-select', yardIgnite.id);
    check('sac-card-cb', [land2.id]);
    click(q(el, '#btn-study-confirm'));
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(study(before, HUMAN, yardIgnite.id, [land2.id], 'opponent')));
  });

  it('sacrificing the Ancient and two landscapes owes a discard; the modal shows from the state until it is made', () => {
    let s = humanMainPhase();
    let l1: CardInstance;
    let l2: CardInstance;
    [s, l1] = take(s, HUMAN, 'landscape', 'battlefield');
    [s, l2] = take(s, HUMAN, 'landscape', 'battlefield');
    const { ctl, el } = open(s);
    const before = ctl.state;
    click(q(el, '#btn-rituals'));
    click(q(el, '#btn-ritual-sac-ancient'));
    for (const id of [l1.id, l2.id]) (q(el, `.sac-land-cb[value="${id}"]`) as unknown as HTMLInputElement).checked = true;
    click(q(el, '#btn-sac-ancient-confirm'));
    expect(stripBookkeeping(ctl.state)).toEqual(stripBookkeeping(sacAncientAndLandscapes(before, HUMAN, [l1.id, l2.id])));
    expect(ctl.state.pendingDiscard).toEqual({ uid: HUMAN, n: 1 });

    // 400 ms after the move, as master showed it.
    vi.advanceTimersByTime(399);
    expect(q(el, '#discard-overlay')).toBeNull();
    vi.advanceTimersByTime(1);
    expect(q(el, '#discard-overlay')).not.toBeNull();

    // A render destroys it; the discard is still owed, so it comes back.
    click(q(el, '#btn-my-yard'));
    expect(q(el, '#discard-overlay')).toBeNull();
    vi.advanceTimersByTime(400);
    const buttons = el.querySelectorAll<HTMLElement>('#discard-overlay .discard-card-btn');
    expect(buttons.length).toBe(getPlayerState(ctl.state, HUMAN).hand.length);

    const handBefore = getPlayerState(ctl.state, HUMAN).hand;
    const chosen = buttons[0].dataset.id!;
    buttons[0].click();
    const after = getPlayerState(ctl.state, HUMAN);
    expect(after.hand.map(c => c.id)).toEqual(handBefore.filter(c => c.id !== chosen).map(c => c.id));
    expect(after.yard[after.yard.length - 1].id).toBe(chosen);
    expect(ctl.state.pendingDiscard).toBeUndefined();
    vi.advanceTimersByTime(1000);
    expect(q(el, '#discard-overlay')).toBeNull();
  });

  it('a play that priority has moved past is refused with a toast, not a log line (D3 R4)', () => {
    let s = humanMainPhase();
    let ignite: CardInstance;
    [s, ignite] = take(s, HUMAN, 'ignite', 'hand');
    const { ctl, el } = open(s);
    click(q(el, `#hand-cards .hand-card[data-id="${ignite.id}"]`));
    const target = q(el, '#target-overlay .btn-target[data-target="opponent"]');
    expect(target).not.toBeNull();
    // Priority moves on while the picker is up: the human ends the turn.
    expect(ctl.actNow({ t: 'endTurn' }).ok).toBe(true);
    const before = ctl.state;
    const logBefore = before.log;
    target!.click();
    expect(ctl.state).toBe(before);
    expect(ctl.state.log).toBe(logBefore);
    expect(q(el, '#notice-toast')!.textContent).toBe('⚠Too late: the game had already moved on.');
  });

  /** The player's play 1 with empty hands and tables; Willow's deck holds only Cancels, which she keeps for an answer. */
  function quietTable(): GameState {
    let s = humanMainPhase();
    for (const uid of [HUMAN, BOT]) s = withPlayer(s, uid, ps => ({ ...ps, hand: [], battlefield: [] }));
    return withPlayer(s, BOT, ps => ({ ...ps, deck: ps.deck.filter(c => c.defId === 'cancel') }));
  }
  /** Runs the clock until `there` is so, passing for the player whenever the screen lets them. */
  async function runOn(el: HTMLElement, there: () => boolean): Promise<void> {
    for (let i = 0; i < 600 && !there(); i++) {
      q(el, '#btn-pass-priority')?.click();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(there()).toBe(true);
  }

  it('a game that Willow wins in combat counts as her win', async () => {
    const s = withPlayer(quietTable(), HUMAN, ps => ({ ...ps, willPower: 2 }));
    const merfolk = getPlayerState(humanMainPhase(), BOT).deck.find(c => c.defId === 'merfolk')!;
    const { ctl, el } = open(withPlayer(s, BOT, ps => ({ ...ps, battlefield: [merfolk] })));
    click(q(el, '#btn-end-turn'));
    await runOn(el, () => !!ctl.state.winner);
    expect([ctl.state.winner, ctl.state.endReason]).toEqual([BOT, 'life']);
    screen!.destroy();

    const next = open(humanMainPhase()).el;
    click(q(next, '#btn-settings'));
    expect(q(next, '#settings-overlay')!.textContent).toMatch(/Games: 1\s.*Win rate: 100\.0%/);
  });

  it.each([['replenish', 'REPLENISH'], ['draw', 'DRAW'], ['play1', 'PLAY 1']] as const)(
    'the stop at %s halts the player\'s turn there, says so once, and lets it go on', async (phase, label) => {
      const { ctl, el } = open(quietTable());
      click(q(el, '#btn-stop-auto'));
      click(q(el, `.bp-phase-btn[data-phase="${phase}"]`));
      click(q(el, '#btn-end-turn'));
      await runOn(el, () => !!q(el, '#breakpoint-hit-overlay'));
      expect([ctl.state.currentTurn, ctl.state.phase]).toEqual([HUMAN, phase]);
      expect(q(el, '#breakpoint-hit-overlay')!.textContent).toContain(label);
      expect(q(el, '#turn-popup-overlay')).toBeNull();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ctl.state.phase).toBe(phase);

      click(q(el, '#btn-bp-hit-continue'));
      expect(q(el, '#breakpoint-hit-overlay')).toBeNull();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(ctl.state.phase).not.toBe(phase);
    });

  it('the settings reach Willow\'s model: export, reset and import, asked and told in the game\'s own dialog', async () => {
    const exported: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => { exported.push(b as Blob); return 'blob:model'; });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    // The browser's dialogs stop the page's clocks (retention §6.5): none may open.
    const native = vi.fn();
    vi.stubGlobal('alert', native);
    vi.stubGlobal('confirm', native);
    /** The in-app dialog on screen: its title and buttons, or null. */
    const dialog = (el: HTMLElement) => {
      const box = q(el, '#game-question');
      return box && {
        title: q(box, '.game-question-title')!.textContent,
        buttons: [...box.querySelectorAll('button')].map((b) => b.textContent),
      };
    };
    // The file the player picks when the import button opens the file dialog.
    let picked = '';
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      Object.defineProperty(this, 'files', { value: [new File([picked], 'willow.json')] });
      this.onchange!(new Event('change'));
    });
    onTestFinished(() => { vi.restoreAllMocks(); });
    /** Open the settings and read how many games Willow has learned from. */
    const games = (el: HTMLElement) => {
      click(q(el, '#btn-settings'));
      return /Games: (\d+)/.exec(q(el, '#settings-overlay')!.textContent!)![1];
    };

    // A conceded game is one she learns from.
    const first = open(humanMainPhase()).el;
    expect(games(first)).toBe('0');
    click(q(first, '#btn-settings-concede'));
    click(q(first, '#btn-question-confirm')); // the in-app question (p1-mobile)
    screen!.destroy();

    const { el } = open(humanMainPhase());
    expect(games(el)).toBe('1');
    click(q(el, '#btn-willow-export'));
    picked = await exported[0].text();

    // The reset asks first, over the settings; no keeps the model and the settings.
    click(q(el, '#btn-willow-reset'));
    expect(dialog(el)).toEqual({ title: 'Reset all Willow learning data?', buttons: ['Cancel', 'Reset'] });
    click(q(el, '#btn-question-cancel'));
    expect(dialog(el)).toBeNull();
    expect(q(el, '#settings-overlay')!.textContent).toContain('Games: 1');
    click(q(el, '#btn-willow-reset'));
    click(q(el, '#btn-question-confirm'));
    expect(q(el, '#settings-overlay')).toBeNull();
    expect(games(el)).toBe('0');

    // The import tells how it went, with one button.
    click(q(el, '#btn-willow-import'));
    await vi.waitFor(() => expect(dialog(el)).toEqual({ title: 'Willow model imported successfully!', buttons: ['OK'] }));
    expect(q(el, '#settings-overlay')).toBeNull();
    expect(document.activeElement?.id).toBe('btn-question-confirm');
    click(q(el, '#btn-question-confirm'));
    expect(dialog(el)).toBeNull();
    expect(games(el)).toBe('1');

    // A file that is not a model changes nothing.
    picked = '{"v":0}';
    click(q(el, '#btn-willow-import'));
    await vi.waitFor(() => expect(dialog(el)).toEqual({ title: 'Failed to import model.', buttons: ['OK'] }));
    click(q(el, '#btn-question-confirm'));
    expect(games(el)).toBe('1');
    expect(native).not.toHaveBeenCalled();
  });

  it('a hostile log line renders as text', () => {
    const s = { ...humanMainPhase(), log: [`${HOSTILE} played a card`] };
    const { el } = open(s);
    const entry = q(el, '#game-log .game-log-entry');
    expect(entry?.textContent).toBe(`> ${HOSTILE} played a card`);
    expect(el.querySelector('#game-log img')).toBeNull();
  });
});
