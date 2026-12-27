// Willow's lineage in the database, lineage/{uid} (docs/multiplayer/CONTRACT.md §4.19), in step with this
// device's copy (lineageRecord.ts). One per page; it lives as long as the page.
//
// Once the player turns out to have an account whose inbox is its own (step 'ready'), a round reads the row's
// version, a few bytes, and the whole row only where another device has written since: what this device learned
// meanwhile is merged into it, situation by situation. Then it writes what changed here, in one update with the
// next version. A refused write came too soon after the last one, or after another device's: the round waits out
// the gap, looks again and tries once more, RETRIES times at most. The device's copy changing (a study kept on
// the Willow route) starts another round, and so do the lobby tile's switch and Forget.

import type { OnlineContext } from '../main';
import type { Uid } from '../game/actions/types';
import { lessonCount, merge, type Lesson, type Lineage } from '../game/lineage/store';
import { accountOf } from './account';
import { LINEAGE_GAP_MS, lineagePath, lineageUpdate, type LineageWrite } from './contract';
import type { FirebaseClient } from './firebase';
import { EMPTY_LINEAGE, lessonsOf, onLineageChange, readLineage, writeLineage, type LineageRecord } from './lineageRecord';
import { Listeners } from './listeners';
import { field, isCount } from './rows';
import { browserStore, type KeyValueStore } from './store';

/** Writes a round tries before it waits for the next change. */
export const RETRIES = 3;
/** From a change of the device's copy to the round that brings it to the database. */
export const SETTLE_MS = 1_000;
/** After a refused write: the gap, and a little more for the clocks. */
export const RETRY_MS = LINEAGE_GAP_MS + 500;

/** What the lobby's tile shows. */
export interface LineageView {
  /** The account may learn: its inbox is verified and its own. */
  readonly ready: boolean;
  readonly on: boolean;
  /** The lessons Willow has learned from this account, as this device has them. */
  readonly learned: number;
  /** A switch not written yet, or a Forget under way. */
  readonly busy: boolean;
}

/** lineage/{uid} as it is read: its version (0 where there is none), the switch, and the lessons the contract allows. */
export function lineageRowOf(raw: unknown): { v: number; on: boolean; e: Lineage } {
  const v = field(raw, 'v');
  return { v: isCount(v) ? v : 0, on: field(raw, 'on') === true, e: lessonsOf(field(raw, 'e')) };
}

/**
 * The device's copy against the row, when the versions differ. A newer row has another device's lessons: what
 * changed here is merged into it. An older one, or none, was forgotten since (Forget starts at version 1 again):
 * what this device had goes too, and the device keeps its own switch where there is no row.
 */
export function reconcile(record: LineageRecord, row: { v: number; on: boolean; e: Lineage }): LineageRecord {
  if (row.v === record.v) return record;
  if (row.v > record.v) {
    const merged = merge(row.e, record.e, record.dirty);
    return { of: record.of, on: row.on, v: row.v, e: merged.lineage, dirty: merged.slots };
  }
  return { of: record.of, on: row.v === 0 ? record.on : row.on, v: row.v, e: row.e, dirty: [] };
}

/** The changed slots as the update writes them: a lesson, or null where it went. */
export function slotsOf(record: LineageRecord): LineageWrite['slots'] {
  const out: Record<string, Omit<Lesson, 'at'> | null> = {};
  for (const slot of record.dirty) {
    const l = record.e[slot];
    out[slot] = l ? { k: l.k, m: l.m, n: l.n, g: l.g, u: l.u } : null;
  }
  return out;
}

const same = (a: Lesson | undefined, b: Lesson | undefined): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class AccountLineage {
  private readonly listeners = new Listeners('the lineage');
  private readonly offs: Array<() => void> = [];
  private ready = false;
  /** The switch as the player set it on this page, until it is written. */
  private wantOn: boolean | null = null;
  private forgetting = false;
  /** This page is writing the device's copy itself: no new round for that. */
  private saving = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private working = false;
  private again = false;
  private stopped = false;

  constructor(private readonly client: FirebaseClient, private readonly uid: Uid, private readonly store: KeyValueStore | null = browserStore()) {
    this.offs.push(accountOf({ client, uid }).subscribe(({ step }) => {
      const ready = step === 'ready';
      if (ready === this.ready) return;
      this.ready = ready;
      this.listeners.tell();
      if (ready) void this.settle();
    }));
    this.offs.push(onLineageChange(() => {
      if (this.saving) return;
      this.listeners.tell();
      this.soon();
    }));
  }

  get view(): LineageView {
    const record = this.mine();
    return { ready: this.ready, on: this.wantOn ?? record.on, learned: lessonCount(record.e), busy: this.wantOn !== null || this.forgetting };
  }

  subscribe(listener: () => void): () => void {
    return this.listeners.add(listener);
  }

  /** Learning on or off for this account. Willow plays by it here at once; the database follows. */
  setOn(on: boolean): void {
    if (!this.ready || this.stopped) return;
    this.wantOn = on;
    this.save({ ...this.mine(), on });
    void this.settle();
  }

  /** Forgets what Willow has learned from this account, in the database and then here. Whether it was done. */
  async forget(): Promise<boolean> {
    if (!this.ready || this.stopped || this.forgetting) return false;
    this.forgetting = true;
    this.listeners.tell();
    const { ref, remove } = this.client.sdk.database;
    let done = false;
    try {
      await remove(ref(this.client.db, lineagePath(this.uid)));
      const { on } = this.mine();
      this.save({ of: this.uid, on, v: 0, e: {}, dirty: [] });
      // The row is gone with the switch in it: write the switch again, at version 1.
      if (on) this.wantOn = on;
      done = true;
    } catch (error) {
      console.warn('[scape] lineage: Forget was refused:', error);
    }
    this.forgetting = false;
    this.listeners.tell();
    if (done) void this.settle();
    return done;
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.listeners.clear();
    for (const off of this.offs.splice(0)) off();
  }

  /** The device's copy for this account: another account's counts as nothing. */
  private mine(): LineageRecord {
    const record = readLineage(this.store);
    return record.of === this.uid ? record : { ...EMPTY_LINEAGE, of: this.uid };
  }

  private save(record: LineageRecord): void {
    this.saving = true;
    try {
      writeLineage(this.store, record);
    } finally {
      this.saving = false;
    }
    this.listeners.tell();
  }

  private soon(): void {
    this.again = true;
    clearTimeout(this.timer);
    if (!this.working) this.timer = setTimeout(() => void this.settle(), SETTLE_MS);
  }

  private async settle(): Promise<void> {
    if (this.working) {
      this.again = true;
      return;
    }
    clearTimeout(this.timer);
    this.working = true;
    this.again = false;
    try {
      await this.round();
    } catch (error) {
      console.warn('[scape] lineage:', error);
    }
    this.working = false;
    if (this.again && !this.stopped) this.soon();
  }

  /** Brings the database and the device's copy into step. */
  private async round(): Promise<void> {
    for (let tries = 0; tries < RETRIES; tries++) {
      if (!this.ready || this.stopped || this.forgetting) return;
      let record = this.mine();
      const v = await this.version();
      if (v !== record.v) {
        record = reconcile(record, lineageRowOf(v === 0 ? null : await this.one(lineagePath(this.uid))));
        // Willow plays by the player's own switch while it is being written.
        this.save({ ...record, on: this.wantOn ?? record.on });
      }
      const on = this.wantOn ?? record.on;
      const slots = slotsOf(record);
      // Nothing of this device's to write: learning was never on here, or it is all there already.
      if (Object.keys(slots).length === 0 && this.wantOn === null) return;
      if (this.stopped || this.forgetting) return;
      const { ref, serverTimestamp, update } = this.client.sdk.database;
      try {
        await update(ref(this.client.db), lineageUpdate(this.uid, { v: record.v, on, slots }, serverTimestamp()));
      } catch (error) {
        console.warn(`[scape] lineage: the write of version ${record.v + 1} was refused:`, error);
        await sleep(RETRY_MS);
        continue;
      }
      // In step with the next version, but for what changed here meanwhile.
      const now = this.mine();
      const sent = new Set(Object.keys(slots));
      const dirty = now.dirty.filter((s) => !sent.has(s) || !same(now.e[s], record.e[s]));
      this.save({ ...now, of: this.uid, on: this.wantOn ?? on, v: record.v + 1, dirty });
      if (this.wantOn === on) this.wantOn = null;
      this.listeners.tell();
      return;
    }
  }

  /** The row's version: 0 where there is no row. */
  private async version(): Promise<number> {
    const v = await this.one(`${lineagePath(this.uid)}/v`);
    return isCount(v) ? v : 0;
  }

  private async one(path: string): Promise<unknown> {
    const { get, ref } = this.client.sdk.database;
    return (await get(ref(this.client.db, path))).val();
  }
}

const pages = new WeakMap<FirebaseClient, AccountLineage>();

/** This page's one, for all its screens. Made on the first call. */
export function accountLineageOf({ client, uid }: Pick<OnlineContext, 'client' | 'uid'>): AccountLineage {
  let page = pages.get(client);
  if (!page) pages.set(client, (page = new AccountLineage(client, uid)));
  return page;
}
