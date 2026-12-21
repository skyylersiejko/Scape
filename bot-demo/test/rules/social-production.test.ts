// The file that gets published, database.rules.json, with the values of /config
// that get published with it: one update of every builder of the contract, with the
// ring sizes it takes by default. The other suites build rules with small rings and
// short gaps; this one shows that nothing hangs on those.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as C from '../../src/net/social-contract';
import { launchSeed, productionConfig } from '../../tools/config/lib/config.mjs';
import { DB_EMU, TS, type Player } from './helpers';
import { awayFromMidnight, changed, loadRules, openSocial, pathIn, pushId, today, type Update, type Who, type World } from './social-world';

describe.skipIf(!DB_EMU)('the published rules with the published /config', () => {
  let w: World;
  let ann: Player;
  let ben: Player;
  beforeAll(async () => {
    await awayFromMidnight(30_000);
    w = await openSocial('production');
    await loadRules(w.s.ns, readFileSync(new URL('../../../database.rules.json', import.meta.url), 'utf8'));
    await w.s.put('', null);
    await w.s.put('config', productionConfig());
    await w.s.patch(launchSeed());
    [ann, ben] = [await w.player('ann'), await w.player('ben')];
    for (const p of [ann, ben]) await w.premium(p); // both type in their match
  });
  afterAll(() => w?.close());

  const rated = async (who: Who) => ({ by: who.uid, rates: await w.s.get(C.ratesPath(who.uid)), day: today() });

  /** The three chats: how many messages each keeps, and a message of this player with the next number. */
  const CHATS: Record<string, { size: number; head: () => Promise<string>; send: (who: Player, to: Player, t: string) => Promise<Update> }> = {
    lobby: { size: C.RINGS.lobby, head: async () => C.lobbyHeadPath(), send: async (who, _to, t) => C.lobbyPostUpdate({ ...(await rated(who)), n: who.n, t, head: await w.s.get(C.lobbyHeadPath()) }, TS) },
    DM: {
      size: C.RINGS.dm,
      head: async () => (await w.befriend(ann, ben), C.dmHeadPath(ann.uid, ben.uid)),
      send: async (who, to, t) => C.dmUpdate({ ...(await rated(who)), to: to.uid, t, head: await w.s.get(C.dmHeadPath(who.uid, to.uid)) }, TS),
    },
    'in-match': { size: C.RINGS.mchat, head: async () => C.mchatHeadPath(await theirMatch()), send: async (who, _to, t) => C.mchatUpdate({ ...(await rated(who)), mid: await theirMatch(), t, head: await w.s.get(C.mchatHeadPath(await theirMatch())) }, TS) },
  };
  let mid = '';
  const theirMatch = async () => (mid ||= await w.match(ann, ben));

  it('has the ring sizes of the contract: 500, 100 and 32', () => {
    expect(Object.values(CHATS).map((x) => x.size)).toEqual([500, 100, 32]);
  });

  it.each(Object.keys(CHATS))('%s: the first message ever, and the ring closes where the contract says', async (name) => {
    const { size, head, send } = CHATS[name];
    const at = await head();
    const ring = `${at.slice(0, -1)}m`;
    await w.takes(ann, await send(ann, ben, 'the first one'));
    expect(Object.keys(await w.s.get(ring))).toEqual(['k1']);
    // As if size - 2 messages had followed, the last of them an hour ago.
    const old = { ...(await w.s.get(at)), s: size - 1, at: Date.now() - 3_600_000 };
    await w.s.patch({ [at]: old, [C.ratesPath(ann.uid)]: null });
    const last = await send(ann, ben, 'in slot 0');
    expect(pathIn(last, `${ring}/`)).toBe(`${ring}/k0`);
    await w.refusesThenTakes(ann, last, { 'in a slot that is not there': { ...last, [`${ring}/k0`]: null, [`${ring}/k${size}`]: last[`${ring}/k0`] } });
    if (name === 'lobby') await w.s.patch({ [`${at}/at`]: Date.now() - 1_000 }); // the lobby's own gap
    await w.takes(ben, await send(ben, ann, 'over the first one'));
    const rows = await w.s.get(ring);
    expect([Object.keys(rows).sort(), rows.k1.s, rows.k1.t]).toEqual([['k0', 'k1'], size + 1, 'over the first one']);
    // The player's gap is the published one, so the next message of the same player is too early.
    if (name === 'lobby') await w.s.patch({ [`${at}/at`]: Date.now() - 1_000 });
    await w.refuses(ben, { 'at once again': await send(ben, ann, 'me again') });
  });

  it('friends, blocks and preferences', async () => {
    const [eve, fay] = [await w.player('eve'), await w.player('fay')];
    const gus = w.guest();
    await w.takes(eve, C.requestUpdate({ ...(await rated(eve)), to: fay.uid, n: eve.n }, TS));
    await w.refuses(gus, { 'a guest': C.requestUpdate({ ...(await rated(gus)), to: fay.uid, n: 'Nobody' }, TS) });
    await w.takes(fay, C.acceptUpdate(fay.uid, eve.uid, TS));
    await w.takes(eve, C.removeUpdate(eve.uid, fay.uid));
    await w.takes(fay, C.prefsUpdate(fay.uid, true, false));
    await w.s.put(C.ratesPath(eve.uid), null);
    await w.refuses(eve, { 'requests are off': C.requestUpdate({ ...(await rated(eve)), to: fay.uid, n: eve.n }, TS) });
    await w.takes(gus, C.blockUpdate({ ...(await rated(gus)), uid: eve.uid }, TS));
    await w.takes(gus, C.unblockUpdate(gus.uid, eve.uid));
  });

  it('a report of every kind', async () => {
    const [eve, fay] = [await w.player('eve'), await w.player('fay')];
    await w.befriend(eve, fay);
    const game = await w.match(fay, eve);
    const now = { s: 100, by: fay.uid, t: 'rude', at: 1 };
    const { lo, hi } = C.dmPair(eve.uid, fay.uid);
    await w.s.patch({ [C.lobbyMessagePath(499)]: { ...now, s: 499, n: fay.n }, [C.dmMessagePath(lo, hi, 100)]: now, [C.mchatMessagePath(game, 100)]: now });
    const reports: Array<{ k: C.ReportKind } & Update> = [{ k: 'lobby', s: 499, q: 'rude' }, { k: 'dm', s: 100, q: 'rude' }, { k: 'mchat', mid: game, s: 100, q: 'rude' }, { k: 'name', q: fay.n }, { k: 'player', mid: game }];
    expect(reports.map((x) => x.k)).toEqual([...C.REPORT_KINDS]);
    for (const x of reports) {
      const update = C.reportUpdate({ ...(await rated(eve)), id: pushId(), tgt: fay.uid, why: 'abuse', ...x } as C.ReportInput, TS);
      const path = pathIn(update, `${C.REPORTS_ROOT}/`);
      await w.refusesThenTakes(eve, update, { 'made up': changed(update, path, 'q' in x ? { q: 'worse' } : { mid: pushId() }) });
      await w.s.put(C.ratesPath(eve.uid), null); // the published gap is 30 s
    }
  });

  it('every act of moderation, each with its entry', async () => {
    const [mod, admin, eve] = [await w.mod(), await w.admin(), await w.player('eve')];
    const base = { uid: eve.uid, why: 'spam' };
    await w.takes(mod, C.muteUpdate({ ...base, by: mod.uid, mu: Date.now() + C.MUTE_MS.h1, log: pushId() }, TS));
    await w.refuses(eve, { muted: C.lobbyPostUpdate({ ...(await rated(eve)), n: eve.n, t: 'hello?', head: await w.s.get(C.lobbyHeadPath()) }, TS) });
    await w.takes(mod, C.unmuteUpdate({ ...base, by: mod.uid, log: pushId() }, TS));
    await w.refuses(mod, { 'a mod': C.rbanUpdate({ ...base, by: mod.uid, until: C.SANCTION_FOREVER, log: pushId() }, TS) });
    await w.takes(admin, C.rbanUpdate({ ...base, by: admin.uid, until: C.SANCTION_FOREVER, log: pushId() }, TS));
    await w.takes(admin, C.unrbanUpdate({ ...base, by: admin.uid, log: pushId() }, TS));
    const s = (await w.s.get(C.lobbyHeadPath())).s;
    const msg = await w.s.get(C.lobbyMessagePath(s));
    await w.takes(mod, C.deleteUpdate({ by: mod.uid, msg }, TS));
    expect(await w.s.get(C.lobbyMessagePath(s))).toBeNull();
    expect(Object.values(await w.s.get(C.MODLOG_ROOT)).map((x: any) => x.act).sort()).toEqual(['del', 'mute', 'rban', 'rban', 'unmute']);
  });
});
