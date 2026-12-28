// Who may do what: every act of chat, friends, moderation and premium by every kind
// of player. All but the player is as it should be, so a refusal is about who asks.
// SOCIAL.md §1 has the words (poster, staff), §4 says who may do each act.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emailKey } from '../../src/net/contract';
import * as C from '../../src/net/social-contract';
import { DB_EMU, RINGS, TS, type Player } from './helpers';
import { openSocial, pushId, type Update, type Who, type World } from './social-world';

type Named = Who & { n: string };

describe.skipIf(!DB_EMU)('who may do what', () => {
  let w: World;
  beforeAll(async () => {
    w = await openSocial('who');
  });
  afterAll(() => w?.close());

  /** The same account, with a username and an inbox, behind another token. */
  const behind = (p: Player, token: Record<string, unknown>): Named => ({ uid: p.uid, n: p.n, db: w.s.env.authenticatedContext(p.uid, token).database() });
  const password = { sign_in_provider: 'password' };
  const PEOPLE: Record<string, () => Promise<Named>> = {
    'a stranger': async () => ({ ...(await w.player('who')), db: w.s.anon() }),
    'a guest': async () => behind(await w.player('who'), { firebase: { sign_in_provider: 'anonymous' } }),
    'an unverified account': async () => { const p = await w.player('who'); return behind(p, { email: p.email, email_verified: false, firebase: password }); },
    'another way to sign in': async () => { const p = await w.player('who'); return behind(p, { email: p.email, email_verified: true, firebase: { sign_in_provider: 'google.com' } }); },
    'no address': async () => behind(await w.player('who'), { email_verified: true, firebase: password }),
    'an inbox nobody has claimed': async () => { const p = await w.player('who'); await w.s.put(`em/${emailKey(p.email)}`, null); return p; },
    "somebody else's inbox": async () => { const p = await w.player('who'); await w.s.put(`em/${emailKey(p.email)}`, 'somebody'); return p; },
    'an account': () => w.player('who'),
    // One inbox however it is written: the database has it as annN@gmail,com.
    'an account at Gmail': async () => { const p = await w.player('who'); const email = `A.n.n.${p.uid}@GoogleMail.com`; await w.s.put(`em/${emailKey(email)}`, p.uid); return behind(p, { email, email_verified: true, firebase: password }); },
    'a muted account': async () => { const p = await w.player('who'); await w.mute(p); return p; },
    'a mod': () => w.mod('who'),
    'a mod who is not verified': async () => { const p = await w.mod('who'); return behind(p, { email: p.email, email_verified: false, firebase: password }); },
    'an admin': () => w.admin('who'),
  };
  const everybody = Object.keys(PEOPLE);
  const staff = ['a mod', 'a mod who is not verified', 'an admin'];
  const posters = ['an account', 'an account at Gmail', 'a muted account', 'a mod', 'an admin'];
  const writers = posters.filter((x) => x !== 'a muted account');
  const signedIn = everybody.filter((x) => x !== 'a stranger');

  let rude = 1_000;
  /** A lobby post of this player, put there by the owner, in slot k0. */
  const posted = async (by: Player) => {
    const msg = { s: (rude += RINGS.lobby), by: by.uid, n: by.n, t: 'rude', at: 1 };
    await w.s.put(C.lobbyMessagePath(msg.s, RINGS), msg);
    return msg;
  };
  const sanction = (who: Who, mate: Who) => ({ by: who.uid, uid: mate.uid, why: 'spam', log: pushId() });
  /** Each act of `who`, about `mate`, with all that it needs in place. */
  const ACTS: Record<string, { may: string[]; act: (who: Named, mate: Player) => Promise<Update> }> = {
    'posts in the lobby': { may: writers, act: (who) => w.post(who, 'hello') },
    'writes a DM': { may: writers, act: async (who, mate) => { await w.befriend(who, mate); return w.dm(who, mate, 'hello'); } },
    'types in a match, with premium': { may: writers, act: async (who, mate) => { await w.premium(who); return w.say(who, await w.match(who, mate), 'hello'); } },
    'types in a match, without premium': { may: [], act: async (who, mate) => w.say(who, await w.match(who, mate), 'hello') },
    'sends an emote in a match': { may: signedIn, act: async (who, mate) => w.say(who, await w.match(mate, who), C.emoteText('gl')) },
    'asks for friendship': { may: posters, act: (who, mate) => w.ask(who, mate) },
    'accepts a request': { may: posters, act: async (who, mate) => { await w.s.put(C.requestPath(who.uid, mate.uid), { at: 1, n: mate.n }); return C.acceptUpdate(who.uid, mate.uid, TS); } },
    'declines a request': { may: signedIn, act: async (who, mate) => { await w.s.put(C.requestPath(who.uid, mate.uid), { at: 1, n: mate.n }); return C.declineUpdate(who.uid, mate.uid); } },
    'takes a request back': { may: signedIn, act: async (who, mate) => { await w.s.put(C.requestPath(mate.uid, who.uid), { at: 1, n: who.n }); return C.cancelUpdate(who.uid, mate.uid); } },
    'ends a friendship': { may: signedIn, act: async (who, mate) => { await w.befriend(who, mate); return C.removeUpdate(who.uid, mate.uid); } },
    'blocks a player': { may: signedIn, act: (who, mate) => w.block(who, mate.uid) },
    'lifts a block': { may: signedIn, act: async (who, mate) => { await w.s.put(C.blockPath(who.uid, mate.uid), { at: 1 }); return C.unblockUpdate(who.uid, mate.uid); } },
    'takes no requests': { may: signedIn, act: async (who) => C.prefsUpdate(who.uid, true, false) },
    'reports a post': { may: posters, act: async (who, mate) => w.report(who, mate.uid, { k: 'lobby', s: (await posted(mate)).s, q: 'rude' }) },
    'reports a DM': { may: posters, act: async (who, mate) => { await w.s.put(C.dmMessagePath(who.uid, mate.uid, 1, RINGS), { s: 1, by: mate.uid, t: 'rude', at: 1 }); return w.report(who, mate.uid, { k: 'dm', s: 1, q: 'rude' }); } },
    'reports a name': { may: posters, act: (who, mate) => w.report(who, mate.uid, { k: 'name', q: mate.n }) },
    'reports a message of a match': { may: signedIn, act: async (who, mate) => { const mid = await w.match(who, mate); await w.s.put(C.mchatMessagePath(mid, 1, RINGS), { s: 1, by: mate.uid, t: 'rude', at: 1 }); return w.report(who, mate.uid, { k: 'mchat', mid, s: 1, q: 'rude' }); } },
    'reports an opponent': { may: signedIn, act: async (who, mate) => w.report(who, mate.uid, { k: 'player', mid: await w.match(mate, who) }) },
    'mutes a player': { may: staff, act: async (who, mate) => C.muteUpdate({ ...sanction(who, mate), mu: Date.now() + C.MUTE_MS.h1 }, TS) },
    'lifts a mute': { may: staff, act: async (who, mate) => { await w.mute(mate); return C.unmuteUpdate(sanction(who, mate), TS); } },
    'deletes a post': { may: staff, act: async (who, mate) => C.deleteUpdate({ by: who.uid, msg: await posted(mate) }, TS, RINGS) },
    'closes a report': { may: staff, act: async (who, mate) => { const id = pushId(); await w.s.put(C.reportPath(id), { by: mate.uid, k: 'name', q: 'x', tgt: 'x', why: 'name', at: 1 }); return C.reportDoneUpdate(id, who.uid, 'dismissed', TS); } },
    'bans from ranked': { may: ['an admin'], act: async (who, mate) => C.rbanUpdate({ ...sanction(who, mate), until: Date.now() + C.MUTE_MS.h1 }, TS) },
    'gives premium': { may: ['an admin'], act: async (who, mate) => C.premiumUpdate({ ...sanction(who, mate), until: Date.now() + C.MUTE_MS.h1 }, TS) },
    'gives itself premium': { may: ['an admin'], act: async (who) => C.premiumUpdate({ ...sanction(who, who), until: Date.now() + C.MUTE_MS.h1 }, TS) },
    'ends premium': { may: ['an admin'], act: async (who, mate) => { await w.premium(mate); return C.endPremiumUpdate(sanction(who, mate), TS); } },
  };

  it.each(Object.keys(ACTS))('%s', async (what) => {
    const { act, may } = ACTS[what];
    const did: string[] = [];
    for (const [name, make] of Object.entries(PEOPLE)) {
      const [who, mate] = [await make(), await w.player('mate')];
      if ((await w.send(who, await act(who, mate))) === 'ok') did.push(name);
    }
    expect(did).toEqual(everybody.filter((x) => may.includes(x)));
  });
});
