// src/net/social-contract.ts: ring arithmetic, formats, paths and the exact
// multi-path updates of chat, friends, blocks, reports and moderation. The
// tables of docs/multiplayer/SOCIAL.md are checked in social-doc-sync.test.ts.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as C from '../../src/net/contract';
import * as S from '../../src/net/social-contract';
import type { LobbyHead, LobbyMessage, RateRows, ReportInput, Rings, ThreadHead, ThreadMessage } from '../../src/net/social-contract';

const TS = { '.sv': 'timestamp' }; // what firebase's serverTimestamp() returns
const MID = '-NtestMatch000000001';
const RID = '-NtestReport00000001';
const LOG = '-NtestLogEntry000001';
const DAY = 20_804; // 17 Dec 2026
const NOW = DAY * 86_400_000 + 3_600_000;
const SOCIAL_TS = fileURLToPath(new URL('../../src/net/social-contract.ts', import.meta.url));

/** Ids that would address another node, or no node, if a path took them. */
const BAD_UIDS = ['', 'a/b', '../x', 'a.b', 'a#b', 'a$b', 'a[b]', 'a b', 'willow_opponent', 'a'.repeat(129)];
const BAD_PUSH_IDS = ['', 'm1', `${MID}x`, MID.slice(1), '-NtestMatch00000000/', '-NtestMatch00000000.'];

type Update = Record<string, unknown>;

// ---------------------------------------------------------------------------
// A tiny database. One update replaces each of its paths whole and deletes the
// null ones, as RTDB does, with serverTimestamp() resolved to `now`.

class Db {
  private root: Record<string, unknown> = {};

  update(map: Update, now: number): void {
    for (const [path, value] of Object.entries(map)) {
      const keys = path.split('/');
      const last = keys.pop() as string;
      let node = this.root;
      for (const k of keys) node = (node[k] ??= {}) as Record<string, unknown>;
      if (value === null) delete node[last];
      else node[last] = resolve(value, now);
    }
  }

  get<T>(path: string): T | null {
    let node: unknown = this.root;
    for (const k of path.split('/')) node = (node as Record<string, unknown> | undefined)?.[k];
    return (node ?? null) as T | null;
  }
}

function resolve(value: unknown, now: number): unknown {
  if (value === TS) return now;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, now)]));
}

// ---------------------------------------------------------------------------
// One sample of every update builder, for the checks that hold for all of them.

const rates: RateRows = { chat: { at: 1, d: DAY, n: 4 }, dm: { at: 1, d: DAY - 1, n: 9, x: 'p9' } };
const me = 'p1';
const base = { by: me, rates, day: DAY };
const report = { ...base, id: RID, tgt: 'p2', why: 'abuse' as const };
const SAMPLES: Record<string, () => Update> = {
  lobbyPostUpdate: () => S.lobbyPostUpdate({ ...base, n: 'Alice', t: 'hello', head: { s: 6, d: DAY, dn: 2 } }, TS),
  dmUpdate: () => S.dmUpdate({ ...base, to: 'p2', t: 'hello', head: { s: 6 } }, TS),
  dmListedUpdate: () => S.dmListedUpdate({ ...base, to: 'p2', t: 'hello', head: { s: 6 }, n: 'Alice', toName: 'Bob' }, TS),
  dmFirstUpdate: () => S.dmFirstUpdate({ ...base, to: 'p2', t: 'hello', head: null, n: 'Alice', toName: 'Bob' }, TS),
  mchatUpdate: () => S.mchatUpdate({ ...base, mid: MID, t: ':gg:', head: { s: 6 } }, TS),
  requestUpdate: () => S.requestUpdate({ ...base, to: 'p2', n: 'Alice' }, TS),
  acceptUpdate: () => S.acceptUpdate(me, 'p2', TS),
  declineUpdate: () => S.declineUpdate(me, 'p2'),
  cancelUpdate: () => S.cancelUpdate(me, 'p2'),
  removeUpdate: () => S.removeUpdate(me, 'p2'),
  blockUpdate: () => S.blockUpdate({ ...base, uid: 'p2' }, TS),
  unblockUpdate: () => S.unblockUpdate(me, 'p2'),
  prefsUpdate: () => S.prefsUpdate(me, true, false),
  reportUpdate: () => S.reportUpdate({ ...report, k: 'lobby', s: 7, q: 'rude' }, TS),
  reportDoneUpdate: () => S.reportDoneUpdate(RID, me, 'acted', TS),
  muteUpdate: () => S.muteUpdate({ by: me, uid: 'p2', mu: NOW + S.MUTE_MS.h1, why: 'spam', log: LOG }, TS),
  unmuteUpdate: () => S.unmuteUpdate({ by: me, uid: 'p2', log: LOG }, TS),
  rbanUpdate: () => S.rbanUpdate({ by: me, uid: 'p2', until: S.SANCTION_FOREVER, why: 'alts', log: LOG }, TS),
  unrbanUpdate: () => S.unrbanUpdate({ by: me, uid: 'p2', log: LOG }, TS),
  premiumUpdate: () => S.premiumUpdate({ by: me, uid: 'p2', until: S.SANCTION_FOREVER, why: 'tester', log: LOG }, TS),
  endPremiumUpdate: () => S.endPremiumUpdate({ by: me, uid: 'p2', why: 'test over', log: LOG }, TS),
  deleteUpdate: () => S.deleteUpdate({ by: me, msg: { s: 7, by: 'p2', t: 'rude' } }, TS),
};

/** Posts one lobby message into `db` the way the client does: read the head and own rates, then update. */
function post(db: Db, by: string, t: string, now: number, rings: Rings, st = false): Update {
  const map = S.lobbyPostUpdate(
    {
      by,
      rates: db.get<RateRows>(S.ratesPath(by)),
      day: Math.floor(now / 86_400_000),
      n: `N_${by}`,
      t,
      head: db.get<LobbyHead>(S.lobbyHeadPath()) as LobbyHead,
      st,
    },
    TS,
    rings,
  );
  db.update(map, now);
  return map;
}

/** A database with the lobby's head seeded, as the owner does once from the console. */
function seededLobby(): Db {
  const db = new Db();
  db.update({ [S.lobbyHeadPath()]: { ...S.LOBBY_HEAD_SEED } }, 0);
  return db;
}

// ---------------------------------------------------------------------------

describe('rings', () => {
  it('have the approved sizes, and small ones for tests', () => {
    expect(S.RINGS).toEqual({ lobby: 500, dm: 100, mchat: 32 });
    expect(S.TEST_RINGS).toEqual({ lobby: 8, dm: 4, mchat: 4 });
    expect([S.LOBBY_RING, S.DM_RING, S.MCHAT_RING]).toEqual([500, 100, 32]);
    expect(Object.isFrozen(S.RINGS) && Object.isFrozen(S.TEST_RINGS)).toBe(true);
  });

  it.each([500, 100, 32, 8, 4, 1])('a ring of %i wraps to k0 at its size, then starts over', (size) => {
    expect(S.ringSlot(size, size)).toBe('k0');
    expect(S.ringSlot(size + 1, size)).toBe(size === 1 ? 'k0' : 'k1');
    expect(S.ringSlot(2 * size, size)).toBe('k0');
    if (size > 1) {
      expect(S.ringSlot(1, size)).toBe('k1');
      expect(S.ringSlot(size - 1, size)).toBe(`k${size - 1}`);
      expect(S.ringSlot(2 * size - 1, size)).toBe(`k${size - 1}`);
    }
    // Any `size` messages in a row fill every slot once, and each key is a slot key.
    const keys = Array.from({ length: size }, (_, i) => S.ringSlot(1_190 + i, size));
    expect(new Set(keys).size).toBe(size);
    for (const k of keys) expect(k).toMatch(S.SLOT_RE);
  });

  it('refuses numbers the rules never assign, and ring sizes without a slot key', () => {
    for (const s of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '7' as unknown as number]) {
      expect(() => S.ringSlot(s, 500), String(s)).toThrow(/bad message number/);
    }
    for (const size of [0, -1, 2.5, 1001, Number.NaN]) expect(() => S.ringSlot(1, size), String(size)).toThrow(/bad ring size/);
  });

  it('ringHolds is true exactly while the message has not been overwritten', () => {
    expect(S.ringHolds(1, 500, 500)).toBe(true);
    expect(S.ringHolds(1, 501, 500)).toBe(false); // 501 took its slot
    expect(S.ringHolds(2, 501, 500)).toBe(true);
    expect(S.ringHolds(501, 501, 500)).toBe(true);
    expect(S.ringHolds(502, 501, 500)).toBe(false); // not written yet
    expect(S.ringHolds(0, 0, 500)).toBe(false); // the seed is not a message
  });

  it.each([
    ['production', S.RINGS, 1_203],
    ['test', S.TEST_RINGS, 27],
  ] as const)('the %s lobby keeps exactly the newest messages, in order, over several wraps', (_name, rings, posts) => {
    const db = seededLobby();
    for (let i = 1; i <= posts; i++) {
      post(db, `p${i % 7}`, `message ${i}`, NOW + i * 1_000, rings);
      const head = db.get<LobbyHead>('chat/g/h') as LobbyHead;
      expect(head.s).toBe(i);
      // The head's message sits where the rules' 'k' + (s % size) points.
      expect(db.get<LobbyMessage>(`chat/g/m/k${i % rings.lobby}`)).toMatchObject({ s: i, t: `message ${i}`, at: head.at });
    }
    const kept = S.ringMessages<LobbyMessage>(db.get('chat/g/m'));
    expect(kept.map((m) => m.s)).toEqual(Array.from({ length: rings.lobby }, (_, i) => posts - rings.lobby + 1 + i));
    expect(kept.every((m) => S.ringHolds(m.s, posts, rings.lobby))).toBe(true);
    expect(S.ringHolds(kept[0].s - 1, posts, rings.lobby)).toBe(false);
  });

  it('an overwritten slot keeps nothing of the old message', () => {
    const db = seededLobby();
    post(db, 'mod1', 'staff words', NOW, S.TEST_RINGS, true);
    expect(db.get<LobbyMessage>('chat/g/m/k1')?.st).toBe(true);
    for (let i = 2; i <= 9; i++) post(db, 'p2', `m${i}`, NOW + i * 1_000, S.TEST_RINGS);
    expect(db.get<LobbyMessage>('chat/g/m/k1')).toEqual({ s: 9, by: 'p2', n: 'N_p2', t: 'm9', at: NOW + 9_000 });
  });

  it('ringMessages sorts by number, not by slot key, and drops what is not a message', () => {
    const at = 1;
    const raw = {
      k0: { s: 20, t: 'c', at },
      k10: { s: 10, t: 'a', at },
      k9: { s: 19, t: 'b', at },
      k3: null,
      k4: 'text',
      k5: { t: 'no number', at },
      k6: { s: '16', at },
      k1000: { s: 11, at },
      x1: { s: 12, at },
      '7': { s: 17, at },
    };
    expect(S.ringMessages<ThreadMessage>(raw).map((m) => m.t)).toEqual(['a', 'b', 'c']);
    for (const empty of [null, undefined, 'k1', 7]) expect(S.ringMessages(empty)).toEqual([]);
  });
});

describe('rate rows', () => {
  it('counts up within a UTC day and starts again at 1 on the next', () => {
    expect(S.rateStamp(null, DAY, TS)).toEqual({ at: TS, d: DAY, n: 1 });
    expect(S.rateStamp(undefined, DAY, TS)).toEqual({ at: TS, d: DAY, n: 1 });
    expect(S.rateStamp({ at: 5, d: DAY, n: 1 }, DAY, TS)).toEqual({ at: TS, d: DAY, n: 2 });
    expect(S.rateStamp({ at: 5, d: DAY, n: 200 }, DAY + 1, TS)).toEqual({ at: TS, d: DAY + 1, n: 1 });
    expect(S.rateStamp({ at: 5, d: DAY, n: 3, x: 'p9' }, DAY, TS, 'p2')).toEqual({ at: TS, d: DAY, n: 4, x: 'p2' });
    // An old target never survives into an act that has none.
    expect('x' in S.rateStamp({ at: 5, d: DAY, n: 3, x: 'p9' }, DAY, TS)).toBe(false);
  });

  it('each builder counts its own kind, whatever the other rows say', () => {
    const all: RateRows = Object.fromEntries(S.RATE_KINDS.map((k, i) => [k, { at: 1, d: DAY, n: 10 * (i + 1) }]));
    const p = { by: me, rates: all, day: DAY };
    const n = (u: Update, kind: string) => (u[`rate/${me}/${kind}`] as { n: number }).n;
    expect(n(S.lobbyPostUpdate({ ...p, n: 'A', t: 'x', head: S.LOBBY_HEAD_SEED }, TS), 'chat')).toBe(11);
    expect(n(S.mchatUpdate({ ...p, mid: MID, t: 'x', head: null }, TS), 'mchat')).toBe(21);
    expect(n(S.dmUpdate({ ...p, to: 'p2', t: 'x', head: null }, TS), 'dm')).toBe(31);
    const first = S.dmFirstUpdate({ ...p, to: 'p2', t: 'x', head: null, n: 'A', toName: 'B' }, TS);
    expect([n(first, 'dm'), n(first, 'dmn')]).toEqual([31, 41]);
    expect(n(S.requestUpdate({ ...p, to: 'p2', n: 'A' }, TS), 'fr')).toBe(51);
    expect(n(S.reportUpdate({ ...p, id: RID, tgt: 'p2', why: 'spam', k: 'player', mid: MID }, TS), 'rep')).toBe(61);
    expect(n(S.blockUpdate({ ...p, uid: 'p2' }, TS), 'blk')).toBe(71);
  });

  it('refuses a time where a day number belongs', () => {
    for (const day of [NOW, Math.floor(NOW / 1_000), 0, -1, DAY + 0.5, Number.NaN]) {
      expect(() => S.rateStamp(null, day, TS), String(day)).toThrow(/bad day number/);
      expect(() => S.blockUpdate({ by: me, rates: null, day, uid: 'p2' }, TS), String(day)).toThrow(/bad day number/);
    }
  });
});

describe('slow mode', () => {
  it('starts with the post after the soft limit and ends at 00:00 UTC', () => {
    const soft = 6;
    const db = seededLobby();
    const slow: boolean[] = [];
    for (let i = 1; i <= 8; i++) {
      slow.push(S.isSlowMode(db.get<LobbyHead>('chat/g/h') as LobbyHead, DAY, soft));
      post(db, `p${i}`, 'x', NOW + i * 1_000, S.TEST_RINGS);
    }
    // Posts 1 to 6 are the day's allowance; 7 and 8 wait the slow gap.
    expect(slow).toEqual([false, false, false, false, false, false, true, true]);
    const head = db.get<LobbyHead>('chat/g/h') as LobbyHead;
    expect(head).toMatchObject({ d: DAY, dn: 8 });
    expect(S.isSlowMode(head, DAY + 1, soft)).toBe(false);
    post(db, 'p1', 'good morning', NOW + 86_400_000, S.TEST_RINGS);
    expect(db.get<LobbyHead>('chat/g/h')).toMatchObject({ s: 9, d: DAY + 1, dn: 1 });
  });
});

describe('message text', () => {
  const ch = (code: number) => String.fromCharCode(code);
  const hex = (code: number) => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;

  it('is one line with something visible in it, in any script', () => {
    const fine = [
      'hi',
      ' hi ',
      'a',
      '.',
      ':gg:',
      '<img src=x onerror=alert(1)>',
      'x'.repeat(500),
      '\u{1f44d}', // an emoji: two UTF-16 units
      '\u{1f44d}\u{1f3fd}', // with a skin tone
      '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}', // a family, joined with U+200D
      '\u{1f3f3}\ufe0f\u200d\u{1f308}', // the rainbow flag
      'caf\u00e9 \u00f1 \u00fc', // accents as one character
      'cafe\u0301 n\u0303', // and as combining marks
      'Z\u0351\u036b\u0343a', // a stack of marks: refused by nothing here, trimmed when shown
      '\u0645\u064e\u0631\u0652\u062d\u064e\u0628\u064b\u0627', // Arabic with its vowel signs
      '\u05e9\u05dc\u05d5\u05dd', // Hebrew
      '\u3072\u3089\u304c\u306a \u30ab\u30ca', // kana
      '\uff76\uff85\uff01', // half-width kana, full-width "!"
      '\u65e5\u672c\u8a9e \ud55c\uad6d\uc5b4', // kanji, Hangul
      '\u0928\u092e\u0938\u094d\u0924\u0947', // Devanagari
    ];
    for (const t of fine) expect(S.isMessageText(t), JSON.stringify(t)).toBe(true);
    const lineEnds = ['\n', '\r', '\r\n', '\v', '\f', '\u0085', '\u2028', '\u2029'];
    const controls = ['\u0000', '\t', '\u001b', '\u007f', '\u009b', '\u202a', '\u202d', '\u202e'];
    for (const c of [...lineEnds, ...controls]) {
      for (const t of [`${c}a`, `a${c}b`, `a${c}`, c]) expect(S.isMessageText(t), JSON.stringify(t)).toBe(false);
    }
    const blank = ['', ' ', '   ', '\u00a0', '\u3000\u3000', '\u2003\u2009', '\u200b', '\u200d\u2060\ufeff', ' \u200e \u2066'];
    for (const t of blank) expect(S.isMessageText(t), JSON.stringify(t)).toBe(false);
    for (const t of ['x'.repeat(501), 7, null, undefined, ['a']]) expect(S.isMessageText(t), JSON.stringify(t)).toBe(false);
  });

  it('refuses the narrow space of formatted times, so clients make it a plain one first', () => {
    const pasted = `at 3:45${ch(0x202f)}PM`;
    expect(S.isMessageText(pasted)).toBe(false);
    expect(S.isMessageText(pasted.replaceAll(ch(0x202f), ' '))).toBe(true);
  });

  // The next two use code points written out here, not the exported ranges, so
  // that they notice when an edge moves.
  it('draws the line around the never-allowed characters at both ends of each range', () => {
    for (const code of [0x0000, 0x001f, 0x007f, 0x009f, 0x2027, 0x202f]) {
      for (const t of [`${ch(code)}ab`, `a${ch(code)}b`, `ab${ch(code)}`]) expect(S.isMessageText(t), hex(code)).toBe(false);
    }
    for (const code of [0x0020, 0x007e, 0x00a0, 0x2026, 0x2030]) {
      for (const t of [`${ch(code)}ab`, `a${ch(code)}b`, `ab${ch(code)}`]) expect(S.isMessageText(t), hex(code)).toBe(true);
    }
  });

  it('draws the line around the blank characters at both ends of each range', () => {
    const notEnough = [0x0020, 0x00a0, 0x1680, 0x2000, 0x2010, 0x205f, 0x2070, 0x3000, 0xfefe, 0xff00];
    for (const code of notEnough) {
      for (const t of [ch(code), ch(code).repeat(3), ` ${ch(code)} `]) expect(S.isMessageText(t), hex(code)).toBe(false);
      for (const t of [`a${ch(code)}`, `${ch(code)}a`]) expect(S.isMessageText(t), hex(code)).toBe(true);
    }
    const enough = [0x0021, 0x007e, 0x00a1, 0x167f, 0x1681, 0x1fff, 0x2011, 0x2026, 0x2030, 0x205e, 0x2071, 0x2fff, 0x3001, 0xfefd, 0xff01];
    for (const code of enough) expect(S.isMessageText(ch(code)), hex(code)).toBe(true);
  });

  it('follows the exported ranges for every UTF-16 unit', () => {
    const within = (ranges: readonly S.CodeRange[], code: number) => ranges.some(([first, last]) => code >= first && code <= last);
    const wrong: string[] = [];
    for (let code = 0; code <= 0xffff; code++) {
      if (S.TEXT_RE.test(`a${ch(code)}b`) === within(S.TEXT_NEVER_RANGES, code)) wrong.push(`${hex(code)} in a text`);
      if (S.TEXT_RE.test(ch(code)) === within(S.TEXT_BLANK_RANGES, code)) wrong.push(`${hex(code)} alone`);
    }
    expect(wrong).toEqual([]);
  });

  it('has range ends that a rules regex can take', () => {
    for (const [first, last] of [...S.TEXT_NEVER_RANGES, ...S.TEXT_BLANK_RANGES]) {
      expect(first, hex(first)).toBeLessThanOrEqual(last);
      for (const code of [first, last]) {
        // A line end ends the literal, the parser drops format characters, and
        // ] [ \ ^ - / mean something inside a class.
        expect(ch(code), hex(code)).not.toMatch(/[\n\r\p{Zl}\p{Zp}\p{Cf}\]\[\\^\-/]/u);
      }
    }
  });

  it('takes the /config length, counted in UTF-16 units, and never goes past the hard ceiling', () => {
    expect(S.isMessageText('x'.repeat(140), 140)).toBe(true);
    expect(S.isMessageText('x'.repeat(141), 140)).toBe(false);
    expect(S.isMessageText('👍'.repeat(70), 140)).toBe(true);
    expect(S.isMessageText(`${'👍'.repeat(70)}x`, 140)).toBe(false);
    expect(S.isMessageText('x'.repeat(501), 10_000)).toBe(false);
  });

  it('is checked by every builder that sends a message', () => {
    for (const t of ['', '  ', 'two\nlines', 'x'.repeat(501), undefined as unknown as string]) {
      expect(() => S.lobbyPostUpdate({ ...base, n: 'A', t, head: S.LOBBY_HEAD_SEED }, TS)).toThrow(/one line/);
      expect(() => S.dmUpdate({ ...base, to: 'p2', t, head: null }, TS)).toThrow(/one line/);
      expect(() => S.mchatUpdate({ ...base, mid: MID, t, head: null }, TS)).toThrow(/one line/);
    }
  });

  it('is quoted as it is stored, even when it would not be accepted today', () => {
    const odd = 'an old rule\nlet this through';
    expect(S.isMessageText(odd)).toBe(false);
    const quote = (k: 'lobby' | 'dm') => (S.reportUpdate({ ...report, k, s: 1, q: odd }, TS)[`mod/reports/${RID}`] as { q: string }).q;
    expect([quote('lobby'), quote('dm')]).toEqual([odd, odd]);
    expect((S.reportUpdate({ ...report, k: 'mchat', mid: MID, s: 1, q: odd }, TS)[`mod/reports/${RID}`] as { q: string }).q).toBe(odd);
    expect(S.deleteUpdate({ by: me, msg: { s: 7, by: 'p2', t: odd } }, TS)['mod/log/g7']).toMatchObject({ q: odd });
    const longest = 'x'.repeat(500);
    expect(S.deleteUpdate({ by: me, msg: { s: 7, by: 'p2', t: longest } }, TS)['mod/log/g7']).toMatchObject({ q: longest });
    for (const q of ['', 'x'.repeat(501), undefined as unknown as string]) {
      expect(() => S.reportUpdate({ ...report, k: 'dm', s: 1, q }, TS)).toThrow(/stored text/);
      expect(() => S.deleteUpdate({ by: me, msg: { s: 7, by: 'p2', t: q } }, TS)).toThrow(/stored text/);
    }
  });
});

describe('emotes', () => {
  it('are stored as :word: and read back', () => {
    expect([...S.EMOTES]).toEqual(['gg', 'gl', 'hf', 'wp', 'hi', 'ty', 'sorry', 'oops', 'nice', 'wow', 'hmm', 'ouch']);
    for (const e of S.EMOTES) {
      expect(S.emoteText(e)).toBe(`:${e}:`);
      expect(S.parseEmote(`:${e}:`)).toBe(e);
      expect(S.isMessageText(S.emoteText(e), 140)).toBe(true);
    }
    for (const t of ['gg', ':GG:', ':gg', 'gg:', ':gg: ', ':gg::gl:', ':lol:', '::', '', 1, null]) expect(S.parseEmote(t), String(t)).toBeNull();
    expect(() => S.emoteText('lol' as S.Emote)).toThrow(/bad emote/);
  });
});

describe('DM threads', () => {
  it('order the pair as JavaScript compares strings: digits, then A-Z, then a-z', () => {
    expect(S.dmPair('alice', 'Bob')).toEqual({ lo: 'Bob', hi: 'alice' }); // not alphabetical
    expect(S.dmPair('Zed', 'abe')).toEqual({ lo: 'Zed', hi: 'abe' });
    expect(S.dmPair('9z', 'A1')).toEqual({ lo: '9z', hi: 'A1' });
    expect(S.dmPair('p10', 'p9')).toEqual({ lo: 'p10', hi: 'p9' });
    expect(S.dmPair('abc', 'ab')).toEqual({ lo: 'ab', hi: 'abc' });
    expect(S.dmPair('aB', 'aa')).toEqual({ lo: 'aB', hi: 'aa' });
  });

  it('are one thread per pair, whoever asks', () => {
    const uids = ['p1', 'p10', 'p2', 'Ann', 'ann', '7up', 'zz', 'ZZ', 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7b'];
    for (const u of uids) {
      for (const v of uids) {
        if (u === v) continue;
        const { lo, hi } = S.dmPair(u, v);
        // Code units, left to right, the shorter one first on a tie.
        const i = [...lo].findIndex((c, k) => c !== hi[k]);
        expect(i === -1 ? lo.length < hi.length : lo.charCodeAt(i) < (hi.charCodeAt(i) || 0), `${lo}/${hi}`).toBe(true);
        expect(S.dmPath(u, v)).toBe(`dm/${lo}/${hi}`);
        expect(S.dmPath(v, u)).toBe(S.dmPath(u, v));
      }
    }
    expect(() => S.dmPair('p1', 'p1')).toThrow(/yourself/);
    expect(() => S.dmPath('p1', 'a/b')).toThrow(/bad uid/);
  });

  it('keep one sequence for both writers, across the wrap', () => {
    const db = new Db();
    const rings = S.TEST_RINGS;
    for (let i = 1; i <= 11; i++) {
      const [from, to] = i % 3 === 0 ? ['Bob', 'alice'] : ['alice', 'Bob'];
      const head = db.get<ThreadHead>(S.dmHeadPath(from, to));
      db.update(S.dmUpdate({ by: from, rates: db.get(S.ratesPath(from)), day: DAY, to, t: `m${i}`, head }, TS, rings), NOW + i);
    }
    expect(db.get('dm/Bob/alice/h')).toEqual({ s: 11, by: 'alice', at: NOW + 11 });
    expect(S.ringMessages<ThreadMessage>(db.get('dm/Bob/alice/m')).map((m) => `${m.s}${m.by}`)).toEqual(['8alice', '9Bob', '10alice', '11alice']);
    expect(db.get('dm/alice')).toBeNull();
    expect(db.get('rate/alice/dm')).toEqual({ at: NOW + 11, d: DAY, n: 8, x: 'Bob' });
    expect(db.get('rate/Bob/dm')).toEqual({ at: NOW + 9, d: DAY, n: 3, x: 'alice' });
  });
});

describe('paths', () => {
  it('builds every path from the root', () => {
    expect(S.ratesPath('p1')).toBe('rate/p1');
    expect(S.ratePath('p1', 'mchat')).toBe('rate/p1/mchat');
    expect(S.lobbyHeadPath()).toBe('chat/g/h');
    expect(S.lobbyMessagesPath()).toBe('chat/g/m');
    expect(S.lobbyMessagePath(500)).toBe('chat/g/m/k0');
    expect(S.lobbyMessagePath(501)).toBe('chat/g/m/k1');
    expect(S.lobbyMessagePath(501, S.TEST_RINGS)).toBe('chat/g/m/k5');
    expect(S.mchatPath(MID)).toBe(`mchat/${MID}`);
    expect(S.mchatHeadPath(MID)).toBe(`mchat/${MID}/h`);
    expect(S.mchatMessagesPath(MID)).toBe(`mchat/${MID}/m`);
    expect(S.mchatMessagePath(MID, 33)).toBe(`mchat/${MID}/m/k1`);
    expect(S.dmHeadPath('p2', 'p1')).toBe('dm/p1/p2/h');
    expect(S.dmMessagesPath('p2', 'p1')).toBe('dm/p1/p2/m');
    expect(S.dmMessagePath('p2', 'p1', 100)).toBe('dm/p1/p2/m/k0');
    expect(S.friendsPath('p1')).toBe('friends/p1');
    expect(S.friendPath('p1', 'p2')).toBe('friends/p1/p2');
    expect(S.requestsPath('p1')).toBe('freq/p1');
    expect(S.requestPath('p2', 'p1')).toBe('freq/p2/p1'); // to, from
    expect(S.blocksPath('p1')).toBe('blocks/p1');
    expect(S.blockPath('p1', 'p2')).toBe('blocks/p1/p2');
    expect(S.prefsPath('p1')).toBe('prefs/p1');
    expect(S.mutePath('p1')).toBe('mod/s/p1');
    expect(S.rankedBanPath('p1')).toBe('mod/rb/p1');
    expect(S.reportPath(RID)).toBe(`mod/reports/${RID}`);
    expect(S.reportDonePath(RID)).toBe(`mod/reports/${RID}/done`);
    expect(S.modLogPath(LOG)).toBe(`mod/log/${LOG}`);
    expect(S.modLogPath(S.delLogId(512))).toBe('mod/log/g512');
    expect(S.adminPath('p1')).toBe('admins/p1');
    expect(S.modPath('p1')).toBe('mods/p1');
  });

  it('throws on malformed ids instead of addressing another node', () => {
    const byUid: Array<(uid: string) => unknown> = [
      S.ratesPath,
      (u) => S.ratePath(u, 'chat'),
      (u) => S.dmPath(u, 'p1'),
      (u) => S.dmHeadPath('p1', u),
      (u) => S.dmMessagePath('p1', u, 1),
      S.friendsPath,
      (u) => S.friendPath('p1', u),
      (u) => S.friendPath(u, 'p1'),
      S.requestsPath,
      (u) => S.requestPath('p1', u),
      S.blocksPath,
      (u) => S.blockPath('p1', u),
      S.prefsPath,
      S.mutePath,
      S.rankedBanPath,
      S.adminPath,
      S.modPath,
    ];
    for (const f of byUid) {
      for (const uid of [...BAD_UIDS, undefined, null, 7] as string[]) expect(() => f(uid), String(uid)).toThrow(/bad uid/);
    }
    for (const id of [...BAD_PUSH_IDS, undefined, null, 7] as string[]) {
      for (const f of [S.mchatPath, S.mchatHeadPath, S.mchatMessagesPath, (m: string) => S.mchatMessagePath(m, 1)]) {
        expect(() => f(id), String(id)).toThrow(/bad match id/);
      }
      for (const f of [S.reportPath, S.reportDonePath]) expect(() => f(id), String(id)).toThrow(/bad report id/);
      expect(() => S.modLogPath(id), String(id)).toThrow(/bad log id/);
    }
    for (const kind of ['', 'chatx', 'CHAT', 'rk', '../chat']) expect(() => S.ratePath('p1', kind as S.RateKind), kind).toThrow(/bad rate kind/);
    for (const s of [0, -1, 2.5]) {
      expect(() => S.lobbyMessagePath(s), String(s)).toThrow(/bad message number/);
      expect(() => S.dmMessagePath('p1', 'p2', s), String(s)).toThrow(/bad message number/);
      expect(() => S.mchatMessagePath(MID, s), String(s)).toThrow(/bad message number/);
    }
  });

  it('keeps the log ids of deletions apart from all others', () => {
    for (const id of ['g0', 'g01', 'g', 'g-1', 'g1x', 'G12']) expect(() => S.modLogPath(id), id).toThrow(/bad log id/);
    // A push id that begins with g could take the id of a later deletion.
    const squat = 'g1234567890123456789';
    expect(squat).toHaveLength(20);
    expect(() => S.modLogPath(squat)).toThrow(/bad log id/);
    for (const log of [squat, 'g7']) {
      expect(() => S.muteUpdate({ by: me, uid: 'p2', mu: S.SANCTION_FOREVER, why: 'x', log }, TS), log).toThrow(/bad log id/);
      expect(() => S.rbanUpdate({ by: me, uid: 'p2', until: S.SANCTION_FOREVER, why: 'x', log }, TS), log).toThrow(/bad log id/);
    }
  });
});

describe('every update', () => {
  it('has a sample here', () => {
    const builders = Object.entries(S).filter(([k, v]) => k.endsWith('Update') && typeof v === 'function');
    expect(Object.keys(SAMPLES).sort()).toEqual(builders.map(([k]) => k).sort());
  });

  it.each(Object.keys(SAMPLES))('%s is one valid multi-path update', (name) => {
    const map = SAMPLES[name]();
    const paths = Object.keys(map);
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) {
      expect(p, p).toMatch(/^[^/.#$[\]\s]+(\/[^/.#$[\]\s]+)*$/); // no empty or illegal key
      // The SDK refuses an update where one path lies inside another.
      for (const q of paths) if (q !== p) expect(q.startsWith(`${p}/`), `${p} contains ${q}`).toBe(false);
    }
    const leaves: Array<[string, unknown]> = [];
    const walk = (v: unknown, at: string) => {
      if (v === TS || v === null || typeof v !== 'object') leaves.push([at, v]);
      else for (const [k, x] of Object.entries(v)) walk(x, `${at}/${k}`);
    };
    for (const p of paths) walk(map[p], p);
    for (const [at, v] of leaves) {
      expect(v, at).not.toBeUndefined();
      if (at.endsWith('/at')) expect(v, at).toBe(TS); // no client clock, ever
    }
    // The inputs are only read: the same call gives an equal, separate map.
    expect(SAMPLES[name]()).toEqual(map);
    expect(SAMPLES[name]()).not.toBe(map);
  });
});

describe('chat updates', () => {
  it('lobbyPostUpdate: head, slot and chat stamp', () => {
    expect(SAMPLES.lobbyPostUpdate()).toEqual({
      'chat/g/h': { s: 7, at: TS, d: DAY, dn: 3 },
      'chat/g/m/k7': { s: 7, by: 'p1', n: 'Alice', t: 'hello', at: TS },
      'rate/p1/chat': { at: TS, d: DAY, n: 5 },
    });
  });

  it('lobbyPostUpdate: the first post ever, the first of a day, the wrap and the staff badge', () => {
    const first = S.lobbyPostUpdate({ by: me, rates: null, day: DAY, n: 'A', t: 'x', head: S.LOBBY_HEAD_SEED }, TS);
    expect(first['chat/g/h']).toEqual({ s: 1, at: TS, d: DAY, dn: 1 });
    expect(first['rate/p1/chat']).toEqual({ at: TS, d: DAY, n: 1 });
    const next = S.lobbyPostUpdate({ ...base, n: 'A', t: 'x', head: { s: 499, d: DAY - 1, dn: 1_200 }, st: true }, TS);
    expect(next['chat/g/h']).toEqual({ s: 500, at: TS, d: DAY, dn: 1 });
    expect(next['chat/g/m/k0']).toEqual({ s: 500, by: 'p1', n: 'A', t: 'x', at: TS, st: true });
    const test = S.lobbyPostUpdate({ ...base, n: 'A', t: 'x', head: { s: 499, d: DAY, dn: 1 }, st: false }, TS, S.TEST_RINGS);
    expect(Object.keys(test)).toEqual(['chat/g/h', 'chat/g/m/k4', 'rate/p1/chat']);
    expect('st' in (test['chat/g/m/k4'] as object)).toBe(false);
  });

  it('lobbyPostUpdate: needs a seeded head and a username', () => {
    expect(() => S.lobbyPostUpdate({ ...base, n: 'A', t: 'x', head: null as unknown as LobbyHead }, TS)).toThrow(/no head/);
    expect(() => S.lobbyPostUpdate({ ...base, n: 'A', t: 'x', head: { s: -1, d: 0, dn: 0 } }, TS)).toThrow(/bad message number/);
    for (const n of ['', undefined as unknown as string]) {
      expect(() => S.lobbyPostUpdate({ ...base, n, t: 'x', head: S.LOBBY_HEAD_SEED }, TS)).toThrow(/username/);
      expect(() => S.requestUpdate({ ...base, to: 'p2', n }, TS)).toThrow(/username/);
    }
  });

  it('dmUpdate: the pair has one head and one ring, and the stamp names the partner', () => {
    const want = (by: string, to: string) => ({
      'dm/Bob/alice/h': { s: 1, by, at: TS },
      'dm/Bob/alice/m/k1': { s: 1, by, t: 'hi', at: TS },
      [`rate/${by}/dm`]: { at: TS, d: DAY, n: 1, x: to },
    });
    const send = (by: string, to: string) => S.dmUpdate({ by, rates: null, day: DAY, to, t: 'hi', head: null }, TS);
    expect(send('alice', 'Bob')).toEqual(want('alice', 'Bob'));
    expect(send('Bob', 'alice')).toEqual(want('Bob', 'alice'));
    const wrap = S.dmUpdate({ ...base, to: 'p2', t: 'hi', head: { s: 99 } }, TS);
    expect(Object.keys(wrap)).toEqual(['dm/p1/p2/h', 'dm/p1/p2/m/k0', 'rate/p1/dm']);
    expect(() => S.dmUpdate({ ...base, to: 'p1', t: 'hi', head: null }, TS)).toThrow(/yourself/);
  });

  it('mchatUpdate: text or an emote, and the stamp names the match', () => {
    expect(S.mchatUpdate({ ...base, mid: MID, t: S.emoteText('gg'), head: { s: 31 } }, TS)).toEqual({
      [`mchat/${MID}/h`]: { s: 32, by: 'p1', at: TS },
      [`mchat/${MID}/m/k0`]: { s: 32, by: 'p1', t: ':gg:', at: TS },
      'rate/p1/mchat': { at: TS, d: DAY, n: 1, x: MID },
    });
    expect(S.mchatUpdate({ ...base, mid: MID, t: 'good luck', head: null }, TS)[`mchat/${MID}/m/k1`]).toEqual({
      s: 1,
      by: 'p1',
      t: 'good luck',
      at: TS,
    });
  });
});

describe('friends and blocks', () => {
  it('request, accept, decline, cancel and remove: exact maps', () => {
    expect(S.requestUpdate({ ...base, to: 'p2', n: 'Alice' }, TS)).toEqual({
      'freq/p2/p1': { at: TS, n: 'Alice' },
      'rate/p1/fr': { at: TS, d: DAY, n: 1, x: 'p2' },
    });
    expect(S.acceptUpdate('p2', 'p1', TS)).toEqual({
      'friends/p2/p1': { at: TS },
      'friends/p1/p2': { at: TS },
      'freq/p2/p1': null,
      'freq/p1/p2': null,
    });
    expect(S.declineUpdate('p2', 'p1')).toEqual({ 'freq/p2/p1': null });
    expect(S.cancelUpdate('p1', 'p2')).toEqual({ 'freq/p2/p1': null });
    expect(S.removeUpdate('p1', 'p2')).toEqual({ 'friends/p1/p2': null, 'friends/p2/p1': null });
  });

  it('block also ends the friendship and both requests; unblock brings nothing back', () => {
    expect(S.blockUpdate({ ...base, uid: 'p2' }, TS)).toEqual({
      'blocks/p1/p2': { at: TS },
      'friends/p1/p2': null,
      'friends/p2/p1': null,
      'freq/p1/p2': null,
      'freq/p2/p1': null,
      'rate/p1/blk': { at: TS, d: DAY, n: 1, x: 'p2' },
    });
    expect(S.unblockUpdate('p1', 'p2')).toEqual({ 'blocks/p1/p2': null });
  });

  it('prefsUpdate writes the whole preference', () => {
    expect(S.prefsUpdate('p1', true, false)).toEqual({ 'prefs/p1': { frOff: true, onlyFriends: false } });
    expect(S.prefsUpdate('p1', false, true)).toEqual({ 'prefs/p1': { frOff: false, onlyFriends: true } });
    for (const v of [undefined, null, 0, 'true']) {
      expect(() => S.prefsUpdate('p1', v as unknown as boolean, false), String(v)).toThrow(/true or false/);
      expect(() => S.prefsUpdate('p1', false, v as unknown as boolean), String(v)).toThrow(/true or false/);
    }
  });

  it('a DM to a player who is no friend writes both rows of the list, and a new chat stamps dmn', () => {
    const p = { by: 'p1', rates: null, day: DAY, to: 'p2', t: 'hi', head: { s: 6 }, n: 'Ann', toName: 'Ben' };
    const message = S.dmUpdate(p, TS);
    expect(S.dmListedUpdate(p, TS)).toEqual({
      ...message,
      'dml/p1/p2': { s: 7, by: 'p1', n: 'Ben', at: TS },
      'dml/p2/p1': { s: 7, by: 'p1', n: 'Ann', at: TS },
    });
    expect(S.dmFirstUpdate(p, TS)).toEqual({ ...S.dmListedUpdate(p, TS), 'rate/p1/dmn': { at: TS, d: DAY, n: 1, x: 'p2' } });
    expect(() => S.dmListedUpdate({ ...p, toName: '' }, TS)).toThrow(/username/);
    expect(() => S.dmFirstUpdate({ ...p, n: '' }, TS)).toThrow(/username/);
    expect(() => S.dmListRowPath('p1', 'p1')).toThrow(/yourself/);
  });

  it('plays a friendship from request to block without leaving half of anything', () => {
    const db = new Db();
    const pair = () => [db.get('friends/ann/Ben'), db.get('friends/Ben/ann')].map((v) => v !== null);
    const pending = () => [db.get('freq/ann/Ben'), db.get('freq/Ben/ann')].map((v) => v !== null);
    const rows = (u: string) => db.get<RateRows>(S.ratesPath(u));
    // Both ask each other before either answer arrives.
    db.update(S.requestUpdate({ by: 'ann', rates: rows('ann'), day: DAY, to: 'Ben', n: 'ann' }, TS), NOW);
    db.update(S.requestUpdate({ by: 'Ben', rates: rows('Ben'), day: DAY, to: 'ann', n: 'Ben' }, TS), NOW + 1);
    expect(pending()).toEqual([true, true]);
    db.update(S.acceptUpdate('Ben', 'ann', TS), NOW + 2);
    expect([pair(), pending()]).toEqual([[true, true], [false, false]]);
    db.update(S.removeUpdate('ann', 'Ben'), NOW + 3);
    expect([pair(), pending()]).toEqual([[false, false], [false, false]]);
    db.update(S.requestUpdate({ by: 'ann', rates: rows('ann'), day: DAY, to: 'Ben', n: 'ann' }, TS), NOW + 4);
    db.update(S.acceptUpdate('Ben', 'ann', TS), NOW + 5);
    db.update(S.blockUpdate({ by: 'Ben', rates: rows('Ben'), day: DAY, uid: 'ann' }, TS), NOW + 6);
    expect([pair(), pending()]).toEqual([[false, false], [false, false]]);
    expect(db.get('blocks/Ben/ann')).toEqual({ at: NOW + 6 });
    expect(db.get('rate/ann/fr')).toEqual({ at: NOW + 4, d: DAY, n: 2, x: 'Ben' });
    db.update(S.unblockUpdate('Ben', 'ann'), NOW + 7);
    expect([db.get('blocks/Ben/ann'), pair()]).toEqual([null, [false, false]]);
  });

  it('nobody befriends, blocks or reports themselves', () => {
    const self: Array<() => unknown> = [
      () => S.requestUpdate({ ...base, to: me, n: 'A' }, TS),
      () => S.acceptUpdate(me, me, TS),
      () => S.declineUpdate(me, me),
      () => S.cancelUpdate(me, me),
      () => S.removeUpdate(me, me),
      () => S.blockUpdate({ ...base, uid: me }, TS),
      () => S.unblockUpdate(me, me),
      () => S.reportUpdate({ ...report, tgt: me, k: 'player', mid: MID }, TS),
      () => S.muteUpdate({ by: me, uid: me, mu: S.SANCTION_FOREVER, why: 'x', log: LOG }, TS),
      () => S.unmuteUpdate({ by: me, uid: me, log: LOG }, TS),
      () => S.rbanUpdate({ by: me, uid: me, until: S.SANCTION_FOREVER, why: 'x', log: LOG }, TS),
    ];
    for (const f of self) expect(f, String(f)).toThrow(/yourself/);
  });
});

describe('reports', () => {
  const stamp = { 'rate/p1/rep': { at: TS, d: DAY, n: 1, x: RID } };
  const core = { by: 'p1', tgt: 'p2', why: 'abuse', at: TS };
  const file = (p: Record<string, unknown>, rings?: Rings) => S.reportUpdate({ ...report, ...p } as ReportInput, TS, rings);

  it('quote a lobby message, a DM and an in-match message from the slot the rules look in', () => {
    expect(file({ k: 'lobby', s: 512, q: 'rude' })).toEqual({
      [`mod/reports/${RID}`]: { ...core, k: 'lobby', slot: 'k12', s: 512, q: 'rude' },
      ...stamp,
    });
    expect(file({ k: 'dm', s: 112, q: 'rude' })).toEqual({
      [`mod/reports/${RID}`]: { ...core, k: 'dm', lo: 'p1', hi: 'p2', slot: 'k12', s: 112, q: 'rude' },
      ...stamp,
    });
    expect(file({ k: 'mchat', mid: MID, s: 33, q: 'rude' })).toEqual({
      [`mod/reports/${RID}`]: { ...core, k: 'mchat', mid: MID, slot: 'k1', s: 33, q: 'rude' },
      ...stamp,
    });
    expect((file({ k: 'lobby', s: 9, q: 'rude' }, S.TEST_RINGS)[`mod/reports/${RID}`] as { slot: string }).slot).toBe('k1');
  });

  it('name a username or a match', () => {
    expect(file({ k: 'name', why: 'name', q: 'Rude_Name' })).toEqual({
      [`mod/reports/${RID}`]: { ...core, why: 'name', k: 'name', q: 'Rude_Name' },
      ...stamp,
    });
    expect(file({ k: 'player', why: 'cheat', mid: MID, note: 'moved twice' })).toEqual({
      [`mod/reports/${RID}`]: { ...core, why: 'cheat', k: 'player', mid: MID, note: 'moved twice' },
      ...stamp,
    });
  });

  it('carry exactly the evidence fields of their kind', () => {
    const inputs: Record<S.ReportKind, Record<string, unknown>> = {
      lobby: { s: 7, q: 'x' },
      dm: { s: 7, q: 'x' },
      mchat: { mid: MID, s: 7, q: 'x' },
      name: { q: 'x' },
      player: { mid: MID },
    };
    for (const k of S.REPORT_KINDS) {
      // Fields of another kind are left out even when a careless caller passes them.
      const value = file({ ...inputs.mchat, ...inputs[k], k })[`mod/reports/${RID}`] as Record<string, unknown>;
      const evidence = Object.keys(value).filter((f) => !['by', 'k', 'tgt', 'why', 'at'].includes(f));
      expect(evidence.sort(), k).toEqual([...S.REPORT_FIELDS[k]].sort());
    }
  });

  it('refuse unknown kinds, reasons, long notes and bad ids; an empty note is left out', () => {
    expect(() => file({ k: 'post', s: 1, q: 'x' })).toThrow(/bad report kind/);
    expect(() => file({ k: 'player', mid: MID, why: 'bored' })).toThrow(/bad report reason/);
    expect(() => file({ k: 'player', mid: MID, note: 'x'.repeat(201) })).toThrow(/at most 200/);
    expect('note' in (file({ k: 'player', mid: MID, note: '' })[`mod/reports/${RID}`] as object)).toBe(false);
    for (const id of BAD_PUSH_IDS) {
      expect(() => file({ k: 'player', mid: MID, id }), id).toThrow(/bad report id/);
      expect(() => file({ k: 'player', mid: id }), id).toThrow(/bad match id/);
      expect(() => file({ k: 'mchat', mid: id, s: 1, q: 'x' }), id).toThrow(/bad match id/);
      expect(() => S.reportDoneUpdate(id, me, 'acted', TS), id).toThrow(/bad report id/);
    }
    for (const s of [0, -1, 1.5]) expect(() => file({ k: 'lobby', s, q: 'x' }), String(s)).toThrow(/bad message number/);
  });

  it('are closed once by staff', () => {
    expect(S.reportDoneUpdate(RID, 'mod1', 'dismissed', TS)).toEqual({ [`mod/reports/${RID}/done`]: { by: 'mod1', r: 'dismissed', at: TS } });
    expect(() => S.reportDoneUpdate(RID, 'mod1', 'ignored' as S.ReportResult, TS)).toThrow(/bad report result/);
  });
});

describe('staff acts', () => {
  it('mute and ranked ban: the sanction and its log entry name each other', () => {
    const mu = NOW + S.MUTE_MS.h24;
    expect(S.muteUpdate({ by: 'mod1', uid: 'p2', mu, why: 'spam in the lobby', log: LOG }, TS)).toEqual({
      'mod/s/p2': { mu, why: 'spam in the lobby', at: TS, log: LOG },
      [`mod/log/${LOG}`]: { by: 'mod1', act: 'mute', tgt: 'p2', mu, why: 'spam in the lobby', at: TS },
    });
    expect(S.rbanUpdate({ by: 'boss', uid: 'p2', until: S.SANCTION_FOREVER, why: 'farming alts', log: LOG }, TS)).toEqual({
      'mod/rb/p2': { until: S.SANCTION_FOREVER, why: 'farming alts', at: TS, log: LOG },
      [`mod/log/${LOG}`]: { by: 'boss', act: 'rban', tgt: 'p2', until: S.SANCTION_FOREVER, why: 'farming alts', at: TS },
    });
  });

  it('lifting one writes the server time as its end, on both sides', () => {
    expect(S.unmuteUpdate({ by: 'mod1', uid: 'p2', log: LOG }, TS)).toEqual({
      'mod/s/p2': { mu: TS, why: '', at: TS, log: LOG },
      [`mod/log/${LOG}`]: { by: 'mod1', act: 'unmute', tgt: 'p2', mu: TS, why: '', at: TS },
    });
    expect(S.unrbanUpdate({ by: 'boss', uid: 'p2', why: 'appeal accepted', log: LOG }, TS)).toEqual({
      'mod/rb/p2': { until: TS, why: 'appeal accepted', at: TS, log: LOG },
      [`mod/log/${LOG}`]: { by: 'boss', act: 'rban', tgt: 'p2', until: TS, why: 'appeal accepted', at: TS },
    });
  });

  it('a new sanction needs a reason and an end time, not a length', () => {
    const mute = (p: object) => () => S.muteUpdate({ by: me, uid: 'p2', mu: NOW, why: 'x', log: LOG, ...p }, TS);
    const rban = (p: object) => () => S.rbanUpdate({ by: me, uid: 'p2', until: NOW, why: 'x', log: LOG, ...p }, TS);
    for (const why of ['', '   ', undefined]) {
      expect(mute({ why })).toThrow(/reason/);
      expect(rban({ why })).toThrow(/reason/);
    }
    expect(mute({ why: 'x'.repeat(201) })).toThrow(/at most 200/);
    expect(() => S.unmuteUpdate({ by: me, uid: 'p2', why: 'x'.repeat(201), log: LOG }, TS)).toThrow(/at most 200/);
    for (const end of [S.MUTE_MS.d7, 0, -1, NOW + 0.5, S.SANCTION_FOREVER + 1, Number.NaN]) {
      expect(mute({ mu: end }), String(end)).toThrow(/an end is a time in ms/);
      expect(rban({ until: end }), String(end)).toThrow(/an end is a time in ms/);
    }
    expect(new Date(S.SANCTION_FOREVER).toISOString()).toBe('9999-12-31T23:59:59.000Z');
    expect(S.MUTE_MS).toEqual({ h1: 3_600_000, h24: 24 * 3_600_000, d7: 7 * 24 * 3_600_000 });
  });

  it('premium: the row names its giver and its log entry, ending it writes the server time, an admin may give it to itself', () => {
    expect(S.premiumUpdate({ by: 'boss', uid: 'p2', until: S.SANCTION_FOREVER, why: 'tester', log: LOG }, TS)).toEqual({
      'premium/p2': { until: S.SANCTION_FOREVER, by: 'boss', why: 'tester', at: TS, log: LOG },
      [`mod/log/${LOG}`]: { by: 'boss', act: 'prem', tgt: 'p2', until: S.SANCTION_FOREVER, why: 'tester', at: TS },
    });
    expect(S.endPremiumUpdate({ by: 'boss', uid: 'p2', why: 'test over', log: LOG }, TS)).toEqual({
      'premium/p2': { until: TS, by: 'boss', why: 'test over', at: TS, log: LOG },
      [`mod/log/${LOG}`]: { by: 'boss', act: 'prem', tgt: 'p2', until: TS, why: 'test over', at: TS },
    });
    expect(Object.keys(S.premiumUpdate({ by: me, uid: me, until: NOW, why: 'to try it', log: LOG }, TS))).toEqual([`premium/${me}`, `mod/log/${LOG}`]);
  });

  it('premium is given and ended with a reason, until a time in ms', () => {
    const give = (p: object) => () => S.premiumUpdate({ by: me, uid: 'p2', until: NOW, why: 'x', log: LOG, ...p }, TS);
    const end = (p: object) => () => S.endPremiumUpdate({ by: me, uid: 'p2', why: 'x', log: LOG, ...p }, TS);
    for (const why of ['', '   ', undefined]) {
      expect(give({ why }), String(why)).toThrow(/with a reason/);
      expect(end({ why }), String(why)).toThrow(/with a reason/);
    }
    expect(give({ why: 'x'.repeat(201) })).toThrow(/at most 200/);
    for (const until of [S.MUTE_MS.d7, 0, NOW + 0.5, S.SANCTION_FOREVER + 1, Number.NaN]) expect(give({ until }), String(until)).toThrow(/an end is a time in ms/);
    for (const uid of BAD_UIDS) {
      expect(give({ uid }), uid).toThrow(/bad uid/);
      expect(end({ by: uid }), uid).toThrow(/bad uid/);
    }
    for (const log of [...BAD_PUSH_IDS, 'g7']) expect(end({ log }), log).toThrow(/bad log id/);
  });

  it('deleteUpdate empties the slot and keeps author and text in the log', () => {
    expect(S.deleteUpdate({ by: 'mod1', msg: { s: 1_007, by: 'p2', t: 'rude' } }, TS)).toEqual({
      'chat/g/m/k7': null,
      'mod/log/g1007': { by: 'mod1', act: 'del', tgt: 'p2', s: 1_007, slot: 'k7', q: 'rude', at: TS },
    });
    expect(Object.keys(S.deleteUpdate({ by: 'mod1', msg: { s: 9, by: 'p2', t: 'x' } }, TS, S.TEST_RINGS))).toEqual(['chat/g/m/k1', 'mod/log/g9']);
    const db = seededLobby();
    for (let i = 1; i <= 10; i++) post(db, 'p2', `m${i}`, NOW + i, S.TEST_RINGS);
    const msg = db.get<LobbyMessage>('chat/g/m/k1') as LobbyMessage; // message 9
    db.update(S.deleteUpdate({ by: 'mod1', msg }, TS, S.TEST_RINGS), NOW + 11);
    expect(S.ringMessages<LobbyMessage>(db.get('chat/g/m')).map((m) => m.s)).toEqual([3, 4, 5, 6, 7, 8, 10]);
    expect(db.get('chat/g/h')).toMatchObject({ s: 10 }); // the next post is still 11
    expect(db.get('mod/log/g9')).toMatchObject({ tgt: 'p2', q: 'm9' });
  });

  it('every log entry carries exactly the fields of its act', () => {
    const entries = [SAMPLES.muteUpdate(), SAMPLES.unmuteUpdate(), SAMPLES.rbanUpdate(), SAMPLES.unrbanUpdate(), SAMPLES.premiumUpdate(), SAMPLES.endPremiumUpdate(), SAMPLES.deleteUpdate()].map(
      (u) => Object.entries(u).find(([p]) => p.startsWith('mod/log/'))?.[1] as Record<string, unknown>,
    );
    expect(entries.map((e) => e.act)).toEqual(['mute', 'unmute', 'rban', 'rban', 'prem', 'prem', 'del']);
    for (const e of entries) {
      const want = ['by', 'act', 'tgt', 'at', ...S.MOD_ACT_FIELDS[e.act as S.ModAct]];
      expect(Object.keys(e).sort(), String(e.act)).toEqual(want.sort());
    }
  });

  it('refuse malformed ids', () => {
    for (const uid of BAD_UIDS) {
      expect(() => S.muteUpdate({ by: me, uid, mu: NOW, why: 'x', log: LOG }, TS), uid).toThrow(/bad uid/);
      expect(() => S.muteUpdate({ by: uid, uid: 'p2', mu: NOW, why: 'x', log: LOG }, TS), uid).toThrow(/bad uid/);
      expect(() => S.unmuteUpdate({ by: me, uid, log: LOG }, TS), uid).toThrow(/bad uid/);
      expect(() => S.rbanUpdate({ by: me, uid, until: NOW, why: 'x', log: LOG }, TS), uid).toThrow(/bad uid/);
      expect(() => S.unrbanUpdate({ by: me, uid, log: LOG }, TS), uid).toThrow(/bad uid/);
      expect(() => S.deleteUpdate({ by: uid, msg: { s: 1, by: 'p2', t: 'x' } }, TS), uid).toThrow(/bad uid/);
      expect(() => S.deleteUpdate({ by: me, msg: { s: 1, by: uid, t: 'x' } }, TS), uid).toThrow(/bad uid/);
      expect(() => S.reportDoneUpdate(RID, uid, 'acted', TS), uid).toThrow(/bad uid/);
    }
    for (const log of BAD_PUSH_IDS) {
      expect(() => S.muteUpdate({ by: me, uid: 'p2', mu: NOW, why: 'x', log }, TS), log).toThrow(/bad log id/);
      expect(() => S.unrbanUpdate({ by: me, uid: 'p2', log }, TS), log).toThrow(/bad log id/);
    }
  });
});

describe('player updates refuse malformed ids', () => {
  it.each(BAD_UIDS)('uid %j', (uid) => {
    const bad = { ...base, by: uid };
    const calls: Array<() => unknown> = [
      () => S.lobbyPostUpdate({ ...bad, n: 'A', t: 'x', head: S.LOBBY_HEAD_SEED }, TS),
      () => S.mchatUpdate({ ...bad, mid: MID, t: 'x', head: null }, TS),
      () => S.dmUpdate({ ...bad, to: 'p2', t: 'x', head: null }, TS),
      () => S.dmUpdate({ ...base, to: uid, t: 'x', head: null }, TS),
      () => S.dmListedUpdate({ ...bad, to: 'p2', t: 'x', head: null, n: 'A', toName: 'B' }, TS),
      () => S.dmFirstUpdate({ ...base, to: uid, t: 'x', head: null, n: 'A', toName: 'B' }, TS),
      () => S.requestUpdate({ ...bad, to: 'p2', n: 'A' }, TS),
      () => S.requestUpdate({ ...base, to: uid, n: 'A' }, TS),
      () => S.acceptUpdate(uid, 'p2', TS),
      () => S.acceptUpdate('p2', uid, TS),
      () => S.declineUpdate('p2', uid),
      () => S.cancelUpdate('p2', uid),
      () => S.removeUpdate('p2', uid),
      () => S.blockUpdate({ ...bad, uid: 'p2' }, TS),
      () => S.blockUpdate({ ...base, uid }, TS),
      () => S.unblockUpdate('p2', uid),
      () => S.prefsUpdate(uid, true, false),
      () => S.reportUpdate({ ...report, by: uid, k: 'player', mid: MID }, TS),
      () => S.reportUpdate({ ...report, tgt: uid, k: 'player', mid: MID }, TS),
    ];
    for (const f of calls) expect(f, String(f)).toThrow(/bad uid/);
  });

  it('match ids', () => {
    for (const mid of BAD_PUSH_IDS) expect(() => S.mchatUpdate({ ...base, mid, t: 'x', head: null }, TS), mid).toThrow(/bad match id/);
  });
});

describe('vocabularies and /config keys', () => {
  it('are the approved lists', () => {
    expect([...S.RATE_KINDS]).toEqual(['chat', 'mchat', 'dm', 'dmn', 'fr', 'rep', 'blk', 'disp', 'chal']);
    expect([...S.REPORT_KINDS]).toEqual(['lobby', 'dm', 'mchat', 'name', 'player']);
    expect([...S.REPORT_WHYS]).toEqual(['spam', 'abuse', 'cheat', 'name', 'other']);
    expect([...S.REPORT_RESULTS]).toEqual(['acted', 'dismissed']);
    expect([...S.MOD_ACTS]).toEqual(['mute', 'unmute', 'del', 'ruling', 'review', 'dz', 'rban', 'flag', 'news', 'prem']);
    expect(Object.keys(S.REPORT_FIELDS)).toEqual([...S.REPORT_KINDS]);
    expect(Object.keys(S.MOD_ACT_FIELDS)).toEqual([...S.MOD_ACTS]);
  });

  it('are plain words, so the rules can build anchored regexes from them', () => {
    for (const w of [...S.RATE_KINDS, ...S.EMOTES, ...S.REPORT_KINDS, ...S.REPORT_WHYS, ...S.REPORT_RESULTS, ...S.MOD_ACTS]) expect(w).toMatch(/^[a-z]+$/);
    for (const re of [S.SOCIAL_UID_RE, S.PUSH_ID_RE, S.SLOT_RE, S.TEXT_RE, S.EMOTE_RE]) {
      // What tools/rules/lib/expr.mjs re() accepts.
      expect(re.flags, re.source).toBe('');
      expect(re.source.startsWith('^') && re.source.endsWith('$') && !re.source.includes('/'), re.source).toBe(true);
      // A rules regex reads \n and \u0000 as plain letters and has no \s (VERDICT-P1 A13).
      expect(re.source, re.source).not.toContain('\\');
    }
  });

  it('the limits of a rate kind begin with its gap and its daily cap, and no limit stands twice', () => {
    for (const kind of S.RATE_KINDS) expect(S.FEATURE_LIMITS[kind].slice(0, 2)).toEqual([`${kind}Ms`, `${kind}Day`]);
    const all = Object.values(S.FEATURE_LIMITS).flat();
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('next to contract.ts', () => {
  it('repeats its id formats exactly', () => {
    expect(String(S.SOCIAL_UID_RE)).toBe(String(C.UID_RE));
    expect(String(S.PUSH_ID_RE)).toBe(String(C.MATCH_ID_RE));
  });

  it('exports no name that contract.ts exports', () => {
    const taken = new Set(Object.keys(C));
    expect(Object.keys(S).filter((k) => taken.has(k))).toEqual([]);
  });
});

describe('plain Node', () => {
  it('imports social-contract.ts without a bundler (the rules generator relies on it)', () => {
    const script = `const m = await import(${JSON.stringify(SOCIAL_TS)}); console.log(JSON.stringify([m.RINGS, m.RATE_KINDS.length, m.dmMessagePath('b', 'a', 100)]));`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(JSON.parse(out.trim().split('\n').pop() ?? '')).toEqual([{ lobby: 500, dm: 100, mchat: 32 }, 9, 'dm/a/b/m/k0']);
  });

  it('has no runtime imports', () => {
    const code = readFileSync(SOCIAL_TS, 'utf8')
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l));
    const imports = code.filter((l) => /^import\s/.test(l));
    expect(imports.length).toBeGreaterThan(0);
    for (const line of imports) expect(line, line).toMatch(/^import type /);
    for (const line of code) expect(line, line).not.toMatch(/import\.meta\.env|\benum\s|\bnamespace\s|\brequire\(|\bimport\(/);
  });
});
