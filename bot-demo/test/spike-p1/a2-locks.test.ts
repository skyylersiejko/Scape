// A2, second part (PLAN §3.5, §3.6): applies and disputes also clear the locks
// rk/pend/{a}, rk/pend/{b} and active/{me}. A player can't read the opponent's
// lock, and a delete of a lock that is already gone refuses the whole update.
// The variant (index.mjs NOOP_DELETE) allows a delete that changes nothing: no
// data before, none after. Does it fix the wedge, and does it grant anything else?
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { onDisconnect, ref } from 'firebase/database';
import { p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { DB_EMU, TS, ago, awayFromMidnight, closeAll, openSpace, outcome, sleep, utcDay, type Client, type Outcome, type Space } from './helpers';
import { CONFIG, L, applyUpdate, playerSeed, rankedDisputeUpdate, rating, seedRanked, type World } from './world';

const W = L.disputeWindowMs;
const FINAL_CLAIM = { at: ago(W + 1000) };
const NEWER = '-Mp1spikenewermatch1';
const GONE = '-Mp1spikemissingmeta';

describe.skipIf(!DB_EMU)('A2 lock deletes', () => {
  let base: Space;
  let open: Space; // with the no-op delete branch
  beforeAll(async () => {
    await awayFromMidnight(60_000);
    base = await openSpace('a2-locks', p1RulesText());
    open = await openSpace('a2-noop', p1RulesText({ noopDelete: true }));
    for (const s of [base, open]) {
      await s.put('config', CONFIG);
      await s.put(`matches/${NEWER}/meta`, { a: 'someone1', b: 'someone2', mode: 'ranked', v: 2, at: ago(1000) });
    }
  });
  afterAll(closeAll);

  /** b's apply or dispute, with every lock delete it would like to carry. */
  const apply = (x: World) => applyUpdate(x, { by: x.b, w: x.a, why: 'game', ok: true });
  const dispute = (x: World) => ({ ...rankedDisputeUpdate(x, x.b), [`rk/pend/${x.a}`]: null, [`rk/pend/${x.b}`]: null, [`active/${x.b}`]: null });
  const locks = (x: World) => [`rk/pend/${x.a}`, `rk/pend/${x.b}`, `active/${x.b}`];

  it.each([
    ['the apply', FINAL_CLAIM, apply, 'result/applied/by'],
    ['the dispute', {}, dispute, 'result/dispute'],
  ] as const)('%s: a lock that is gone refuses all of it today, and nothing with the variant', async (_what, claim, build, landed) => {
    for (const gone of [[0], [1], [2], [0, 1], [0, 1, 2], []]) {
      for (const [s, want] of [[base, gone.length ? 'denied' : 'ok'], [open, 'ok']] as Array<[Space, Outcome]>) {
        const x = await seedRanked(s, { claim: { ...claim } });
        for (const i of gone) await s.put(locks(x)[i], null);
        expect(await s.account(x.b).update(build(x)), `gone: ${gone.map((i) => locks(x)[i]).join(', ') || 'none'}`).toBe(want);
        expect((await s.get(`matches/${x.mid}/${landed}`)) !== null).toBe(want === 'ok');
        if (want === 'ok') for (const l of locks(x)) expect(await s.get(l), l).toBeNull();
      }
    }
  });

  it('a lock that names a newer match still refuses the delete, inside an apply or dispute and alone', async () => {
    for (const [claim, build] of [[FINAL_CLAIM, apply], [{}, dispute]] as const) {
      for (const i of [0, 1, 2]) {
        const x = await seedRanked(open, { claim: { ...claim } });
        const lock = locks(x)[i];
        await open.put(lock, NEWER);
        expect(await open.account(x.b).update(build(x)), lock).toBe('denied');
        for (const c of [open.account(x.a), open.account(x.b), open.account('strangersp1')]) expect(await c.set(lock, null), lock).toBe('denied');
        expect(await open.get(lock)).toBe(NEWER);
        const { [lock]: _left, ...rest } = build(x) as Record<string, unknown>;
        expect(await open.account(x.b).update(rest), `${lock} left out`).toBe('ok');
        expect(await open.get(lock)).toBe(NEWER);
      }
    }
  });

  it('the variant grants nothing else: every writer, value and lock state, against the rules without it', async () => {
    // One open ranked match, and one that is applied, so a lock can name either.
    const [x, y] = [await seedRanked(base, { claim: null }), await seedRanked(base, { claim: FINAL_CLAIM })];
    expect(await base.account(y.b).update(apply(y))).toBe('ok');
    for (const u of [x.a, x.b]) await base.patch(playerSeed(u, x.names[u], rating()));
    await base.put('admins/adminsp2', true);
    const all = await base.get('');
    await open.put('', all);

    const states: Array<[string, string | null]> = [['absent', null], ['this open match', x.mid], ['an applied match', y.mid], ['a match without meta', GONE], ['a newer match', NEWER]];
    const writers: Array<[string, (s: Space) => Client | null]> = [
      ['nobody', () => null], ['a guest', (s) => s.guest('strangersp2')], ['a stranger', (s) => s.account('strangersp3')],
      ['the owner', (s) => s.account(x.a)], ['the opponent', (s) => s.account(x.b)], ['an admin', (s) => s.account('adminsp2')],
    ];
    const writes: Array<[string, unknown]> = [['', null], ['', x.mid], ['', NEWER], ['', 'text'], ['', true], ['', 7], ['', { x: 1 }], ['/x', null], ['/x', 1]];
    const send = async (s: Space, who: Client | null, path: string, value: unknown): Promise<Outcome> => {
      if (who) return who.set(path, value);
      const res = await fetch(`http://${DB_EMU}/${path}.json?ns=${s.ns}`, { method: 'PUT', body: JSON.stringify(value) });
      return res.ok ? 'ok' : 'denied';
    };
    let n = 0;
    let allowedBefore = 0;
    const changed: string[] = [];
    for (const root of ['rk/pend', 'active']) {
      const lock = `${root}/${x.a}`;
      for (const [state, value] of states) for (const [name, who] of writers) for (const [sub, v] of writes) {
        const got: Outcome[] = [];
        const after: string[] = [];
        for (const s of [base, open]) {
          await s.put(lock, value);
          got.push(await send(s, who(s), lock + sub, v));
          after.push(JSON.stringify(await s.get(lock)));
        }
        n++;
        if (got[0] === 'ok') allowedBefore++;
        if (got[0] !== got[1]) changed.push(`${root}: ${name} writes ${JSON.stringify(v)} to "${sub}" while ${state}: ${got[0]} -> ${got[1]}`);
        expect(after[1], `${lock}${sub} = ${JSON.stringify(v)} by ${name} while ${state}`).toBe(after[0]); // the data ends the same either way
      }
    }
    console.log(`[A2] lock variant: ${n} writes tried on both rule sets (${allowedBefore} allowed before); ${changed.length} changed, all no-op deletes:\n  ${changed.join('\n  ')}`);
    const signedIn = writers.length - 1;
    expect(changed).toHaveLength(2 * signedIn * 2); // two locks, five signed-in writers, the lock or a path below it
    for (const c of changed) expect(c).toMatch(/writes null to "(\/x)?" while absent: denied -> ok$/);
  }, 60_000);

  it('which locks can have moved on: between a claim and its apply nobody can clear rk/pend, but a player can clear active and start another match', async () => {
    const x = await seedRanked(open, { claim: FINAL_CLAIM });
    await open.put('admins/adminsp2', true);
    for (const c of [open.account(x.a), open.account(x.b), open.account('adminsp2')]) {
      for (const u of [x.a, x.b]) expect(await c.set(`rk/pend/${u}`, null), `rk/pend/${u}`).toBe('denied');
    }
    expect(await open.account(x.b).set(`active/${x.b}`, null)).toBe('ok');
    // b is now in a newer casual match, so its apply must leave active/{b} alone.
    await open.put(`active/${x.b}`, NEWER);
    expect(await open.account(x.b).update(apply(x))).toBe('denied');
    const { [`active/${x.b}`]: _mine, ...rest } = apply(x);
    expect(await open.account(x.b).update(rest)).toBe('ok');
    // After a dispute rk/pend can be cleared, and only then can it name a newer match.
    const y = await seedRanked(open);
    expect(await open.account(y.b).update(rankedDisputeUpdate(y, y.b))).toBe('ok');
    expect(await open.account(y.a).set(`rk/pend/${y.a}`, null)).toBe('ok');
  });

  it('armed as a no-op, fired on a real lock: the onDisconnect delete is checked again and refused', async () => {
    const x = await seedRanked(open, { claim: null });
    const lock = `rk/pend/${x.a}`;
    await open.put(lock, null);
    const stranger = open.as('strangersp4', { firebase: { sign_in_provider: 'password' }, email: 'x@test.invalid', email_verified: true });
    expect(await outcome(onDisconnect(ref(stranger.db, lock)).remove())).toBe('ok');
    await open.put(lock, x.mid);
    await stranger.close();
    await sleep(600);
    expect(await open.get(lock)).toBe(x.mid);
  });

  it("information: the variant lets any signed-in player learn whether someone has a lock (refused = there is one)", async () => {
    const x = await seedRanked(open, { claim: null });
    const probe = (s: Space) => s.account('strangersp5').set(`rk/pend/${x.a}`, null);
    expect(await probe(open)).toBe('denied');
    await open.put(`rk/pend/${x.a}`, null);
    expect(await probe(open)).toBe('ok');
    expect(await probe(base)).toBe('denied'); // without the variant both answers look the same
  });

  it('the other optional deletes of the plan already allow an absent row: accepting a friend, blocking a stranger', async () => {
    const [me, from] = ['frannsp1', 'frbensp1'];
    await base.patch({ ...playerSeed(me, 'Frann_1', rating()), ...playerSeed(from, 'Frben_1', rating()), [`freq/${me}/${from}`]: { at: ago(5000), n: 'Frben_1' } });
    const c = base.account(me);
    // Only one of the two requests exists.
    expect(await c.update({ [`friends/${me}/${from}`]: { at: TS }, [`friends/${from}/${me}`]: { at: TS }, [`freq/${me}/${from}`]: null, [`freq/${from}/${me}`]: null })).toBe('ok');
    const other = 'frcatsp1';
    expect(await c.update({
      [`blocks/${me}/${other}`]: { at: TS }, [`rate/${me}/blk`]: { at: TS, d: utcDay(), n: 1, x: other },
      [`friends/${me}/${other}`]: null, [`friends/${other}/${me}`]: null, [`freq/${me}/${other}`]: null, [`freq/${other}/${me}`]: null,
    })).toBe('ok');
  });
});
