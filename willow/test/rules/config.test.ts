// /config, admins and mods (CONTRACT.md §4.14): everyone reads /config, an admin
// flips its four switches and writes the news and nothing else, and no client
// appoints staff.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CHAT_READ_MODES, CONFIG_FLAGS, NEWS_PLACES, NEWS_SLOTS, NEWS_TEXT_MAX, NEWS_TITLE_MAX, newsUpdate, type NewsRow } from '../../src/net/contract';
import { productionConfig, testConfig } from '../../tools/config/lib/config.mjs';
import { buildRules, expressions } from '../../tools/rules/lib/rules.mjs';
import { DB_EMU, TS, assertFails, assertSucceeds, openSuite, uid, upd, type Db, type Suite } from './helpers';
import { pushId } from './social-world';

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
    ['challenge', [false, true]],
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

  describe('the news', () => {
    const NOW = Date.now();
    const PIECE: Omit<NewsRow, 'log'> = { t: 'The Saturday Cup is new', b: 'Three hours, and every ranked game counts.', go: 'cup', from: NOW, end: NOW + 86_400_000 };
    /** That piece with other values in the row, and in its log entry where they are there too; undefined takes one away. */
    const piece = (more: Record<string, unknown> = {}, slot = 'n0', by = adminUid): Record<string, unknown> => {
      const log = pushId();
      const good = newsUpdate('n0', PIECE, by, log, TS) as Record<string, Record<string, unknown>>;
      const entry: Record<string, unknown> = { ...good[`mod/log/${log}`], tgt: slot };
      for (const f of ['t', 'end'] as const) if (f in more) entry[f] = more[f];
      const tidy = (row: object) => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined));
      return { [`config/news/${slot}`]: tidy({ ...good['config/news/n0'], ...more }), [`mod/log/${log}`]: tidy(entry) };
    };

    it('allowed: an admin writes every slot, over again too, with and without a place to go, and takes a piece down', async () => {
      for (const slot of NEWS_SLOTS) await assertSucceeds(upd(admin, newsUpdate(slot, PIECE, adminUid, pushId(), TS)));
      for (const go of [...NEWS_PLACES, undefined]) await assertSucceeds(upd(admin, newsUpdate('n0', { ...PIECE, go }, adminUid, pushId(), TS)));
      await assertSucceeds(upd(admin, piece({ t: 'x'.repeat(NEWS_TITLE_MAX), b: 'x'.repeat(NEWS_TEXT_MAX) })));
      await assertSucceeds(upd(admin, newsUpdate('n0', { ...PIECE, end: NOW }, adminUid, pushId(), TS)));
      expect(await s.get('config/news/n0/end')).toBe(NOW);
      // Everybody reads it with the rest of /config.
      expect(Object.keys((await s.anon().ref('config/news').once('value')).val())).toEqual([...NEWS_SLOTS]);
    });

    it('denied: a piece of another shape, in another slot, or without its log entry', async () => {
      const good = piece();
      const [row, entry] = Object.keys(good);
      for (const [what, update] of [
        ...[['no title', { t: undefined }], ['no text', { b: undefined }], ['no start', { from: undefined }], ['no end', { end: undefined }], ['no log', { log: undefined }],
          ['a long title', { t: 'x'.repeat(NEWS_TITLE_MAX + 1) }], ['a long text', { b: 'x'.repeat(NEWS_TEXT_MAX + 1) }], ['a title that is none', { t: 5 }], ['a text that is an object', { b: { x: 'y' } }],
          ['an address to go to', { go: 'https://example.com' }], ['a place that is none', { go: 'admin' }], ['an end before the start', { end: NOW - 1 }], ['a start that is a word', { from: 'soon' }],
          ['one field more', { x: 1 }], ["another entry's id", { log: pushId() }]].map(([name, more]) => [name, piece(more as Record<string, unknown>)]),
        ...['n5', 'n00', 'x', 'k0'].map((slot) => [`the slot ${slot}`, piece({}, slot)]),
        ['no entry', { [row]: good[row] }], ['an entry alone', { [entry]: good[entry] }],
        ['an entry of another act', { ...good, [entry]: { ...(good[entry] as object), act: 'flag' } }],
        ['an entry with another title', { ...good, [entry]: { ...(good[entry] as object), t: 'x' } }],
        ['the title alone', { [`${row}/t`]: 'x' }], ['the end alone', { [`${row}/end`]: NOW }], ['nothing in the slot', { [row]: null }],
      ] as Array<[string, Record<string, unknown>]>) {
        await assertFails(upd(admin, update)).catch((error: unknown) => { throw new Error(`${what}: ${String(error)}`); });
      }
      await assertFails(admin.ref('config/news').set({ n0: good[row] }));
      await assertFails(admin.ref('config/news').remove());
      await assertFails(admin.ref('config/news/n0').remove());
      expect(await s.get('config')).toEqual(testConfig());
      // An entry says one thing once: it can't carry a second piece.
      await assertSucceeds(upd(admin, good));
      await assertFails(upd(admin, { 'config/news/n1': good[row] }));
    });

    it('denied: nobody else writes the news, mods included', async () => {
      for (const [who, db] of others()) {
        for (const by of [adminUid, who === 'a mod' ? modUid : uid('pat')]) await assertFails(upd(db, piece({}, 'n0', by)));
      }
      expect(await s.get('config')).toEqual(testConfig());
    });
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
