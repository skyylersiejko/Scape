// Across the rules modules (PLAN §7.2, "Cross-module"): what one module writes is what the next
// one reads, under the whole generated rules in one namespace. Each suite of a module seeds the
// rows of the others as the owner; here the players write every one of them themselves.
//
// 1. A guest's way (critique B1): online in the lobby under its guest name, then the same uid as
//    an account (accounts.mjs: username and profile, then the inbox once verified), online under
//    its username (lobby.mjs reads the profile), a lobby post (chat.mjs: account, verified,
//    inbox, and chatMinAgeMs counted from the username's claim), a friend request under its
//    name (social.mjs), the ranked queue and a pairing (ranked.mjs), the handshake and a concede
//    (matches.mjs), and the ok with the apply, which writes both names into the histories.
// 2. A ranked dispute end to end (critique B2): the dispute with only its smallest record
//    (disputes.mjs), the counts and the marker (ranked.mjs), the admins' list, the pair kept
//    apart, then the ruling with its review and the rating change in one update.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActionType } from '../../src/game/actions/types';
import {
  DISPUTES_QUERY_MAX,
  activePath,
  appliedPath,
  commitPath,
  disputeDiagnosticsPath,
  disputePath,
  disputeRecordPath,
  headPath,
  historyRowPath,
  inboxClaimUpdate,
  initRatingUpdate,
  metaPath,
  moveUpdate,
  okAndApplyUpdate,
  pickUpdate,
  presencePath,
  profilePath,
  rankedDisputeUpdate,
  rankedPairUpdate,
  rankedQueueEntryPath,
  ratingPath,
  revealPath,
  rkDzPath,
  rkPendPath,
  rkPpPath,
  rkPzPath,
  rulingPath,
  rulingUpdate,
  startUpdate,
  claimUsernameUpdate,
  usernameKey,
  type ApplyInputs,
  type DzRow,
  type MoveWrite,
  type RankedMeta,
  type RatingRow,
} from '../../src/net/contract';
import { rankedStakes } from '../../src/net/elo';
import {
  LOBBY_WINDOW_MAX,
  MODLOG_QUERY_MAX,
  MODLOG_ROOT,
  acceptUpdate,
  friendPath,
  lobbyHeadPath,
  lobbyMessagePath,
  lobbyMessagesPath,
  lobbyPostUpdate,
  ratesPath,
  requestPath,
  requestUpdate,
} from '../../src/net/social-contract';
import { PRESENCE_GAP_MS } from '../../tools/rules/lib/lobby.mjs';
import { ANC_A, ANC_B, DB_EMU, RINGS, TS, V, addressOf, dig, hex64, newMid, openSuite, payload, uid, upd, waitPast, type Db, type Suite } from './helpers';
import { CONFIG, applyInputs, attempt, awayFromMidnight, today, type RankedMatch, type Rated } from './ranked-world';

/** How long a new username must wait before it may post, for this suite (test /config has 0). */
const MIN_AGE_MS = 1_500;

interface Account {
  readonly uid: string;
  /** The guest name it had before. */
  readonly guestName: string;
  /** Its username, and the clients of each of its sign-ins: the same uid each time. */
  readonly n: string;
  readonly asGuest: Db;
  readonly linked: Db;
  readonly db: Db;
  readonly email: string;
}

describe.skipIf(!DB_EMU)('across the rules modules', () => {
  let s: Suite;
  let boss: { uid: string; db: Db };
  beforeAll(async () => {
    await awayFromMidnight(120_000);
    s = await openSuite('cross-journey');
    await s.seedConfig();
    await s.put('config/limits/chatMinAgeMs', MIN_AGE_MS);
    const id = uid('boss');
    boss = { uid: id, db: await s.asAdmin(id) };
  }, 180_000);
  afterAll(() => s?.close());

  const send = (by: { db: Db }, update: Record<string, unknown>) => attempt(upd(by.db, update));
  const must = async (by: { db: Db }, what: string, update: Record<string, unknown>) =>
    expect([what, await send(by, update)]).toEqual([what, 'accepted']);
  const refused = async (by: { db: Db }, what: string, update: Record<string, unknown>) =>
    expect([what, await send(by, update)]).toEqual([what, 'denied']);
  const read = async (by: { db: Db }, path: string) => (await by.db.ref(path).once('value')).val();
  const online = (n: string, st = 'lobby') => ({ on: true, at: TS, n, st });
  /** The gap between two online writes of a presence row has passed (review quota Q1): its `at` goes back by more. */
  const paced = (id: string) => s.put(`${presencePath(id)}/at`, Date.now() - PRESENCE_GAP_MS - 500);

  /** A post in the lobby as the player builds it from what it reads now. */
  const post = async (by: { uid: string; db: Db }, n: string, t: string) =>
    lobbyPostUpdate({ by: by.uid, rates: await read(by, ratesPath(by.uid)), day: today(), n, t, head: await read(by, lobbyHeadPath()) }, TS, RINGS);

  /** A guest in the lobby who makes an account, chooses `n`, verifies and claims its inbox: every step its own write. */
  async function becomeAccount(n: string, guestName: string): Promise<Account> {
    const id = uid('player');
    const p: Account = {
      uid: id,
      guestName,
      n,
      asGuest: s.asGuest(id),
      linked: s.asAccount(id, { verified: false }),
      db: s.asAccount(id),
      email: addressOf(id),
    };
    await must({ db: p.asGuest }, 'online as a guest', { [presencePath(id)]: online(guestName) });
    await must({ db: p.linked }, 'the username', claimUsernameUpdate(id, n, TS));
    await paced(id);
    await must({ db: p.linked }, 'online under the username', { [presencePath(id)]: online(n) });
    await must(p, 'the inbox, once verified', inboxClaimUpdate(id, p.email));
    return p;
  }

  /** Into the ranked queue: the first ratings row, and the queue entry with the rating. */
  async function enqueue(p: Account): Promise<void> {
    if ((await read(p, ratingPath(p.uid))) === null) await must(p, `${p.n}'s first rating`, initRatingUpdate(p.uid, CONFIG.elo.start, TS));
    await must(p, `${p.n} in the queue`, { [rankedQueueEntryPath(p.uid)]: { at: TS, v: V, r: (await read(p, ratingPath(p.uid))).r } });
  }

  /** What `a` sends to pair itself with `b`, from what it reads now. */
  async function pairingOf(a: Account, b: Account) {
    const ratings = { a: (await read(a, ratingPath(a.uid))) as RatingRow, b: (await read(a, ratingPath(b.uid))) as RatingRow };
    const stakes = rankedStakes(CONFIG.elo.rows, ratings.a.r, ratings.b.r);
    if (!stakes) throw new Error('no Elo row for these ratings');
    const pairings = { a: await read(a, rkPpPath(a.uid, b.uid)), b: await read(a, rkPpPath(b.uid, a.uid)) };
    const mid = a.db.ref('matches').push().key!;
    return { mid, update: rankedPairUpdate({ mid, a: a.uid, b: b.uid, ratings, stakes, place: CONFIG.elo.place, day: today(), pairings }, TS) };
  }

  /** Paired by `a`, out of the queue, the handshake, and the start marker: `toAct` moves first. */
  async function startRanked(a: Account, b: Account, toAct: Account): Promise<RankedMatch> {
    await enqueue(a);
    await enqueue(b);
    const { mid, update } = await pairingOf(a, b);
    await must(a, 'the pairing', update);
    for (const p of [a, b]) await must(p, 'out of the queue', { [rankedQueueEntryPath(p.uid)]: null });
    const meta = (await read(b, metaPath(mid))) as RankedMeta;
    expect(meta).toMatchObject({ a: a.uid, b: b.uid, mode: 'ranked', v: V });
    for (const p of [a, b]) await must(p, 'the commit', { [commitPath(mid, p.uid)]: { h: hex64(`c${p.uid}`), at: TS } });
    for (const p of [a, b]) await must(p, 'the reveal', { [revealPath(mid, p.uid)]: { s: hex64(`r${p.uid}`), at: TS } });
    await must(a, 'the first pick', pickUpdate(mid, a.uid, ANC_A, TS));
    await must(b, 'the second pick and the start', { ...pickUpdate(mid, b.uid, ANC_B, TS), ...startUpdate(mid, b.uid, toAct.uid, dig('start'), TS) });
    const rated = async (p: Account): Promise<Rated> => ({ ...p, k: usernameKey(p.n), rating: await read(p, ratingPath(p.uid)) });
    return { mid, a: await rated(a), b: await rated(b), meta };
  }

  /** One move of `p` on the head as the server has it. */
  async function move(g: RankedMatch, p: Account, t: ActionType, toAct: string, claim?: MoveWrite['claim']): Promise<void> {
    const head = await read(p, headPath(g.mid));
    const seq = head.seq + 1;
    await must(p, `move ${seq}: ${t}`, moveUpdate({ mid: g.mid, seq, by: p.uid, a: payload(t), h: dig(`s${seq}`), toAct, claim }, TS, { meta: g.meta, head }));
  }

  it('B1: a guest becomes a verified account with a username, shows in the lobby, posts, sends a friend request, is paired in ranked, and its result is applied', async () => {
    const id = uid('ann');
    const ann = { uid: id, guestName: 'Guest-4821', n: 'Ann_Arbor', asGuest: s.asGuest(id), linked: s.asAccount(id, { verified: false }), db: s.asAccount(id), email: addressOf(id) };

    // A guest: in the lobby under its guest name, but no post and no username of somebody's.
    await must({ db: ann.asGuest }, 'online as a guest', { [presencePath(id)]: online(ann.guestName) });
    await refused({ db: ann.asGuest }, "a guest's post", await post({ uid: id, db: ann.asGuest }, ann.guestName, 'hello'));
    await refused({ db: ann.asGuest }, 'a username for a guest', claimUsernameUpdate(id, ann.n, TS));

    // The same uid, linked to an address that isn't verified yet: the username, and online under it.
    await paced(id);
    await refused({ db: ann.linked }, 'online under a name it has not claimed', { [presencePath(id)]: online(ann.n) });
    await must({ db: ann.linked }, 'the username', claimUsernameUpdate(id, ann.n, TS));
    const profile = await read(ann, profilePath(id));
    expect(profile).toEqual({ n: ann.n, k: usernameKey(ann.n), at: expect.any(Number) });
    await must({ db: ann.linked }, 'online under the username', { [presencePath(id)]: online(ann.n) });

    // A post needs a username old enough (counted from its claim), the inbox, and a verified sign-in:
    // each refusal below misses exactly one of them (the young username is Bob's, further down).
    await waitPast(profile.at, MIN_AGE_MS);
    await refused(ann, 'a post without the inbox', await post(ann, ann.n, 'hello'));
    await must(ann, 'the inbox, once verified', inboxClaimUpdate(id, ann.email));
    await refused({ db: ann.linked }, 'a post with a sign-in that is not verified', await post({ uid: id, db: ann.linked }, ann.n, 'hello'));
    await refused(ann, 'a post under another name', await post(ann, 'Somebody', 'hello'));
    const hello = await post(ann, ann.n, 'hello, lobby');
    await must(ann, 'the post', hello);
    // Read as the lobby reads: its window by `s`, never one message on its own.
    const head = await read(ann, lobbyHeadPath());
    const window = (await ann.db.ref(lobbyMessagesPath()).orderByChild('s').limitToLast(LOBBY_WINDOW_MAX).once('value')).val();
    expect(window?.[lobbyMessagePath(head.s, RINGS).split('/').pop()!]).toEqual({ s: head.s, by: id, n: ann.n, t: 'hello, lobby', at: expect.any(Number) });

    // Another player who came the same way; a friend request under the name, accepted.
    const bob = await becomeAccount('Bob_Barker', 'Guest-1316');
    const claimed = (await read(bob, profilePath(bob.uid))).at as number;
    if (Date.now() < claimed + MIN_AGE_MS - 300) await refused(bob, 'a post right after the claim, with the inbox', await post(bob, bob.n, 'hi'));
    await paced(id);
    await refused(ann, "online under the other player's name", { [presencePath(id)]: online(bob.n) });
    const ask = async (n: string) => requestUpdate({ by: id, rates: await read(ann, ratesPath(id)), day: today(), to: bob.uid, n }, TS);
    await refused(ann, 'a request under the guest name', await ask(ann.guestName));
    await must(ann, 'the friend request', await ask(ann.n));
    expect(await read(bob, requestPath(bob.uid, id))).toEqual({ at: expect.any(Number), n: ann.n });
    await must(bob, 'the request accepted', acceptUpdate(bob.uid, id, TS));
    expect([await read(ann, friendPath(id, bob.uid)), await read(bob, friendPath(bob.uid, id))]).toEqual([{ at: expect.any(Number) }, { at: expect.any(Number) }]);

    // Ranked: paired from the queue, a game that Bob concedes, Ann's ok with the whole apply.
    for (const p of [ann, bob]) {
      await paced(p.uid);
      await must(p, 'searching', { [presencePath(p.uid)]: online(p.n, 'queue') });
    }
    const g = await startRanked(ann, bob, bob);
    expect(g.meta).toMatchObject({ pl: true }); // both new: a placement game
    expect([await read(ann, rkPendPath(id)), await read(bob, rkPendPath(bob.uid))]).toEqual([g.mid, g.mid]);
    await move(g, bob, 'concede', '', { w: id, why: 'concede' });
    const inputs: ApplyInputs = await applyInputs(g, ann);
    expect(inputs.names).toEqual({ a: ann.n, b: bob.n });
    await must(ann, 'the ok with the apply', okAndApplyUpdate(inputs, TS));
    await must(bob, "the loser's own lock", { [activePath(bob.uid)]: null });

    const applied = await read(ann, appliedPath(g.mid));
    expect(applied).toEqual({ w: id, da: 0, db: 0, by: id, at: expect.any(Number) });
    expect(await read(ann, ratingPath(id))).toMatchObject({ r: CONFIG.elo.start, g: 1, w: 1, l: 0, m: g.mid });
    expect(await read(bob, ratingPath(bob.uid))).toMatchObject({ r: CONFIG.elo.start, g: 1, w: 0, l: 1, m: g.mid });
    expect(await read(ann, historyRowPath(id, g.mid))).toMatchObject({ o: bob.uid, n: bob.n, w: true, why: 'concede' });
    expect(await read(bob, historyRowPath(bob.uid, g.mid))).toMatchObject({ o: id, n: ann.n, w: false, why: 'concede' });
    for (const p of [ann, bob]) {
      expect([p.n, await read(p, rkPendPath(p.uid)), await read(p, activePath(p.uid))]).toEqual([p.n, null, null]);
      await paced(p.uid);
      await must(p, 'back in the lobby', { [presencePath(p.uid)]: online(p.n) });
    }
  });

  it('B2: a ranked dispute with only its smallest record, end to end: counted, marked, listed for admins, ruled with the rating change', async () => {
    const [cleo, dan] = [await becomeAccount('Cleo_Clay', 'Guest-2042'), await becomeAccount('Dan_Dune', 'Guest-3033')];
    const g = await startRanked(cleo, dan, dan);
    await move(g, dan, 'passPriority', cleo.uid); // the move Cleo's game finds wrong
    const dispute = rankedDisputeUpdate({ mid: g.mid, meta: g.meta, by: cleo.uid, seq: 1, why: 'illegal', first: true, clearPend: true, active: g.mid }, TS);
    const record = disputeRecordPath(g.mid, cleo.uid);
    expect(Object.keys(dispute[record] as object).sort()).toEqual(['at', 'k', 'm', 'seq', 'u', 'why']);
    await refused(cleo, 'the dispute without its record', Object.fromEntries(Object.entries(dispute).filter(([path]) => path !== record)));
    await refused(cleo, 'the record with a review of its own', { ...dispute, [record]: { ...(dispute[record] as object), rv: { by: cleo.uid, r: 'upheld', at: TS, log: newMid() } } });
    await refused(cleo, 'the dispute without the counts', Object.fromEntries(Object.entries(dispute).filter(([path]) => !path.startsWith('rk/dz/'))));
    await must(cleo, 'the dispute with only its smallest record', dispute);
    await must(cleo, 'the diagnostics, best effort', { [disputeDiagnosticsPath(g.mid, cleo.uid)]: { v: V } });

    // Both count one open dispute, the pair is marked, the pending locks and the disputer's own went with the dispute.
    expect(await read(boss, record)).toEqual({ m: g.mid, u: cleo.uid, k: 'ranked', why: 'illegal', seq: 1, at: expect.any(Number), x: { v: V } });
    expect(await read(cleo, disputePath(g.mid, cleo.uid))).toEqual({ seq: 1, why: 'illegal', at: expect.any(Number) });
    expect([await read(cleo, rkDzPath(cleo.uid)), await read(dan, rkDzPath(dan.uid))]).toEqual([{ n: 1, m: g.mid }, { n: 1, m: g.mid }]);
    expect([await read(cleo, rkPzPath(cleo.uid, dan.uid)), await read(dan, rkPzPath(dan.uid, cleo.uid))]).toEqual([g.mid, g.mid]);
    expect([await read(cleo, rkPendPath(cleo.uid)), await read(dan, rkPendPath(dan.uid)), await read(cleo, activePath(cleo.uid))]).toEqual([null, null, null]);

    // The admins' list holds it; a player may not read the list.
    const list = boss.db.ref('mod/disputes').orderByChild('at').limitToLast(DISPUTES_QUERY_MAX);
    expect(Object.keys((await list.once('value')).val() ?? {})).toContain(`${g.mid}_${cleo.uid}`);
    expect(await attempt(cleo.db.ref('mod/disputes').orderByChild('at').limitToLast(DISPUTES_QUERY_MAX).once('value'))).toBe('denied');

    // The two can't meet again before the ruling.
    await must(dan, "the cheater's own lock", { [activePath(dan.uid)]: null });
    await enqueue(cleo);
    await enqueue(dan);
    await refused(cleo, 'a pairing of the two while the dispute waits', (await pairingOf(cleo, dan)).update);

    // The ruling: Cleo wins, the review of her dispute, the counts, the marker and the rating change in one update.
    const before: ApplyInputs = await applyInputs(g, boss);
    const logs = { ruling: newMid(), a: newMid(), b: newMid(), review: newMid() };
    const ruling = rulingUpdate({
      mid: g.mid,
      meta: g.meta,
      by: boss.uid,
      w: cleo.uid,
      log: logs.ruling,
      disputed: { dz: { a: (await read(boss, rkDzPath(cleo.uid))) as DzRow, b: (await read(boss, rkDzPath(dan.uid))) as DzRow }, logs: { a: logs.a, b: logs.b } },
      reviews: [{ uid: cleo.uid, r: 'upheld', log: logs.review }],
      apply: { ratings: before.ratings, names: before.names, pairs: before.pairs, wallets: before.wallets, config: before.config, day: before.day },
    }, TS);
    await refused(cleo, 'the ruling by a player', ruling);
    await must(boss, 'the ruling', ruling);

    expect(await read(boss, rulingPath(g.mid))).toEqual({ w: cleo.uid, by: boss.uid, at: expect.any(Number), log: logs.ruling });
    expect(await read(boss, `${record}/rv`)).toEqual({ by: boss.uid, r: 'upheld', at: expect.any(Number), log: logs.review });
    const modLog = (await boss.db.ref(MODLOG_ROOT).orderByChild('at').limitToLast(MODLOG_QUERY_MAX).once('value')).val();
    expect(modLog?.[logs.review]).toMatchObject({ by: boss.uid, act: 'review', tgt: `${g.mid}_${cleo.uid}` });
    expect([await read(cleo, rkDzPath(cleo.uid)), await read(dan, rkDzPath(dan.uid))]).toEqual([{ n: 0, m: g.mid, log: logs.a }, { n: 0, m: g.mid, log: logs.b }]);
    expect([await read(cleo, rkPzPath(cleo.uid, dan.uid)), await read(dan, rkPzPath(dan.uid, cleo.uid))]).toEqual([null, null]);
    expect(await read(cleo, appliedPath(g.mid))).toMatchObject({ w: cleo.uid, da: 0, db: 0, by: boss.uid });
    expect(await read(cleo, historyRowPath(cleo.uid, g.mid))).toMatchObject({ o: dan.uid, n: dan.n, w: true, why: 'ruled' });
    expect(await read(dan, historyRowPath(dan.uid, g.mid))).toMatchObject({ o: cleo.uid, n: cleo.n, w: false, why: 'ruled' });
    expect(await read(dan, ratingPath(dan.uid))).toMatchObject({ g: 1, l: 1, m: g.mid });

    // Ruled: the two may be paired again.
    await must(cleo, 'a pairing of the two after the ruling', (await pairingOf(cleo, dan)).update);
  });
});
