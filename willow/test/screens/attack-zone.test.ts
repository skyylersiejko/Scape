// @vitest-environment happy-dom
// The attack zone as a player meets it: a being picked to attack lies on its side in the zone (a
// flyer stands, because attacking doesn't tap it) and leaves its place in the row empty; a click on
// it there takes it out of combat; the zone stays until combat damage; the other player's attackers
// lie on their side in their own row. The game itself is the reducer's: this is only where the
// cards are drawn, and which clicks reach it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { Uid } from '../../src/game/actions/types';
import { createInitialGameState, getPlayerState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { writeAutoPass } from '../../src/match/autoPassSetting';
import { GameScreen } from '../../src/screens/GameScreen';
import { FakeOnlineController, SEED, T, mount, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';

const DEFS = ['merfolk', 'insect', 'pondus', 'wasp'];
/** The id of `owner`'s being of that kind (one of each at most). */
const id = (owner: Uid, defId: string): string => `c${owner === ANN ? 9100 + DEFS.indexOf(defId) : 9200 + DEFS.indexOf(defId)}`;
const beings = (owner: Uid, ...defs: string[]): CardInstance[] =>
  defs.map(defId => ({ id: id(owner, defId), defId, exhausted: false, counters: 0 }));

/** An online match in `turn`'s attackers step, with these beings in play (test setup). */
function attackersStep(turn: Uid, mine: string[], theirs: string[]): GameState {
  let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  s = withPlayer(s, ANN, p => ({ ...p, battlefield: beings(ANN, ...mine), attackers: [] }));
  s = withPlayer(s, BO, p => ({ ...p, battlefield: beings(BO, ...theirs), attackers: [] }));
  return { ...s, currentTurn: turn, priorityPlayer: turn, phase: 'combat', combatStep: 'attackers', stack: [] };
}

let screen: GameScreen | null = null;

/** Ann's screen of the match. */
function open(state: GameState): { ctl: FakeOnlineController; el: HTMLElement } {
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  return { ctl, el: mount(screen.getElement()) };
}

const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);

/**
 * What a zone shows, in order: a being by its definition, "turned" on its side as an attacker,
 * "tapped" after combat damage; "(place)" where an attacker stood; the zone's hint. Null without
 * the zone.
 */
function shown(el: HTMLElement, zone: '#attack-zone' | '#my-being-zone' | '#opp-being-zone'): string[] | null {
  const z = q(el, zone);
  return z && [...z.children].map((c) => {
    if (c.matches('.being-slot')) return '(place)';
    if (!c.matches('.card')) return c.textContent ?? '';
    return [(c as HTMLElement).dataset.def, c.matches('.turned') && 'turned', c.matches('.exhausted') && 'tapped'].filter(Boolean).join(' ');
  });
}

/** Click a being where it is drawn; `detail` is the click's count (2: the second of a double click). */
async function click(el: HTMLElement, zone: string, being: string, detail = 1): Promise<void> {
  const card = q(el, `${zone} .card[data-def="${being}"]`);
  expect(card, `${being} in ${zone}`).not.toBeNull();
  card!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
  await vi.advanceTimersByTimeAsync(0);
}

async function press(el: HTMLElement, button: string): Promise<void> {
  expect(q(el, button), button).not.toBeNull();
  q(el, button)!.click();
  await vi.advanceTimersByTimeAsync(0);
}

const attackers = (ctl: FakeOnlineController, uid = ANN) => getPlayerState(ctl.state, uid).attackers;

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  localStorage.clear();
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.useRealTimers();
});

describe('the attack zone', () => {
  it('a picked being lies on its side in the zone, once on the screen, and its place in the row stays empty', async () => {
    const { ctl, el } = open(attackersStep(ANN, ['merfolk', 'insect', 'pondus'], []));
    expect(shown(el, '#attack-zone')).toEqual(['Pick your attackers']);
    expect(shown(el, '#my-being-zone')).toEqual(['merfolk', 'insect', 'pondus']);

    await click(el, '#my-being-zone', 'pondus');
    await click(el, '#my-being-zone', 'merfolk');
    expect(attackers(ctl)).toEqual([id(ANN, 'pondus'), id(ANN, 'merfolk')]);
    expect(shown(el, '#attack-zone')).toEqual(['pondus turned', 'merfolk turned']); // in the order they were picked
    expect(shown(el, '#my-being-zone')).toEqual(['(place)', 'insect', '(place)']);
    expect(el.querySelectorAll(`[data-id="${id(ANN, 'merfolk')}"]`)).toHaveLength(1);
  });

  it('a click on it in the zone takes it out of combat, back to its place', async () => {
    const { ctl, el } = open(attackersStep(ANN, ['merfolk', 'insect', 'pondus'], []));
    await press(el, '#btn-attack-all');
    expect(shown(el, '#attack-zone')).toEqual(['merfolk turned', 'insect turned', 'pondus turned']);
    expect(shown(el, '#my-being-zone')).toEqual(['(place)', '(place)', '(place)']);

    await click(el, '#attack-zone', 'insect');
    expect(attackers(ctl)).toEqual([id(ANN, 'merfolk'), id(ANN, 'pondus')]);
    expect(shown(el, '#attack-zone')).toEqual(['merfolk turned', 'pondus turned']);
    expect(shown(el, '#my-being-zone')).toEqual(['(place)', 'insect', '(place)']);
  });

  it('a double click there takes back one attacker, not also the one that moves into its place', async () => {
    const { ctl, el } = open(attackersStep(ANN, ['merfolk', 'pondus'], []));
    await press(el, '#btn-attack-all');
    await click(el, '#attack-zone', 'merfolk', 1);
    await click(el, '#attack-zone', 'pondus', 2);
    expect(attackers(ctl)).toEqual([id(ANN, 'pondus')]);
  });

  it('a flyer stands upright there: attacking doesn\'t tap it', async () => {
    const { el } = open(attackersStep(ANN, ['wasp', 'merfolk'], []));
    await press(el, '#btn-attack-all');
    expect(shown(el, '#attack-zone')).toEqual(['wasp', 'merfolk turned']);
    expect(q(el, '#attack-zone .card[data-def="wasp"]')!.classList.contains('attacker')).toBe(true);
  });

  it('the zone stays through the blocks until damage; then the attackers are back in the row, tapped', async () => {
    // Without auto-pass every window of the fight waits for Ann's press.
    writeAutoPass({ on: false, explained: true });
    const { ctl, el } = open(attackersStep(ANN, ['merfolk', 'wasp', 'insect'], ['pondus']));
    const stillThere = (step: string) => {
      expect(ctl.state.combatStep).toBe(step);
      expect(shown(el, '#attack-zone')).toEqual(['merfolk turned', 'wasp']);
      expect(shown(el, '#my-being-zone')).toEqual(['(place)', '(place)', 'insect']);
    };
    const bothPass = async () => {
      await press(el, '#btn-pass-priority');
      ctl.arrive(BO, { t: 'passPriority' });
    };
    await click(el, '#my-being-zone', 'merfolk');
    await click(el, '#my-being-zone', 'wasp');
    await press(el, '#btn-done-attackers');
    stillThere('attacked');

    // Declared: a click there changes nothing any more.
    const sent = ctl.acts.length;
    await click(el, '#attack-zone', 'merfolk');
    expect(ctl.acts).toHaveLength(sent);

    await bothPass();
    stillThere('blocks');
    ctl.arrive(BO, { t: 'finishBlocks' });
    stillThere('pre-damage');
    // How it counts is chosen first; it is dealt once both have passed after that.
    await press(el, '#btn-damage-additive');
    stillThere('pre-damage');

    await bothPass();
    expect(ctl.state.combatStep).toBe('after');
    expect(shown(el, '#attack-zone')).toBeNull();
    expect(shown(el, '#my-being-zone')).toEqual(['merfolk tapped', 'wasp', 'insect']);
  });

  it('an attacker that leaves play leaves the zone and its place', async () => {
    const { ctl, el } = open(attackersStep(ANN, ['merfolk', 'insect'], ['pondus']));
    await press(el, '#btn-attack-all');
    await press(el, '#btn-done-attackers');
    ctl.snapshot(withPlayer(ctl.state, ANN, p => ({ ...p, battlefield: p.battlefield.filter(c => c.defId !== 'insect') })));
    expect(shown(el, '#attack-zone')).toEqual(['merfolk turned']);
    expect(shown(el, '#my-being-zone')).toEqual(['(place)']);
  });

  it('the other player\'s attackers lie on their side in their own row, and can be blocked there', async () => {
    const { ctl, el } = open(attackersStep(BO, ['pondus'], ['merfolk', 'wasp', 'insect']));
    expect(shown(el, '#opp-being-zone')).toEqual(['merfolk', 'wasp', 'insect']);
    ctl.arrive(BO, { t: 'declareAttackers', cardIds: [id(BO, 'merfolk'), id(BO, 'wasp')], on: true });
    expect(shown(el, '#opp-being-zone')).toEqual(['merfolk turned', 'wasp', 'insect']);
    expect([...q(el, '#opp-being-zone')!.querySelectorAll('.attacker')]).toHaveLength(2);
    expect(shown(el, '#attack-zone')).toBeNull();

    ctl.arrive(BO, { t: 'advancePhase' });
    ctl.arrive(BO, { t: 'passPriority' });
    await press(el, '#btn-pass-priority'); // the blockers are chosen once both have passed
    expect(ctl.state.combatStep).toBe('blocks');
    await click(el, '#my-being-zone', 'pondus');
    await click(el, '#opp-being-zone', 'merfolk');
    expect(getPlayerState(ctl.state, ANN).blockers).toEqual({ [id(ANN, 'pondus')]: id(BO, 'merfolk') });
  });
});
