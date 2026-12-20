// matches/{mid}/presence/{me}: is this player at the match (CONTRACT.md §4.6)? The opponent's
// countdown to a win runs while it says no (§6.9).
import type { FirebaseClient } from '../../net/firebase';
import { matchPresencePath, type MatchId, type MatchPresenceValue } from '../../net/contract';
import type { Uid } from '../../game/actions/types';

/**
 * The longest leave() waits for the server to take the row off. The write goes on after that: the
 * SDK re-sends it after a reconnect.
 */
export const LEAVE_WAIT_MS = 2000;

/**
 * Announces the player at the match: first what the server writes when this connection ends (off),
 * then on. The other way round, a connection that ends in between would leave the row on for good.
 * `stale` is asked between the two: true when they no longer count. False if it said so.
 */
export async function announceInMatch(client: FirebaseClient, mid: MatchId, uid: Uid, stale: () => boolean = () => false): Promise<boolean> {
  const db = client.sdk.database;
  const row = db.ref(client.db, matchPresencePath(mid, uid));
  await db.onDisconnect(row).set({ on: false, at: db.serverTimestamp() });
  if (stale()) return false;
  await db.set(row, { on: true, at: db.serverTimestamp() });
  return true;
}

/** The player's own row for as long as a session has the match open. */
export class OwnMatchPresence {
  private connected = false;
  /** The server has taken this connection's announcement. */
  private announced = false;
  /** Goes up with each connection: what an earlier one still has under way counts no more. */
  private epoch = 0;
  private row: MatchPresenceValue | undefined;
  private stopped = false;

  constructor(
    private readonly client: FirebaseClient,
    private readonly mid: MatchId,
    private readonly uid: Uid,
    private readonly warn: (what: string, error: unknown) => void,
  ) {}

  /** The page's connection came or went. */
  onConnected(now: boolean): void {
    this.connected = now;
    if (!now) return;
    this.epoch += 1;
    void this.announce();
  }

  /** The row as the server has it. Off although the player is here: an earlier connection's end came late. */
  onRow(row: MatchPresenceValue | undefined): void {
    this.row = row;
    if (this.stopped || !this.connected || !this.announced || row?.on !== false) return;
    this.announced = false;
    void this.announce();
  }

  /** Writes nothing more. */
  stop(): void {
    this.stopped = true;
  }

  /**
   * Off, then what the server would write at the end of this connection taken back. The off goes
   * first: it is a put, which the SDK re-sends after a reconnect, and one connection's requests
   * apply in order, so the cancel never applies without it (and if neither does, the server writes
   * off at the close). Nothing waits on the cancel: the SDK drops its callback when the connection
   * closes before the answer. Waits for the off at most LEAVE_WAIT_MS.
   */
  async leave(): Promise<void> {
    this.stop();
    const warn = (e: unknown) => this.warn('leaving the match:', e);
    let off: Promise<void>;
    try {
      const db = this.client.sdk.database;
      const row = db.ref(this.client.db, matchPresencePath(this.mid, this.uid));
      off = db.set(row, { on: false, at: db.serverTimestamp() }).catch(warn);
      db.onDisconnect(row).cancel().catch(warn);
    } catch (e) {
      warn(e);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LEAVE_WAIT_MS);
    });
    await Promise.race([off, waited]);
    clearTimeout(timer);
  }

  private async announce(): Promise<void> {
    if (this.stopped || !this.connected) return;
    const epoch = this.epoch;
    try {
      if (!(await announceInMatch(this.client, this.mid, this.uid, () => this.stopped || epoch !== this.epoch))) return;
      if (epoch !== this.epoch) return;
      this.announced = true;
      // An off that came before this point (the SDK raises the answer's events before the write
      // resolves, and a later write can arrive with the answer) found the player unannounced.
      this.onRow(this.row);
    } catch (e) {
      if (!this.stopped) this.warn('match presence:', e);
    }
  }
}
