// What a move sounds and looks like (src/fx/derive.ts), from real moves of the rules.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { ANCIENTS } from '../../src/game/constants';
import { createInitialGameState, getPlayerState } from '../../src/game/engine';
import { getPending } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { willowsMoves } from '../../src/game/ai';
import { derive, type Change, type Fx } from '../../src/fx/derive';
import { idOf, position, times, type Spec } from '../legal/positions';
import { P1, P2, T0, local } from '../reducer/fixtures';

function move(before: GameState, by: Uid, action: GameAction): Change {
  const r = applyAction(before, by, action, local());
  if (!r.ok) throw new Error(`${action.t}: ${r.reason}`);
  return { before, after: r.state, move: { by, action }, events: r.events };
}
/** The move of `by` in a position seen by P1. */
const seen = (spec: Spec, by: Uid, action: (s: GameState) => GameAction): Fx[] => {
  const s = position(spec, P1);
  return derive(move(s, by, action(s)), P1);
};
const sounds = (fx: readonly Fx[]) => fx.flatMap(f => (f.k === 'sound' ? [f.name] : []));
const numbers = (fx: readonly Fx[]) => fx.flatMap(f => (f.k === 'number' ? [[typeof f.on === 'string' ? f.on : f.on.zone, f.n]] : []));
const pass: GameAction = { t: 'passPriority' };

describe('single moves', () => {
  it('a landscape played', () => {
    const fx = seen({ turn: 'me', me: { hand: ['landscape'] } }, P1, s => ({ t: 'playCard', cardId: idOf(s, P1, 'landscape') }));
    expect(sounds(fx)).toEqual(['landscape']);
    expect(fx).toContainEqual(expect.objectContaining({ k: 'fly', defId: 'landscape', from: expect.objectContaining({ zone: 'hand' }), to: expect.objectContaining({ zone: 'play' }) }));
  });

  it('an Ignite cast: its price is no hit', () => {
    const fx = seen({ turn: 'me', me: { wp: 20, hand: ['ignite'] } }, P1, s => ({ t: 'playCard', cardId: idOf(s, P1, 'ignite'), target: 'opponent' }));
    expect([sounds(fx), numbers(fx)]).toEqual([['cast'], [['me', -1]]]);
  });

  it('... and when it resolves the other player is hit', () => {
    let s = position({ turn: 'me', holder: 'me', stack: [['me', 'ignite']], opp: { wp: 10 } }, P1);
    s = move(s, P1, pass).after;
    const fx = derive(move(s, P2, pass), P1);
    expect(sounds(fx)).toEqual(expect.arrayContaining(['ignite', 'hit']));
    expect(numbers(fx)).toEqual([['them', -2]]);
  });

  it('a Cancel takes the spell under it: that one sounds countered', () => {
    let s = position({ turn: 'me', holder: 'me', stack: [['me', 'spike'], ['opp', 'cancel']] }, P1);
    s = move(s, P1, pass).after;
    const heard = sounds(derive(move(s, P2, pass), P1));
    expect(heard).toEqual(expect.arrayContaining(['cancel', 'countered']));
    expect(heard).not.toContain('spike');
  });

  it('a Study hurts, though it is a move of the player\'s own', () => {
    const fx = seen({ turn: 'me', me: { wp: 20, yard: ['ignite'], field: ['landscape', 'landscape'] } }, P1,
      s => ({ t: 'study', yardSpellId: idOf(s, P1, 'ignite'), sacrificeIds: [idOf(s, P1, 'landscape')], target: 'opponent' }));
    expect(sounds(fx)).toEqual(expect.arrayContaining(['cast', 'sacrifice', 'hit']));
    expect(numbers(fx)).toEqual([['me', -2]]);
  });

  it('Last Breath has a sound of its own, and nobody is hit', () => {
    const fx = seen({ turn: 'me', me: { wp: 5, yard: times(10, 'insect') } }, P1, () => ({ t: 'lastBreath' }));
    expect(sounds(fx)).toContain('lastBreath');
    expect(sounds(fx)).not.toContain('hit');
  });

  it('combat: each attacker strikes, at its blocker or at the player', () => {
    let s = position({ turn: 'me', at: 'pre-damage', me: { field: ['pondus', 'merfolk'] }, opp: { wp: 20, field: ['insect'] }, attackers: ['pondus', 'merfolk'], blocks: [['insect', 'pondus']] }, P1);
    s = move(move(s, P1, pass).after, P2, pass).after;
    const change = move(s, P1, { t: 'chooseDamageMode', mode: 'additive' });
    const fx = derive(change, P1);
    expect(change.after.combatStep).toBe('none');
    const clashes = fx.flatMap(f => (f.k === 'clash' ? [typeof f.against === 'string' ? f.against : f.against.id] : []));
    expect(clashes).toEqual([idOf(change.before, P2, 'insect'), 'them']);
    expect(sounds(fx)).toEqual(expect.arrayContaining(['hit', 'death']));
    expect(fx.filter(f => f.k === 'die')).toHaveLength(1);
    expect(numbers(fx)).toContainEqual(['them', -2]);
  });

  it('... but not one that has died since it attacked', () => {
    let s = position({ turn: 'me', at: 'pre-damage', me: { field: ['pondus'] }, opp: { wp: 20 }, attackers: ['pondus'] }, P1);
    s = { ...s, p1State: { ...s.p1State, attackers: [...s.p1State.attackers, 'c999'] } };
    s = move(move(s, P1, pass).after, P2, pass).after;
    expect(derive(move(s, P1, { t: 'chooseDamageMode', mode: 'additive' }), P1).filter(f => f.k === 'clash')).toHaveLength(1);
  });

  it('... but not in a turn whose damage is prevented', () => {
    let s = position({ turn: 'me', at: 'pre-damage', me: { field: ['pondus'] }, attackers: ['pondus'], over: { turnNumber: 5, mistTurn: 5 } }, P1);
    s = move(s, P1, pass).after;
    expect(derive(move(s, P2, pass), P1).some(f => f.k === 'clash')).toBe(false);
  });

  it('a final blow that opens before the damage is no combat', () => {
    let s = position({ turn: 'me', at: 'pre-damage', me: { wp: 3, field: ['pondus'] }, opp: { wp: 2, hand: ['spike'], field: ['landscape', 'landscape', 'landscape'] }, attackers: ['pondus'], stack: [['me', 'ignite']] }, P1);
    s = move(s, P1, pass).after;
    const change = move(s, P2, pass);
    expect([change.after.finalBlow?.uid, change.after.combatStep]).toEqual([P2, 'pre-damage']);
    expect(derive(change, P1).some(f => f.k === 'clash')).toBe(false);
    const more = derive(move(change.after, P2, { t: 'sacrificeLandscape', cardId: idOf(change.after, P2, 'landscape') }), P1);
    expect([sounds(more), more.some(f => f.k === 'clash')]).toEqual([['sacrifice', 'heal'], false]);
  });

  it('an attacker whose blocker is gone strikes nobody', () => {
    let s = position({ turn: 'me', at: 'pre-damage', me: { field: ['pondus'] }, opp: { wp: 10 }, attackers: ['pondus'] }, P1);
    s = { ...s, p2State: { ...s.p2State, blockers: { c999: s.p1State.attackers[0] } } };
    s = move(s, P1, pass).after;
    const change = move(s, P2, pass);
    expect(change.after.p2State.willPower).toBe(10);
    expect(derive(change, P1).filter(f => f.k === 'clash' || (f.k === 'sound' && f.name === 'hit'))).toEqual([]);
  });

  it('a being in the ritual zone fights too', () => {
    let s = position({ turn: 'me', at: 'pre-damage', me: { field: ['pondus'] }, opp: { wp: 10 }, attackers: ['pondus'] }, P1);
    s = move(s, P1, { t: 'ritualAdd', cardId: idOf(s, P1, 'pondus') }).after;
    s = move(move(s, P1, pass).after, P2, pass).after;
    const fx = derive(move(s, P1, { t: 'chooseDamageMode', mode: 'additive' }), P1);
    expect([fx.filter(f => f.k === 'clash').length, numbers(fx)]).toEqual([1, [['them', -3]]]);
  });

  it('Evolve kills nothing', () => {
    const fx = seen({ turn: 'me', me: { wp: 20, field: times(4, 'landscape') } }, P1, s => ({ t: 'evolve', wp: 3, landscapeId: idOf(s, P1, 'landscape') }));
    expect(sounds(fx)).toContain('arrive');
    expect([sounds(fx).includes('death'), fx.some(f => f.k === 'die')]).toEqual([false, false]);
  });

  it('the price of a ritual\'s spell is no hit', () => {
    const fx = seen({ turn: 'me', me: { wp: 20 }, ritualOf: ['me', 'Ignite Surge'], over: { turnNumber: 5, mistTurn: 5 } }, P1, () => ({ t: 'resolveRitualTarget', target: 'opponent' }));
    expect(sounds(fx)).not.toContain('hit');
  });

  it('what the rules throw off the stack when a player falls to 0 is not heard', () => {
    let s = position({ turn: 'me', holder: 'me', me: { wp: 10 }, opp: { wp: 2 }, stack: [['opp', 'spike'], ['me', 'ignite']] }, P1);
    s = move(s, P1, pass).after;
    const change = move(s, P2, pass);
    expect(change.after.p1State.willPower).toBe(10);
    const heard = sounds(derive(change, P1));
    expect([heard.includes('ignite'), heard.includes('spike')]).toEqual([true, false]);
  });

  it('a Grow\'s landscape comes with the Grow', () => {
    const history = { stackHistoryPlays: [{ defId: 'grow', playerId: P1 }, { defId: 'ignite', playerId: P1 }] };
    let s = position({ turn: 'me', holder: 'me', me: { wp: 20, deck: times(3, 'landscape') }, opp: { wp: 20 }, stack: [['me', 'grow'], ['me', 'ignite']], over: history }, P1);
    s = move(s, P1, pass).after;
    const fx = derive(move(s, P2, pass), P1);
    const at = (name: string) => fx.find(f => f.k === 'sound' && f.name === name)?.at;
    expect(at('landscape')).toBe(at('grow'));
    expect(at('grow')).toBeGreaterThan(at('ignite')!);
  });

  it('a Double Cancel Spike shows its damage, and what the Cancels cost comes back after it', () => {
    let s = position({ turn: 'me', me: { wp: 20, hand: ['spike'] }, opp: { wp: 20 }, stack: [['me', 'ignite'], ['opp', 'cancel'], ['opp', 'cancel']],
      over: { stackHistoryPlays: [['ignite', P1], ['cancel', P2], ['cancel', P2]].map(([defId, playerId]) => ({ defId, playerId })) } }, P1);
    s = { ...s, stack: s.stack.map(e => (e.cardDefId === 'cancel' ? { ...e, paid: 3 } : e)) };
    s = move(s, P1, { t: 'playCard', cardId: idOf(s, P1, 'spike'), target: 'opponent' }).after;
    let last = null as Change | null;
    for (let i = 0; i < 4 && s.stack.length > 0; i++) s = (last = move(s, s.priorityPlayer, pass)).after;
    expect(last!.after.p2State.willPower).toBe(18); // the Ignite's 2 as well
    expect(numbers(derive(last!, P1)).filter(([who]) => who === 'them')).toEqual([['them', -8], ['them', 6]]);
  });

  it('the Cavern: a card for a card, whichever comes back', () => {
    const shown = new Set<string>();
    for (let n = 0; n < 12; n++) {
      const s = position({ turn: 'me', recycle: 'me', opp: { hand: ['spike'], deck: ['insect'] }, over: { rng: [n, n * 7, 3, 4] } }, P1);
      shown.add(JSON.stringify(derive(move(s, P1, { t: 'recycle', cardId: idOf(s, P2, 'spike') }), P1)));
    }
    expect(shown.size).toBe(1);
    expect(JSON.parse([...shown][0]).filter((f: Fx) => f.k === 'fly')).toHaveLength(2);
  });

  it('a snapshot has none', () => {
    const s = position({ turn: 'me' }, P1);
    expect(derive({ before: s, after: { ...s, winner: P1 }, move: null, events: [] }, P1)).toEqual([]);
  });

  it('the end: won or lost, by whom it is asked', () => {
    const change = move(position({ turn: 'me' }, P1), P2, { t: 'concede' });
    expect(sounds(derive(change, P1))).toContain('win');
    expect(sounds(derive(change, P2))).toContain('lose');
  });
});

describe('whole games', () => {
  it('nothing hidden is told, for either player; the rules\' states stay as they are; and every effect is ready within 3 seconds', () => {
    let flights = 0;
    for (let seed = 0; seed < 6; seed++) {
      let s = createInitialGameState(`-fx${seed}`, P1, P2, { seed: seed.toString(16).padStart(32, '5'), now: T0 });
      const step = (by: Uid, action: GameAction) => {
        const change = move(s, by, action);
        const copy = JSON.stringify([change.before, change.after]);
        for (const me of [P1, P2]) {
          const foe = me === P1 ? P2 : P1;
          // What the board doesn't show this player before nor after.
          const dark = (state: GameState) => new Set([...getPlayerState(state, foe).hand, ...getPlayerState(state, foe).deck, ...getPlayerState(state, me).deck].map(c => c.id));
          const [a, b] = [dark(change.before), dark(change.after)];
          for (const f of derive(change, me)) {
            expect(f.at).toBeLessThan(3000);
            if (f.k !== 'fly') continue;
            flights++;
            const id = f.from.id ?? f.to.id;
            if (id === undefined) expect(f.defId).toBeNull();
            else expect(a.has(id) && b.has(id), `${action.t} shows ${f.defId}`).toBe(false);
          }
        }
        expect(JSON.stringify([change.before, change.after])).toBe(copy);
        s = change.after;
      };
      [P1, P2].forEach((uid, i) => step(uid, { t: 'selectAncient', defId: ANCIENTS[(seed + i) % ANCIENTS.length] }));
      for (let n = 0; n < 1500 && !s.winner; n++) {
        const [uid] = getPending(s)!.actors;
        for (const m of willowsMoves(s, uid)) if (getPending(s)?.actors.includes(uid)) step(uid, m);
      }
    }
    expect(flights).toBeGreaterThan(200);
  });
});
