// /config, admins and mods (CONTRACT.md §4.14): everyone reads /config, an admin
// flips its four switches and nothing else, and no client appoints staff.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CHAT_READ_MODES, CONFIG_FLAGS } from '../../src/net/contract';
import { productionConfig, testConfig } from '../../tools/config/lib/config.mjs';
import { buildRules, expressions } from '../../tools/rules/lib/rules.mjs';
import { DB_EMU, assertFails, assertSucceeds, openSuite, uid, upd, type Db, type Suite } from './helpers';

describe('/config and the rules that read it', () => {
  it('every value a rule reads is in both config files', () => {
    const paths = new Set(expressions(buildRules()).flatMap(([, , text]) => [...text.matchAll(/child\('config\/([\w/]+)'\)/g)].map((m) => m[1])));
    expect(paths.size).toBeGreaterThan(15);
    for (const config of [productionConfig(), testConfig()]) {
      const at = (path: string) => path.split('/').reduce<any>((node, k) => node?.[k], config);
      expect([...paths].filter((p) => at(p) === undefined)).toEqual([]);
    }
  });
});

describe.skipIf(!DB_EMU)('/config, admins and mods', () => {
  let s: Suite;
  let admin: Db;
  let adminUid: string;
  let mod: Db;
  let modUid: string;
  const legal: Array<[string, unknown[]]> = [
    ['ranked', [false, true]],
    ['chat', [false, true]],
    ['dm', [false, true]],
    ['chatRead', [...CHAT_READ_MODES]],
  ];
  beforeAll(async () => {
    s = await openSuite('config');
    [adminUid, modUid] = [uid('admin'), uid('mod')];
    admin = await s.asAdmin(adminUid);
    mod = await s.asMod(modUid);
  });
  beforeEach(() => s.seedConfig());
  afterAll(() => s?.close());

  /** Everyone who is no admin, the mod included. */
  const others = (): Array<[string, Db]> => {
    const u = uid('pat');
    return [['a stranger', s.anon()], ['a guest', s.asGuest(u)], ['an unverified account', s.asAccount(u, { verified: false })], ['an account', s.asAccount(u)], ['a mod', mod]];
  };

  it('allowed: everyone reads all of it, signed in or not', async () => {
    for (const [, db] of [...others(), ['an admin', admin] as [string, Db]]) {
      const all = (await db.ref('config').once('value')).val();
      expect(all).toEqual(testConfig());
      expect((await db.ref('config/flags/chatRead').once('value')).val()).toBe('all');
    }
  });

  it('allowed: an admin writes each switch, with each of its values', async () => {
    expect(legal.map(([flag]) => flag)).toEqual([...CONFIG_FLAGS]);
    for (const [flag, values] of legal) {
      for (const v of values) {
        await assertSucceeds(admin.ref(`config/flags/${flag}`).set(v));
        expect(await s.get(`config/flags/${flag}`)).toBe(v);
      }
    }
    await assertSucceeds(upd(admin, { 'config/flags/chat': false, 'config/flags/dm': false }));
    expect((await s.get('config/flags')).dm).toBe(false);
  });

  it('denied: an admin writes a switch with another value, or takes one away', async () => {
    for (const [flag] of legal) {
      const wrong = flag === 'chatRead' ? [true, '', 'ALL', 'all ', 'everyone', 1, { all: true }] : ['true', 'all', 0, 1, { on: true }];
      for (const v of [...wrong, null]) await assertFails(admin.ref(`config/flags/${flag}`).set(v));
      await assertFails(admin.ref(`config/flags/${flag}`).remove());
      await assertFails(admin.ref(`config/flags/${flag}/x`).set(true));
    }
    expect(await s.get('config')).toEqual(testConfig());
  });

  it('denied: an admin writes anything else in /config', async () => {
    const { flags } = testConfig();
    for (const [path, v] of [
      ['config', { ...testConfig(), sp: { game: 1000, firstWin: 1000 } }],
      ['config/flags', flags],
      ['config/flags/newFlag', true],
      ['config/limits/chatDay', 1_000],
      ['config/limits/newLimit', 1],
      ['config/elo/start', 3_000],
      ['config/elo/rows/r16/g', 32],
      ['config/season/k', 'S2'],
      ['config/sp/game', 1_000],
      ['config/titles/novice/name', 'x'],
      ['config/version/engine', 3],
      ['config/newKey', true],
    ] as Array<[string, unknown]>) {
      await assertFails(admin.ref(path).set(v));
      await assertFails(admin.ref(path).remove());
    }
    // One forbidden part refuses the whole update.
    await assertFails(upd(admin, { 'config/flags/chat': false, 'config/limits/chatDay': 1_000 }));
    expect(await s.get('config')).toEqual(testConfig());
  });

  it('denied: nobody else writes a switch, mods included, and an entry that is not true is no entry', async () => {
    const was = uid('was');
    await s.put(`admins/${was}`, false);
    const named = uid('named');
    await s.put(`admins/${named}`, 'true');
    const writers: Array<[string, Db]> = [...others(), ['admins/{uid} = false', s.asAccount(was)], ["admins/{uid} = 'true'", s.asAccount(named)]];
    for (const [, db] of writers) {
      for (const [flag, [v]] of legal) {
        await assertFails(db.ref(`config/flags/${flag}`).set(v));
        await assertFails(db.ref(`config/flags/${flag}`).remove());
      }
    }
    expect(await s.get('config')).toEqual(testConfig());
  });

  it('staff lists: everyone reads their own entry, admins read all mods, and nobody reads all admins', async () => {
    const read = (db: Db, p: string) => db.ref(p).once('value');
    expect((await read(admin, `admins/${adminUid}`)).val()).toBe(true);
    expect((await read(mod, `mods/${modUid}`)).val()).toBe(true);
    const u = uid('pat');
    expect((await read(s.asAccount(u), `admins/${u}`)).val()).toBeNull(); // how a client learns that it is no admin
    expect((await read(admin, 'mods')).val()).toEqual({ [modUid]: true });
    await assertSucceeds(read(admin, `mods/${modUid}`));
    for (const [, db] of others()) {
      await assertFails(read(db, 'admins'));
      await assertFails(read(db, 'mods'));
      await assertFails(read(db, `admins/${adminUid}`));
    }
    await assertFails(read(admin, 'admins'));
    await assertFails(read(mod, `mods/${adminUid}`));
  });

  it('denied: no client appoints or dismisses staff, admins included', async () => {
    const before = [await s.get('admins'), await s.get('mods')];
    const u = uid('pat');
    const writers: Array<[string, Db]> = [...others(), ['an admin', admin], ['the one it is about', s.asAccount(u)]];
    for (const [, db] of writers) {
      for (const list of ['admins', 'mods']) {
        for (const who of [u, adminUid, modUid]) {
          for (const v of [true, false, 1, { x: true }, null]) await assertFails(db.ref(`${list}/${who}`).set(v));
          await assertFails(upd(db, { [`${list}/${who}`]: true, 'config/flags/chat': true }));
        }
        await assertFails(db.ref(list).set({ [u]: true }));
        await assertFails(db.ref(list).remove());
      }
    }
    expect([await s.get('admins'), await s.get('mods')]).toEqual(before);
  });
});
