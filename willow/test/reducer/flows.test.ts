// Whole flows through the reducer: priority in every step of a turn, the stack war, an attack
// with and without a block, blocks with timeouts, the damage choice, AFK forfeit, the pregame
// abort, the forced discard, a respond window, ending the turn, abandon claims and end reasons.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { ApplyCtx } from '../../src/game/actions/types';
import type { GameEvent } from '../../src/game/events';
import { applyAction } from '../../src/game/reducer';
import { computeDeadline, getPending } from '../../src/game/pending';
import { getPlayerState } from '../../src/game/engine';
import { pass, resolveTop } from '../lib/stack';
import {
  ONLINE_CFG, P1, P2, STRANGER, T0, accepted, baseState, card, cid, combatState, local, online, other,
  patchPlayer, pregameState, rejected, run, turnState, withStack, type CardName,
} from './fixtures';

const step = (s: GameState, actor: string, action: unknown, ctx: ApplyCtx): GameState =>
  accepted(run(applyAction, s, actor, action, ctx));

function eventsOf(s: GameState, actor: string, action: unknown, ctx: ApplyCtx): { state: GameState; events: GameEvent[] } {
  const r = run(applyAction, s, actor, action, ctx);
  if (!r.ok) throw new Error(`rejected: ${r.reason}`);
  return { state: r.state, events: r.events };
}

const PASS = { t: 'passPriority' };
const ADVANCE = { t: 'advancePhase' };
/** Both players pass in a row, whoever has priority first. */
const bothPass = (s: GameState, ctx: ApplyCtx): GameState => pass(pass(s, ctx).state, ctx).state;

const ignite = (uid: string, n: 1 | 2 | 3 = 1) => ({ t: 'playCard', cardId: cid(uid, `ign${n}`), target: 'opponent' });
const wp = (s: GameState, uid: string) => getPlayerState(s, uid).willPower;
/** The phase, in combat the step. */
const at = (s: GameState) => (s.phase === 'combat' ? s.combatStep : s.phase);
/** The state with its deadline set as if the current wait began at `now`. */
const timed = (s: GameState, now = T0): GameState => ({ ...s, deadline: computeDeadline(s, { now, online: true }) });

// In most steps both players may act, the turn player first, and the step ends once both have passed in a row.
// Three steps are one player's alone: nobody casts anything in those, nor while the damage choice is open.
describe.each([['local', local()], ['online', online()]] as const)('priority in every step, as in Magic (%s)', (mode, ctx) => {
  describe.each([P1, P2])('in the turn of %s', T => {
    const N = other(T);
    const NO_PRIORITY = 'you do not hold priority';
    const refusal = (s: GameState, uid: string, action: unknown) => rejected(run(applyAction, s, uid, action, ctx));

    /** `uid` casts an Ignite here and both let it resolve: the step goes on, and the turn player has priority in it. */
    function casts(s: GameState, uid: string): GameState {
      const cast = step(s, uid, ignite(uid), ctx);
      expect([cast.stack.length, cast.priorityPlayer], at(s)).toEqual([1, uid]); // whoever casts keeps priority
      const done = resolveTop(cast, ctx).state;
      expect([at(done), done.stack.length, done.priorityPlayer], at(s)).toEqual([at(s), 0, T]);
      expect(wp(done, other(uid)), at(s)).toBe(wp(s, other(uid)) - 2);
      return done;
    }

    /** A step in which both may act, each with priority, and that only two passes in a row end. Returns the next one. */
    function bothAct(s: GameState, where: string): GameState {
      expect([at(s), s.priorityPlayer]).toEqual([where, T]);
      for (const action of [ignite(N), PASS]) expect(refusal(s, N, action), where).toBe(NO_PRIORITY);
      const passed = step(s, T, PASS, ctx);
      expect([at(passed), passed.priorityPlayer]).toEqual([where, N]);
      for (const action of [ignite(T), PASS]) expect(refusal(passed, T, action), where).toBe(NO_PRIORITY);
      const next = step(passed, N, PASS, ctx);
      expect(at(next)).not.toBe(where);

      // The turn player's step on is that same pass, but not in the last answers before the damage.
      if (where === 'pre-damage') expect(refusal(s, T, ADVANCE)).toBe('this step ends by passing priority');
      else expect(step(s, T, ADVANCE, ctx), where).toEqual(passed);

      // Each of them can cast with priority. No pass from before that counts any more: both have to pass again.
      for (const cast of [casts(s, T), casts(passed, N)]) {
        const again = step(cast, T, PASS, ctx);
        expect([at(again), again.priorityPlayer]).toEqual([where, N]);
        expect(at(step(again, N, PASS, ctx)), where).toBe(at(next));
      }
      return next;
    }

    /** A moment that is `uid`'s alone: they have priority, and still nobody casts anything, for the reason `why`. */
    function oneActs(s: GameState, where: string, uid: string, why: string): void {
      expect([at(s), s.priorityPlayer]).toEqual([where, uid]);
      expect(refusal(s, uid, ignite(uid)), where).toBe(why);
      expect(refusal(s, other(uid), ignite(other(uid))), where).toBe(NO_PRIORITY);
    }

    it('a whole turn with an attack: who has priority in each step, who can cast in it, and what ends it', () => {
      const end = turnState(N, N, { phase: 'end' });
      let s = bothPass(patchPlayer(end, T, { battlefield: [...getPlayerState(end, T).battlefield, card(cid(T, 'pon'), 'pondus')] }), ctx);

      // Online a turn goes through replenish by itself, and the game never waits there.
      expect([at(s), s.currentTurn]).toEqual([mode === 'local' ? 'replenish' : 'draw', T]);
      oneActs(mode === 'local' ? s : turnState(T, T, { phase: 'replenish' }), 'replenish', T, 'not in the replenish phase');
      if (mode === 'local') s = step(s, T, ADVANCE, ctx);

      s = bothAct(s, 'draw');
      s = bothAct(s, 'play1');
      s = bothAct(s, 'pre');

      oneActs(s, 'attackers', T, 'not while the attackers are chosen');
      s = step(s, T, { t: 'declareAttackers', cardIds: [cid(T, 'mer'), cid(T, 'pon')], on: true }, ctx);
      oneActs(s, 'attackers', T, 'not while the attackers are chosen');
      s = bothAct(step(s, T, ADVANCE, ctx), 'attacked');

      oneActs(s, 'blocks', N, 'not while the blockers are chosen');
      s = step(s, N, { t: 'declareBlockers', pairs: [[cid(N, 'mer'), cid(T, 'mer')]] }, ctx);
      oneActs(s, 'blocks', N, 'not while the blockers are chosen');
      s = step(s, N, { t: 'finishBlocks' }, ctx);

      // The damage choice, before the last answers: nobody blocks the Pondus.
      expect(s.pendingDamageChoice).toBe(true);
      oneActs(s, 'pre-damage', T, 'choose the combat damage mode first');
      for (const uid of [T, N]) expect(refusal(s, uid, PASS)).toBe('choose the combat damage mode first');
      s = step(s, T, { t: 'chooseDamageMode', mode: 'additive' }, ctx);
      expect(wp(s, N)).toBe(25);
      s = bothAct(s, 'pre-damage');
      expect(wp(s, N)).toBe(22);

      s = bothAct(s, 'after');
      s = bothAct(s, 'play2');
      s = bothAct(s, 'end');
      expect([at(s), s.currentTurn, s.priorityPlayer]).toEqual([mode === 'local' ? 'replenish' : 'draw', N, N]);
    });

    // A Merfolk has 2 power and a Pondus 3. The Ignite costs N 1 WP.
    it.each([
      ['additive', ['mer', 'pon'], 5, 3],
      ['multiplicative', ['mer', 'pon'], 6, 3],
      ['additive', ['mer'], 2, 0],
    ] as const)(
      'an Ignite after the damage choice kills an attacker that nobody blocks: its power is out of the damage (%s, %j)',
      (damageMode, attack, whole, rest) => {
        const s = combatState(T, 'attacked');
        const start = patchPlayer(patchPlayer(s, N, { battlefield: getPlayerState(s, N).battlefield.filter(c => c.defId === 'landscape') }), T, {
          battlefield: [...getPlayerState(s, T).battlefield, card(cid(T, 'pon'), 'pondus')], attackers: attack.map(name => cid(T, name)),
        });
        // N has nobody to block with: the damage choice comes at once.
        const chosen = step(bothPass(start, ctx), T, { t: 'chooseDamageMode', mode: damageMode }, ctx);
        expect(wp(bothPass(chosen, ctx), N)).toBe(25 - whole);

        const cast = step(step(chosen, T, PASS, ctx), N, { t: 'playCard', cardId: cid(N, 'ign1'), target: cid(T, 'mer') }, ctx);
        const killed = resolveTop(cast, ctx).state;
        expect([at(killed), killed.damageMode, getPlayerState(killed, T).yard.map(c => c.id)]).toEqual(['pre-damage', damageMode, [cid(T, 'mer')]]);
        const dealt = bothPass(killed, ctx);
        expect([at(dealt), wp(dealt, N)]).toEqual(['after', 25 - 1 - rest]);
      },
    );
  });

  // A pass counts only in a row with the other one: whatever a player does after the other's pass, that one may act again.
  it('an act that uses no stack breaks the row too: after a sacrifice, a landscape or a ritual the other player has priority again', () => {
    const sacrifice = (uid: string) => ({ t: 'sacrificeLandscape', cardId: cid(uid, 'l1') });
    const twoForACard = (uid: string) => [{ t: 'ritualAdd', cardId: cid(uid, 'l1') }, { t: 'ritualAdd', cardId: cid(uid, 'l2') }, { t: 'ritualDraw' }];
    // In P1's first play phase. With their Ancient P2 begins a new round, so there P2 passes first.
    const p2First: Array<[string, unknown]> = [[P1, PASS], [P2, { t: 'useAncient' }], [P2, PASS]];
    const rows: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, unknown]>, unknown[]]> = [
      ['P2 gives up a landscape after the pass of P1', [[P1, PASS], [P2, sacrifice(P2)], [P2, PASS]], ['play1', 0, P1]],
      ['P1 plays a landscape after the pass of P2', [...p2First, [P1, { t: 'playCard', cardId: cid(P1, 'land') }], [P1, PASS]], ['play1', 0, P2]],
      ['P1 gives up two landscapes for a card after the pass of P2',
        [...p2First, ...twoForACard(P1).map(move => [P1, move] as const), [P1, PASS]], ['play1', 0, P2]],
      ['P1 gives up a landscape after the pass of P2, over the stack',
        [[P1, ignite(P1)], [P1, PASS], [P2, ignite(P2)], [P2, PASS], [P1, sacrifice(P1)], [P1, PASS]], ['play1', 2, P2]],
    ];
    const after = rows.map(([row, moves]) => {
      const s = moves.reduce((x, [uid, move]) => step(x, uid, move, ctx), turnState(P1));
      return [row, [at(s), s.stack.length, s.priorityPlayer]];
    });
    expect(after).toEqual(rows.map(([row, , expected]) => [row, expected]));
  });
});

describe.each([['local', local()], ['online', online()]] as const)('stack war (%s)', (_mode, ctx) => {
  it('whoever casts keeps priority, each response opens a new window, and each card resolves once both pass, last in first out', () => {
    let s = step(baseState(), P1, ignite(P1), ctx);
    expect(getPending(s)).toEqual({ kind: 'stack', actors: [P1] });
    expect(rejected(run(applyAction, s, P2, ignite(P2), ctx))).toMatch(/priority/);
    s = step(s, P1, PASS, ctx);
    expect(getPending(s)).toEqual({ kind: 'stack', actors: [P2] });
    s = step(s, P2, ignite(P2), ctx);
    expect(s.priorityPlayer).toBe(P2);
    expect(s.stack.map(e => e.playerId)).toEqual([P1, P2]);
    expect(rejected(run(applyAction, s, P1, PASS, ctx))).toMatch(/priority/);
    s = step(s, P2, PASS, ctx);
    expect(s.stack).toHaveLength(2);

    // The top card alone. A new round begins over the other one, with the turn player.
    const top = eventsOf(s, P1, PASS, ctx);
    expect(top.state.stack.map(e => e.playerId)).toEqual([P1]);
    expect([wp(top.state, P1), wp(top.state, P2)]).toEqual([21, 24]); // the price, 2 and 1 more for the other Ignite
    expect([top.state.priorityPlayer, top.state.passedBy]).toEqual([P1, undefined]);

    s = step(top.state, P1, PASS, ctx);
    expect(s.stack).toHaveLength(1);
    const { state, events } = eventsOf(s, P2, PASS, ctx);
    expect(state.stack).toEqual([]);
    expect([wp(state, P1), wp(state, P2)]).toEqual([21, 21]); // the other Ignite counts, though it has resolved
    expect(state.priorityPlayer).toBe(P1);
    expect(state.passedBy).toBeUndefined();
    expect(state.seq).toBe(7);
    const each = [{ k: 'log', lines: ['Ignite deals 3: 1 more for the other Ignite of this stack.', 'Ignite resolved.'] }];
    expect([top.events, events]).toEqual([each, each]);
  });

  it('a fifth card makes a STACK WAR: its player draws and a popup event is raised', () => {
    let s = baseState();
    for (const [uid, n] of [[P1, 1], [P2, 1], [P1, 2], [P2, 2], [P1, 3]] as const) {
      if (s.priorityPlayer !== uid) s = pass(s, ctx).state;
      s = step(s, uid, ignite(uid, n), ctx);
    }
    expect(s.stack).toHaveLength(5);
    // It comes with the last card of the stack, not before.
    while (s.stack.length > 1) {
      const top = resolveTop(s, ctx);
      expect(top.events.map(e => e.k)).toEqual(['log']);
      s = top.state;
    }
    const { state, events } = resolveTop(s, ctx);
    const war = `⚔ STACK WAR: ${P1} draws a card for playing the last card.`;
    expect(state.stack).toEqual([]);
    expect([wp(state, P1), wp(state, P2)]).toEqual([25 - 3 - 2 * 6, 25 - 2 - 3 * 6]); // an Ignite among five deals 2 and 4 more
    expect(getPlayerState(state, P1).hand.map(c => c.id)).toContain(cid(P1, 'd1'));
    expect(events).toContainEqual({ k: 'popup', message: war });
    expect(events.find(e => e.k === 'log')).toMatchObject({ k: 'log', lines: expect.arrayContaining([war]) });
  });
});

describe.each([P1, P2])('pre-damage with %s attacking', T => {
  const N = other(T);
  const ctx = online();

  /** play1 → before the attackers → declare the merfolk → both let it attack → blocks, with N holding priority. */
  function toBlocks(): GameState {
    let s = step(turnState(T), T, ADVANCE, ctx);
    // T's step on is their pass: N may still act in the play phase, and N's pass begins the combat.
    expect([s.phase, s.combatStep, s.priorityPlayer]).toEqual(['play1', 'none', N]);
    s = step(s, N, PASS, ctx);
    expect([s.phase, s.combatStep, s.priorityPlayer]).toEqual(['combat', 'pre', T]);
    s = step(s, T, ADVANCE, ctx);
    // Before the attackers N may answer: T's step on hands N priority, and N's pass begins the attackers step.
    expect([s.phase, s.combatStep, s.priorityPlayer]).toEqual(['combat', 'pre', N]);
    s = step(s, N, PASS, ctx);
    expect([s.phase, s.combatStep, s.priorityPlayer]).toEqual(['combat', 'attackers', T]);
    s = step(s, T, { t: 'declareAttackers', cardIds: [cid(T, 'mer')], on: true }, ctx);
    s = step(s, T, ADVANCE, ctx);
    // The attackers are chosen, and both may answer before the blocks.
    expect([s.combatStep, s.priorityPlayer]).toEqual(['attacked', T]);
    s = step(s, T, PASS, ctx);
    expect([s.combatStep, s.priorityPlayer]).toEqual(['attacked', N]);
    s = step(s, N, PASS, ctx);
    expect([s.combatStep, s.priorityPlayer]).toEqual(['blocks', N]);
    return s;
  }
  /** N is done blocking, and nobody blocks: T has added up the damage. */
  const unblocked = () => step(step(toBlocks(), N, { t: 'finishBlocks' }, ctx), T, { t: 'chooseDamageMode', mode: 'additive' }, ctx);

  it('unblocked: the attacker chooses the damage, then the turn player passes, then the defender, and it is dealt', () => {
    let s = step(toBlocks(), N, { t: 'finishBlocks' }, ctx);
    expect([s.combatStep, s.priorityPlayer, s.pendingDamageChoice]).toEqual(['pre-damage', T, true]);
    expect(getPending(s)).toEqual({ kind: 'damageChoice', actors: [T] });
    for (const uid of [T, N]) expect(rejected(run(applyAction, s, uid, PASS, ctx))).toMatch(/damage/);
    s = step(s, T, { t: 'chooseDamageMode', mode: 'additive' }, ctx);
    expect([s.combatStep, s.pendingDamageChoice, s.damageMode]).toEqual(['pre-damage', undefined, 'additive']);
    expect(getPending(s)).toEqual({ kind: 'predamage', actors: [T] });
    expect(rejected(run(applyAction, s, N, PASS, ctx))).toMatch(/priority/);
    s = step(s, T, PASS, ctx);
    expect(getPending(s)).toEqual({ kind: 'predamage', actors: [N] });
    expect(wp(s, N)).toBe(25);
    s = step(s, N, PASS, ctx);
    expect([s.phase, s.combatStep, s.priorityPlayer, s.damageMode]).toEqual(['combat', 'after', T, undefined]);
    expect(wp(s, N)).toBe(23);
    expect(getPlayerState(s, T).battlefield.find(c => c.id === cid(T, 'mer'))?.exhausted).toBe(true);
    s = bothPass(s, ctx);
    expect([s.phase, s.combatStep, s.priorityPlayer]).toEqual(['play2', 'none', T]);
  });

  it('blocked: both passes resolve combat at once, with no damage choice', () => {
    let s = step(toBlocks(), N, { t: 'declareBlockers', pairs: [[cid(N, 'mer'), cid(T, 'mer')]] }, ctx);
    expect(rejected(run(applyAction, s, N, { t: 'declareBlockers', pairs: [[cid(N, 'mer'), cid(T, 'mer')]] }, ctx)))
      .toMatch(/no blocker changed/);
    s = step(s, N, { t: 'finishBlocks' }, ctx);
    expect(getPending(s)).toEqual({ kind: 'predamage', actors: [T] });
    s = step(s, T, PASS, ctx);
    s = step(s, N, PASS, ctx);
    expect([s.phase, s.combatStep, s.pendingDamageChoice, s.damageMode]).toEqual(['combat', 'after', undefined, undefined]);
    expect(getPlayerState(s, T).yard.map(c => c.id)).toEqual([cid(T, 'mer')]);
    expect(getPlayerState(s, N).yard.map(c => c.id)).toEqual([cid(N, 'mer')]);
    expect([wp(s, T), wp(s, N)]).toEqual([25, 25]);
    expect(bothPass(s, ctx).phase).toBe('play2');
  });

  it('a spell in the window: the stack resolves, then the window reopens for the turn player, and the damage choice stands', () => {
    let s = step(unblocked(), T, PASS, ctx);
    s = step(s, N, ignite(N), ctx);
    expect(getPending(s)).toEqual({ kind: 'stack', actors: [N] });
    s = step(s, N, PASS, ctx);
    expect(getPending(s)).toEqual({ kind: 'stack', actors: [T] });
    s = step(s, T, PASS, ctx);
    expect(s.combatStep).toBe('pre-damage');
    expect(s.priorityPlayer).toBe(T);
    expect(s.passedBy).toBeUndefined();
    expect([s.pendingDamageChoice, s.damageMode]).toEqual([undefined, 'additive']);
    expect(wp(s, T)).toBe(23);
    // T's pass from before the spell no longer counts.
    s = step(s, T, PASS, ctx);
    expect([s.combatStep, s.priorityPlayer]).toEqual(['pre-damage', N]);
    s = step(s, N, PASS, ctx);
    expect([s.combatStep, wp(s, N)]).toEqual(['after', 25 - 1 - 2]); // the spell's price, and the damage
  });
});

describe.each([['local', local()], ['online', online()]] as const)('a turn without an attack (%s)', (_mode, ctx) => {
  it('nobody who can attack: the first play phase leads to the second', () => {
    const s = turnState(P1);
    const tired = getPlayerState(s, P1).battlefield.map(c => ({ ...c, exhausted: c.defId === 'merfolk' }));
    const next = bothPass(patchPlayer(s, P1, { battlefield: tired }), ctx);
    expect([next.phase, next.combatStep, next.priorityPlayer]).toEqual(['play2', 'none', P1]);
  });

  it('the only being that could attack dies before the attackers: nobody is asked to choose any', () => {
    const cast = step(step(combatState(P1, 'pre'), P1, PASS, ctx), P2, { t: 'playCard', cardId: cid(P2, 'ign1'), target: cid(P1, 'mer') }, ctx);
    const killed = resolveTop(cast, ctx).state;
    expect([killed.combatStep, killed.priorityPlayer, getPlayerState(killed, P1).yard.map(c => c.id)]).toEqual(['pre', P1, [cid(P1, 'mer')]]);
    const next = bothPass(killed, ctx);
    expect([next.phase, next.combatStep, next.priorityPlayer]).toEqual(['play2', 'none', P1]);
  });

  it('nobody is chosen to attack: the combat is over, and nobody answers, blocks or takes damage', () => {
    const next = step(combatState(P1, 'attackers'), P1, ADVANCE, ctx);
    expect([next.phase, next.combatStep, next.priorityPlayer, wp(next, P2)]).toEqual(['play2', 'none', P1, 25]);
  });
});

describe('blocks and timeouts', () => {
  const T = P1;
  const N = P2;
  /** The merfolk attacks. Both may answer, T first. */
  const attacked = () => {
    const s = step(combatState(T, 'attackers'), T, { t: 'declareAttackers', cardIds: [cid(T, 'mer')], on: true }, online(T0 - 20));
    return step(s, T, ADVANCE, online(T0 - 15));
  };
  /** Nobody did: the blocks step begins at T0. */
  const atBlocks = () => step(step(attacked(), T, PASS, online(T0 - 5)), N, PASS, online(T0));

  it('the deadline is the blocks timer from when the step began', () => {
    expect(atBlocks().deadline).toEqual({ actors: [N], kind: 'blocks', at: T0 + 30_000 });
  });

  it('the attacker may claim only once the deadline passes; the default ends the blocks step', () => {
    const s = atBlocks();
    expect(rejected(run(applyAction, s, T, { t: 'claimTimeout' }, online(T0 + 29_999)))).toMatch(/not passed/);
    expect(rejected(run(applyAction, s, STRANGER, { t: 'claimTimeout' }, online(T0 + 30_000)))).toMatch(/player/);
    const { state, events } = eventsOf(s, T, { t: 'claimTimeout' }, online(T0 + 30_000));
    expect([state.combatStep, state.priorityPlayer]).toEqual(['pre-damage', T]);
    expect(state.timeouts).toEqual({ [N]: 1 });
    expect(events).toEqual([{ k: 'timeout', uid: N, kind: 'blocks' }]);
    expect(state.deadline).toEqual({ actors: [T], kind: 'damageChoice', at: T0 + 60_000 });
  });

  it('the defender may claim their own timeout at any time', () => {
    const state = step(atBlocks(), N, { t: 'claimTimeout' }, online(T0 + 1));
    expect(state.combatStep).toBe('pre-damage');
    expect(state.timeouts).toEqual({ [N]: 1 });
  });

  it.each([['online', online], ['locally', local]] as const)('%s, nobody casts a spell during the step, and the defender goes on blocking', (_, ctx) => {
    let s = atBlocks();
    expect(rejected(run(applyAction, s, N, ignite(N), ctx(T0 + 1)))).toBe('not while the blockers are chosen');
    expect(rejected(run(applyAction, s, T, ignite(T), ctx(T0 + 1)))).toMatch(/priority/);
    expect(s.deadline).toEqual({ actors: [N], kind: 'blocks', at: T0 + 30_000 });
    s = step(s, N, { t: 'declareBlockers', pairs: [[cid(N, 'mer'), cid(T, 'mer')]] }, ctx(T0 + 2));
    s = step(s, N, { t: 'finishBlocks' }, ctx(T0 + 3));
    expect([s.combatStep, s.priorityPlayer]).toEqual(['pre-damage', T]);
  });

  it.each([['online', online], ['locally', local]] as const)('%s, blocks begin after a spell cast once the attack is declared resolves (R1)', (_, ctx) => {
    let s = step(attacked(), T, PASS, ctx(T0));
    s = step(s, N, ignite(N), ctx(T0 + 1));
    expect(rejected(run(applyAction, s, N, { t: 'declareBlockers', pairs: [[cid(N, 'mer'), cid(T, 'mer')]] }, ctx(T0 + 2)))).toMatch(/not the blocks step/);
    expect(rejected(run(applyAction, s, N, { t: 'finishBlocks' }, ctx(T0 + 2)))).toMatch(/not the blocks step/);
    s = step(s, N, PASS, ctx(T0 + 3));
    s = step(s, T, PASS, ctx(T0 + 4));
    // The attack is still only declared, and both have to pass again.
    expect([s.combatStep, s.priorityPlayer, s.stack.length]).toEqual(['attacked', T, 0]);
    expect(s.passedBy).toBeUndefined();
    s = step(s, T, PASS, ctx(T0 + 5));
    s = step(s, N, PASS, ctx(T0 + 6));
    expect([s.combatStep, s.priorityPlayer]).toEqual(['blocks', N]);
    expect(s.deadline).toEqual({ actors: [N], kind: 'blocks', at: T0 + 6 + 30_000 });
    s = step(s, N, { t: 'declareBlockers', pairs: [[cid(N, 'mer'), cid(T, 'mer')]] }, ctx(T0 + 7));
    s = step(s, N, { t: 'finishBlocks' }, ctx(T0 + 8));
    expect([s.combatStep, s.priorityPlayer]).toEqual(['pre-damage', T]);
  });

  describe.each([['online', online], ['against Willow', local]] as const)('a spell before the step that kills an attacker or a blocker, %s', (_, ctx) => {
    /** The defender's Ignite at the attacking Merfolk, both passes over it, and both passes over the attack. */
    const afterIgnite = (start: GameState) => {
      const cast = step(step(start, T, PASS, ctx()), N, { t: 'playCard', cardId: cid(N, 'ign1'), target: cid(T, 'mer') }, ctx());
      const s = resolveTop(cast, ctx()).state;
      expect(getPlayerState(s, T).yard.map(c => c.id)).toContain(cid(T, 'mer'));
      expect([s.combatStep, s.priorityPlayer, s.stack.length]).toEqual(['attacked', T, 0]);
      return bothPass(s, ctx());
    };

    it('the only attacker: there is nothing left to block and no damage, so nobody is asked and the combat is over', () => {
      const s = afterIgnite(attacked());
      expect([s.phase, s.combatStep, s.priorityPlayer]).toEqual(['play2', 'none', T]);
      expect(getPending(s)).toEqual({ kind: 'main', actors: [T] });
      expect([s.pendingDamageChoice, wp(s, N)]).toEqual([undefined, 24]); // the Ignite's price, no damage
    });

    it('one of two: the other can still be blocked, the dead one cannot', () => {
      let s = combatState(T, 'attackers');
      s = patchPlayer(s, T, { battlefield: [...getPlayerState(s, T).battlefield, card(cid(T, 'ins'), 'insect')] });
      s = step(s, T, { t: 'declareAttackers', cardIds: [cid(T, 'mer'), cid(T, 'ins')], on: true }, ctx());
      s = afterIgnite(step(s, T, ADVANCE, ctx()));
      expect([s.combatStep, s.priorityPlayer]).toEqual(['blocks', N]);
      const block = (attacker: CardName) => ({ t: 'declareBlockers', pairs: [[cid(N, 'mer'), cid(T, attacker)]] });
      expect(rejected(run(applyAction, s, N, block('mer'), ctx()))).toMatch(/no blocker changed/);
      expect(getPlayerState(step(s, N, block('ins'), ctx()), N).blockers).toEqual({ [cid(N, 'mer')]: cid(T, 'ins') });
    });

    it('the only being that could block, killed by the attacker: nobody is asked to block, and the damage choice comes', () => {
      const cast = step(attacked(), T, { t: 'playCard', cardId: cid(T, 'ign1'), target: cid(N, 'mer') }, ctx());
      const s = bothPass(resolveTop(cast, ctx()).state, ctx());
      expect(getPlayerState(s, N).yard.map(c => c.id)).toEqual([cid(N, 'mer')]);
      expect([s.combatStep, getPending(s)]).toEqual(['pre-damage', { kind: 'damageChoice', actors: [T] }]);
    });
  });

  it.each([['online', online], ['against Willow', local]] as const)('the attacker never ends the step, %s', (_, ctx) => {
    expect(rejected(run(applyAction, atBlocks(), T, { t: 'finishBlocks' }, ctx()))).toMatch(/defender/);
    for (const action of [PASS, ADVANCE]) expect(rejected(run(applyAction, atBlocks(), T, action, ctx())), action.t).toMatch(/priority/);
  });
});

describe('the damage choice', () => {
  const T = P2;
  const N = P1;
  const choice = () => {
    const s = combatState(T, 'pre-damage');
    const ps = getPlayerState(s, T);
    return timed({
      ...patchPlayer(s, T, {
        battlefield: [...ps.battlefield, card(cid(T, 'pon'), 'pondus')],
        attackers: [cid(T, 'mer'), cid(T, 'pon')],
      }),
      pendingDamageChoice: true,
    });
  };

  it('only the attacker chooses, and only a known mode', () => {
    expect(rejected(run(applyAction, choice(), N, { t: 'chooseDamageMode', mode: 'additive' }, online()))).toMatch(/attacker/);
    expect(rejected(run(applyAction, choice(), T, { t: 'chooseDamageMode', mode: 'double' }, online()))).toMatch(/mode/);
  });

  it('additive adds the unblocked powers, multiplicative multiplies them, once both have passed', () => {
    for (const [mode, left] of [['additive', 20], ['multiplicative', 19]] as const) {
      const chosen = step(choice(), T, { t: 'chooseDamageMode', mode }, local());
      expect([wp(chosen, N), wp(pass(chosen, local()).state, N), wp(bothPass(chosen, local()), N)], mode).toEqual([25, 25, left]);
    }
  });

  it('a claimed timeout chooses additive and counts against the attacker', () => {
    const { state, events } = eventsOf(choice(), N, { t: 'claimTimeout' }, online(T0 + 30_000));
    expect([state.damageMode, state.pendingDamageChoice, wp(state, N)]).toEqual(['additive', undefined, 25]);
    expect(state.timeouts).toEqual({ [T]: 1 });
    expect(events).toEqual([
      { k: 'log', lines: [`${T} chose additive unblocked damage.`] },
      { k: 'timeout', uid: T, kind: 'damageChoice' },
    ]);
    expect(wp(bothPass(state, online()), N)).toBe(20);
  });

  it('damage that ends the game comes with the second pass, not with the choice: the defender can still answer it', () => {
    // Only multiplied the damage reaches 6, and N has nothing left to strike back with.
    const s = patchPlayer(choice(), N, { willPower: 6, hand: [] });
    const passed = step(step(s, T, { t: 'chooseDamageMode', mode: 'multiplicative' }, online()), T, PASS, online());
    expect([passed.winner, wp(passed, N), passed.priorityPlayer]).toEqual([undefined, 6, N]);
    const { state, events } = eventsOf(passed, N, PASS, online());
    expect([state.winner, state.endReason, wp(state, N)]).toEqual([T, 'life', 0]);
    expect(events).toEqual([{ k: 'log', lines: ['Combat resolved.', `${T} WINS!`] }, { k: 'gameOver', winner: T, why: 'life' }]);
    // Misty Isle in time: nothing deals damage.
    const saved = bothPass(step(passed, N, { t: 'useAncient' }, online()), online());
    expect([saved.winner, saved.combatStep, wp(saved, N)]).toEqual([undefined, 'after', 6]);
  });
});

describe('AFK', () => {
  /** P2 claims P1's timeout each time its deadline passes. Where that was only P1's pass, P2 passes too before the next one. */
  function idleTurn(
    claims: number, ctxAt: (now: number) => ApplyCtx, start = timed(turnState(P1, P1, { cfg: ONLINE_CFG })),
  ): { s: GameState; events: GameEvent[] } {
    let s = start;
    let events: GameEvent[] = [];
    for (let i = 0; i < claims; i++) {
      if (s.priorityPlayer === P2) s = step(s, P2, PASS, ctxAt(s.deadline!.at - 1));
      const r = run(applyAction, s, P2, { t: 'claimTimeout' }, ctxAt(s.deadline!.at));
      if (!r.ok) throw new Error(r.reason);
      s = r.state;
      events = r.events;
    }
    return { s, events };
  }

  it('online, the third consecutive timeout loses the match', () => {
    const two = idleTurn(2, online).s;
    expect([two.phase, two.combatStep, two.priorityPlayer, two.timeouts]).toEqual(['combat', 'pre', P2, { [P1]: 2 }]);
    expect(two.winner).toBeUndefined();
    const { s, events } = idleTurn(3, online);
    expect([s.winner, s.endReason, s.deadline]).toEqual([P2, 'afk', null]);
    expect(events).toEqual([
      { k: 'timeout', uid: P1, kind: 'main' },
      { k: 'gameOver', winner: P2, why: 'afk' },
    ]);
    expect(rejected(run(applyAction, s, P1, { t: 'advancePhase' }, online()))).toMatch(/over/);
  });

  it('each claim gives the idle player a fresh deadline even when the wait is the same kind', () => {
    // Nobody is chosen to attack, so the second play phase comes, and P1 is still the one to act.
    const one = idleTurn(1, online, timed(combatState(P1, 'attackers'))).s;
    expect([one.phase, one.deadline]).toEqual(['play2', { actors: [P1], kind: 'main', at: T0 + 60_000 }]);
  });

  it('a voluntary action resets the count', () => {
    // From the draw step on: P1 is idle in it and in the play phase.
    let s = idleTurn(2, online, timed(turnState(P1, P1, { phase: 'draw', cfg: ONLINE_CFG }))).s;
    expect([s.phase, s.timeouts]).toEqual(['play1', { [P1]: 2 }]);
    s = step(s, P2, PASS, online(s.deadline!.at - 1));
    s = step(s, P1, ADVANCE, online(s.deadline!.at - 1));
    // P1's own step on before the attackers: P2 may answer first, and passes.
    expect([s.timeouts, s.priorityPlayer]).toEqual([{ [P1]: 0 }, P2]);
    s = step(s, P2, PASS, online(s.deadline!.at - 1));
    expect([s.combatStep, s.priorityPlayer]).toEqual(['attackers', P1]);
    s = idleTurn(1, online, s).s;
    expect([s.timeouts?.[P1], s.winner]).toEqual([1, undefined]);
  });

  it('the cfg limit applies, and a limit of 0 turns the forfeit off', () => {
    expect(idleTurn(1, online, timed(turnState(P1, P1, { cfg: { ...ONLINE_CFG, afkLimit: 1 } }))).s.winner).toBe(P2);
    expect(idleTurn(3, online, timed(turnState(P1, P1, { cfg: { ...ONLINE_CFG, afkLimit: 0 } }))).s.winner).toBeUndefined();
  });

  it('locally there is no AFK forfeit', () => {
    const { s } = idleTurn(3, local);
    expect([s.winner, s.timeouts]).toEqual([undefined, { [P1]: 3 }]);
  });

  it('against Willow a claim in replenish, where nobody decides anything, neither counts nor resets; in the draw step it counts', () => {
    let s = timed(turnState(P1, P1, { phase: 'replenish', timeouts: { [P1]: 2 } }));
    s = step(s, P1, { t: 'claimTimeout' }, local(T0 + 1_000));
    expect([s.phase, s.priorityPlayer, s.timeouts]).toEqual(['draw', P1, { [P1]: 2 }]);
    s = step(s, P1, { t: 'claimTimeout' }, local(T0 + 2_000));
    expect([s.phase, s.priorityPlayer, s.timeouts]).toEqual(['draw', P2, { [P1]: 3 }]);
  });
});

describe('pregame', () => {
  it('both players are pending; the reducer sets started once both have picked', () => {
    expect(getPending(pregameState())).toEqual({ kind: 'pregame', actors: [P1, P2] });
    let s = step(pregameState(), P1, { t: 'selectAncient', defId: 'misty_isle' }, online(T0));
    expect([s.seq, s.started]).toEqual([1, false]);
    expect(s.deadline).toEqual({ actors: [P2], kind: 'pregame', at: T0 + 60_000 });
    s = step(s, P2, { t: 'selectAncient', defId: 'smoldering_volcano' }, online(T0 + 10));
    expect([s.seq, s.started]).toEqual([2, true]);
    expect(s.deadline).toEqual({ actors: [P1], kind: 'main', at: T0 + 10 + 30_000 });
  });

  it('with no pick by the deadline, the other player aborts the match with no contest', () => {
    const s = step(pregameState(), P1, { t: 'selectAncient', defId: 'misty_isle' }, online(T0));
    expect(rejected(run(applyAction, s, P1, { t: 'advancePhase' }, online(T0 + 1)))).toMatch(/Ancient/);
    expect(rejected(run(applyAction, s, P1, { t: 'claimTimeout' }, online(T0 + 59_999)))).toMatch(/not passed/);
    const { state, events } = eventsOf(s, P1, { t: 'claimTimeout' }, online(T0 + 60_000));
    expect(state.aborted).toEqual({ why: 'noancient' });
    expect([state.winner, state.endReason, state.deadline, state.timeouts]).toEqual([undefined, 'noancient', null, undefined]);
    expect(events).toEqual([
      { k: 'timeout', uid: P2, kind: 'pregame' },
      { k: 'gameOver', winner: null, why: 'noancient' },
    ]);
    expect(rejected(run(applyAction, state, P2, { t: 'selectAncient', defId: 'misty_isle' }, online(T0 + 60_001))))
      .toMatch(/aborted/);
  });

  it('a player who has not picked may claim at once', () => {
    const { state, events } = eventsOf(pregameState(), P2, { t: 'claimTimeout' }, online(T0));
    expect(state.aborted).toEqual({ why: 'noancient' });
    expect(events.filter(e => e.k === 'timeout')).toEqual([
      { k: 'timeout', uid: P1, kind: 'pregame' },
      { k: 'timeout', uid: P2, kind: 'pregame' },
    ]);
  });

  it('concede is allowed before the picks', () => {
    const s = step(pregameState(), P1, { t: 'concede' }, online());
    expect([s.winner, s.endReason]).toEqual([P2, 'concede']);
  });
});

describe('the forced discard', () => {
  const owing = (over: Partial<GameState> = {}) => timed(turnState(P1, P1, { pendingDiscard: { uid: P1, n: 1 }, ...over }));

  it('a claimed timeout discards the last card in hand through the discard family', () => {
    const s = owing();
    expect(s.deadline).toEqual({ actors: [P1], kind: 'discard', at: T0 + 30_000 });
    expect(rejected(run(applyAction, s, P2, { t: 'claimTimeout' }, online(T0 + 29_999)))).toMatch(/not passed/);
    const { state, events } = eventsOf(s, P2, { t: 'claimTimeout' }, online(T0 + 30_000));
    expect(getPlayerState(state, P1).yard.map(c => c.id)).toEqual([cid(P1, 'land')]);
    expect(getPlayerState(state, P1).hand).toHaveLength(5);
    expect('pendingDiscard' in state).toBe(false);
    expect(state.timeouts).toEqual({ [P1]: 1 });
    expect(events).toEqual([{ k: 'timeout', uid: P1, kind: 'discard' }]);
    expect(getPending(state)).toEqual({ kind: 'main', actors: [P1] });
  });

  it('with an empty hand the obligation lapses', () => {
    const s = owing({ p1State: { ...baseState().p1State, hand: [] } });
    const state = step(s, P2, { t: 'claimTimeout' }, online(T0 + 30_000));
    expect('pendingDiscard' in state).toBe(false);
    expect(state.timeouts).toEqual({ [P1]: 1 });
  });

  it('a discard with no count left is not pending', () => {
    const s = turnState(P1, P1, { pendingDiscard: { uid: P1, n: 0 } });
    expect(getPending(s)).toEqual({ kind: 'main', actors: [P1] });
    expect(bothPass(s, online()).phase).toBe('combat');
  });
});

describe('a respond window', () => {
  it('nobody may respond to an Ancient: its player goes on in their main phase', () => {
    const s = step(timed(turnState(P1)), P1, { t: 'useAncient' }, online(T0 + 5));
    expect(getPending(s)).toEqual({ kind: 'main', actors: [P1] });
    expect(s.deadline).toEqual({ actors: [P1], kind: 'main', at: T0 + 5 + 30_000 });
  });

  it('the opponent, holding priority on an empty stack after the turn player has passed, may pass or time out: the step ends', () => {
    const s = step(timed(turnState(P1)), P1, ADVANCE, online(T0 + 5));
    expect(getPending(s)).toEqual({ kind: 'respond', actors: [P2] });
    expect(s.deadline).toEqual({ actors: [P2], kind: 'respond', at: T0 + 5 + 30_000 });
    const passed = step(s, P2, PASS, online(T0 + 6));
    expect([passed.priorityPlayer, passed.phase, passed.combatStep]).toEqual([P1, 'combat', 'pre']);
    const timedOut = step(s, P1, { t: 'claimTimeout' }, online(T0 + 5 + 30_000));
    expect([timedOut.priorityPlayer, timedOut.phase, timedOut.combatStep, timedOut.timeouts]).toEqual([P1, 'combat', 'pre', { [P2]: 1 }]);
  });

  it('with an Ancient the opponent begins a new round there: their pass hands priority back, and the step goes on', () => {
    let s = step(step(turnState(P1), P1, ADVANCE, online()), P2, { t: 'useAncient' }, online());
    expect(getPending(s)).toEqual({ kind: 'respond', actors: [P2] });
    s = step(s, P2, PASS, online());
    expect([s.priorityPlayer, s.phase]).toEqual([P1, 'play1']);
    expect(getPending(s)).toEqual({ kind: 'main', actors: [P1] });
    s = step(s, P1, PASS, online());
    expect([s.priorityPlayer, s.phase, s.combatStep]).toEqual([P1, 'combat', 'pre']);
  });
});

describe('endTurn', () => {
  it('jumps to the end step and passes there: the other player may still act before the turn is over', () => {
    for (const start of ['play1', 'draw', 'play2', 'end'] as const) {
      const { state, events } = eventsOf(turnState(P1, P1, { phase: start }), P1, { t: 'endTurn' }, online(T0));
      expect([state.currentTurn, state.phase, state.priorityPlayer, state.turnNumber], start).toEqual([P1, 'end', P2, 3]);
      expect(events).toEqual([]);
      expect(state.deadline).toEqual({ actors: [P2], kind: 'respond', at: T0 + 30_000 });
      // An answer there: then both have to pass again.
      const answered = resolveTop(step(state, P2, ignite(P2), online()), online()).state;
      expect([answered.phase, answered.priorityPlayer, answered.currentTurn]).toEqual(['end', P1, P1]);
      expect(bothPass(answered, online()).currentTurn).toBe(P2);
    }
  });

  it('with their pass the turn is handed over: online up to the draw step', () => {
    const { state, events } = eventsOf(step(turnState(P1), P1, { t: 'endTurn' }, online(T0)), P2, PASS, online(T0 + 10));
    expect([state.currentTurn, state.phase, state.priorityPlayer, state.turnNumber]).toEqual([P2, 'draw', P2, 4]);
    expect(events).toEqual([{ k: 'log', lines: [`--- Turn 4: ${P2} ---`, `${P2} drew 1 card(s).`, `${P1} drew 1 card(s).`] }]);
    expect(state.deadline).toEqual({ actors: [P2], kind: 'respond', at: T0 + 10 + 30_000 });
  });

  it('against Willow the new turn begins with replenish, which the screen shows', () => {
    const { state, events } = eventsOf(step(turnState(P1), P1, { t: 'endTurn' }, local(T0)), P2, PASS, local(T0));
    expect([state.currentTurn, state.phase, state.priorityPlayer]).toEqual([P2, 'replenish', P2]);
    expect(events).toEqual([{ k: 'log', lines: [`--- Turn 4: ${P2} ---`] }]);
  });

  it('against Willow, pressed while the cards stand up: the turn\'s card is drawn all the same', () => {
    const state = step(turnState(P1, P1, { phase: 'replenish' }), P1, { t: 'endTurn' }, local(T0));
    expect([state.phase, state.priorityPlayer]).toEqual(['end', P2]);
    expect([P1, P2].map(u => getPlayerState(state, u).hand.length - getPlayerState(turnState(P1), u).hand.length)).toEqual([1, 1]);
    // The last card of the deck counts here too: whose turn ends without one wins.
    const last = patchPlayer(turnState(P1, P1, { phase: 'replenish' }), P1, { deck: [card('c700', 'insect')] });
    const over = step(step(last, P1, { t: 'endTurn' }, local(T0)), P2, PASS, local(T0));
    expect([over.winner, over.endReason]).toEqual([P1, 'deck']);
  });

  it.each([['online', online], ['against Willow', local]] as const)('never with a live stack, nor during combat, %s', (_, ctx) => {
    expect(rejected(run(applyAction, withStack(turnState(P1), P1, P1), P1, { t: 'endTurn' }, ctx()))).toMatch(/stack/);
    expect(rejected(run(applyAction, combatState(P1, 'attackers'), P1, { t: 'endTurn' }, ctx()))).toMatch(/combat/);
  });
});

describe('claimAbandon', () => {
  it('online, the present player takes the win', () => {
    const { state, events } = eventsOf(timed(turnState(P1)), P2, { t: 'claimAbandon' }, online());
    expect([state.winner, state.endReason, state.deadline]).toEqual([P2, 'abandon', null]);
    expect(events).toEqual([{ k: 'gameOver', winner: P2, why: 'abandon' }]);
  });

  it('is refused locally', () => {
    expect(rejected(run(applyAction, turnState(P1), P2, { t: 'claimAbandon' }, local()))).toMatch(/online/);
  });
});

describe('end reasons', () => {
  it("'life' when the loser's will power runs out", () => {
    let s = patchPlayer(turnState(P1), P2, { willPower: 2 });
    s = step(s, P1, ignite(P1), local());
    s = step(s, P1, PASS, local());
    const { state, events } = eventsOf(s, P2, PASS, local());
    expect([state.winner, state.endReason]).toEqual([P1, 'life']);
    expect(events.at(-1)).toEqual({ k: 'gameOver', winner: P1, why: 'life' });
  });

  it("'finalBlow' when the player hit to zero strikes back and its card is the last", () => {
    let s = patchPlayer(patchPlayer(turnState(P1), P1, { willPower: 3 }), P2, { willPower: 3 });
    s = step(s, P1, ignite(P1), local());
    s = step(s, P1, PASS, local());
    s = step(s, P2, ignite(P2), local());
    s = step(s, P2, PASS, local());
    s = step(s, P1, PASS, local());
    // P2's Ignite brings P1 to 0: P1's Ignite under it goes to P1's yard unresolved, and
    // P1, who can strike, gets its final-blow window.
    expect([wp(s, P1), wp(s, P2), s.winner, s.finalBlow]).toEqual([0, 2, undefined, { uid: P1, both: false }]);
    expect(getPlayerState(s, P1).yard.map(c => c.id)).toEqual([cid(P1, 'ign1')]);
    expect(s.log.slice(-2)).toEqual([
      `⚡ ${P1} hit 0 WP: the stack is emptied (1 card to the yard).`,
      `⚡ ${P1} is at 0 WP and may strike a final blow.`,
    ]);
    s = step(s, P1, { t: 'sacrificeLandscape', cardId: cid(P1, 'l1') }, local());
    s = step(s, P1, ignite(P1, 2), local());
    s = step(s, P1, PASS, local());
    const state = step(s, P2, PASS, local());
    expect([wp(state, P1), wp(state, P2), state.winner, state.endReason]).toEqual([0, 0, P1, 'finalBlow']);
  });
});
