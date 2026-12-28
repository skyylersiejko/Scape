// Priorities. Any node can carry one beside its value: a string of any length that
// val(), hasChildren() and $other don't show, and that everybody who reads the node
// downloads. lib/rules.mjs refuses them on every node that a client may write.
//
// The other suites try one on every row and field of chat, friends and moderation
// (bentRows). Here are the other ways to set one, and the rest of the rules file.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as K from '../../src/net/contract';
import * as C from '../../src/net/social-contract';
import { DB_EMU, TS, V, cast, hex64, newMid, presenceValue, seedMatch, uid } from './helpers';
import { openSocial, outcome, type Update, type Who, type World } from './social-world';

/** The update with a priority on one of its values: each row, each field of a row, each bare value. */
function withPriority(update: Update): Record<string, Update> {
  const isRow = (v: any) => v !== null && typeof v === 'object' && !('.sv' in v);
  const out: Record<string, Update> = {};
  for (const [path, value] of Object.entries(update)) {
    if (!isRow(value)) {
      out[path] = { ...update, [path]: { '.value': value, '.priority': 'x' } };
      continue;
    }
    for (const [what, p] of Object.entries({ 'a text': 'x', 'a number': 7 })) out[`${path}: ${what}`] = { ...update, [path]: { ...value, '.priority': p } };
    for (const f of Object.keys(value)) out[`${path}/${f}`] = { ...update, [path]: { ...value, [f]: { '.value': value[f], '.priority': 'x' } } };
  }
  return out;
}

describe.skipIf(!DB_EMU)('priorities', () => {
  let w: World;
  beforeAll(async () => {
    w = await openSocial('priority');
  });
  afterAll(() => w?.close());

  /** The node as it is stored, priorities included. */
  const stored = async (path: string) => (await fetch(`http://${DB_EMU}/${path}.json?ns=${w.s.ns}&format=export`, { headers: { Authorization: 'Bearer owner' } })).json();

  it('a row that its owner may write at any time takes none, however it is set', async () => {
    const who = w.guest();
    const path = C.prefsPath(who.uid);
    const row = who.db.ref(path);
    await w.takes(who, C.prefsUpdate(who.uid, true, false));
    await w.refuses(who, { 'on the row alone': { [`${path}/.priority`]: 'x' }, 'on the field alone': { [`${path}/frOff/.priority`]: 'x' } });
    const ways = {
      'setPriority() on the row': () => row.setPriority('x', () => {}),
      'setPriority() on the field': () => row.child('frOff').setPriority('x', () => {}),
      'setWithPriority()': () => row.setWithPriority({ frOff: false, onlyFriends: false }, 'x'),
      'a number': () => row.setWithPriority({ frOff: false, onlyFriends: false }, 1),
      'when the connection ends': () => row.onDisconnect().setWithPriority({ frOff: false, onlyFriends: false }, 'x'),
    };
    for (const [what, set] of Object.entries(ways)) expect([what, await outcome(set())]).toEqual([what, 'denied']);
    expect(await stored(path)).toEqual({ frOff: true, onlyFriends: false });
    expect(await outcome(row.setWithPriority({ frOff: false, onlyFriends: false }, null))).toBe('ok');
    expect(await stored(path)).toEqual({ frOff: false, onlyFriends: false });
  });

  it('nor does any row of the lobby, the queue, an account or a match', async () => {
    const guest = w.guest();
    const u = uid('new');
    const email = `${u}@test.invalid`;
    const account: Who = { uid: u, db: w.s.asAccount(u, { email }) };
    const { a, b } = cast();
    const mid = newMid();
    await seedMatch(w.s, mid, { a, b, stage: 'meta' });
    const acts: Array<[string, Who, Update]> = [
      ['presence', guest, { [K.presencePath(guest.uid)]: presenceValue(true) }],
      ['the casual queue', guest, { [K.queueEntryPath(guest.uid)]: { at: TS, v: V }, [`rate/${guest.uid}/q`]: { at: TS } }],
      ['a username', account, K.claimUsernameUpdate(u, u, TS, 'b3')],
      ['an inbox', account, K.inboxClaimUpdate(u, email)],
      ['presence in a match', { uid: a, db: w.s.as(a) }, { [K.matchPresencePath(mid, a)]: { on: true, at: TS } }],
      ['the setup of a match', { uid: a, db: w.s.as(a) }, { [K.commitPath(mid, a)]: { h: hex64('a seed'), at: TS } }],
    ];
    for (const [what, who, good] of acts) {
      const bent = withPriority(good);
      expect(Object.keys(bent).length, what).toBeGreaterThan(0);
      await w.refusesThenTakes(who, good, Object.fromEntries(Object.entries(bent).map(([k, v]) => [`${what}, ${k}`, v])));
    }
  });
});
