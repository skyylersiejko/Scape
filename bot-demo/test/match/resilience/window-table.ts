// Two players at one table in fake time (vi.useFakeTimers), for the turn window
// (CONTRACT.md §6.8) under the production limits, where a real run would take
// minutes. Each seat is a fake session (fixtures.ts) with the real watchers on
// it; every submit reaches the database `latency` ms later and is judged there
// by the generated head rule and by the other client's replay
// (test/match/online/window-db.ts). Not a test file.
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { CARD_DEFS } from '../../../src/game/constants';
import { getPlayerState } from '../../../src/game/engine';
import { getPending } from '../../../src/game/pending';
import type { Limits } from '../../../src/net/contract';
import type { SubmitOptions, SubmitResult } from '../../../src/match/online/types';
import { WindowMatch, type Attempt } from '../online/window-db';
import { FAIL, FakeSession, OK } from './fixtures';

/** One move the database took. */
export interface TableMove {
  readonly by: Uid;
  readonly t: GameAction['t'];
  /** Server time. */
  readonly at: number;
  /** The step it was played in, e.g. 'play1' or 'combat/pre'. */
  readonly step: string;
  /** The turn it was played in, and whose turn that was. */
  readonly turn: number;
  readonly turnOf: Uid;
  /** The player the game was waiting for. */
  readonly of: Uid | '';
  /** That player's AFK count after it. */
  readonly strikes: number;
}

const stepOf = (s: GameState): string => (s.phase === 'combat' ? `combat/${s.combatStep}` : s.phase);

/** A seat at the table: a FakeSession whose submits go to the table's database. */
export class Seat extends FakeSession {
  constructor(viewer: Uid, private readonly table: Table) {
    super(viewer);
  }

  submit(action: GameAction, opts?: SubmitOptions): Promise<SubmitResult> {
    void super.submit(action, opts); // recorded in `calls`
    return this.table.send(this, action, opts);
  }
}

export class Table {
  readonly seats: Readonly<Record<Uid, Seat>>;
  readonly moves: TableMove[] = [];
  /** Claims the rules refused (a client whose clock is ahead). */
  refused = 0;

  constructor(readonly match: WindowMatch, readonly limits: Limits, private readonly latency = 80) {
    const { a, b } = match.node.meta;
    this.seats = { [a]: new Seat(a, this), [b]: new Seat(b, this) };
    for (const seat of Object.values(this.seats)) {
      seat.limits = limits;
      seat.setPresence({ on: true, at: match.start.at });
    }
    this.publish();
  }

  /** The session's submit(): one move on its way to the server, `ifSeq` checked when it is sent and when it arrives. */
  send(seat: Seat, action: GameAction, opts?: SubmitOptions): Promise<SubmitResult> {
    const sentOn = this.match.seq;
    if (opts?.ifSeq !== undefined && opts.ifSeq !== sentOn) return Promise.resolve(FAIL('stale'));
    return new Promise((resolve) => {
      setTimeout(() => resolve(this.arrive(seat, action, sentOn)), this.latency);
    });
  }

  private arrive(seat: Seat, action: GameAction, sentOn: number): SubmitResult {
    if (this.match.state.winner) return FAIL('not-playing');
    if (this.match.seq !== sentOn) return FAIL('stale'); // the head moved on the way: seq + 1 is taken
    const before = this.match.state;
    const of = this.match.pending;
    let x: Attempt;
    try {
      x = this.match.attempt(seat.viewerUid, action, Date.now(), seat.offset);
    } catch (e) {
      return FAIL('illegal', e instanceof Error ? e.message : String(e));
    }
    if (!x.rules) {
      this.refused += 1;
      return FAIL('refused');
    }
    this.match.land(x); // throws when the other client would dispute it
    this.moves.push({
      by: seat.viewerUid, t: action.t, at: x.at, step: stepOf(before), turn: before.turnNumber, turnOf: before.currentTurn, of,
      strikes: of === '' ? 0 : this.match.state.timeouts?.[of] ?? 0,
    });
    this.publish();
    return OK(this.match.seq, this.match.state);
  }

  /** Both clients hear of the new head. */
  private publish(): void {
    const { state, seq, head, node } = this.match;
    for (const seat of Object.values(this.seats)) {
      if (node.result) seat.setResult(node.result);
      seat.tip(state, seq, head);
    }
  }
}

/**
 * A present and quick player: `think` ms after the game starts to wait for `uid` it
 * answers, plays up to `cards` cards a turn that the other player has to answer, and
 * ends its turn. Returns the function that stops it.
 */
export function quickPlayer(table: Table, uid: Uid, { think = 2_000, cards = 0 }: { think?: number; cards?: number } = {}): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let played = { turn: -1, n: 0 };
  const choose = (s: GameState): GameAction[] => {
    const kind = getPending(s)?.kind;
    if (kind === 'early') return [{ t: 'advancePhase' }];
    if (kind === 'discard') return [{ t: 'discard', cardId: getPlayerState(s, uid).hand.at(-1)!.id }];
    if (kind === 'blocks') return [{ t: 'finishBlocks' }];
    if (kind === 'damageChoice') return [{ t: 'chooseDamageMode', mode: 'additive' }];
    if (kind !== 'main') return [{ t: 'passPriority' }];
    if (played.turn !== s.turnNumber) played = { turn: s.turnNumber, n: 0 };
    const ask: GameAction[] = [];
    if (played.n < cards && (s.phase === 'play1' || s.phase === 'play2')) {
      for (const c of getPlayerState(s, uid).hand) {
        const def = CARD_DEFS[c.defId];
        if (def?.type !== 'spell') continue;
        const targeted = def.spellType === 'ignite' || def.spellType === 'spike';
        ask.push({ t: 'playCard', cardId: c.id, ...(targeted ? { target: 'opponent' } : {}) });
      }
      if (!getPlayerState(s, uid).ancient?.exhausted) ask.push({ t: 'useAncient' });
    }
    return [...ask, { t: 'endTurn' }, { t: 'advancePhase' }];
  };
  const act = async (): Promise<void> => {
    const seq = table.match.seq;
    for (const action of choose(table.match.state)) {
      if (table.match.seq !== seq || table.match.pending !== uid) return;
      const turn = table.match.state.turnNumber;
      const r = await table.seats[uid].submit(action, { ifSeq: seq });
      if (r.ok) {
        if (action.t === 'playCard' || action.t === 'useAncient') played = { turn, n: played.n + 1 };
        return;
      }
    }
  };
  const arm = (): void => {
    clearTimeout(timer);
    if (table.match.pending === uid) timer = setTimeout(() => void act(), think);
  };
  const off = table.seats[uid].onChange(arm);
  arm();
  return () => {
    off();
    clearTimeout(timer);
  };
}
