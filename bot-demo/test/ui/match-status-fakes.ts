// A match for the tests of the status items (match-status-*.test.ts): the resilience fixtures'
// session with the other members these items read. Its outcome is the real one, on the fake clock.
import type { AncientId } from '../../src/game/actions/types';
import { LIMITS, PROTOCOL_VERSION, type MatchMeta, type MatchResult, type RankedMeta } from '../../src/net/contract';
import { outcomeAt, rankedResultOf, type RankedResult } from '../../src/match/online/result';
import type { PickView } from '../../src/match/online/types';
import type { MountedItem } from '../../src/screens/match/chrome';
import { A, B, FakeSession, MID, T0, deferred, headOf, startState, type Deferred } from '../match/resilience/fixtures';

/** The player and the opponent of every test here. */
export const ME = A;
export const OPP = B;

export const CASUAL: MatchMeta = { a: A, b: B, at: T0 - 60_000, mode: 'casual', v: PROTOCOL_VERSION };
export const RANKED: RankedMeta = { ...CASUAL, mode: 'ranked', ra: 1250, rb: 1180, ga: 14, gb: 30, sa: 13, sb: 19, pl: false, qa: 'r19', qb: 'r13' };

export class StatusSession extends FakeSession {
  readonly mid = MID;
  readonly limits = LIMITS;
  opponent: { uid: string; name: string | null } = { uid: B, name: 'Guest-2042' };
  metaValue: MatchMeta = CASUAL;
  pick: AncientId | null = null;
  /** One per catchUp() that is still under way. */
  readonly catchUps: Array<Deferred<void>> = [];

  constructor() {
    super(A);
    const { s0 } = startState();
    this.tip(s0, 0, headOf(s0, 0, T0));
  }

  get outcome() {
    return outcomeAt(this.metaValue, this.result(), null, this.serverNow(), this.limits);
  }
  /** How this page's last apply of the match ended (rankedActivity().last): 'retry-later' when it gave up for now. */
  lastApply: string | null = null;
  /** The session's ranked state value (src/match/online/result.ts rankedResultOf), on the fake clock. */
  get rankedResult(): RankedResult {
    return rankedResultOf({ meta: this.metaValue, result: this.result(), viewer: ME, now: this.serverNow(), limits: this.limits, last: this.lastApply });
  }
  /** Called at once and on every change, as OnlineMatchSession.onRankedResult(). */
  onRankedResult(listener: (result: RankedResult) => void): () => void {
    listener(this.rankedResult);
    return this.onChange(() => listener(this.rankedResult));
  }
  meta(): MatchMeta {
    return this.metaValue;
  }
  presence() {
    return {};
  }
  picks(): PickView {
    return { mine: this.pick, theirs: null };
  }
  catchUp(): Promise<void> {
    const running = deferred<void>();
    this.catchUps.push(running);
    return running.promise;
  }

  /** The match gets this result, as the session shows it once the server has it. */
  end(result: MatchResult): void {
    this.phase = 'ended';
    this.setResult(result);
  }
}

/** Puts an item on the page and tells it about every change, as the match screen does. */
export function show(session: StatusSession, item: MountedItem, changes: Array<(listener: () => void) => () => void> = []) {
  const update = () => item.update?.();
  const offs = [session.onChange(update), ...changes.map((subscribe) => subscribe(update))];
  if (item.el) document.body.append(item.el);
  update();
  return {
    close() {
      for (const off of offs.splice(0)) off();
      item.dispose();
      item.el?.remove();
    },
  };
}

/** The element, or null while the player can't see it. */
export function visible(selector: string): HTMLElement | null {
  const node = document.querySelector<HTMLElement>(selector);
  return node && !node.closest('[hidden]') ? node : null;
}

/** What the player reads in it, without its hidden parts; null while it is not there. */
export function words(selector: string): string | null {
  const copy = visible(selector)?.cloneNode(true) as HTMLElement | undefined;
  if (!copy) return null;
  for (const part of copy.querySelectorAll('[hidden]')) part.remove();
  return copy.textContent!.trim();
}
