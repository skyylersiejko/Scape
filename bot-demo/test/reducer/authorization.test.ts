// Authorization matrix for the turn, priority and combat actions:
// actor (turn player / non-turn player / stranger) × who holds priority × situation,
// local and online. The expected outcome comes from a small oracle written from the
// D3 §2.5 gate table (online) and master's checks (local), independent of the code,
// plus CONTRACT.md §8.1 online: only the pending player acts, except claimTimeout and
// claimAbandon (and concede, which is not in this matrix).
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { ApplyCtx } from '../../src/game/actions/types';
import { applyAction, createReducer } from '../../src/game/reducer';
import { buildRegistry, HANDLERS } from '../../src/game/actions/registry';
import { turnHandlers } from '../../src/game/actions/turn';
import { computeDeadline } from '../../src/game/pending';
import {
  P1, P2, STRANGER, T0, baseState, cid, combatState, other, run, turnState, withStack,
} from './fixtures';

type Situation =
  | 'replenish' | 'play1' | 'attackers' | 'blocks' | 'predamage' | 'damageChoice' | 'stackPlay1' | 'stackBlocks';
type Role = 'T' | 'N' | 'S';
type Mode = 'local' | 'online';

const SITUATIONS: Situation[] = [
  'replenish', 'play1', 'attackers', 'blocks', 'predamage', 'damageChoice', 'stackPlay1', 'stackBlocks',
];
const ROLES: Role[] = ['T', 'N', 'S'];
const HOLDERS: Array<'T' | 'N'> = ['T', 'N'];
const MODES: Mode[] = ['local', 'online'];

/** The situation with `turn` as the turn player and `holder` holding priority, deadline set at T0. */
function situation(sit: Situation, turn: string, holder: string): GameState {
  const opp = other(turn);
  let s: GameState;
  switch (sit) {
    case 'replenish': s = turnState(turn, holder, { phase: 'replenish' }); break;
    case 'play1': s = turnState(turn, holder); break;
    case 'attackers': s = combatState(turn, 'attackers', holder); break;
    case 'blocks': s = combatState(turn, 'blocks', holder); break;
    case 'predamage': s = combatState(turn, 'pre-damage', holder); break;
    case 'damageChoice': s = { ...combatState(turn, 'pre-damage', holder), pendingDamageChoice: true }; break;
    // The player who does not hold priority cast the spell.
    case 'stackPlay1': s = withStack(turnState(turn), holder === turn ? opp : turn, holder); break;
    case 'stackBlocks': s = withStack(combatState(turn, 'blocks'), holder === turn ? opp : turn, holder); break;
  }
  return { ...s, deadline: computeDeadline(s, { now: T0, online: true }) };
}

const hasStack = (sit: Situation) => sit === 'stackPlay1' || sit === 'stackBlocks';
const isBlocks = (sit: Situation) => sit === 'blocks' || sit === 'stackBlocks';

/** Who the game waits on in each situation (D3 §2.7). */
function pendingRole(sit: Situation, holder: 'T' | 'N'): Role {
  switch (sit) {
    case 'replenish': case 'play1': case 'attackers': return holder === 'T' ? 'T' : 'N'; // early/main vs respond
    case 'blocks': return 'N';
    case 'damageChoice': return 'T';
    case 'predamage': case 'stackPlay1': case 'stackBlocks': return holder;
  }
}

interface Case { sit: Situation; role: Role; holder: 'T' | 'N'; mode: Mode }

/** The expected outcome of each action, from the rules, not the code. */
const ORACLE: Record<string, { action: (turn: string) => unknown; ok: (c: Case) => boolean }> = {
  advancePhase: {
    action: () => ({ t: 'advancePhase' }),
    ok: ({ sit, role, holder, mode }) => role === 'T' && (mode === 'local'
      ? sit !== 'damageChoice' // the engine refuses only a pending damage choice
      : holder === 'T' && !hasStack(sit) && ['replenish', 'play1', 'attackers'].includes(sit)),
  },
  endTurn: {
    action: () => ({ t: 'endTurn' }),
    ok: ({ sit, role, holder, mode }) => role === 'T' && !hasStack(sit)
      && (mode === 'local' || (holder === 'T' && (sit === 'replenish' || sit === 'play1'))),
  },
  passPriority: {
    action: () => ({ t: 'passPriority' }),
    ok: ({ sit, role, holder }) => role !== 'S' && sit !== 'damageChoice'
      && (role === holder || (sit === 'blocks' && role === 'N')),
  },
  declareAttackers: {
    action: turn => ({ t: 'declareAttackers', cardIds: [cid(turn, 'mer')], on: true }),
    ok: ({ sit, role, holder, mode }) => role === 'T' && sit === 'attackers' && (mode === 'local' || holder === 'T'),
  },
  declareBlockers: {
    action: turn => ({ t: 'declareBlockers', pairs: [[cid(other(turn), 'mer'), cid(turn, 'mer')]] }),
    ok: ({ sit, role, holder, mode }) => role === 'N' && isBlocks(sit)
      && (mode === 'local' || (sit === 'blocks' && holder === 'N')),
  },
  finishBlocks: {
    action: () => ({ t: 'finishBlocks' }),
    ok: ({ sit, role, mode }) => role !== 'S' && isBlocks(sit) && (mode === 'local' || (role === 'N' && sit === 'blocks')),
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
          const state = situation(sit, turn, holder === 'T' ? turn : other(turn));
          const ctx: ApplyCtx = { now, online: mode === 'online' };
          const result = run(applyAction, state, actorFor(role, turn), spec.action(turn), ctx);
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
  it('registers every action this agent owns', () => {
    for (const name of Object.keys(ORACLE)) expect(HANDLERS[name as keyof typeof HANDLERS], name).toBeTypeOf('function');
  });

  for (const name of Object.keys(ORACLE)) {
    for (const mode of MODES) {
      it(`${name} (${mode})`, () => {
        expect(check(name, mode)).toEqual([]);
      });
    }
  }

  for (const mode of MODES) {
    it(`claimTimeout after the deadline: either player (${mode})`, () => {
      expect(check('claimTimeout', mode, T0 + 60_000)).toEqual([]);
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
