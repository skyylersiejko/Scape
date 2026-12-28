// Authorization matrix for the turn, priority and combat actions, and for what needs only
// priority (a card, a study, the Ancient, a Cancel exiled for a new one, Last Breath):
// actor (turn player / non-turn player / stranger) × who holds priority × situation,
// local and online. The expected outcome comes from a small oracle written from the
// rules, independent of the code. It is the same in both, but for an abandon claim,
// and for CONTRACT.md §8.1: online only the pending player acts, except claimTimeout
// and claimAbandon (and concede, which is not in this matrix).
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { ApplyCtx } from '../../src/game/actions/types';
import { applyAction, createReducer } from '../../src/game/reducer';
import { buildRegistry, HANDLERS } from '../../src/game/actions/registry';
import { turnHandlers } from '../../src/game/actions/turn';
import { computeDeadline } from '../../src/game/clock';
import {
  P1, P2, STRANGER, T0, baseState, card, cid, combatState, local, other, patchPlayer, run, turnState, waiting, withStack,
} from './fixtures';

type Situation =
  | 'replenish' | 'draw' | 'play1' | 'pre' | 'attackers' | 'attacked' | 'blocks' | 'damageChoice' | 'predamage' | 'after' | 'play2' | 'end'
  | 'stackPlay1' | 'stackAttacked' | 'stackPredamage';
type Role = 'T' | 'N' | 'S';
type Mode = 'local' | 'online';

/** Every step of a turn in its order, and a card on the stack in three of them. */
const SITUATIONS: Situation[] = [
  'replenish', 'draw', 'play1', 'pre', 'attackers', 'attacked', 'blocks', 'damageChoice', 'predamage', 'after', 'play2', 'end',
  'stackPlay1', 'stackAttacked', 'stackPredamage',
];
/** The steps that are one player's: nobody casts anything in them. */
const ONE_PLAYERS: Situation[] = ['replenish', 'attackers', 'blocks'];
const ROLES: Role[] = ['T', 'N', 'S'];
const HOLDERS: Array<'T' | 'N'> = ['T', 'N'];
const MODES: Mode[] = ['local', 'online'];

/** Ten spells in a player's yard: one to study, and enough of them for Last Breath. */
const yardOf = (uid: string) => Array.from({ length: 10 }, (_, i) => card(`c${uid === P1 ? 1 : 2}${50 + i}`, 'ignite'));

/** The situation with `turn` as the turn player and `holder` holding priority. The wait began at T0, online on new clocks. */
function situation(sit: Situation, turn: string, holder: string, mode: Mode): GameState {
  const opp = other(turn);
  // The player who does not hold priority cast the spell.
  const cast = (at: GameState) => withStack(at, holder === turn ? opp : turn, holder);
  let s: GameState;
  switch (sit) {
    case 'replenish': case 'draw': case 'play1': case 'play2': case 'end': s = turnState(turn, holder, { phase: sit }); break;
    case 'pre': case 'attackers': case 'attacked': case 'blocks': case 'after': s = combatState(turn, sit, holder); break;
    case 'damageChoice': s = { ...combatState(turn, 'pre-damage', holder), pendingDamageChoice: true }; break;
    case 'predamage': s = combatState(turn, 'pre-damage', holder); break;
    case 'stackPlay1': s = cast(turnState(turn)); break;
    case 'stackAttacked': s = cast(combatState(turn, 'attacked')); break;
    case 'stackPredamage': s = cast(combatState(turn, 'pre-damage')); break;
  }
  for (const uid of [P1, P2]) s = patchPlayer(s, uid, { yard: yardOf(uid) });
  return mode === 'online' ? waiting(s) : { ...s, deadline: computeDeadline(s, local(T0)) };
}

/** Who the game waits on in each situation: the blockers are the defender's, the damage choice the attacker's, all else the priority holder's. */
function pendingRole(sit: Situation, holder: 'T' | 'N'): Role {
  return sit === 'blocks' ? 'N' : sit === 'damageChoice' ? 'T' : holder;
}

interface Case { sit: Situation; role: Role; holder: 'T' | 'N'; mode: Mode }

/** Whoever holds priority may cast or use something, but in one player's steps and while the damage choice is open. */
const holderMayCast = ({ sit, role, holder }: Case) => role === holder && !ONE_PLAYERS.includes(sit) && sit !== 'damageChoice';

/** The expected outcome of each action, from the rules, not the code. `mine` is the actor (a stranger names the turn player's cards). */
const ORACLE: Record<string, { action: (turn: string, mine: string) => unknown; ok: (c: Case) => boolean }> = {
  advancePhase: {
    action: () => ({ t: 'advancePhase' }),
    // The blocks and the last answers before the damage end in other ways, and no step ends over a card on the stack.
    ok: ({ sit, role, holder }) => role === 'T' && holder === 'T'
      && ['replenish', 'draw', 'play1', 'pre', 'attackers', 'attacked', 'after', 'play2', 'end'].includes(sit),
  },
  endTurn: {
    action: () => ({ t: 'endTurn' }),
    ok: ({ sit, role, holder }) => role === 'T' && holder === 'T' && ['replenish', 'draw', 'play1', 'play2', 'end'].includes(sit),
  },
  passPriority: {
    action: () => ({ t: 'passPriority' }),
    ok: ({ sit, role, holder }) => role === holder && sit !== 'damageChoice',
  },
  playCard: {
    action: (_turn, mine) => ({ t: 'playCard', cardId: cid(mine, 'ign2'), target: 'opponent' }),
    ok: holderMayCast,
  },
  study: {
    action: (_turn, mine) => ({ t: 'study', yardSpellId: yardOf(mine)[0].id, sacrificeIds: [cid(mine, 'l1')], target: 'opponent' }),
    ok: holderMayCast,
  },
  useAncient: {
    action: () => ({ t: 'useAncient' }),
    ok: holderMayCast,
  },
  exileCancel: {
    action: (_turn, mine) => ({ t: 'exileCancel', cardId: cid(mine, 'can') }),
    ok: holderMayCast,
  },
  lastBreath: {
    action: () => ({ t: 'lastBreath' }),
    ok: holderMayCast,
  },
  declareAttackers: {
    action: turn => ({ t: 'declareAttackers', cardIds: [cid(turn, 'mer')], on: true }),
    ok: ({ sit, role, holder }) => role === 'T' && sit === 'attackers' && holder === 'T',
  },
  declareBlockers: {
    action: turn => ({ t: 'declareBlockers', pairs: [[cid(other(turn), 'mer'), cid(turn, 'mer')]] }),
    ok: ({ sit, role, holder }) => role === 'N' && sit === 'blocks' && holder === 'N',
  },
  finishBlocks: {
    action: () => ({ t: 'finishBlocks' }),
    ok: ({ sit, role }) => role === 'N' && sit === 'blocks',
  },
  chooseDamageMode: {
    action: () => ({ t: 'chooseDamageMode', mode: 'additive' }),
    ok: ({ sit, role }) => role === 'T' && sit === 'damageChoice',
  },
  claimTimeout: {
    action: () => ({ t: 'claimTimeout' }),
    // Before the deadline only the pending actor may claim (their own clock ran out).
    ok: ({ sit, role, holder }) => role !== 'S' && role === pendingRole(sit, holder),
  },
  claimAbandon: {
    action: () => ({ t: 'claimAbandon' }),
    ok: ({ role, mode }) => role !== 'S' && mode === 'online',
  },
};

function actorFor(role: Role, turn: string): string {
  return role === 'T' ? turn : role === 'N' ? other(turn) : STRANGER;
}

/** CONTRACT.md §8.1: what a player who is not pending may still send online. */
const ANY_TURN_ONLINE = new Set(['concede', 'claimTimeout', 'claimAbandon']);

function check(name: string, mode: Mode, now = T0 + 1): string[] {
  const mismatches: string[] = [];
  const spec = ORACLE[name];
  for (const turn of [P1, P2]) {
    for (const sit of SITUATIONS) {
      for (const holder of HOLDERS) {
        for (const role of ROLES) {
          const state = situation(sit, turn, holder === 'T' ? turn : other(turn), mode);
          const ctx: ApplyCtx = { now, online: mode === 'online' };
          const actor = actorFor(role, turn);
          const result = run(applyAction, state, actor, spec.action(turn, role === 'S' ? turn : actor), ctx);
          const allowed = name === 'claimTimeout' && now >= state.deadline!.at
            ? role !== 'S'
            : spec.ok({ sit, role, holder, mode });
          const expected = allowed && (mode === 'local' || ANY_TURN_ONLINE.has(name) || role === pendingRole(sit, holder));
          if (result.ok !== expected) {
            mismatches.push(`${name} ${mode} turn=${turn} sit=${sit} holder=${holder} role=${role}: `
              + `expected ${expected ? 'ok' : 'reject'}, got ${result.ok ? 'ok' : `reject (${result.reason})`}`);
          }
        }
      }
    }
  }
  return mismatches;
}

describe('authorization matrix', () => {
  it('finds a handler for every action of the table', () => {
    for (const name of Object.keys(ORACLE)) expect(HANDLERS[name as keyof typeof HANDLERS], name).toBeTypeOf('function');
  });

  for (const name of Object.keys(ORACLE)) {
    for (const mode of MODES) {
      it(`${name} (${mode})`, () => {
        expect(check(name, mode)).toEqual([]);
      });
    }
  }

  // Against Willow 30 s after the wait began, online when the longest clock has run out: 2 s and the turn player's 61 s.
  for (const [mode, ms] of [['local', 30_000], ['online', 63_000]] as const) {
    it(`claimTimeout after the deadline: either player (${mode})`, () => {
      expect(check('claimTimeout', mode, T0 + ms)).toEqual([]);
    });
  }
});

describe('common gates', () => {
  const state = baseState();

  it('rejects a stranger, a finished game and an aborted game', () => {
    expect(run(applyAction, state, STRANGER, { t: 'passPriority' }, { now: T0, online: true }).ok).toBe(false);
    expect(run(applyAction, { ...state, winner: P2 }, P1, { t: 'passPriority' }, { now: T0, online: false }).ok).toBe(false);
    expect(run(applyAction, { ...state, aborted: { why: 'desync' } }, P1, { t: 'passPriority' }, { now: T0, online: false }).ok)
      .toBe(false);
  });

  it('before both Ancients are chosen allows only selectAncient, concede and claimTimeout', () => {
    const pre = { ...state, started: false, p2State: { ...state.p2State, ancient: null } };
    for (const t of ['advancePhase', 'endTurn', 'passPriority', 'finishBlocks', 'claimAbandon']) {
      const r = run(applyAction, pre, P1, { t }, { now: T0, online: true });
      expect(r.ok, t).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/Ancient/);
    }
    expect(run(applyAction, pre, P2, { t: 'claimTimeout' }, { now: T0, online: true }).ok).toBe(true);
  });

  it('a player who owes a discard may only discard, concede, claim a timeout or claim abandon', () => {
    const owing = { ...state, pendingDiscard: { uid: P1, n: 1 } };
    for (const t of ['advancePhase', 'endTurn', 'passPriority']) {
      const r = run(applyAction, owing, P1, { t }, { now: T0, online: false });
      expect(r.ok, t).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/discard/);
    }
    // Online, the owner may claim an abandoned match, as it may concede.
    expect(run(applyAction, owing, P1, { t: 'claimAbandon' }, { now: T0, online: true }).ok).toBe(true);
    // The other player is not held up by it.
    expect(run(applyAction, owing, P2, { t: 'claimAbandon' }, { now: T0, online: true }).ok).toBe(true);
  });

  it('rejects an action whose family has no handler', () => {
    const turnOnly = createReducer(buildRegistry({ turn: turnHandlers }));
    expect(run(turnOnly, state, P1, { t: 'passPriority' }, { now: T0, online: false }))
      .toEqual({ ok: false, reason: 'no handler for passPriority' });
  });
});
