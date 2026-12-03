// Rule C4 (owner, Thu 3 Dec 2026): returning the tenth landscape from the ritual
// zone wins at once. removeFromRitualZone ends with the win check, like the other
// ways a landscape reaches the battlefield (playing one from hand, Grow), so the
// ritualRemove move itself ends the game, with its gameOver event and endReason
// 'landscapes'.
//
// Ported from the engine review of 3 Dec 2026 ("a tenth landscape returned from
// the ritual zone does not end the game"). Every step is a legal action through
// the production applyAction, online and locally, from both seats.
import { describe, expect, it } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { ApplyCtx } from '../../src/game/actions/types';
import type { GameEvent } from '../../src/game/events';
import { applyAction } from '../../src/game/reducer';
import { getPending } from '../../src/game/pending';
import { getPlayerState } from '../../src/game/engine';
import { prepareMove } from '../../src/match/online/moves';
import { P1, P2, T0, card, cid, local, online, other, patchPlayer, turnState } from './fixtures';

const MODES = [['online', online], ['local', local]] as const;
const SEATS = [P1, P2] as const;
const MID = 'MfixEngineRitualWin0';

type Step = { state: GameState; events: GameEvent[] };

function step(s: GameState, actor: string, action: unknown, ctx: ApplyCtx): Step {
  const r = applyAction(s, actor, action, ctx);
  if (!r.ok) throw new Error(`${actor} ${JSON.stringify(action)} refused: ${r.reason}`);
  return { state: r.state, events: r.events };
}

/** c1nn for P1, c2nn for P2 (the strict parser wants c<n>); nn stays clear of the fixture's cards. */
const id = (uid: string, n: number) => `c${(uid === P1 ? 1 : 2) * 100 + n}`;

const landscapes = (uid: string, count: number): CardInstance[] =>
  Array.from({ length: count }, (_, i) => card(id(uid, 60 + i), 'landscape', uid));

const landsOf = (s: GameState, uid: string) =>
  getPlayerState(s, uid).battlefield.filter(c => c.defId === 'landscape').length;

const gameOvers = (events: GameEvent[]) => events.filter(e => e.k === 'gameOver');

/** `me`'s play1 with `count` landscapes on the battlefield and the fixture's landscape in hand. */
const onField = (me: string, count: number) => patchPlayer(turnState(me), me, { battlefield: landscapes(me, count) });

/**
 * The legal path to ten: park a landscape in the ritual zone (the first slot of
 * Landscape Draw), play the landscape from hand (nine on the battlefield again,
 * correctly no win), then take the parked one back.
 */
function parkPlayReturn(me: string, ctx: (now?: number) => ApplyCtx, start: GameState = onField(me, 9)) {
  const parked = id(me, 60);
  const parkedStep = step(start, me, { t: 'ritualAdd', cardId: parked }, ctx(T0));
  const played = step(parkedStep.state, me, { t: 'playCard', cardId: cid(me, 'land') }, ctx(T0 + 1));
  const returned = step(played.state, me, { t: 'ritualRemove', cardId: parked }, ctx(T0 + 2));
  return { parked, parkedStep, played, returned };
}

describe.each(MODES)('C4, %s: the tenth landscape back from the ritual zone wins at once', (_mode, ctx) => {
  it.each(SEATS)('%s: the ritualRemove move ends the game by landscapes', (me) => {
    const { parked, parkedStep, played, returned } = parkPlayReturn(me, ctx);
    expect(getPlayerState(parkedStep.state, me).ritualZone.map(c => c.id)).toEqual([parked]);
    expect([landsOf(played.state, me), played.state.winner]).toEqual([9, undefined]);

    const { state, events } = returned;
    expect(landsOf(state, me)).toBe(10);
    expect([state.winner, state.endReason]).toEqual([me, 'landscapes']);
    expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner: me, why: 'landscapes' }]);
    expect(getPending(state)).toBeNull();
    expect(applyAction(state, me, { t: 'endTurn' }, ctx(T0 + 3))).toEqual({ ok: false, reason: 'the game is over' });
  });

  it('a return that leaves nine landscapes does not end the game', () => {
    const { returned } = parkPlayReturn(P2, ctx, onField(P2, 8));
    expect([landsOf(returned.state, P2), returned.state.winner]).toEqual([9, undefined]);
    expect(gameOvers(returned.events)).toEqual([]);
    expect(getPending(returned.state)).toEqual({ kind: 'main', actors: [P2] });
  });

  it.each(SEATS)('%s at 0 WP: the returned tenth landscape still wins (C3, a completed win beats 0 WP)', (me) => {
    // Park, play the landscape, cast Ignite with the last WP; once the opponent
    // passes, `me` holds priority over it and takes the parked landscape back.
    let s = patchPlayer(onField(me, 9), me, { willPower: 1 });
    s = step(s, me, { t: 'ritualAdd', cardId: id(me, 60) }, ctx()).state;
    s = step(s, me, { t: 'playCard', cardId: cid(me, 'land') }, ctx()).state;
    s = step(s, me, { t: 'playCard', cardId: cid(me, 'ign1'), target: 'opponent' }, ctx()).state;
    s = step(s, other(me), { t: 'passPriority' }, ctx()).state;
    expect([s.winner, getPlayerState(s, me).willPower, s.priorityPlayer]).toEqual([undefined, 0, me]);

    const { state, events } = step(s, me, { t: 'ritualRemove', cardId: id(me, 60) }, ctx());
    expect([landsOf(state, me), state.winner, state.endReason]).toEqual([10, me, 'landscapes']);
    expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner: me, why: 'landscapes' }]);
  });
});

describe('C4 online: the ritualRemove move carries the claim', () => {
  it.each(SEATS)('%s: toAct is empty and the claim names the returning player', (me) => {
    const { parked, played } = parkPlayReturn(me, online);
    const r = prepareMove(played.state, me, { t: 'ritualRemove', cardId: parked }, { mid: MID, seq: 3, now: T0 + 2 });
    if (!r.ok) throw new Error(r.reason);
    expect([r.write.toAct, r.write.claim]).toEqual(['', { w: me, why: 'game' }]);
  });
});
