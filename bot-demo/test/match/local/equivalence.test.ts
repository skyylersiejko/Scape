// Equivalence: a scripted local game played through LocalBotController (both
// seats, as the screen now sends its moves) ends up in the same states as the
// engine calls master's screen made for the same inputs, apart from the
// reducer's bookkeeping. Refusals must agree too: a move the engine refused
// (returned its input) is refused by the controller and changes nothing.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../../src/types';
import type { GameAction } from '../../../src/game/actions/types';
import { CARD_DEFS } from '../../../src/game/constants';
import {
  advancePhase, beginPriorityWindow, chooseCombatDamageMode, declareAttacker, declareBlocker,
  getPlayerState, playCard, recordPriorityPass, resetPriority, resolveEntireStack, selectAncient, useAncient,
} from '../../../src/game/engine';
import { LocalBotController } from '../../../src/match/LocalBotController';
import type { MatchUpdate } from '../../../src/match/MatchController';
import { BOT, HUMAN, T, genesis, stripBookkeeping } from './fakes';

const inStep = (s: GameState, step: GameState['combatStep']) => s.phase === 'combat' && s.combatStep === step;
const other = (s: GameState, uid: string) => (s.player1 === uid ? s.player2 : s.player1);

/**
 * Master's priority pass as the screen composed it from engine calls: the stack
 * loop (598, 609, 638), the pre-damage gate (650, 663, 805, 2909), the turn
 * player's pass on an empty stack (2917-2918) and the bot handing priority back
 * (813).
 */
function masterPass(s: GameState, by: string): GameState {
  if (s.stack.length > 0) {
    const r = recordPriorityPass(s, by);
    if (!r.bothPassed) return r.state;
    const resolved = resolveEntireStack(r.state);
    if (inStep(resolved, 'pre-damage')) return beginPriorityWindow(resolved, resolved.currentTurn);
    if (inStep(resolved, 'blocks')) return beginPriorityWindow({ ...resolved, combatStep: 'pre-damage' }, resolved.currentTurn);
    return resolved;
  }
  if (inStep(s, 'pre-damage')) {
    const r = recordPriorityPass(s, by);
    return r.bothPassed ? advancePhase(r.state, r.state.currentTurn) : r.state;
  }
  if (s.currentTurn === by) return advancePhase(s, by);
  return resetPriority(s, s.currentTurn);
}

interface Candidate {
  label: string;
  by: string;
  action: GameAction;
  /** Master's engine call(s) for this input. */
  engine: (s: GameState) => GameState;
}

/**
 * What a player could do next, in the order the script tries them. The first
 * one the engine accepts is played; every one tried before it must be refused
 * by the controller too.
 */
function candidates(s: GameState, tried: Set<string>): Candidate[] {
  const out: Candidate[] = [];
  const add = (c: Candidate) => { if (!tried.has(`${s.seq}:${c.label}`)) out.push(c); };
  if (!getPlayerState(s, HUMAN).ancient) {
    add({ label: 'human picks', by: HUMAN, action: { t: 'selectAncient', defId: 'nest_of_swarm' }, engine: x => selectAncient(x, HUMAN, 'nest_of_swarm') });
    return out;
  }
  if (!getPlayerState(s, BOT).ancient) {
    add({ label: 'bot picks', by: BOT, action: { t: 'selectAncient', defId: 'misty_isle' }, engine: x => selectAncient(x, BOT, 'misty_isle') });
    return out;
  }
  const turn = s.currentTurn;
  const holder = s.priorityPlayer;
  if (s.stack.length > 0) {
    add({ label: `${holder} passes on the stack`, by: holder, action: { t: 'passPriority' }, engine: x => masterPass(x, holder) });
    return out;
  }
  if (s.pendingDamageChoice) {
    add({ label: 'damage mode', by: turn, action: { t: 'chooseDamageMode', mode: 'additive' }, engine: x => chooseCombatDamageMode(x, turn, 'additive') });
    return out;
  }
  const ps = getPlayerState(s, turn);
  if (s.phase === 'play1' || s.phase === 'play2') {
    // A refused play is a candidate too: the engine and the controller must agree.
    for (const c of ps.hand) {
      const def = CARD_DEFS[c.defId];
      if (!def || def.type === 'spell' && def.spellType !== 'ignite') continue;
      const target = def.spellType === 'ignite' ? 'opponent' : undefined;
      add({
        label: `${turn} plays ${c.id}`, by: turn,
        action: target ? { t: 'playCard', cardId: c.id, target } : { t: 'playCard', cardId: c.id },
        engine: x => playCard(x, turn, c.id, target),
      });
    }
    if (turn === HUMAN && ps.ancient && !ps.ancient.exhausted && s.phase === 'play1') {
      add({ label: 'human uses Nest of Swarm', by: HUMAN, action: { t: 'useAncient' }, engine: x => useAncient(x, HUMAN) });
    }
  }
  if (inStep(s, 'attackers')) {
    for (const c of ps.battlefield) {
      if (ps.attackers.includes(c.id)) continue;
      add({ label: `${turn} attacks with ${c.id}`, by: turn, action: { t: 'declareAttackers', cardIds: [c.id], on: true }, engine: x => declareAttacker(x, turn, c.id) });
    }
  }
  if (inStep(s, 'blocks')) {
    const defender = other(s, turn);
    const dps = getPlayerState(s, defender);
    const blocked = new Set(Object.values(dps.blockers));
    for (const b of dps.battlefield) {
      if (b.id in dps.blockers) continue;
      for (const a of ps.attackers) {
        if (blocked.has(a)) continue;
        add({ label: `${defender} blocks ${a} with ${b.id}`, by: defender, action: { t: 'declareBlockers', pairs: [[b.id, a]] }, engine: x => declareBlocker(x, defender, b.id, a) });
      }
    }
    // Master's bot workaround: advancePhase with the turn player's uid (919, 989).
    add({ label: `${defender} finishes blocks`, by: defender, action: { t: 'finishBlocks' }, engine: x => advancePhase(x, x.currentTurn) });
    return out;
  }
  if (inStep(s, 'pre-damage')) {
    add({ label: `${holder} passes before damage`, by: holder, action: { t: 'passPriority' }, engine: x => masterPass(x, holder) });
    return out;
  }
  if (holder !== turn) {
    add({ label: `${holder} hands priority back`, by: holder, action: { t: 'passPriority' }, engine: x => masterPass(x, holder) });
    return out;
  }
  add({ label: `${turn} advances`, by: turn, action: { t: 'advancePhase' }, engine: x => advancePhase(x, turn) });
  return out;
}

describe('a scripted local game: controller moves equal master engine calls', () => {
  for (const seed of ['00112233445566778899aabbccddeeff', '0f1e2d3c4b5a69788796a5b4c3d2e1f0', 'c0ffeec0ffeec0ffeec0ffeec0ffee00']) {
    it(`seed ${seed.slice(0, 8)}: same states, same refusals, popups as events`, () => {
      let now = T;
      const ctl = new LocalBotController(genesis(seed), HUMAN, { now: () => now });
      const updates: MatchUpdate[] = [];
      ctl.subscribe(u => updates.push(u));
      let master = ctl.state;
      const tried = new Set<string>();
      const kinds = new Set<string>();
      let played = 0;

      for (let guard = 0; guard < 2000 && played < 260 && !master.winner; guard++) {
        const list = candidates(ctl.state, tried);
        expect(list.length, `no move at seq ${ctl.state.seq}`).toBeGreaterThan(0);
        let moved = false;
        for (const c of list) {
          now += 250;
          // Master's setState cleared the shown popup; the reducer clears it before applying.
          const input = { ...master, pendingRitualPopup: undefined };
          const expected = c.engine(input);
          const before = ctl.state;
          const seen = updates.length;
          const r = ctl.actNow(c.action, c.by);
          tried.add(`${before.seq}:${c.label}`);
          if (expected === input) {
            expect(r.ok, `${c.label}: the engine refused it, the controller accepted it`).toBe(false);
            expect(ctl.state).toBe(before);
            expect(updates.length).toBe(seen);
            continue;
          }
          expect(r.ok, `${c.label}: the engine accepted it, the controller refused (${r.ok ? '' : r.reason})`).toBe(true);
          expect(stripBookkeeping(ctl.state), c.label).toEqual(stripBookkeeping(expected));
          const popup = updates[updates.length - 1].events.find(e => e.k === 'popup');
          expect(popup?.k === 'popup' ? popup.message : undefined, `${c.label}: popup`).toBe(expected.pendingRitualPopup);
          master = expected;
          kinds.add(c.action.t);
          played++;
          moved = true;
          break;
        }
        if (!moved) break;
      }

      // The script reached the moves the screen sends most.
      for (const t of ['selectAncient', 'advancePhase', 'playCard', 'passPriority', 'declareAttackers']) {
        expect(kinds.has(t), `the script never made a ${t}`).toBe(true);
      }
      expect(played).toBeGreaterThan(60);
      // Every accepted move was notified once, in order.
      expect(updates.map(u => u.state.seq)).toEqual(updates.map((_, i) => i + 1));
    });
  }
});
