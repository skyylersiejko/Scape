// Challenges that a test steers by hand, or a page in the browser (test/e2e/challenge): no server behind them. What the
// player does is recorded in `calls`; what the server and the friend do, the test does with set(), comes() and goes().
import { isUnderWay, type ChallengePlayer, type Challenges, type ChallengeState, type IncomingChallenge } from '../../src/net/challenge';
import { isSearching, type MatchmakingState } from '../../src/net/matchmaking';

/** How long a friend has to answer, unless the test says otherwise. */
export const ANSWER_MS = 60_000;

/** The part of the matchmaker that a yes needs. */
interface Search {
  state(): MatchmakingState;
  cancel(): Promise<void>;
}

export class FakeChallenges implements Challenges {
  /** 'challenge ann', 'takeBack', 'accept ann', 'decline ann', 'partWith ann', 'reset', 'dispose'. */
  readonly calls: string[] = [];
  /** The switch in /config; tell() afterwards. */
  open = true;
  /** Whom the player challenged a moment ago, and from when they may again. */
  readonly ready = new Map<string, number>();
  private now: ChallengeState = { phase: 'idle' };
  private list: readonly IncomingChallenge[] = [];
  private readonly listeners = new Set<() => void>();

  /** `log`: a page's, which gets the same calls as 'challenges:accept ann'. */
  constructor(private readonly serverNow: () => number = Date.now, private readonly mm: Search | null = null, private readonly log: string[] = []) {}

  get listenerCount(): number {
    return this.listeners.size;
  }

  // ── What the server and the friend do ──

  set(state: ChallengeState): void {
    this.now = state;
    this.tell();
  }

  /** `from` challenges the player, `ago` ms before now. It goes when its time is up. */
  comes(from: ChallengePlayer, ms = ANSWER_MS, ago = 0): void {
    const at = this.serverNow() - ago;
    const one = { from, at, until: at + ms };
    this.list = [one, ...this.list.filter((other) => other.from.uid !== from.uid)];
    setTimeout(() => {
      if (this.list.includes(one)) this.goes(from.uid);
    }, ms - ago);
    this.tell();
  }

  /** The challenge of `uid` is gone: taken back, too old, or its sender has left. */
  goes(uid: string): void {
    this.list = this.list.filter((one) => one.from.uid !== uid);
    this.tell();
  }

  tell(): void {
    for (const listener of [...this.listeners]) listener();
  }

  // ── What the player does ──

  state(): ChallengeState {
    return this.now;
  }

  incoming(): readonly IncomingChallenge[] {
    const other = 'to' in this.now ? this.now.to : 'from' in this.now ? this.now.from : null;
    return this.list.filter(({ from }) => from.uid !== other?.uid);
  }

  async challenge(friend: ChallengePlayer): Promise<void> {
    this.record(`challenge ${friend.uid}`);
    if (!isUnderWay(this.now)) this.set({ phase: 'waiting', to: friend, until: this.serverNow() + ANSWER_MS });
  }

  async takeBack(): Promise<void> {
    this.record('takeBack');
    if (this.now.phase === 'waiting') this.set({ phase: 'ended', with: this.now.to, why: 'takenBack', mine: true });
  }

  async accept(from: string): Promise<void> {
    this.record(`accept ${from}`);
    const one = this.list.find((challenge) => challenge.from.uid === from);
    if (!one) return;
    if (this.mm && isSearching(this.mm.state())) await this.mm.cancel();
    this.list = this.list.filter((challenge) => challenge !== one);
    this.set({ phase: 'accepting', from: one.from });
  }

  async decline(from: string): Promise<void> {
    this.record(`decline ${from}`);
    this.goes(from);
  }

  partWith(player: string): void {
    this.record(`partWith ${player}`);
    this.goes(player);
  }

  reset(): void {
    this.record('reset');
    if (this.now.phase !== 'idle') this.set({ phase: 'idle' });
  }

  isOpen(): boolean {
    return this.open;
  }

  readyAt(friend: string): number {
    return this.ready.get(friend) ?? 0;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  dispose(): void {
    this.record('dispose');
    this.listeners.clear();
  }

  private record(call: string): void {
    this.calls.push(call);
    this.log.push(`challenges:${call}`);
  }
}
