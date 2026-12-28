// A Firebase client wrapper for the emulator tests (not a test file). The
// session reaches the SDK only through `client.sdk.database`, so a wrapped
// client can record every write the server refused (the SDK's "FIREBASE
// WARNING: ... permission_denied") and delay chosen listener events or reads,
// to replay the event orders a real network produces.
import { setTimeout as sleep } from 'node:timers/promises';
import type { DatabaseReference, OnDisconnect, Query } from 'firebase/database';
import { isPermissionDenied } from '../../../src/net/answers';
import type { FirebaseClient } from '../../../src/net/firebase';

type DatabaseSdk = FirebaseClient['sdk']['database'];

export interface Delay {
  /** Matched against the database path, e.g. /matches/-Mxyz/head. */
  readonly path: RegExp;
  readonly ms: number;
}

export interface InstrumentOptions {
  /** Deliver onValue events of matching paths this much later (their order kept). */
  readonly delayListen?: Delay;
  /** Answer get() for matching paths this much later, or after what `until` gives once the server's answer is here. */
  readonly delayGet?: Delay | { readonly path: RegExp; readonly until: () => Promise<void> | null };
  /** update() with such values is refused, as by the rules, and never sent. */
  readonly refuse?: (values: object) => boolean;
  /**
   * Resolve set() for matching paths this much later, after the server took
   * the write (and the SDK raised its events): what the caller does once the
   * write is done comes late, as when the ack and a later write arrive together.
   */
  readonly delaySet?: Delay;
  /**
   * onDisconnect(ref).cancel() for matching paths is sent, but its promise
   * never settles: the SDK drops the callback of a request already sent when
   * the connection closes before the answer.
   */
  readonly dropCancel?: RegExp;
}

export interface Instrumented {
  readonly client: FirebaseClient;
  /** Writes the server refused, as `update /path` or `set /path`. */
  readonly refused: string[];
}

/** The database path of a ref or query, without the host. */
function pathOf(q: { readonly ref: { toString(): string } }): string {
  return decodeURIComponent(new URL(q.ref.toString()).pathname);
}

export function instrument(client: FirebaseClient, opts: InstrumentOptions = {}): Instrumented {
  const real = client.sdk.database;
  const refused: string[] = [];
  const watch = <T>(what: string, p: Promise<T>): Promise<T> =>
    p.catch((e: unknown) => {
      if (isPermissionDenied(e)) refused.push(what);
      throw e;
    });
  const onValue = ((query: Query, callback: (snap: unknown) => void, ...rest: unknown[]) => {
    const delay = opts.delayListen;
    const deliver = delay && delay.path.test(pathOf(query))
      ? (snap: unknown) => void setTimeout(() => callback(snap), delay.ms)
      : callback;
    return (real.onValue as (...args: unknown[]) => () => void)(query, deliver, ...rest);
  }) as DatabaseSdk['onValue'];
  const database: DatabaseSdk = {
    ...real,
    set: ((ref: DatabaseReference, value: unknown) => {
      const delay = opts.delaySet;
      const done = real.set(ref, value);
      const late = delay && delay.path.test(pathOf(ref)) ? done.then(() => sleep(delay.ms)).then(() => undefined) : done;
      return watch(`set ${pathOf(ref)}`, late);
    }) as DatabaseSdk['set'],
    update: ((ref: DatabaseReference, values: object) => watch(`update ${pathOf(ref)}`,
      opts.refuse?.(values) ? sleep(1).then(() => { throw new Error('PERMISSION_DENIED: Permission denied'); }) : real.update(ref, values))) as DatabaseSdk['update'],
    get: (async (query: Query) => {
      const snap = await real.get(query);
      const delay = opts.delayGet;
      if (delay && delay.path.test(pathOf(query))) await ('until' in delay ? delay.until() : sleep(delay.ms));
      return snap;
    }) as DatabaseSdk['get'],
    onValue,
    onDisconnect: ((ref: DatabaseReference) => {
      const od = real.onDisconnect(ref);
      if (!opts.dropCancel?.test(pathOf(ref))) return od;
      const dropped: Pick<OnDisconnect, 'cancel' | 'remove' | 'set' | 'setWithPriority' | 'update'> = {
        cancel: () => {
          od.cancel().catch(() => {});
          return new Promise<void>(() => {});
        },
        remove: () => od.remove(),
        set: (value) => od.set(value),
        setWithPriority: (value, priority) => od.setWithPriority(value, priority),
        update: (values) => od.update(values),
      };
      return dropped as OnDisconnect;
    }) as DatabaseSdk['onDisconnect'],
  };
  return { client: { ...client, sdk: { ...client.sdk, database } }, refused };
}
