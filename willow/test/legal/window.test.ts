// projectWindow: where an open window leads if both players only pass.
import { describe, expect, it } from 'vitest';
import type { DamageMode, GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { getPlayerState } from '../../src/game/engine';
import { projectWindow } from '../../src/game/legal';
import { getPending, owedChoice } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { pass, resolveAll } from '../lib/stack';
import { accepted, deepFreeze, other, patchPlayer } from '../reducer/fixtures';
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

  it('pre-damage: the damage is dealt, added up or multiplied, as the attacker has chosen', () => {
    const attack = (damageMode: DamageMode, ...attackers: string[]): Spec =>
      ({ at: 'pre-damage', me: { wp: 20 }, opp: { field: attackers }, attackers, over: { damageMode } });
    expect(wp(lead(attack('additive', 'pondus', 'cephalodon')), me)).toBe(13);
    expect(wp(lead(attack('multiplicative', 'pondus', 'cephalodon')), me)).toBe(8);
    expect(lead(attack('additive', 'insect', 'cephalodon'))).toMatchObject({ phase: 'combat', combatStep: 'after' });
    // With everything blocked nobody was asked.
    const blocked = lead({ at: 'pre-damage', me: { wp: 20, field: ['merfolk'] }, opp: { field: ['insect'] }, attackers: ['insect'], blocks: [['merfolk', 'insect']] });
    expect(wp(blocked, me)).toBe(20);
  });

  it('pre-damage with a card on the stack: the card resolves, and the damage is still to come', () => {
    const end = lead({ at: 'pre-damage', me: { wp: 20 }, opp: { field: ['pondus'] }, attackers: ['pondus'], stack: [['opp', 'ignite']], over: { damageMode: 'additive' } });
    expect(end).toMatchObject({ combatStep: 'pre-damage', stack: [] });
    expect(wp(end, me)).toBe(18);
    expect(getPending(end)).toEqual({ kind: 'predamage', actors: [other(me)] });
  });

  it('damage that finds the defender below 1 WP already still ends the combat', () => {
    // A hand-built state: the choice makes no difference to the WP, and must be made all the same.
    const end = lead({ turn: 'me', at: 'pre-damage', me: { field: ['pondus'] }, opp: { wp: 0 }, attackers: ['pondus'] });
    expect(end.winner).toBe(me);
  });

  it('blocks: they are final. The damage choice of the attacker follows, or with everything blocked the last answers', () => {
    const attacked: Spec = { at: 'blocks', me: { wp: 1, field: ['merfolk'] }, opp: { field: ['pondus'] }, attackers: ['pondus'] };
    expect(getPending(lead(attacked))).toEqual({ kind: 'damageChoice', actors: [other(me)] });
    expect(getPending(lead({ ...attacked, blocks: [['merfolk', 'pondus']] }))).toEqual({ kind: 'predamage', actors: [other(me)] });
    expect(wp(lead(attacked), me)).toBe(1);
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
    ['early', { turn: 'me', at: 'replenish' }],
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

  it('a stack of several cards: each resolves in turn, until none is left', () => {
    const s = position({ stack: times(3, 'ignite').map(x => ['opp', x] as const), me: { wp: 20 } }, me);
    expect(projectWindow(s, ONLINE)).toEqual(resolveAll(s, ONLINE).state);
    expect(wp(projectWindow(s, ONLINE), me)).toBe(8);
  });

  it('a Grow over other cards: they resolve too, and its new Ancient is still to choose at the end', () => {
    for (const [who, uid] of [['me', me], ['opp', other(me)]] as const) {
      const end = lead({ stack: [['opp', 'ignite'], [who, 'grow'], ['opp', 'pondus']], me: { deck: ['landscape'] }, opp: { deck: ['landscape'] } });
      expect([end.stack.length, wp(end, me), getPlayerState(end, uid).battlefield.some(c => c.defId === 'landscape')]).toEqual([0, 8, true]);
      expect(getPending(end)).toEqual({ kind: 'newAncient', actors: [uid] });
    }
    // One that is owed already is still owed too, and nothing else is waited for.
    const owed = position({ stack: [['opp', 'ignite']], me: { needsNewAncient: true } }, me);
    expect(getPending(owed)).toEqual({ kind: 'newAncient', actors: [me] });
    const end = projectWindow(owed, ONLINE);
    expect([end.stack.length, wp(end, me), getPending(end)]).toEqual([0, 8, { kind: 'newAncient', actors: [me] }]);
  });

  it('it ends with the step, also where the next one waits in the same way: no pass is made in that', () => {
    // The end of the opponent's turn, which they have passed in. My turn begins, and I may act in my draw step.
    const s = act(position({ at: 'end', holder: 'opp', me: { field: ['landscape'] }, opp: { field: ['landscape'] } }, me), other(me), { t: 'passPriority' });
    const end = projectWindow(s, ONLINE);
    expect(end).toMatchObject({ phase: 'draw', currentTurn: me, priorityPlayer: me });
    expect(end.passedBy).toBeUndefined();
  });
});

it('real windows: two passes for each card on the stack at most, or two for the step', { timeout: 60_000 }, () => {
  let windows = 0;
  let put = 0;
  for (let seed = 1; seed <= 12; seed++) {
    for (const s of playGame(seed, 'natural').filter(isWindow)) {
      windows++;
      let end = deepFreeze(s);
      let passes = 0;
      const open = (at: GameState) => !at.winner && !(at.finalBlow && at.stack.length === 0)
        && (s.stack.length > 0 ? at.stack.length > 0 : at.phase === s.phase && at.combatStep === s.combatStep && at.turnNumber === s.turnNumber);
      // A new Ancient on the way is put off to the end, and nobody passes for it.
      const later = new Set<Uid>();
      while (open(end)) {
        const owed = owedChoice(end);
        if (owed) {
          later.add(owed.uid);
          end = patchPlayer(end, owed.uid, { needsNewAncient: false });
          continue;
        }
        end = pass(end, NOW).state;
        passes++;
      }
      for (const uid of later) end = patchPlayer(end, uid, { needsNewAncient: true });
      put += later.size;
      expect(passes).toBeLessThanOrEqual(2 * Math.max(1, s.stack.length));
      expect(projectWindow(s, NOW)).toEqual(end);
    }
  }
  expect(windows).toBeGreaterThan(300);
  expect(put).toBeGreaterThan(0);
});
