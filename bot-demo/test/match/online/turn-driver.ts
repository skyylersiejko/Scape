// An online match written move by move as clients write it (prepareMove, then
// the entry and the head in one update), checked against a transcription of the
// database head rule's writer check (CONTRACT.md §4.7), so a test can play
// honestly, lie in head.toAct, or forge entries as a modified client would. Not
// a test file. Adapted from the engine review of 3 Dec 2026 (verify-authz-1).
import type { GameState } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { CARD_DEFS } from '../../../src/game/constants';
import { getPending } from '../../../src/game/pending';
import { getPlayerState } from '../../../src/game/engine';
import { applyAction } from '../../../src/game/reducer';
import { encodeAction, parseAction } from '../../../src/game/actions/parse';
import { LIMITS, actionKey, type ActionEntry, type MatchHead } from '../../../src/net/contract';
import { buildStartState } from '../../../src/match/online/replay';
import { prepareMove, stateDigest, toActOf } from '../../../src/match/online/moves';
import { countedOn } from './fixtures';

export const A = 'uidAAAAAAAAAAAAAAAAAAAAAAAA1';
export const B = 'uidBBBBBBBBBBBBBBBBBBBBBBBB2';
export const MID = '-NrevAuthzMatch00001';
export const T0 = 1_764_770_000_000;

/**
 * The head rule's writer check for a move (§4.7): the previous head's toAct may
 * write any action (rule 1); concede at any time (2); claimTimeout by the
 * waiting player once turnMs has passed since the previous head, or windowMs
 * since the pending player's window started (3); claimAbandon against a player
 * whose match presence has been off for abandonMs (4; `away` stands for that
 * presence). The new head's toAct is only checked to be '', a or b.
 */
export function rulesAllowMove(prev: MatchHead, by: Uid, t: string, now: number, toAct: string, away: Uid | null = null): boolean {
  if (!(toAct === '' || toAct === A || toAct === B)) return false;
  return prev.toAct === by
    || t === 'concede'
    || (t === 'claimTimeout' && prev.toAct !== '' && prev.toAct !== by
      && (now - prev.at >= LIMITS.turnMs || now - prev.ws >= LIMITS.windowMs))
    || (t === 'claimAbandon' && away !== null && away !== by);
}

export class Match {
  readonly s0: GameState;
  /** S0's server time (StartState.at): the later pick, also the start marker's `at` here. */
  readonly startAt: number;
  state: GameState;
  seq = 0;
  now: number;
  head: MatchHead;
  /** The player whose match presence has been off for abandonMs, if any (rule 4). */
  away: Uid | null = null;
  readonly log: Record<string, ActionEntry> = {};
  /** Every head written, in order (heads[0] is the start marker). */
  readonly heads: MatchHead[] = [];
  /** The state after each seq (states[0] = S0). */
  readonly states: GameState[] = [];

  constructor(seed: string) {
    const start = buildStartState({
      mid: MID,
      meta: { a: A, b: B, at: T0 },
      seed,
      picks: { [A]: { d: 'nest_of_swarm', at: T0 + 5_000 }, [B]: { d: 'misty_isle', at: T0 + 6_000 } },
    });
    if (!start.ok) throw new Error(start.reason);
    this.s0 = start.state;
    this.startAt = start.at;
    this.state = start.state;
    this.states.push(start.state);
    this.now = start.at;
    this.head = { seq: 0, by: B, at: this.now, toAct: start.toAct, h: start.digest, na: 0, nb: 0, ws: this.now };
    this.heads.push(this.head);
  }

  /**
   * An honest client's move (prepareMove, §6.5) `dt` ms after the previous one,
   * checked against the head rule. `toAct` overrides the head's toAct, which is
   * what a lying client changes. Returns the refusal, or null when written.
   */
  tryWrite(by: Uid, action: unknown, toAct?: Uid | '', dt = 1_000): string | null {
    const seq = this.seq + 1;
    const now = this.now + dt;
    const p = prepareMove(this.state, by, action, { mid: MID, seq, now });
    if (!p.ok) return `reducer: ${p.reason}`;
    const headToAct = toAct ?? p.write.toAct;
    if (!rulesAllowMove(this.head, by, p.write.t, now, headToAct, this.away)) return 'rules: permission denied';
    this.push({ n: seq, by, t: p.write.t, a: p.write.a, at: now, h: p.write.h }, headToAct, p.next);
    return null;
  }

  write(by: Uid, action: unknown, toAct?: Uid | '', dt = 1_000): void {
    const err = this.tryWrite(by, action, toAct, dt);
    if (err) throw new Error(`${by} ${JSON.stringify(action)}: ${err}`);
  }

  /**
   * A modified client's move: no online turn gate (the next state comes from the
   * engine as local play runs it), any head.toAct, still under the head rule.
   * Returns the refusal, or null when written.
   */
  tryForge(by: Uid, action: unknown, toAct?: Uid | '', dt = 1_000): string | null {
    const seq = this.seq + 1;
    const now = this.now + dt;
    const parsed = parseAction(action);
    if (!parsed.ok) return `parse: ${parsed.reason}`;
    const r = applyAction(this.state, by, parsed.action, { now, online: false });
    if (!r.ok) return `engine: ${r.reason}`;
    const h = stateDigest(r.state);
    const headToAct = toAct ?? toActOf(r.state);
    if (!rulesAllowMove(this.head, by, parsed.action.t, now, headToAct, this.away)) return 'rules: permission denied';
    this.push({ n: seq, by, t: parsed.action.t, a: encodeAction(parsed.action), at: now, h }, headToAct, r.state);
    return null;
  }

  private push(entry: ActionEntry, toAct: Uid | '', next: GameState): void {
    this.log[actionKey(entry.n)] = entry;
    this.head = { seq: entry.n, by: entry.by, at: entry.at, toAct, h: entry.h, ...countedOn(this.head, entry.by, toAct, entry.at, A) };
    this.heads.push(this.head);
    this.seq = entry.n;
    this.now = entry.at;
    this.state = next;
    this.states.push(next);
  }
}

const typeOf = (defId: string) => CARD_DEFS[defId]?.type;

export function flyersOnField(s: GameState, uid: Uid): string[] {
  return getPlayerState(s, uid).battlefield.filter(c => typeOf(c.defId) === 'being' && CARD_DEFS[c.defId]?.isFlyer).map(c => c.id);
}

export function beingsOnField(s: GameState, uid: Uid): string[] {
  return getPlayerState(s, uid).battlefield.filter(c => typeOf(c.defId) === 'being').map(c => c.id);
}

/**
 * One honest move by the pending player (head.toAct): one landscape a turn, then
 * the cheapest being it can cast (Wasp paid by discarding a spell), never
 * attack, end the turn; pass, finish blocks and pick additive when asked.
 */
export function honestStep(m: Match): void {
  const s = m.state;
  const p = getPending(s);
  if (!p) throw new Error('the game is over');
  const who = p.actors[0];
  if (toActOf(s) !== who || m.head.toAct !== who) throw new Error('honest step out of sync with head.toAct');
  const ps = getPlayerState(s, who);
  const tries: unknown[] = [];
  switch (p.kind) {
    case 'early':
      tries.push({ t: 'advancePhase' });
      break;
    case 'main': {
      if ((s.phase === 'play1' || s.phase === 'play2') && s.stack.length === 0) {
        const landsThisTurn = who === s.player1 ? s.p1LandscapesThisTurn : s.p2LandscapesThisTurn;
        if (landsThisTurn === 0) {
          for (const c of ps.hand) if (typeOf(c.defId) === 'landscape') tries.push({ t: 'playCard', cardId: c.id });
        }
        const beings = ps.hand.filter(c => typeOf(c.defId) === 'being')
          .sort((x, y) => (CARD_DEFS[x.defId]?.cost ?? 0) - (CARD_DEFS[y.defId]?.cost ?? 0));
        for (const c of beings) {
          if (c.defId === 'wasp') {
            const other = ps.hand.find(h => h.id !== c.id && typeOf(h.defId) === 'spell');
            if (other) tries.push({ t: 'playCard', cardId: c.id, pay: { k: 'discard', cardId: other.id } });
          } else {
            tries.push({ t: 'playCard', cardId: c.id });
          }
        }
      }
      tries.push({ t: 'endTurn' }, { t: 'advancePhase' });
      break;
    }
    case 'discard':
      tries.push({ t: 'discard', cardId: ps.hand[ps.hand.length - 1].id });
      break;
    case 'stack':
    case 'respond':
    case 'predamage':
      tries.push({ t: 'passPriority' });
      break;
    case 'blocks':
      tries.push({ t: 'finishBlocks' });
      break;
    case 'damageChoice':
      tries.push({ t: 'chooseDamageMode', mode: 'additive' });
      break;
    default:
      throw new Error(`unexpected pending kind ${p.kind}`);
  }
  for (const a of tries) if (m.tryWrite(who, a) === null) return;
  throw new Error(`no honest move for ${who} in ${p.kind}`);
}
