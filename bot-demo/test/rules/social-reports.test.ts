// Reports: what a report quotes is what is stored, and it carries nothing that
// nobody compared. SOCIAL.md §4.9.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as C from '../../src/net/social-contract';
import { DB_EMU, RINGS, SKEW, TS, type Player } from './helpers';
import { bentRows, byField, changed, openSocial, pathIn, pushId, without, type Update, type Who, type World } from './social-world';

type Evidence = { k: C.ReportKind } & Update;
const KINDS = C.REPORT_KINDS;
/** The kinds that quote a message of a chat. */
const QUOTES = ['lobby', 'dm', 'mchat'] as const;
/** The kinds of a match, which guests file too. Who may file the others is in social-who. */
const OF_PLAYERS = ['mchat', 'player'] as const;

describe.skipIf(!DB_EMU)('reports', () => {
  let w: World;
  let ann: Player; // reports
  let ben: Player; // is reported
  let cyd: Player; // has nothing to do with it
  beforeAll(async () => {
    w = await openSocial('reports');
    [ann, ben, cyd] = [await w.player('ann'), await w.player('ben'), await w.player('cyd')];
    for (const [x, y] of [[ann, ben], [ann, cyd], [ben, cyd]]) await w.befriend(x, y);
    for (const p of [ann, ben, cyd]) await w.premium(p); // they type in their matches
  });
  afterAll(() => w?.close());

  const reportOf = (update: Update) => pathIn(update, `${C.REPORTS_ROOT}/`);
  let said = 0;
  /** Something new that `tgt` did to `by`, of each kind: the evidence of a report that holds. */
  const EVIDENCE: Record<C.ReportKind, (tgt: Who & { n?: string }, by: Who) => Promise<Evidence>> = {
    lobby: async (tgt) => {
      const q = `Rude words ${++said}`;
      await w.takes(tgt, await w.post(tgt, q));
      return { k: 'lobby', s: (await w.s.get(C.lobbyHeadPath())).s, q };
    },
    dm: async (tgt, by) => {
      const q = `Rude words ${++said}`;
      await w.takes(tgt, await w.dm(tgt, by, q));
      return { k: 'dm', s: (await w.s.get(C.dmHeadPath(tgt.uid, by.uid))).s, q };
    },
    mchat: async (tgt, by) => {
      const [mid, q] = [await w.match(tgt, by), C.emoteText('gg')];
      await w.takes(tgt, await w.say(tgt, mid, q));
      return { k: 'mchat', mid, s: 1, q };
    },
    name: async (tgt) => ({ k: 'name', q: tgt.n }),
    player: async (tgt, by) => ({ k: 'player', mid: await w.match(by, tgt) }),
  };
  /** ann's report of something new that ben did. */
  const good = async (k: C.ReportKind, more: Update = {}): Promise<Update> => w.report(ann, ben.uid, { ...(await EVIDENCE[k](ben, ann)), ...more });
  const stampFor = async (who: Who, id: string): Promise<Update> => {
    const stamp = C.ratePath(who.uid, 'rep');
    return { [stamp]: (await w.report(who, 'anybody', { id, k: 'name', q: 'x' }))[stamp] };
  };
  /** The same report by somebody else, under an id of its own: the first one may be filed already. */
  const as = async (who: Who, update: Update): Promise<Update> => {
    const id = pushId();
    return { [C.reportPath(id)]: { ...update[reportOf(update)], by: who.uid }, ...(await stampFor(who, id)) };
  };

  describe.each(KINDS)('%s', (k) => {
    it('allowed with its evidence, with and without a note, whole and field by field', async () => {
      const update = await good(k, { note: 'he does it every day' });
      const path = reportOf(update);
      await w.takes(ann, update);
      expect(await w.s.get(path)).toEqual({ ...update[path], at: expect.any(Number) });
      expect(Object.keys(await w.s.get(path)).sort()).toEqual(['by', 'k', 'tgt', 'why', 'at', 'note', ...C.REPORT_FIELDS[k]].sort());
      const plain = await good(k);
      await w.takes(ann, byField(plain, reportOf(plain)));
    });

    it('denied: evidence of another kind, true or made up, alone or all of it', async () => {
      const update = await good(k);
      const lobby = await EVIDENCE.lobby(ben, ann);
      const isTrue: Update = { slot: C.ringSlot(lobby.s, RINGS.lobby), s: lobby.s, q: lobby.q, ...C.dmPair(ann.uid, ben.uid), mid: await w.match(ann, ben) };
      const madeUp: Update = { slot: 'k1', s: 1, q: 'I know where you live', lo: 'somebody', hi: 'else', mid: pushId() };
      const others = Object.keys(isTrue).filter((f) => !(C.REPORT_FIELDS[k] as readonly string[]).includes(f));
      const bent: Record<string, Update> = {};
      for (const [what, values] of [['true', isTrue], ['made up', madeUp]] as const) {
        for (const f of others) bent[`${f}, ${what}`] = changed(update, reportOf(update), { [f]: values[f] });
        if (others.length) bent[`all of it, ${what}`] = changed(update, reportOf(update), Object.fromEntries(others.map((f) => [f, values[f]])));
      }
      expect(Object.keys(bent)).toHaveLength(others.length ? 2 * others.length + 2 : 0);
      await w.refusesThenTakes(ann, update, bent);
    });

    it('denied: bent in any way, or with the kind or the reason of nobody\'s list', async () => {
      const update = await good(k, { note: 'x'.repeat(C.NOTE_MAX_LEN) });
      const path = reportOf(update);
      const put = (values: Update) => changed(update, path, values);
      const otherKinds = Object.fromEntries(KINDS.filter((x) => x !== k).map((x) => [`as ${x}`, put({ k: x })]));
      const bent: Record<string, Update> = {
        ...bentRows(update, ann.uid, { optional: ['note'] }),
        ...otherKinds,
        'k = chat': put({ k: 'chat' }), 'k in capitals': put({ k: k.toUpperCase() }),
        'why = rude': put({ why: 'rude' }), 'why = spam!': put({ why: 'spam!' }),
        'a note that is too long': put({ note: 'x'.repeat(C.NOTE_MAX_LEN + 1) }), 'a note that is a number': put({ note: 5 }),
        'closed at once': put({ done: { by: ann.uid, r: 'dismissed', at: TS } }),
      };
      for (const f of ['by', 'k', 'tgt', 'why', 'at', ...C.REPORT_FIELDS[k]]) bent[`field by field, without ${f}`] = byField(update, path, [f]);
      await w.refusesThenTakes(ann, update, bent);
      for (const why of C.REPORT_WHYS) await w.takes(ann, await good(k, { why }));
    });

    it('denied: about anybody else', async () => {
      const update = await good(k);
      const put = (tgt: unknown) => changed(update, reportOf(update), { tgt });
      await w.refusesThenTakes(ann, update, { 'somebody who did nothing': put(cyd.uid), 'the reporter': put(ann.uid), nobody: put(''), 'no uid': put('not-a-uid'), 'a path': put(`${ben.uid}/n`), 'a number': put(5) });
    });

    it('a report has a new push id, and a stamp of its own for it', async () => {
      const [update, other] = [await good(k), await good(k)];
      const [path, stamp] = [reportOf(update), C.ratePath(ann.uid, 'rep')];
      const at = (id: string): Update => ({ [`${C.REPORTS_ROOT}/${id}`]: update[path], [stamp]: { ...update[stamp], x: id } });
      const { x: _x, ...noTarget } = update[stamp];
      await w.refusesThenTakes(ann, update, {
        'no stamp': without(update, stamp), 'the stamp for another report': changed(update, stamp, { x: pushId() }), 'the stamp for nothing': { ...update, [stamp]: noTarget },
        'two reports with one stamp': { ...without(other, stamp), ...update },
        'a short id': at('x'.repeat(19)), 'a long id': at('x'.repeat(21)), 'the id of a deletion': at('g1'), 'an id with a space': at(`${'x'.repeat(19)} `),
      });
      // Written once: neither the reporter nor anybody else gets the same id again.
      const id = path.split('/').pop() as string;
      await w.refuses(ann, { again: await w.report(ann, ben.uid, { ...(await EVIDENCE[k](ben, ann)), id }) });
      await w.refuses(cyd, { 'again by somebody else': await w.report(cyd, ben.uid, { ...(await EVIDENCE[k](ben, cyd)), id }) });
    });

    it('nobody changes or deletes a report, neither who wrote it nor staff', async () => {
      const update = await good(k, { note: 'as it was' });
      const path = reportOf(update);
      await w.takes(ann, update);
      const evidence = C.REPORT_FIELDS[k][0];
      for (const who of [ann, ben, await w.mod(), await w.admin()]) {
        const stamp = await stampFor(who, path.split('/').pop() as string);
        const row = update[path];
        const parts: Update = { [path]: null, [`${path}/note`]: null, [`${path}/why`]: 'other', [`${path}/tgt`]: cyd.uid, [`${path}/by`]: who.uid, [`${path}/at`]: TS, [`${path}/${evidence}`]: row[evidence], [`${path}/zz`]: 1, [C.REPORTS_ROOT]: null };
        const bent = Object.fromEntries(Object.entries(parts).map(([p, v]) => [`${p} = ${JSON.stringify(v)}`, { [p]: v, ...stamp }]));
        await w.refuses(who, { ...bent, 'the same again': { [path]: { ...row, by: who.uid }, ...stamp } });
      }
    });
  });

  // ---------------------------------------------------------------------------

  describe.each(QUOTES)('the quote of a message: %s', (k) => {
    it('denied: other words, another number, another place', async () => {
      const before = await EVIDENCE[k](ben, ann);
      const now = k === 'mchat' ? { ...before, s: 2, q: C.emoteText('wp') } : await EVIDENCE[k](ben, ann);
      if (k === 'mchat') await w.takes(ben, await w.say(ben, now.mid, now.q));
      const update = await w.report(ann, ben.uid, now);
      const [path, size] = [reportOf(update), RINGS[k]];
      const { slot } = update[path];
      const put = (values: Update) => changed(update, path, values);
      const at = (s: number) => ({ s, slot: C.ringSlot(s, size) });
      await w.refusesThenTakes(ann, update, {
        'other words': put({ q: 'I will find you' }), 'one letter less': put({ q: now.q.slice(0, -1) }), 'one letter more': put({ q: `${now.q}.` }), 'in capitals': put({ q: now.q.toUpperCase() }),
        'the words of the message before': put({ q: before.q }), 'the number and place of the message before': put(at(before.s)), 'its number alone': put({ s: before.s }), 'its place alone': put({ slot: C.ringSlot(before.s, size) }),
        'the number of one that does not exist yet': put(at(now.s + 1)), 'the same slot one lap later': put({ s: now.s + size }), 'a number as text': put({ s: String(now.s) }),
        'the slot as a number': put({ slot: Number(slot.slice(1)) }), 'the slot with a zero in front': put({ slot: `k0${slot.slice(1)}` }), 'the slot with a path': put({ slot: `${slot}/t` }), 'the slot in capitals': put({ slot: slot.toUpperCase() }), 'no slot': put({ slot: '' }),
      });
      await w.takes(ann, await w.report(ann, ben.uid, before), 'the message before, as long as it is there');
    });

    it('denied: a message of one\'s own, or the answer to it under the other one\'s name', async () => {
      const mine = await EVIDENCE[k](ann, ben);
      const update = await w.report(ben, ann.uid, mine);
      await w.refusesThenTakes(ben, update, { 'the author is said to be the reporter': changed(update, reportOf(update), { tgt: ben.uid }) });
      const self = await as(ann, update);
      await w.refuses(ann, { 'about herself': changed(self, reportOf(self), { tgt: ann.uid }), 'about the other one, who did not write it': changed(self, reportOf(self), { tgt: ben.uid }) });
    });

    it('too late once the message is overwritten; a moment before that it still holds', async () => {
      const evidence = await EVIDENCE[k](ben, ann);
      const talk = async (): Promise<void> => {
        const [who, to] = said++ % 2 ? [ann, ben] : [ben, ann];
        await w.takes(who, k === 'lobby' ? await w.post(who, `more ${said}`) : k === 'dm' ? await w.dm(who, to, `more ${said}`) : await w.say(who, evidence.mid, `more ${said}`));
      };
      for (let i = 1; i < RINGS[k]; i++) await talk();
      await w.takes(ann, await w.report(ann, ben.uid, evidence), 'with the ring full behind it');
      const late = await w.report(ann, ben.uid, evidence);
      await talk();
      await w.refuses(ann, { late });
    });

    it('a text that today\'s rules would not let in can be reported as it stands', async () => {
      const evidence = await EVIDENCE[k](ben, ann);
      const path = k === 'lobby' ? C.lobbyMessagePath(evidence.s, RINGS) : k === 'dm' ? C.dmMessagePath(ann.uid, ben.uid, evidence.s, RINGS) : C.mchatMessagePath(evidence.mid, evidence.s, RINGS);
      const old = `a​b‮c\nd${'x'.repeat(C.TEXT_HARD_MAX - 7)}`;
      expect([old.length, C.isMessageText(old)]).toEqual([C.TEXT_HARD_MAX, false]);
      await w.s.put(`${path}/t`, old);
      const update = await w.report(ann, ben.uid, { ...evidence, q: old });
      await w.refusesThenTakes(ann, update, { 'without what can not be seen': changed(update, reportOf(update), { q: old.replace(/[​‮\n]/g, '') }) });
    });
  });

  it('a lobby message that staff deleted can not be reported any more', async () => {
    const evidence = await EVIDENCE.lobby(ben, ann);
    const late = await w.report(ann, ben.uid, evidence);
    const mod = await w.mod();
    await w.takes(mod, C.deleteUpdate({ by: mod.uid, msg: { s: evidence.s, by: ben.uid, t: evidence.q } }, TS, RINGS));
    await w.refuses(ann, { late });
  });

  it('a DM report names the two in their order, and only the two can file it, friends or not', async () => {
    for (const [by, tgt] of [[ann, ben], [ben, ann]]) {
      const evidence = await EVIDENCE.dm(tgt, by);
      const update = await w.report(by, tgt.uid, evidence);
      const path = reportOf(update);
      const { lo, hi } = update[path];
      const put = (values: Update) => changed(update, path, values);
      await w.refuses(by, { 'turned round': put({ lo: hi, hi: lo }), 'both the first': put({ hi: lo }), 'both the second': put({ lo: hi }), 'somebody else first': put({ lo: cyd.uid }), 'somebody else second': put({ hi: cyd.uid }), 'a path': put({ hi: `${hi}/m` }), 'numbers': put({ lo: 1, hi: 2 }) });
      for (const who of [cyd, await w.mod(), await w.admin()]) await w.refuses(who, { [`by ${who.n}`]: await as(who, update) });
      // The thread stays where it is when a friendship ends.
      await w.takes(by, C.removeUpdate(by.uid, tgt.uid));
      await w.takes(by, update, 'after the end of the friendship');
      await w.befriend(ann, ben);
    }
  });

  it.each(OF_PLAYERS)('%s: by either player of that match about the other one, guests and unverified accounts too, long after the match', async (k) => {
    const [gus, kim] = [w.guest('gus'), w.guest('kim')];
    const pairs: Array<[string, Who, Who & { n?: string }]> = [
      ['a guest about an account', gus, ben], ['an account about a guest', ann, gus], ['a guest about a guest', kim, gus], ['an unverified account', w.unverified(cyd), ben],
    ];
    for (const [i, [what, by, tgt]] of [...pairs, ...pairs].entries()) {
      // Each pair twice: whoever is reported sits once in seat a and once in seat b.
      const game = i < pairs.length ? await w.match(by, tgt) : await w.match(tgt, by);
      if (k === 'mchat') await w.takes(tgt, await w.say(tgt, game, C.emoteText('gg')));
      const evidence: Evidence = k === 'mchat' ? { k, mid: game, s: 1, q: C.emoteText('gg') } : { k, mid: game };
      const update = await w.report(by, tgt.uid, evidence);
      const path = reportOf(update);
      const elsewhere = [await w.match(by, cyd.uid === by.uid ? ann : cyd), await w.match(tgt, cyd.uid === by.uid ? ann : cyd)];
      await w.refuses(by, {
        "another match of the reporter's": changed(update, path, { mid: elsewhere[0] }), "another match of the other one's": changed(update, path, { mid: elsewhere[1] }),
        ...(k === 'mchat' ? { 'a message of the reporter, under the other one\'s name': await ownWords(by, tgt, game) } : {}),
        'about somebody else': changed(update, path, { tgt: 'somebody' }), 'about the reporter': changed(update, path, { tgt: by.uid }),
        'a match that does not exist': changed(update, path, { mid: pushId() }), 'a path': changed(update, path, { mid: `${evidence.mid}/meta` }), 'no match': changed(update, path, { mid: '' }), 'a number': changed(update, path, { mid: 5 }),
      });
      for (const who of [await w.player('stranger'), await w.mod()]) await w.refuses(who, { [`${what}, filed by ${who.n}`]: await as(who, update) });
      await w.s.patch({ [`matches/${evidence.mid}/meta/at`]: Date.now() - 48 * 3_600_000 });
      await w.takes(by, update, what);
      // The other seat: whoever is reported can report too.
      if (k === 'player') await w.takes(tgt, await w.report(tgt, by.uid, { k, mid: evidence.mid }), `${what}, and back`);
    }
  });

  /** by's report of its own message in that match, as if tgt had written it. */
  const ownWords = async (by: Who, tgt: Who, mid: string): Promise<Update> => {
    await w.takes(by, await w.say(by, mid, C.emoteText('wp')));
    return w.report(by, tgt.uid, { k: 'mchat', mid, s: 2, q: C.emoteText('wp') });
  };

  it('a name is reported as it is now, letter by letter, and a guest has none', async () => {
    const dan = await w.player('dan');
    const update = await w.report(ann, dan.uid, { k: 'name', q: dan.n });
    const path = reportOf(update);
    const put = (values: Update) => changed(update, path, values);
    await w.refuses(ann, { 'in capitals': put({ q: dan.n.toUpperCase() }), 'its key': put({ q: `${dan.k}_` }), "somebody else's name": put({ q: ben.n }), 'a guest': put({ tgt: w.guest().uid }) });
    // A guest has no name, and a report without one must not find the two equal.
    const { q: _q, ...noName } = update[path];
    await w.refuses(ann, { 'a guest, without a name': { ...update, [path]: { ...noName, tgt: w.guest().uid } } });
    await w.s.put(`profiles/${dan.uid}/n`, 'Dan_the_2nd');
    await w.refuses(ann, { 'the old name': update });
    await w.takes(ann, put({ q: 'Dan_the_2nd' }));
  });

  it('only ids and slots of the right format become part of a path, whatever is stored there', async () => {
    const odd = 'odd-uid';
    const [oddMid, at] = ['odd', Date.now()];
    const message = { s: 1, by: ben.uid, t: 'odd', at };
    await w.s.patch({
      'chat/g/m/odd': message, [`dm/${ann.uid}/${odd}/m/k1`]: { ...message, by: odd }, [`dm/${ann.uid}/zzodd/m/odd`]: { ...message, by: 'zzodd' }, [`profiles/${odd}/n`]: 'odd',
      [`matches/${oddMid}/meta`]: { a: ann.uid, b: ben.uid }, [`mchat/${oddMid}/m/k1`]: message,
    });
    const real = await w.match(ann, ben);
    await w.s.put(`mchat/${real}/m/odd`, message);
    const file = async (tgt: string, evidence: Update) => {
      const update = await w.report(ann, ben.uid, { k: 'name', q: ben.n });
      const { q: _q, ...base } = update[reportOf(update)];
      return { ...update, [reportOf(update)]: { ...base, tgt, ...evidence } };
    };
    const quote = { s: 1, q: 'odd' };
    await w.refuses(ann, {
      'a lobby slot': await file(ben.uid, { k: 'lobby', slot: 'odd', ...quote }),
      'a DM partner': await file(odd, { k: 'dm', lo: ann.uid, hi: odd, slot: 'k1', ...quote }),
      'a DM slot': await file('zzodd', { k: 'dm', lo: ann.uid, hi: 'zzodd', slot: 'odd', ...quote }),
      'a match, of a message': await file(ben.uid, { k: 'mchat', mid: oddMid, slot: 'k1', ...quote }),
      'an in-match slot': await file(ben.uid, { k: 'mchat', mid: real, slot: 'odd', ...quote }),
      'a match, of a player': await file(ben.uid, { k: 'player', mid: oddMid }),
      'the owner of a name': await file(odd, { k: 'name', q: 'odd' }),
    });
    // The same with ids of the right format.
    await w.s.patch({ 'chat/g/m/k7': message, [`mchat/${real}/m/k1`]: message, 'profiles/odd/n': 'odd', [`dm/${ann.uid}/zzodd/m/k1`]: { ...message, by: 'zzodd' } });
    await w.takes(ann, await file(ben.uid, { k: 'lobby', slot: 'k7', ...quote }));
    await w.takes(ann, await file('zzodd', { k: 'dm', lo: ann.uid, hi: 'zzodd', slot: 'k1', ...quote }));
    await w.takes(ann, await file(ben.uid, { k: 'mchat', mid: real, slot: 'k1', ...quote }));
    await w.takes(ann, await file('odd', { k: 'name', q: 'odd' }));
    await w.s.put('chat/g/m/k7', null);
  });

  it.each(['repMs', 'repDay'])('a missing or damaged limits/%s closes reporting', async (key) => {
    const update = await good('player');
    const before = (await w.s.get('config/limits'))[key];
    for (const v of [null, '5', true]) {
      await w.config({ [`limits/${key}`]: v });
      await w.refuses(ann, { [`${key} = ${v}`]: update });
    }
    await w.config({ [`limits/${key}`]: before });
    await w.takes(ann, update);
  });

  // ---------------------------------------------------------------------------

  describe('closing', () => {
    /** A report about ben whose message is already gone. */
    const filed = async (): Promise<string> => {
      const evidence = await EVIDENCE.lobby(ben, ann);
      const update = await w.report(ann, ben.uid, evidence);
      await w.takes(ann, update);
      await w.s.put(C.lobbyMessagePath(evidence.s, RINGS), null);
      return reportOf(update).split('/').pop() as string;
    };

    it.each(C.REPORT_RESULTS)('allowed: staff close it as "%s", also after the message is gone; the report stays as it was', async (r) => {
      for (const who of [await w.mod(), await w.admin()]) {
        const id = await filed();
        const before = await w.s.get(C.reportPath(id));
        await w.takes(who, C.reportDoneUpdate(id, who.uid, r, TS));
        expect(await w.s.get(C.reportPath(id))).toEqual({ ...before, done: { by: who.uid, r, at: expect.any(Number) } });
      }
    });

    it('denied: by anybody else', async () => {
      const id = await filed();
      const was = await w.player('was');
      await w.s.patch({ [`mods/${was.uid}`]: false, [`admins/${was.uid}`]: 'true' });
      const nobodies: Array<[string, Who]> = [['the reporter', ann], ['the reported', ben], ['a guest', w.guest()], ['an account', cyd], ['who is no mod any more', was], ['a stranger', { uid: cyd.uid, db: w.s.anon() }]];
      for (const [what, who] of nobodies) await w.refuses(who, { [what]: C.reportDoneUpdate(id, who.uid, 'dismissed', TS) });
    });

    it('denied: bent, twice, taken back, or along with any other change', async () => {
      const [id, mod] = [await filed(), await w.mod()];
      const [close, path] = [C.reportDoneUpdate(id, mod.uid, 'dismissed', TS) as Update, C.reportDonePath(id)];
      const row = await w.s.get(C.reportPath(id));
      const bent: Record<string, Update> = {
        ...bentRows(close, mod.uid), 'r = maybe': changed(close, path, { r: 'maybe' }),
        'with the whole report': { [C.reportPath(id)]: { ...row, done: close[path] } }, 'with another reason': { ...close, [`${C.reportPath(id)}/why`]: 'other' }, 'with another note': { ...close, [`${C.reportPath(id)}/note`]: 'nothing to see' },
      };
      for (const f of ['by', 'r', 'at']) bent[`field by field, without ${f}`] = byField(close, path, [f]);
      for (const ms of [-SKEW, SKEW]) bent[`field by field, ${ms} ms off`] = { ...byField(close, path, ['at']), [`${path}/at`]: Date.now() + ms };
      await w.refusesThenTakes(mod, close, bent);
      const admin = await w.admin();
      for (const who of [mod, admin]) {
        await w.refuses(who, { again: C.reportDoneUpdate(id, who.uid, 'acted', TS), 'taken back': { [path]: null }, 'another result': { [`${path}/r`]: 'acted' }, 'another time': { [`${path}/at`]: TS }, 'another name': { [`${path}/by`]: who.uid } });
      }
    });

    it('denied: a report that does not exist, or that is written by the same update', async () => {
      const mod = await w.mod();
      const update = await w.report(mod, ben.uid, { k: 'name', q: ben.n });
      const path = reportOf(update);
      const done = { by: mod.uid, r: 'acted', at: TS };
      await w.refusesThenTakes(mod, update, {
        'no report': { [`${path}/done`]: done },
        'filed and closed at once': changed(update, path, { done }),
        'field by field': { ...byField(update, path), [`${path}/done`]: done },
        'field by field, all the way down': { ...byField(update, path), ...Object.fromEntries(Object.entries(done).map(([f, v]) => [`${path}/done/${f}`, v])) },
      });
      await w.takes(mod, C.reportDoneUpdate(path.split('/').pop() as string, mod.uid, 'acted', TS), 'a moment later');
    });
  });
});
