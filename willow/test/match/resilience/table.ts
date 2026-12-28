// Two players at one table in fake time (vi.useFakeTimers), for the clocks of an
// online game (CONTRACT.md §6.8) under the production limits, where a real run
// would take minutes. Each seat is a fake session (fixtures.ts) with the real
// watchers on it; every submit reaches the database `latency` ms later and is
// judged there by the generated rules and by the other client's replay
// (test/match/online/clock-db.ts). Not a test file.
import type { GameDeadline, GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { getPlayerState } from '../../../src/game/engine';
import { getPending } from '../../../src/game/pending';
import type { Finding, SubmitOptions, SubmitResult } from '../../../src/match/online/types';
import type { ClockMatch } from '../online/clock-db';
import { FAIL, FakeSession, OK } from './fixtures';

/** One move the database took. */
export interface TableMove {
  readonly by: Uid;
  readonly t: GameAction['t'];
  /** Server time. */
  readonly at: number;
  /** The wait that it ended: since when, from when on the turn clock ran, and the deadline. */
  readonly wait: GameDeadline;
  /** The step it was played in, e.g. 'play1' or 'combat/pre'. */
  readonly step: string;
  /** The turn it was played in, and whose turn that was. */
  readonly turn: number;
  readonly turnOf: Uid;
  /** The player the game was waiting for. */
  readonly of: Uid | '';
  /** How many deadlines in a row that player has missed, with this one. */
  readonly missed: number;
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
  /** Claims the rules refused: a client whose clock is ahead tries again. */
  refused = 0;
  /** What the clients found in a move that the rules took. The first one ends the match with no contest. */
  readonly disputed: Finding[] = [];

  constructor(readonly match: ClockMatch, private readonly latency = 80) {
    const { a, b } = match.node.meta;
    this.seats = { [a]: new Seat(a, this), [b]: new Seat(b, this) };
    for (const seat of Object.values(this.seats)) {
      seat.limits = match.limits;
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
    const { match } = this;
    if (seat.result()) return FAIL('not-playing');
    if (match.seq !== sentOn) return FAIL('stale'); // the head moved on the way: seq + 1 is taken
    const before = match.state;
    const of = match.pending;
    const x = match.attempt(seat.viewerUid, action, Date.now(), seat.offset);
    if (!x.honest) return FAIL('illegal');
    if (!x.rules) {
      this.refused += 1;
      return FAIL('refused');
    }
    if (x.finding) {
      this.disputed.push(x.finding);
      const { seq, why } = x.finding;
      for (const s of Object.values(this.seats)) s.setResult({ dispute: { [s.viewerUid]: { seq, why, at: x.at } } });
      return FAIL('not-playing');
    }
    match.land(x);
    this.moves.push({
      by: seat.viewerUid, t: action.t, at: x.at, wait: before.deadline!, step: stepOf(before), turn: before.turnNumber, turnOf: before.currentTurn, of,
      missed: of === '' ? 0 : match.state.timeouts?.[of] ?? 0,
    });
    this.publish();
    return OK(match.seq, match.state);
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

/** The cards in `uid`'s hand that it can play at any time of its turn, and that the other player has to answer. */
export function askingCards(s: GameState, uid: Uid): string[] {
  return getPlayerState(s, uid).hand.filter((c) => c.defId === 'ignite' || c.defId === 'spike').map((c) => c.id);
}

/** What a player at the table would do now, the first thing that is allowed. */
export type Choices = (s: GameState) => GameAction[];

/**
 * A player who is there: `think` ms after the game begins to wait for `uid`, it sends the first of `choose` that is
 * allowed. Returns the function that stops it.
 */
export function player(table: Table, uid: Uid, think: number | ((s: GameState) => number), choose: Choices): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const act = async (): Promise<void> => {
    const seq = table.match.seq;
    for (const action of choose(table.match.state)) {
      if (table.match.seq !== seq || table.match.pending !== uid) return;
      if ((await table.seats[uid].submit(action, { ifSeq: seq })).ok) return;
    }
  };
  const arm = (): void => {
    clearTimeout(timer);
    if (table.match.pending === uid) timer = setTimeout(() => void act(), typeof think === 'number' ? think : think(table.match.state));
  };
  const off = table.seats[uid].onChange(arm);
  arm();
  return () => {
    off();
    clearTimeout(timer);
  };
}

/** Answers what it is asked, plays up to `cards` cards a turn that the other player has to answer, and ends its turn. */
export function getsOn(uid: Uid, cards = 0): Choices {
  let played = { turn: -1, ids: [] as string[] };
  return (s) => {
    const kind = getPending(s)?.kind;
    if (kind === 'discard') return [{ t: 'discard', cardId: getPlayerState(s, uid).hand.at(-1)!.id }];
    if (kind === 'blocks') return [{ t: 'finishBlocks' }];
    if (kind === 'damageChoice') return [{ t: 'chooseDamageMode', mode: 'additive' }];
    if (kind !== 'main') return [{ t: 'passPriority' }];
    if (played.turn !== s.turnNumber) played = { turn: s.turnNumber, ids: [] };
    const here = askingCards(s, uid);
    const done = played.ids.filter((id) => !here.includes(id)).length;
    const asks = done < cards && (s.phase === 'play1' || s.phase === 'play2') ? here : [];
    played.ids.push(...asks.filter((id) => !played.ids.includes(id)));
    return [...asks.map((cardId): GameAction => ({ t: 'playCard', cardId, target: 'opponent' })), { t: 'endTurn' }, { t: 'advancePhase' }];
  };
}

/** Keeps its own turn for as long as it is let: a landscape, then that landscape into the ritual zone and back, over and over. Passes when it is asked in the other's. */
export function keepsTheTurn(uid: Uid): Choices {
  return (s) => {
    const { hand, battlefield, ritualZone } = getPlayerState(s, uid);
    if (s.currentTurn !== uid || getPending(s)?.kind !== 'main') return getsOn(uid)(s);
    const land = hand.find((c) => c.defId === 'landscape');
    const here = battlefield.find((c) => c.defId === 'landscape');
    return [
      ...(land ? [{ t: 'playCard', cardId: land.id } as const] : []),
      ...(ritualZone.length > 0 ? [{ t: 'ritualRemove', cardId: ritualZone[0].id } as const] : here ? [{ t: 'ritualAdd', cardId: here.id } as const] : []),
      ...getsOn(uid)(s),
    ];
  };
}
