// B2 (PLAN §5.2): an onDisconnect armed as guest G, then a sign-in as account A
// on the same connection, then signOut(). Does it fire, under whose auth, or is
// it dropped?
//
// Each canary may be armed by anyone while b2/gate is open. With the gate shut,
// the server accepts it only if the connection's auth at that moment is G, A or
// nobody. So the canary that gets written names the identity it fired under.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUserWithEmailAndPassword, signInAnonymously, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import { goOffline, goOnline, onDisconnect, onValue, ref, update } from 'firebase/database';
import { FIXED, p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { AUTH_EMU, DB_EMU, PASSWORD, TS, closeAll, deleteTrackedUsers, newEmail, openSpace, outcome, realClient, sleep, track, type RealClient, type Space } from './helpers';

afterAll(async () => {
  await deleteTrackedUsers();
  await closeAll();
});

const GATE = "root.child('b2/gate').val() === true";
const canary = (who: string) => ({ '.write': `${GATE} || (${who})` });
const extra = {
  b2: {
    who: {
      $run: {
        asG: canary("auth != null && auth.uid === root.child('b2/g').val()"),
        asA: canary("auth != null && auth.uid === root.child('b2/a').val()"),
        asNobody: canary('auth == null'),
      },
    },
  },
};

type Step = 'sign in as A' | 'sign out' | 'drop';

describe.skipIf(!DB_EMU || !AUTH_EMU)('B2 onDisconnect across a change of user', () => {
  let s: Space;
  let a: { uid: string; email: string };
  beforeAll(async () => {
    s = await openSpace('b2', p1RulesText({ ...FIXED, extra }));
    const email = newEmail();
    const c = realClient(s.ns, 'b2seed');
    const { user } = await createUserWithEmailAndPassword(c.auth, email, PASSWORD);
    await track(user);
    a = { uid: user.uid, email };
    await c.close();
  });

  /** Arms the canaries and the presence row as a guest, walks the steps, and reports what fired after each. */
  async function walk(run: string, steps: Step[], beforeFirst?: (c: RealClient, row: string) => Promise<void>) {
    const c = realClient(s.ns, 'b2');
    const { user: g } = await signInAnonymously(c.auth);
    await track(g);
    const row = `presence/${g.uid}`;
    await s.put('b2', { gate: true, g: g.uid, a: a.uid });
    const up: boolean[] = [];
    onValue(ref(c.db, '.info/connected'), (snap) => void up.push(snap.val() === true));
    expect(await outcome(onDisconnect(ref(c.db, row)).update({ on: false, at: TS }))).toBe('ok');
    expect(await c.set(row, { on: true, at: TS, n: 'Guest-1234', st: 'lobby' })).toBe('ok');
    for (const k of ['asG', 'asA', 'asNobody']) expect(await outcome(onDisconnect(ref(c.db, `b2/who/${run}/${k}`)).set(true))).toBe('ok');
    await s.put('b2/gate', false);
    await beforeFirst?.(c, row);
    const seen: Array<{ step: string; fired: string[]; presence: boolean; connections: number }> = [];
    for (const step of steps) {
      if (step === 'sign in as A') await signInWithEmailAndPassword(c.auth, a.email, PASSWORD);
      else if (step === 'sign out') await signOut(c.auth);
      else goOffline(c.db);
      await sleep(700);
      seen.push({
        step, fired: Object.keys((await s.get(`b2/who/${run}`)) ?? {}), presence: (await s.get(row)).on, connections: up.filter((x) => x).length,
      });
    }
    console.log(`[B2] armed as G, then ${seen.map((x) => `${x.step}: fired ${x.fired.join('+') || 'nothing'}, G's row ${x.presence ? 'ONLINE' : 'offline'}, ${x.connections} connection(s)`).join(' | ')}`);
    return { c, seen, row, g: g.uid };
  }

  it('it is neither fired nor dropped by the change of user: it fires when the connection drops, as whoever is signed in then', async () => {
    const cases: Array<[string, Step[], string]> = [
      ['stay', ['drop'], 'asG'],
      ['switch', ['sign in as A', 'drop'], 'asA'],
      ['switchout', ['sign in as A', 'sign out', 'drop'], 'asNobody'],
      ['out', ['sign out', 'drop'], 'asNobody'],
    ];
    for (const [run, steps, fires] of cases) {
      const { seen } = await walk(run, steps);
      for (const x of seen.slice(0, -1)) expect(x, `${run}: ${x.step}`).toMatchObject({ fired: [], presence: true, connections: 1 }); // same connection throughout
      const last = seen.at(-1)!;
      expect(last.fired, run).toEqual([fires]);
      // Only G may write G's row, so any change of user leaves it online for good.
      expect(last.presence, `${run}: G's row`).toBe(fires !== 'asG');
    }
  }, 60_000);

  it('the cleanup of PLAN §3.8 prevents the ghost: presence.stop() first, then the change of user', async () => {
    for (const [run, steps] of [['stopA', ['sign in as A', 'drop']], ['stopOut', ['sign out', 'drop']]] as Array<[string, Step[]]>) {
      const { c, seen, row, g } = await walk(run, steps, async (me, path) => {
        // presence.ts stop(): cancel the handler, then write the row offline.
        await onDisconnect(ref(me.db, path)).cancel();
        await update(ref(me.db, path), { on: false, at: TS });
      });
      expect(seen.map((x) => x.presence), run).toEqual([false, false]);
      // Too late afterwards: the new user can't correct the old row.
      goOnline(c.db);
      expect(await c.update({ [`${row}/on`]: false, [`${row}/at`]: TS })).toBe('denied');
      expect((await s.get(`presence/${g}`)).on).toBe(false);
    }
  }, 60_000);

  it('going offline first works too: the handler fires as G, and the connection comes back as A', async () => {
    const { c, seen, row } = await walk('dropfirst', ['drop', 'sign in as A']);
    expect(seen[0]).toMatchObject({ fired: ['asG'], presence: false });
    goOnline(c.db);
    expect(await c.set(`presence/${a.uid}`, { on: true, at: TS, n: 'Guest-5678', st: 'lobby' })).toBe('ok');
    expect((await s.get(row)).on).toBe(false);
  }, 60_000);
});
