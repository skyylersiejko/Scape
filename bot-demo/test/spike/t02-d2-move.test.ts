// T0-2 applied: D2 §3.3(e) match head + write-once actions/{n}, rules copied
// verbatim (META_OK simplified to hasChildren), driven by D2's own client write:
//   update(ref(db, 'matches/' + m), { ['actions/' + n]: {n, by, t, a, at: serverTimestamp(), h},
//                                     head: {seq: n, by, at: serverTimestamp(), toAct, h} })
// Rules: tools/rules/spike/t02-d2-move.rules.json
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { get, ref, serverTimestamp, update } from 'firebase/database';
import {
  adminGet,
  adminSet,
  clearNs,
  closeAll,
  DB_EMU,
  dbClient,
  loadRules,
  nsFor,
  outcome,
  sleep,
  type Client,
} from './helpers';

const NS = nsFor('t02e');
const TURN_MS = 800;

type MoveOpts = { t?: string; h?: string; headH?: string; at?: number | object };
const mv = (n: number, by: string, toAct: string, o: MoveOpts = {}) => ({
  [`actions/${n}`]: { n, by, t: o.t ?? 'play', a: '{"k":"pass"}', at: o.at ?? serverTimestamp(), h: o.h ?? `h${n}` },
  head: { seq: n, by, at: o.at ?? serverTimestamp(), toAct, h: o.headH ?? o.h ?? `h${n}` },
});

describe.skipIf(!DB_EMU)('T0-2 D2 §3.3(e) move compare-and-set (verbatim rules)', () => {
  let alice: Client;
  let bob: Client;
  let carol: Client;
  const play = (c: Client, m: string, data: object) => outcome(update(ref(c.db, `matches/${m}`), data));

  beforeAll(async () => {
    await loadRules(NS, 't02-d2-move.rules.json');
    await clearNs(NS);
    const now = Date.now();
    const match = { meta: { a: 'alice', b: 'bob' }, setup: { anc: { alice: 'anc1', bob: 'anc2' } } };
    await adminSet(NS, '', {
      config: { limits: { maxSeq: 5, turnMs: TURN_MS } },
      matches: {
        m1: match,
        m2: { ...match, result: { claim: { w: 'alice', why: 'game', by: 'alice', at: now } } },
        m3: {
          ...match,
          head: { seq: 4, by: 'bob', at: now, toAct: 'alice', h: 'h4' },
          actions: { 4: { n: 4, by: 'bob', t: 'play', a: '{}', at: now, h: 'h4' } },
        },
        m4: { meta: { a: 'alice', b: 'bob' }, setup: { anc: { alice: 'anc1' } } },
      },
    });
    alice = dbClient(NS, 'alice');
    bob = dbClient(NS, 'bob');
    carol = dbClient(NS, 'carol');
  });
  afterAll(closeAll);

  it('allowed: D2 client write per move, players alternating seq 1..3', async () => {
    expect(await play(alice, 'm1', mv(1, 'alice', 'bob'))).toBe('ok');
    expect(await play(bob, 'm1', mv(2, 'bob', 'alice'))).toBe('ok');
    expect(await play(alice, 'm1', mv(3, 'alice', 'bob'))).toBe('ok');
    const head = await adminGet(NS, 'matches/m1/head');
    expect(head).toMatchObject({ seq: 3, by: 'alice', toAct: 'bob', h: 'h3' });
    expect(await adminGet(NS, 'matches/m1/actions/3/at')).toBe(head.at); // both placeholders resolved to one `now`
    expect((await get(ref(bob.db, 'matches/m1/head/seq'))).val()).toBe(3); // participant read
  });

  it('denied: out of turn, head-only, action-only, wrong seq, hash mismatch, client clock, outsider', async () => {
    expect(await play(alice, 'm1', mv(4, 'alice', 'bob'))).toBe('denied'); // toAct is bob
    expect(await play(bob, 'm1', { head: mv(4, 'bob', 'alice').head })).toBe('denied'); // head without action
    expect(await play(bob, 'm1', { 'actions/4': mv(4, 'bob', 'alice')['actions/4'] })).toBe('denied'); // action without head
    expect(await play(bob, 'm1', mv(5, 'bob', 'alice'))).toBe('denied'); // skips seq 4
    expect(await play(bob, 'm1', mv(4, 'bob', 'alice', { h: 'hX', headH: 'h4' }))).toBe('denied'); // action h != head h
    expect(await play(bob, 'm1', mv(4, 'bob', 'alice', { at: Date.now() - 1000 }))).toBe('denied'); // client clock
    expect(await play(bob, 'm1', mv(4, 'bob', 'carol'))).toBe('denied'); // toAct not a player
    expect(await play(carol, 'm1', mv(4, 'carol', 'alice'))).toBe('denied'); // not a participant
    expect(await outcome(get(ref(carol.db, 'matches/m1')))).toBe('denied');
    expect(await adminGet(NS, 'matches/m1/head/seq')).toBe(3);
    expect(await adminGet(NS, 'matches/m1/actions/4')).toBeNull();
  });

  it('timeout branch: the waiting player may post t:"timeout" only after turnMs (server clock)', async () => {
    // bob is to act; alice waits.
    expect(await play(alice, 'm1', mv(4, 'alice', 'bob', { t: 'timeout' }))).toBe('denied'); // too early
    const headAt = (await adminGet(NS, 'matches/m1/head/at')) as number;
    await sleep(Math.max(0, headAt + TURN_MS + 150 - Date.now()));
    expect(await play(alice, 'm1', mv(4, 'alice', 'bob', { t: 'play' }))).toBe('denied'); // late, but not a timeout
    expect(await play(alice, 'm1', mv(4, 'alice', 'bob', { t: 'timeout' }))).toBe('ok');
  }, 10_000);

  it('denied: head frozen once result exists; first head needs both Ancient picks', async () => {
    expect(await play(alice, 'm2', mv(1, 'alice', 'bob'))).toBe('denied');
    expect(await play(alice, 'm4', mv(1, 'alice', 'bob'))).toBe('denied');
  });

  it('maxSeq: seq 5 allowed at the cap, seq 6 denied', async () => {
    expect(await play(alice, 'm3', mv(5, 'alice', 'bob'))).toBe('ok');
    expect(await play(bob, 'm3', mv(6, 'bob', 'alice'))).toBe('denied');
  });

  it('race: two tabs of the player to act write the same slot, exactly one wins', async () => {
    const tabs = [dbClient(NS, 'bob'), dbClient(NS, 'bob')];
    await Promise.all(tabs.map((c) => get(ref(c.db, 'matches/m1/head'))));
    const seq = ((await adminGet(NS, 'matches/m1/head/seq')) as number) + 1; // 5; alice took 4 by timeout, bob to act
    const results = await Promise.all(tabs.map((c, i) => play(c, 'm1', mv(seq, 'bob', 'alice', { h: `t${i}` }))));
    expect([...results].sort()).toEqual(['denied', 'ok']);
    expect(await adminGet(NS, `matches/m1/actions/${seq}/h`)).toBe(`t${results.indexOf('ok')}`);
  });
});
