// The tape of a game against Willow (match/local/GameTape.ts): the player's decisions grouped as Willow's own plans
// are, for her study after the game, and hers where she played a lesson.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../../src/types';
import type { GameAction } from '../../../src/game/actions/types';
import { decisionKind } from '../../../src/game/lineage/situation';
import { applyAction } from '../../../src/game/reducer';
import { LocalController } from '../../../src/match/LocalController';
import { GameTape, TAPE_MAX } from '../../../src/match/local/GameTape';
import { idOf, position, type Spec } from '../../legal/positions';
import { P1, P2 } from '../../reducer/fixtures';
import { PLAYER, game, keepsOneBack } from '../../willow/lineage-games';

/** A controller on `spec` from P1's seat, with a tape of P1's decisions; `act` makes a move or fails the test. */
function taped(spec: Spec) {
  const ctl = new LocalController(position(spec, P1), P1, { now: () => 0 });
  const tape = new GameTape(ctl, P1);
  const act = (by: string, action: GameAction) => {
    const r = ctl.actNow(action, by);
    if (!r.ok) throw new Error(`${by} ${action.t}: ${r.reason}`);
  };
  return { ctl, tape, act, id: (who: string, name: string) => idOf(ctl.state, who, name) };
}

describe('the tape', () => {
  it('the attackers: what stands when the step moves on, as one decision', () => {
    const { ctl, tape, act, id } = taped({ turn: 'me', at: 'attackers', me: { field: ['merfolk', 'insect', 'wasp'] }, opp: { field: ['pondus'] } });
    const before = ctl.state;
    act(P1, { t: 'declareAttackers', cardIds: [id(P1, 'merfolk')], on: true });
    act(P1, { t: 'declareAttackers', cardIds: [id(P1, 'wasp')], on: true });
    act(P1, { t: 'declareAttackers', cardIds: [id(P1, 'merfolk')], on: false });
    act(P1, { t: 'advancePhase' });
    tape.stop();
    expect(tape.decisions).toEqual([{ before, by: P1, kind: 'k', moves: [{ t: 'declareAttackers', cardIds: [id(P1, 'wasp')], on: true }, { t: 'advancePhase' }] }]);
  });

  it('the blocks: the pairs that stand when they are finished, as one decision', () => {
    const { ctl, tape, act, id } = taped({ at: 'blocks', me: { field: ['merfolk', 'wasp'] }, opp: { field: ['insect*', 'pondus*'] }, attackers: ['insect', 'pondus'] });
    const before = ctl.state;
    act(P1, { t: 'declareBlockers', pairs: [[id(P1, 'merfolk'), id(P2, 'insect')]] });
    act(P1, { t: 'declareBlockers', pairs: [[id(P1, 'wasp'), id(P2, 'pondus')]] });
    act(P1, { t: 'withdrawBlockers', cardIds: [id(P1, 'merfolk')] });
    act(P1, { t: 'finishBlocks' });
    tape.stop();
    expect(tape.decisions).toEqual([{ before, by: P1, kind: 'b', moves: [{ t: 'declareBlockers', pairs: [[id(P1, 'wasp'), id(P2, 'pondus')]] }, { t: 'finishBlocks' }] }]);
  });

  it('a pass (Space) ends either step as its button does: the same decision', () => {
    const attack = taped({ turn: 'me', at: 'attackers', me: { field: ['merfolk'] }, opp: { field: ['pondus'] } });
    attack.act(P1, { t: 'declareAttackers', cardIds: [attack.id(P1, 'merfolk')], on: true });
    attack.act(P1, { t: 'passPriority' });
    expect([attack.ctl.state.combatStep, attack.tape.decisions.map(d => [d.kind, d.moves])]).toEqual([
      'attacked', [['k', [{ t: 'declareAttackers', cardIds: [attack.id(P1, 'merfolk')], on: true }, { t: 'advancePhase' }]]],
    ]);
    const blocks = taped({ at: 'blocks', me: { field: ['merfolk'] }, opp: { field: ['insect*'] }, attackers: ['insect'] });
    const pair: [string, string] = [blocks.id(P1, 'merfolk'), blocks.id(P2, 'insect')];
    blocks.act(P1, { t: 'declareBlockers', pairs: [pair] });
    blocks.act(P1, { t: 'passPriority' });
    expect([blocks.ctl.state.combatStep, blocks.tape.decisions.map(d => [d.kind, d.moves])]).toEqual([
      'pre-damage', [['b', [{ t: 'declareBlockers', pairs: [pair] }, { t: 'finishBlocks' }]]],
    ]);
  });

  it('landscapes given up one after another are one decision; the other player\'s move ends it', () => {
    const { ctl, tape, act, id } = taped({ me: { wp: 2, field: ['landscape', 'landscape', 'landscape'] }, stack: [['opp', 'ignite']] });
    const before = ctl.state;
    act(P1, { t: 'sacrificeLandscape', cardId: id(P1, 'landscape') });
    act(P1, { t: 'sacrificeLandscape', cardId: id(P1, 'landscape#2') });
    act(P1, { t: 'passPriority' });
    tape.stop();
    expect(tape.decisions.map(d => [d.kind, d.moves.map(m => m.t)])).toEqual([
      ['a', ['sacrificeLandscape', 'sacrificeLandscape']],
      ['a', ['passPriority']],
    ]);
    expect(tape.decisions[0].before).toBe(before);
  });

  it('a decision taken back is no decision; nothing of the other player\'s, or of the turn\'s own steps, is kept', () => {
    const { tape, act, id } = taped({ turn: 'me', me: { field: ['landscape', 'landscape'], hand: ['ignite'] } });
    const land = id(P1, 'landscape');
    act(P1, { t: 'ritualAdd', cardId: land });
    act(P1, { t: 'ritualRemove', cardId: land });
    tape.stop();
    expect(tape.decisions).toEqual([]);
  });

  it('a lesson Willow played is kept with what she would have done', () => {
    const { ctl, tape } = taped({ turn: 'opp', holder: 'opp', at: 'attackers', opp: { field: ['merfolk', 'insect'] } });
    const lesson = { k: 'k|x', m: 'k:in', own: [{ t: 'advancePhase' } as const] };
    tape.lessonPlayed(ctl.state, P2, [{ t: 'advancePhase' }], lesson);
    tape.lessonPlayed({ ...ctl.state, winner: P1 }, P2, [], lesson); // no decision there: not kept
    expect(tape.decisions).toEqual([{ before: ctl.state, by: P2, kind: 'k', moves: [{ t: 'advancePhase' }], lesson }]);
  });

  it(`a whole game: every decision is the player's, made where the game waited for one of its kind, and its moves can be made again from there; at most ${TAPE_MAX}`, () => {
    const { tape } = game(1, keepsOneBack);
    expect(tape.decisions.length).toBeGreaterThan(40);
    expect(tape.decisions.length).toBeLessThanOrEqual(TAPE_MAX);
    for (const d of tape.decisions) {
      expect(d.by).toBe(PLAYER);
      expect(decisionKind(d.before, d.by)).toBe(d.kind);
      let s: GameState = d.before;
      for (const move of d.moves) {
        const r = applyAction(s, d.by, move, { now: 0, online: false });
        expect(r.ok, `${d.kind} ${move.t}`).toBe(true);
        if (r.ok) s = r.state;
      }
    }
  });

  it('stopped, it hears no more', () => {
    const { tape, act } = taped({ me: { wp: 5 }, stack: [['opp', 'ignite']] });
    tape.stop();
    act(P1, { t: 'passPriority' });
    expect(tape.decisions).toEqual([]);
  });
});
