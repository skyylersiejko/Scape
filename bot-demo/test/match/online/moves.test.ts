// Building a move write (CONTRACT.md §6.5) and describing a state (toAct, why).
import { describe, expect, it } from 'vitest';
import { decodeAction, encodeAction } from '../../../src/game/actions/parse';
import { moveUpdate, actionPath, headPath, claimPath } from '../../../src/net/contract';
import { ANY_TIME_ACTIONS, prepareMove, stateDigest, toActOf, whyOf } from '../../../src/match/online/moves';
import { A, B, META, MID, playLog, start } from './fixtures';

const s0 = start().state;
const first = toActOf(s0) as string;
const second = first === A ? B : A;
const TS = { '.sv': 'timestamp' };

describe('prepareMove', () => {
  it('builds the canonical payload, the timeless digest and the next actor', () => {
    const r = prepareMove(s0, first, { t: 'advancePhase' }, { mid: MID, seq: 1, now: 5 });
    if (!r.ok) throw new Error(r.reason);
    expect(r.write).toEqual({
      mid: MID,
      seq: 1,
      by: first,
      t: 'advancePhase',
      a: '{"t":"advancePhase"}',
      h: stateDigest(r.next),
      toAct: toActOf(r.next),
    });
    expect(r.write.claim).toBeUndefined();
    expect(decodeAction(r.write.a)).toEqual({ ok: true, action: { t: 'advancePhase' } });
  });

  it('normalises the action before encoding it (undefined keys dropped, canonical key order)', () => {
    const game = playLog(s0, 12, { seed: 5 });
    const state = game.states[game.head.seq];
    const actor = toActOf(state) as string;
    const hand = (state.player1 === actor ? state.p1State : state.p2State).hand;
    for (const card of hand) {
      const raw = { target: undefined, cardId: card.id, t: 'playCard' as const };
      const r = prepareMove(state, actor, raw, { mid: MID, seq: game.head.seq + 1, now: 1 });
      if (r.ok) {
        expect(r.write.a).toBe(encodeAction({ t: 'playCard', cardId: card.id }));
        expect(r.write.a.startsWith('{"t":"playCard"')).toBe(true);
        return;
      }
    }
  });

  it('refuses what the reducer refuses, with its reason, and malformed actions', () => {
    const wrongPlayer = prepareMove(s0, second, { t: 'advancePhase' }, { mid: MID, seq: 1, now: 5 });
    expect(wrongPlayer.ok).toBe(false);
    const junk = prepareMove(s0, first, { t: 'teleport' }, { mid: MID, seq: 1, now: 5 });
    expect(junk.ok).toBe(false);
    const extra = prepareMove(s0, first, { t: 'advancePhase', x: 1 }, { mid: MID, seq: 1, now: 5 });
    expect(extra.ok).toBe(false);
  });

  it('a concede ends the game with the claim {w: the opponent, why: concede}, by either player at any time', () => {
    for (const who of [first, second]) {
      const r = prepareMove(s0, who, { t: 'concede' }, { mid: MID, seq: 1, now: 5 });
      if (!r.ok) throw new Error(r.reason);
      expect(r.write.toAct).toBe('');
      expect(r.write.claim).toEqual({ w: who === A ? B : A, why: 'concede' });
    }
  });

  it('the move that wins carries the claim {w: winner, why: game}', () => {
    const game = playLog(s0, 400, { seed: 11 });
    const n = game.head.seq;
    const before = game.states[n - 1];
    const actor = game.actions[`s${String(n).padStart(6, '0')}`].by;
    const action = decodeAction(game.actions[`s${String(n).padStart(6, '0')}`].a);
    if (!action.ok) throw new Error(action.reason);
    const r = prepareMove(before, actor, action.action, { mid: MID, seq: n, now: 1 });
    if (!r.ok) throw new Error(r.reason);
    expect(r.write.toAct).toBe('');
    expect(r.write.claim).toEqual({ w: game.states[n].winner, why: 'game' });
  });

  it('writes exactly the contract\'s moveUpdate paths', () => {
    const r = prepareMove(s0, first, { t: 'concede' }, { mid: MID, seq: 1, now: 5 });
    if (!r.ok) throw new Error(r.reason);
    const map = moveUpdate(r.write, TS, { meta: META, head: { seq: 0, toAct: first, na: 0, nb: 0, ws: 1 } });
    expect(Object.keys(map).sort()).toEqual([actionPath(MID, 1), claimPath(MID), headPath(MID)].sort());
    expect(map[claimPath(MID)]).toEqual({ w: second, why: 'concede', by: first, at: TS, seq: 1, h: r.write.h });
  });
});

describe('toActOf and whyOf', () => {
  it('toActOf is the single pending actor, or \'\' once there is a winner', () => {
    expect(toActOf(s0)).toBe(first);
    expect(toActOf({ ...s0, winner: A })).toBe('');
    expect(toActOf({ ...s0, aborted: { why: 'noancient' } })).toBe('');
  });

  it('whyOf maps endReason through claimWhyFor, and is null without a winner', () => {
    expect(whyOf(s0)).toBeNull();
    expect(whyOf({ ...s0, winner: A, endReason: 'life' })).toBe('game');
    expect(whyOf({ ...s0, winner: A, endReason: 'imagination' })).toBe('game');
    expect(whyOf({ ...s0, winner: A, endReason: 'concede' })).toBe('concede');
    expect(whyOf({ ...s0, winner: A, endReason: 'afk' })).toBe('afk');
    expect(whyOf({ ...s0, winner: A, endReason: 'abandon' })).toBe('abandon');
  });

  it('only concede, claimTimeout and claimAbandon skip the toAct check', () => {
    expect([...ANY_TIME_ACTIONS].sort()).toEqual(['claimAbandon', 'claimTimeout', 'concede']);
  });
});
