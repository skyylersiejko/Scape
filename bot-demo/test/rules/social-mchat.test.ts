// The chat of a match: both players send emotes, verified ones with premium may type,
// for as long as the match is open. SOCIAL.md §4.4 and §4.12. The ring is in social-rings.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as C from '../../src/net/social-contract';
import { DB_EMU, RINGS, TS, type Player } from './helpers';
import { changed, openSocial, pushId, without, type Update, type Who, type World } from './social-world';

const msgOf = (update: Update) => Object.keys(update).find((p) => p.includes('/m/')) as string;
const GG = C.emoteText('gg');
/** premium/{uid} as an admin leaves it, until `until`. */
const premium = (until: unknown) => ({ until, by: 'an-admin', why: 'tests', at: 1, log: pushId() });

describe.skipIf(!DB_EMU)('in-match chat', () => {
  let w: World;
  let ann: Player;
  let gus: Who;
  let mid: string;
  /** The update with another text in its message. */
  const text = (update: Update, t: unknown): Update => changed(update, msgOf(update), { t });
  beforeAll(async () => {
    w = await openSocial('mchat');
    ann = await w.player('ann');
    gus = w.guest('gus');
    mid = await w.match(ann, gus);
    await w.s.put(C.premiumPath(ann.uid), premium(C.SANCTION_FOREVER));
  });
  afterAll(() => w?.close());

  it('allowed: both players, in either seat; a guest every emote, an account with premium also text', async () => {
    const other = await w.match(gus, ann);
    for (const m of [mid, other]) {
      for (const e of C.EMOTES) await w.takes(gus, await w.say(gus, m, C.emoteText(e)), e);
      for (const t of ['good luck!', GG, ':notanemote:']) await w.takes(ann, await w.say(ann, m, t), t);
    }
    const s = (await w.s.get(C.mchatHeadPath(mid))).s;
    expect(await w.s.get(C.mchatMessagePath(mid, s, RINGS))).toEqual({ s, by: ann.uid, t: ':notanemote:', at: expect.any(Number) });
    expect(await w.s.get(C.mchatHeadPath(mid))).toEqual({ s, by: ann.uid, at: expect.any(Number) });
  });

  it('who may type: a guest, an unverified account and a muted player have the emotes and nothing else', async () => {
    const ben = await w.player('ben');
    await w.s.put(C.premiumPath(ben.uid), premium(C.SANCTION_FOREVER));
    const cases: Array<[string, Who, () => Promise<() => Promise<void>>]> = [
      ['a guest', gus, async () => async () => undefined],
      ['an unverified account', w.unverified(ben), async () => async () => undefined],
      ['an account without its inbox', { uid: ben.uid, db: w.s.asAccount(ben.uid, { email: ann.email }) }, async () => async () => undefined],
      ['a muted player', ben, () => w.mute(ben)],
    ];
    for (const [what, who, begin] of cases) {
      const m = await w.match(who, ann);
      const end = await begin();
      const emote = await w.say(who, m, GG);
      const bent = ['hello', 'gg', ' :gg:', ':gg: ', ':GG:', ':gg::gl:', ':xx:', '::', ':gg', ':gg:\n', '', 7, true].map((t): [string, Update] => [`${what}: ${JSON.stringify(t)}`, text(emote, t)]);
      await w.refusesThenTakes(who, emote, Object.fromEntries(bent));
      await end();
    }
    const m = await w.match(ben, ann);
    await w.takes(ben, await w.say(ben, m, 'the mute is gone'));
    const row = { why: 'spam', at: 1, log: pushId() };
    await w.s.put(C.mutePath(ben.uid), { ...row, mu: Date.now() - 1 });
    await w.takes(ben, await w.say(ben, m, 'the mute is over'));
    await w.s.put(C.mutePath(ben.uid), { ...row, mu: 'tomorrow' });
    await w.refuses(ben, { 'a damaged end mutes': await w.say(ben, m, 'hello') });
  });

  it('words are for premium: without it, or after its end, a poster has the emotes; the other player needs none to read them', async () => {
    const [cyd, dot] = [await w.player('cyd'), await w.player('dot')];
    const m = await w.match(cyd, dot);
    const cases: Array<[string, unknown]> = [['no premium', null], ['ended a moment ago', Date.now() - 1], ['ended now', 'now'], ['an end in quotes', String(C.SANCTION_FOREVER)], ['an end of true', true]];
    for (const [what, until] of cases) {
      await w.s.put(C.premiumPath(cyd.uid), until === null ? null : premium(until === 'now' ? Date.now() : until));
      const emote = await w.say(cyd, m, GG);
      await w.refusesThenTakes(cyd, emote, { [`${what}: typed`]: text(emote, 'hello') });
    }
    // Premium of the other player is no premium of one's own.
    await w.s.put(C.premiumPath(dot.uid), premium(C.SANCTION_FOREVER));
    await w.refuses(cyd, { "the opponent's premium": await w.say(cyd, m, 'hello') });
    await w.takes(dot, await w.say(dot, m, 'a member writes to a player without premium'));
    expect((await w.s.get(C.mchatHeadPath(m))).by).toBe(dot.uid);
    // Given while the match runs, it counts from the next message on; a row with nothing but its end counts.
    await w.s.put(C.premiumPath(cyd.uid), { until: Date.now() + 60_000 });
    await w.takes(cyd, await w.say(cyd, m, 'now I may'));
  });

  it('the length of a text: up to mchatMaxLen; an emote needs no limit', async () => {
    await w.config({ 'limits/mchatMaxLen': 20 });
    const good = await w.say(ann, mid, 'x'.repeat(20));
    await w.refusesThenTakes(ann, good, { '21 letters': text(good, 'x'.repeat(21)), nothing: text(good, '') });
    for (const v of [null, '140', true]) {
      await w.config({ 'limits/mchatMaxLen': v });
      await w.refuses(ann, { [`typed, mchatMaxLen = ${v}`]: await w.say(ann, mid, 'hello') });
      await w.takes(ann, await w.say(ann, mid, GG), `an emote, mchatMaxLen = ${v}`);
    }
    await w.config({ 'limits/mchatMaxLen': 10_000 });
    const long = await w.say(ann, mid, 'x'.repeat(C.TEXT_HARD_MAX));
    await w.refusesThenTakes(ann, long, { 'over the hard limit': text(long, 'x'.repeat(C.TEXT_HARD_MAX + 1)) });
    await w.config({ 'limits/mchatMaxLen': 140 });
  });

  it('denied: anyone but the two players, staff included, and a match that is not there', async () => {
    const good = await w.say(ann, mid, GG);
    const others: Array<[string, Who]> = [['a stranger', { uid: ann.uid, db: w.s.anon() }], ['another player', await w.player('cyd')], ['a mod', await w.mod()], ['an admin', await w.admin()]];
    for (const [what, who] of others) await w.refuses(who, { [what]: await w.say(who, mid, GG) });
    await w.refuses(ann, { 'no such match': await w.say(ann, pushId(), GG) });
    await w.s.put('matches/short', { meta: { a: ann.uid, b: gus.uid, at: Date.now() } });
    const path = (p: string) => p.replace(mid, 'short');
    const short = Object.fromEntries(Object.entries(good).map(([p, v]) => [path(p), p.startsWith('rate/') ? { ...v, x: 'short' } : v]));
    const first = { ...without(short, 'mchat/short/h', path(msgOf(good))), 'mchat/short/h': { s: 1, by: ann.uid, at: TS }, 'mchat/short/m/k1': { s: 1, by: ann.uid, t: GG, at: TS } };
    await w.refuses(ann, { 'a match under an id that is none': first });
    await w.takes(ann, good);
  });

  it.each(['a', 'b'])('a player who is blocked by the other one is silent, emotes included; the one who blocks is not (seat %s)', async (seat) => {
    const ben = await w.player('ben');
    await w.s.put(C.premiumPath(ben.uid), premium(C.SANCTION_FOREVER));
    const m = seat === 'a' ? await w.match(ann, ben) : await w.match(ben, ann);
    await w.s.put(C.blockPath(ben.uid, ann.uid), { at: 1 });
    await w.refuses(ann, { 'a text': await w.say(ann, m, 'why?'), 'an emote': await w.say(ann, m, GG) });
    await w.takes(ben, await w.say(ben, m, 'bye'), 'the one who blocks');
    await w.takes(ann, await w.say(ann, mid, GG), 'in another match');
    await w.s.patch({ [C.blockPath(ben.uid, ann.uid)]: null, [C.blockPath(gus.uid, ann.uid)]: { at: 1 }, [C.blockPath(ann.uid, ben.uid)]: { at: 1 } });
    await w.takes(ann, await w.say(ann, m, 'blocked by somebody else, and blocking herself'));
    await w.s.patch({ [C.blocksPath(gus.uid)]: null, [C.blocksPath(ann.uid)]: null });
  });

  it('open for mchatOpenMs from the start of the match, whatever became of the match', async () => {
    await w.config({ 'limits/mchatOpenMs': 60_000 });
    const [young, old, over] = [await w.match(ann, gus, 55_000), await w.match(ann, gus, 60_001), await w.match(ann, gus, 1_000)];
    await w.s.put(`matches/${over}/result`, { claim: { w: ann.uid, why: 'concede', by: gus.uid, at: 1 } });
    await w.takes(ann, await w.say(ann, young, 'just in time'));
    await w.takes(ann, await w.say(ann, over, 'good game'), 'on the result screen');
    await w.refuses(ann, { 'too late': await w.say(ann, old, 'hello?') });
    await w.refuses(gus, { 'too late, an emote': await w.say(gus, old, GG) });
    for (const v of [null, '60000', true, 0]) {
      await w.config({ 'limits/mchatOpenMs': v });
      await w.refuses(ann, { [`mchatOpenMs = ${v}`]: await w.say(ann, young, GG) });
    }
    await w.config({ 'limits/mchatOpenMs': 60_000 });
    for (const at of [null, 'now']) {
      await w.s.put(`matches/${young}/meta/at`, at);
      await w.refuses(ann, { [`meta.at = ${at}`]: await w.say(ann, young, GG) });
    }
    await w.config({ 'limits/mchatOpenMs': 3_600_000 });
  });

  it('a stamp is for one match: no other one, none at all, and not for two at once', async () => {
    const m = await w.match(ann, gus);
    const good = await w.say(ann, mid, 'hello');
    const stamp = C.ratePath(ann.uid, 'mchat');
    const second = await w.say(ann, m, 'hello');
    const { x: _x, ...noTarget } = good[stamp];
    await w.refusesThenTakes(ann, good, {
      'for another match': changed(good, stamp, { x: m }),
      'for no match': { ...good, [stamp]: noTarget },
      'for both': { ...second, ...good },
      'for both, the other way round': { ...good, ...second },
    });
  });

  it.each(['mchatMs', 'mchatDay'])('a missing or damaged limits/%s closes the chat, emotes included', async (key) => {
    const before = (await w.s.get('config/limits'))[key];
    const good = await w.say(gus, mid, GG);
    for (const v of [null, String(before), true]) {
      await w.config({ [`limits/${key}`]: v });
      await w.refuses(gus, { [`${key} = ${v}`]: good });
    }
    await w.config({ [`limits/${key}`]: before });
    await w.takes(gus, good);
  });
});
