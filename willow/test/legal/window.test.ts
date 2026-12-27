// projectWindow: where an open window leads if both players only pass.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { getPlayerState } from '../../src/game/engine';
import { projectWindow } from '../../src/game/legal';
import { getPending, opponentOf } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { accepted, deepFreeze, other } from '../reducer/fixtures';
import { NOW, isWindow, playGame } from './games';
import { ONLINE, SEATS, position, times, type Spec } from './positions';

const wp = (s: GameState, uid: Uid) => getPlayerState(s, uid).willPower;
const act = (s: GameState, uid: Uid, action: GameAction) => accepted(applyAction(s, uid, action, ONLINE));

describe.each(SEATS)('projectWindow, seen by %s', (_, me) => {
  const lead = (spec: Spec) => projectWindow(position(spec, me), ONLINE);

  it('a stack: it resolves, and the turn goes on', () => {
    const end = lead({ stack: [['opp', 'ignite']] });
    expect(end.stack).toEqual([]);
    expect(wp(end, me)).toBe(8);
    expect(getPending(end)).toEqual({ kind: 'main', actors: [other(me)] });
  });

  it('a stack resolves from the top: my Cancel stops the Ignite under it', () => {
    expect(wp(lead({ stack: [['opp', 'ignite'], ['me', 'cancel']] }), me)).toBe(10);
    expect(wp(lead({ stack: [['me', 'cancel'], ['opp', 'ignite']] }), me)).toBe(8);
  });

  it('it is the passes it stands for', () => {
    const s = position({ stack: [['opp', 'ignite']] }, me);
    expect(projectWindow(s, ONLINE)).toEqual(act(act(s, me, { t: 'passPriority' }), other(me), { t: 'passPriority' }));
  });

  it('pre-damage: the damage is dealt, added up or multiplied, whichever hurts more', () => {
    const attack = (...attackers: string[]): Spec => ({ at: 'pre-damage', me: { wp: 20 }, opp: { field: attackers }, attackers });
    // 3 and 4: 7 or 12. 1 and 4: 5 or 4.
    expect(wp(lead(attack('pondus', 'cephalodon')), me)).toBe(8);
    expect(wp(lead(attack('insect', 'cephalodon')), me)).toBe(15);
    expect(lead(attack('insect', 'cephalodon'))).toMatchObject({ phase: 'play2', combatStep: 'none' });
    // With everything blocked there is no choice to make.
    expect(wp(lead({ ...attack('insect'), me: { wp: 20, field: ['merfolk'] }, blocks: [['merfolk', 'insect']] }), me)).toBe(20);
  });

  it("a card cast while the attacker chooses: it resolves, and then the damage is dealt, for the defender gets no window in between", () => {
    const end = lead({ at: 'pre-damage', me: { wp: 20 }, opp: { field: ['pondus', 'cephalodon'] }, attackers: ['pondus', 'cephalodon'], stack: [['opp', 'ignite']], over: { pendingDamageChoice: true } });
    expect(wp(end, me)).toBe(6);
  });

  it('damage that finds the defender below 1 WP already still ends the combat', () => {
    // A hand-built state: the choice makes no difference to the WP, and must be made all the same.
    const end = lead({ turn: 'me', at: 'pre-damage', me: { field: ['pondus'] }, opp: { wp: 0 }, attackers: ['pondus'] });
    expect(end.winner).toBe(me);
  });

  it('blocks: they are final, and the window before the damage is still to come', () => {
    const end = lead({ at: 'blocks', me: { wp: 1, field: ['merfolk'] }, opp: { field: ['pondus'] }, attackers: ['pondus'] });
    expect(getPending(end)).toEqual({ kind: 'predamage', actors: [other(me)] });
    expect(wp(end, me)).toBe(1);
  });

  it('a response on an empty stack: back to the turn player', () => {
    expect(getPending(lead({}))).toEqual({ kind: 'main', actors: [other(me)] });
  });

  it('it can end the game', () => {
    expect(lead({ me: { wp: 2 }, stack: [['opp', 'ignite']] })).toMatchObject({ winner: other(me), endReason: 'life' });
    expect(lead({ me: { wp: 2 }, stack: [['opp', 'ignite'], ['opp', 'pondus']] })).toMatchObject({ winner: other(me) });
  });

  it('it can open a final-blow window, and stops there: the striker decides', () => {
    const end = lead({ me: { wp: 2, hand: ['ignite'], field: ['landscape'] }, opp: { wp: 2 }, stack: [['opp', 'ignite']] });
    expect(getPending(end)).toEqual({ kind: 'finalBlow', actors: [me] });
    expect(end.winner).toBeUndefined();
  });

  it("a final-blow window's own stack: it resolves, and the window is decided", () => {
    const blow: Spec = { turn: 'me', me: { wp: 0 }, stack: [['me', 'ignite']], over: { finalBlow: { uid: me, both: false } } };
    expect(lead({ ...blow, opp: { wp: 2 } })).toMatchObject({ winner: me, endReason: 'finalBlow' });
    expect(lead({ ...blow, opp: { wp: 3 } })).toMatchObject({ winner: other(me), endReason: 'life' });
  });

  it.each<[string, Spec]>([
    ['main', { turn: 'me' }],
    ['early', { turn: 'me', at: 'draw' }],
    ['damageChoice', { turn: 'me', at: 'pre-damage', me: { field: ['pondus'] }, attackers: ['pondus'], over: { pendingDamageChoice: true } }],
    ['discard', { discard: 'me', me: { hand: ['ignite'] } }],
    ['finalBlow', { turn: 'me', me: { wp: 0, hand: ['ignite'], field: ['landscape'] }, opp: { wp: 2 }, over: { finalBlow: { uid: me, both: false } } }],
    ['pregame', { over: { started: false } }],
  ])('returns the state itself when the game waits on a decision: %s', (kind, spec) => {
    const s = position(spec, me);
    expect(getPending(s)!.kind).toBe(kind);
    expect(projectWindow(s, ONLINE)).toBe(s);
  });

  it('returns a finished game as it is', () => {
    const s = position({ over: { winner: me } }, me);
    expect(projectWindow(s, ONLINE)).toBe(s);
  });

  it('stops after maxSteps passes', () => {
    const s = position({ stack: times(2, 'ignite').map(x => ['opp', x] as const) }, me);
    expect(projectWindow(s, ONLINE, 0)).toBe(s);
    expect(projectWindow(s, ONLINE, 1)).toEqual(act(s, me, { t: 'passPriority' }));
    expect(projectWindow(s, ONLINE, 2).stack).toEqual([]);
  });
});

it('real windows: at most two passes, then the damage choice if there is one', { timeout: 60_000 }, () => {
  let windows = 0;
  for (let seed = 1; seed <= 12; seed++) {
    for (const s of playGame(seed, 'natural').filter(isWindow)) {
      windows++;
      const { kind } = getPending(deepFreeze(s))!;
      let end = s;
      let passes = 0;
      for (; getPending(end)?.kind === kind; passes++) end = accepted(applyAction(end, getPending(end)!.actors[0], { t: 'passPriority' }, NOW));
      expect(passes).toBeLessThanOrEqual(2);
      const wait = getPending(end);
      if (wait?.kind !== 'damageChoice') {
        expect(projectWindow(s, NOW)).toEqual(end);
        continue;
      }
      const [attacker] = wait.actors;
      const dealt = (['additive', 'multiplicative'] as const).map(mode => accepted(applyAction(end, attacker, { t: 'chooseDamageMode', mode }, NOW)));
      const defender = opponentOf(s, attacker);
      const projected = projectWindow(s, NOW);
      expect(dealt).toContainEqual(projected);
      expect(wp(projected, defender)).toBe(Math.min(...dealt.map(x => wp(x, defender))));
    }
  }
  expect(windows).toBeGreaterThan(300);
});
