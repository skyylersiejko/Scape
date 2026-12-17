// A13 (PLAN §2.4 TEXT, §5.1): message text in the rules. Which regex refuses
// line breaks, controls and blank text, what do escapes mean inside a rule
// regex, and does .length count the same units as the client's string length?
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { SINGLE_LINE, SINGLE_LINE_DOT, SINGLE_LINE_S3, TEXT } from '../../tools/rules/spike-p1/lib/macros.mjs';
import { DB_EMU, closeAll, nsFor, openSpace, putRules, type Client, type Space } from './helpers';
import { CONFIG } from './world';

/** The same two classes in JavaScript escapes: what the client should use. */
const CTL = '\\u0000-\\u001f\\u007f-\\u009f\\u2027-\\u202f';
const BLANK = '\\u0000-\\u0020\\u007f-\\u00a0\\u1680\\u2000-\\u2010\\u2027-\\u202f\\u205f-\\u2070\\u3000\\ufefe-\\uff00';
const TEXT_RE = new RegExp(`^[^${CTL}]*[^${BLANK}][^${CTL}]*$`);

const T = 'newData.val()';
const w = (expr: string) => ({ '.write': `auth != null && newData.isString() && ${expr}` });
const PLAIN = ['\\n', '\\r', '\\u2028', '\\u2029'].map((c) => `!${T}.contains('${c}')`).join(' && ') + ` && ${T}.replace(' ', '') !== ''`;
const probe = {
  probe: {
    line: { $k: w(`${T}.matches(${SINGLE_LINE})`) },
    plain: { $k: w(PLAIN) },
    text: { $k: w(TEXT('chatMaxLen')) },
    len: { $n: w(`$n === 'n' + ${T}.length`) },
    dot: { $k: w(`${T}.matches(/^a.b$/)`) },
    end: { $k: w(`${T}.matches(/^ab$/)`) },
    // These compile. See "the trap".
    escN: { $k: w(`${T}.matches(/^[^\\n]*$/)`) },
    escU: { $k: w(`${T}.matches(/^[^\\u0000-\\u001f]*$/)`) },
    escX: { $k: w(`${T}.matches(/^[^\\x00-\\x1f]*$/)`) },
  },
};
const hex = (c: string) => [...c].map((x) => x.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')).join(' ');

describe.skipIf(!DB_EMU)('A13 message text', () => {
  let s: Space;
  let c: Client;
  beforeAll(async () => {
    s = await openSpace('a13', p1RulesText({ extra: probe }));
    await s.put('config', CONFIG);
    c = s.guest('textsp1');
  });
  afterAll(closeAll);

  it('the planned regex and its fallback do not compile: the rules parser has no \\s or \\S', async () => {
    for (const re of [SINGLE_LINE_S3, SINGLE_LINE_DOT, '/^\\S+$/', '/^[^\\s]+$/']) {
      const r = await putRules(nsFor('a13-bad'), JSON.stringify({ rules: { x: { '.write': `newData.val().matches(${re})` } } }));
      expect([re, r.status]).toEqual([re, 400]);
      expect(r.body).toMatch(/Illegal regular expression/);
    }
  });

  it('the trap: \\n, \\x1f and \\u0000 in a rule regex compile and mean plain letters, so they protect nothing', async () => {
    for (const node of ['escN', 'escU', 'escX']) expect(await c.set(`probe/${node}/k`, 'z\n!\r\u0000'), `${node} lets a line break through`).toBe('ok');
    const refused = async (node: string) => {
      let out = '';
      for (let i = 0x20; i < 0x7f; i++) if ((await c.set(`probe/${node}/k`, String.fromCharCode(i))) === 'denied') out += String.fromCharCode(i);
      return out;
    };
    const [n, u, x] = [await refused('escN'), await refused('escU'), await refused('escX')];
    console.log(`[A13] printable characters refused: [^\\n] "${n}"; [^\\u0000-\\u001f] "${u}"; [^\\x00-\\x1f] "${x}"`);
    const range = (a: string, b: string) => String.fromCharCode(...Array.from({ length: b.charCodeAt(0) - a.charCodeAt(0) + 1 }, (_, i) => a.charCodeAt(0) + i));
    expect(n).toBe('n');
    expect(u).toBe(range('0', 'u')); // u, 0, the range 0-u, 1, f
    expect(x).toBe(range('0', 'x')); // x, 0, the range 0-x, 1, f
  });

  it('`.` matches a line break, and $ is strict about a trailing one', async () => {
    for (const ch of ['\n', '\r', ' ', 'x']) expect(await c.set('probe/dot/k', `a${ch}b`), hex(ch)).toBe('ok');
    expect([await c.set('probe/end/k', 'ab'), await c.set('probe/end/k', 'ab\n')]).toEqual(['ok', 'denied']);
  });

  it('SINGLE_LINE equals the client regex: all 63,488 BMP characters here, about 11,000 of them on the server', async () => {
    const rule = new RegExp(SINGLE_LINE.slice(1, -1)); // the generator's text, with the characters themselves
    const chars: string[] = [];
    for (let i = 0; i <= 0xffff; i++) if (i < 0xd800 || i > 0xdfff) chars.push(String.fromCharCode(i));
    expect(chars).toHaveLength(63_488);
    expect(chars.filter((ch) => [ch, `a${ch}b`, `${ch}b`, `a${ch}`].some((t) => rule.test(t) !== TEXT_RE.test(t)))).toEqual([]);

    const dense = [[0, 0x6ff], [0x1100, 0x11ff], [0x1680, 0x1680], [0x1800, 0x180f], [0x2000, 0x2bff], [0x3000, 0x33ff], [0xfb00, 0xffff]];
    const sample = chars.filter((ch, i) => dense.some(([a, b]) => ch.charCodeAt(0) >= a && ch.charCodeAt(0) <= b) || i % 16 === 0);
    const counts: Record<string, number[]> = {};
    for (const [where, wrap] of [['alone', (x: string) => x], ['between letters', (x: string) => `a${x}b`]] as const) {
      const yes = sample.filter((ch) => TEXT_RE.test(wrap(ch)));
      const no = sample.filter((ch) => !TEXT_RE.test(wrap(ch)));
      // One update passes only if every string in it passes.
      for (let i = 0; i < yes.length; i += 500) {
        expect(await c.update(Object.fromEntries(yes.slice(i, i + 500).map((ch, j) => [`probe/line/k${j}`, wrap(ch)]))), `${where} ${hex(yes[i])}…`).toBe('ok');
      }
      for (const ch of no) expect(await c.set('probe/line/k', wrap(ch)), `${where} U+${hex(ch)}`).toBe('denied');
      counts[where] = [yes.length, no.length];
    }
    const invisible = chars.filter((ch) => /[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}⠀]/u.test(ch));
    const visible = new Set(chars.filter((ch) => /[\p{L}\p{M}\p{N}\p{P}\p{S}]/u.test(ch) && !invisible.includes(ch)));
    const list = (xs: string[]) => xs.map(hex).join(', ');
    console.log(`[A13] server agrees on (accepted, refused) ${JSON.stringify(counts)}
[A13] visible or spacing characters refused anywhere in a line: ${list(chars.filter((ch) => !TEXT_RE.test(`a${ch}b`) && (visible.has(ch) || /\p{Zs}/u.test(ch))))}
[A13] visible characters refused only as the whole message: ${list([...visible].filter((ch) => !TEXT_RE.test(ch) && TEXT_RE.test(`a${ch}b`)))}
[A13] invisible characters accepted as a whole message: ${list(invisible.filter((ch) => TEXT_RE.test(ch)))}
[A13] invisible non-space characters accepted inside a line: ${invisible.filter((ch) => TEXT_RE.test(`a${ch}b`) && !/\p{Zs}/u.test(ch)).length}`);
    // Exactly these two are lost in any position (the ends of the U+2028-202E range).
    expect(list(chars.filter((ch) => !TEXT_RE.test(`a${ch}b`) && (visible.has(ch) || /\p{Zs}/u.test(ch))))).toBe('2027, 202F');
  }, 60_000);

  it('whole messages: what passes and what does not, by the regex and by the plain-text fallback', async () => {
    const yes = ['hi', 'x', ' hi ', 'gg wp!', '👍', '👨‍👩‍👧‍👦 family', '🏳️‍🌈', '🇺🇸', 'é', 'é', 'Привет', 'שלום', 'مرحبا', 'こんにちは', '안녕', '你好', 'a b', '—', '…', 'a‍b', '"\\/<b>'];
    const no = ['', ' ', '   ', 'a\nb', '\na', 'a\n', 'a\rb', 'a\r\nb', 'a b', 'a b'];
    // Refused by the regex only.
    const strict = [' ', '　  ', '​', '﻿', '‍‌', 'a\tb', 'a\u0000b', 'a\u001b[31mb', 'a\u007fb', 'a\u0085b', 'a‮b', '3:45 PM', 'a‧b'];
    for (const t of yes) expect([t, await c.set('probe/line/k', t), await c.set('probe/plain/k', t)]).toEqual([t, 'ok', 'ok']);
    for (const t of no) expect([hex(t), await c.set('probe/line/k', t), await c.set('probe/plain/k', t)]).toEqual([hex(t), 'denied', 'denied']);
    for (const t of strict) expect([hex(t), await c.set('probe/line/k', t), await c.set('probe/plain/k', t)]).toEqual([hex(t), 'denied', 'ok']);
    for (const t of [...yes, ...no, ...strict]) expect(TEXT_RE.test(t), hex(t)).toBe(yes.includes(t));
    // A pasted time, with its narrow no-break space turned into a space first.
    expect(await c.set('probe/line/k', '3:45 PM'.replaceAll(' ', ' '))).toBe('ok');
    for (const t of [5, true, { t: 'hi' }]) expect(await c.set('probe/line/k', t)).toBe('denied');
  });

  it('.length counts UTF-16 units, like JavaScript: emoji 2, joined emoji their sum, accents as typed', async () => {
    const texts = ['a', 'é', 'é', 'ñandú', '👍', '👍🏽', '👨‍👩‍👧‍👦', '🇺🇸', '한', '한', '日本', 'Z͑ͫ̓', '𝔘𝔫𝔦', 'a​b', '"\\'];
    for (const t of texts) {
      expect(await c.set(`probe/len/n${t.length}`, t), t).toBe('ok');
      for (const other of new Set([[...t].length, t.length + 1, t.length - 1, Buffer.byteLength(t)])) {
        if (other !== t.length) expect(await c.set(`probe/len/n${other}`, t), `${t} as ${other}`).toBe('denied');
      }
    }
    console.log(`[A13] .length: ${texts.map((t) => `${t} ${t.length}`).join(', ')}`);
    // The limit is in the same units: 280 is 280 letters or 140 thumbs.
    for (const [ch, n] of [['a', 280], ['é', 280], ['👍', 140], ['👨‍👩‍👧‍👦', 25]] as const) {
      expect(await c.set('probe/text/k', ch.repeat(n)), `${n} x ${ch}`).toBe('ok');
      expect(await c.set('probe/text/k', `${ch.repeat(n)}${'a'.repeat(281 - ch.length * n)}`), `281 units of ${ch}`).toBe('denied');
    }
    await s.put('config/limits/chatMaxLen', 10_000); // the ceiling in the rule holds whatever config says
    expect([await c.set('probe/text/k', 'a'.repeat(500)), await c.set('probe/text/k', 'a'.repeat(501))]).toEqual(['ok', 'denied']);
    for (const v of [null, '280', true]) {
      await s.put('config/limits/chatMaxLen', v);
      expect(await c.set('probe/text/k', 'hi'), `chatMaxLen ${v}`).toBe('denied');
    }
    await s.put('config/limits/chatMaxLen', 280);
    expect(await c.set('probe/text/k', 'hi')).toBe('ok');
  });

  it('information: half an emoji (a message cut in the middle of a pair)', async () => {
    const got = await c.set('probe/line/k', 'a\ud83d');
    const back = (await s.get('probe/line/k')) as string;
    console.log(`[A13] "a" + a lone surrogate: ${got}; stored as ${hex(String(back))}`);
    expect(await c.set('probe/len/n2', 'a\ud83d')).toBe('ok');
  });
});
