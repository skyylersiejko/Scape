// Claim keys: usernameKey() and emailKey() must give exactly what the rules'
// string expressions give, or an honest claim is refused. The expressions below
// are the rules' own text, run here as JavaScript. The rules' replace() replaces
// every occurrence, as JavaScript's replaceAll() does.
import { describe, expect, it } from 'vitest';
import {
  EMAIL_KEY_RE, RESERVED_USERNAMES, USERNAME_KEY_RE, emailKey, inboxPath, isPlainEmail, isUsername, usernameKey,
  usernamePath,
} from '../../src/net/contract';

/** Runs a rules expression over one string. */
const rule = (name: string, text: string): ((v: string) => string) =>
  new Function(name, `return ${text.replaceAll('.replace(', '.replaceAll(')};`) as (v: string) => string;

const FOLD = rule('n', `n.toLowerCase().replace('0', 'o').replace('1', 'l').replace('i', 'l').replace('rn', 'm').replace('vv', 'w')`);

const E = `email.toLowerCase().replace('@googlemail.com', '@gmail.com')`;
const EKEY = rule('email', `(${E}.endsWith('@gmail.com') ? ${E}.replace('@gmail.com', '').replace('.', '') + '@gmail,com' : ${E}.replace('.', ','))`);

describe('usernameKey', () => {
  it('equals the rules\' fold() on a corpus and on every short name made of lookalikes', () => {
    const corpus = [
      'Willow', 'WiIlow', 'w1ll0w', 'vvillow', 'VVILLOW', 'Admin', 'ADM1N', 'rnodern', 'modem', 'rrnn', 'vvv', 'vvvv', 'rnrn', 'r_n', 'v_v',
      'l1iI', '0oO0', 'Player_One', 'a_b', '___', 'ABCDEFGHIJKLMNOP', '0123456789', 'GuestHouse', 'undefined', 'nrnrnrnrnrnrnrnr',
    ];
    const letters = ['0', '1', 'i', 'L', 'o', 'r', 'n', 'v', 'W', '_'];
    for (const a of letters) for (const b of letters) for (const c of letters) for (const d of ['', ...letters]) corpus.push(a + b + c + d);
    for (const name of corpus) {
      const key = usernameKey(name);
      expect(key, name).toBe(FOLD(name));
      // Every key of a valid name is a valid path segment of at least two characters.
      expect(key, name).toMatch(USERNAME_KEY_RE);
      expect(key.length, name).toBeLessThanOrEqual(name.length);
    }
  });

  it('gives lookalikes one key, and different names different keys', () => {
    for (const same of [
      ['Willow', 'WiIlow', 'w1ll0w', 'vvillow', 'WILL0W'],
      ['modern', 'rnodern', 'rnodem', 'MODEM'],
      ['Bob', 'B0B', 'bob'],
    ]) {
      expect(new Set(same.map(usernameKey)).size, same.join()).toBe(1);
    }
    const different = ['Willow', 'Wilow', 'Willow_', 'modern', 'bob', 'bob2', 'b_ob'];
    expect(new Set(different.map(usernameKey)).size).toBe(different.length);
  });

  it('reserves the approved names, each with a key of its own', () => {
    expect([...RESERVED_USERNAMES].sort()).toEqual([
      'admin', 'administrator', 'bot', 'dev', 'everyone', 'friend', 'help', 'here', 'me', 'mod', 'moderator', 'null', 'official', 'opponent',
      'owner', 'player', 'root', 'scape', 'scapebot', 'server', 'staff', 'support', 'system', 'undefined', 'willow', 'you',
    ]);
    expect(new Set(RESERVED_USERNAMES.map(usernameKey)).size).toBe(RESERVED_USERNAMES.length);
    for (const name of RESERVED_USERNAMES) expect(usernamePath(usernameKey(name)), name).toMatch(/^usernames\/[a-z]+$/);
  });

  it("reserves the words the game shows in place of a player's name, and the names that look like them", () => {
    const reserved = new Set(RESERVED_USERNAMES.map(usernameKey));
    // "You" (the board, the match chat, the leaderboard), the lobby's "Me", the fallbacks "Opponent"
    // and "Friend", Willow's "WILLOW"; a name can't be "Me" (two letters), but "rne" looks like it.
    for (const name of ['You', 'YOU', 'Y0U', 'rne', 'RNE', 'Opponent', '0pp0nent', 'Friend', 'Frlend', 'FR1END', 'Bot', 'B0T']) {
      expect(isUsername(name) && reserved.has(usernameKey(name)), name).toBe(true);
    }
  });

  it('isUsername: 3 to 16 letters, digits or _, and nothing that looks like a guest', () => {
    for (const v of ['abc', 'A1b2_C3', '___', 'a'.repeat(16), '123', 'Gues', 'my_guest', 'Willow']) expect(isUsername(v), v).toBe(true);
    for (const v of ['', 'ab', 'a'.repeat(17), 'a b', 'a-b', 'Guest-1', 'Guest_1', 'GUEST', 'guesty', 'ümlaut', 'a\nb', 'abc\n', 1, null, undefined]) {
      expect(isUsername(v), String(v)).toBe(false);
    }
  });
});

describe('emailKey', () => {
  const corpus = [
    'ann@example.com', 'Ann.Smith@Example.com', 'ann-smith_1@mail.example.co.uk', 'a.n.n@gmail.com', 'ANN@GMAIL.COM', 'ann@googlemail.com',
    'A.N.N@GoogleMail.com', '...@gmail.com', 'gmail.com@example.org', 'x@notgmail.com', 'x@gmail.com.example.org',
    'x@googlemail.com.example.org', 'x@mygooglemail.com', 'x@gmail.co', 'contract-1@test.invalid', '0@0.0', 'a@b',
  ];

  it('equals the rules\' EKEY on a corpus, and is always a valid path segment', () => {
    for (const email of corpus) {
      expect(isPlainEmail(email), email).toBe(true);
      expect(emailKey(email), email).toBe(EKEY(email));
      if (email !== '...@gmail.com') {
        expect(emailKey(email), email).toMatch(EMAIL_KEY_RE);
        expect(inboxPath(emailKey(email)), email).toBe(`em/${emailKey(email)}`);
      }
    }
  });

  it('gives one inbox one key: Gmail ignores dots and letter case, and googlemail.com is gmail.com', () => {
    const gmail = ['ann.smith@gmail.com', 'AnnSmith@Gmail.com', 'a.n.n.s.m.i.t.h@googlemail.com', 'annsmith@GOOGLEMAIL.com'];
    expect([...new Set(gmail.map(emailKey))]).toEqual(['annsmith@gmail,com']);
    // Anywhere else a dot counts.
    expect(emailKey('ann.smith@example.com')).toBe('ann,smith@example,com');
    expect(emailKey('annsmith@example.com')).toBe('annsmith@example,com');
  });

  it('only plain addresses can claim an inbox', () => {
    for (const v of ['ann+scape@gmail.com', "o'hara@example.com", 'ann&bob@example.com', 'a,b@example.com', '"a b"@example.com', 'ann@', '@example.com', 'ann', 'ann@ex ample.com', 'ann@example.com\n', 'änn@example.com', '', null, 7]) {
      expect(isPlainEmail(v), String(v)).toBe(false);
    }
    // A comma can't be smuggled in to take somebody else's key.
    expect(emailKey('ann,smith@example.com')).toBe(emailKey('ann.smith@example.com'));
    expect(isPlainEmail('ann,smith@example.com')).toBe(false);
  });

  it('an address with no letters before @gmail.com has no valid key', () => {
    expect(() => inboxPath(emailKey('...@gmail.com'))).toThrow(/inbox key/);
  });
});
