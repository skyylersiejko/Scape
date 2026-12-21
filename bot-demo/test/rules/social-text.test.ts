// What a message may contain. The client checks a text with the contract's
// TEXT_RE before it sends it, the rules check it again with the same pattern, but
// with another regex engine. Were the two to differ, a player would see a message
// refused that the input field let through, or the other way round a modified
// client could post what no client shows. SOCIAL.md §2.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as C from '../../src/net/social-contract';
import { DB_EMU, type Player } from './helpers';
import { changed, openSocial, pathIn, type Update, type World } from './social-world';

const unit = String.fromCharCode;
const inRanges = (c: number, ranges: readonly C.CodeRange[]) => ranges.some(([first, last]) => c >= first && c <= last);
/** What SOCIAL.md §2 says in words, without the pattern: nothing forbidden, and something visible. */
function allowed(text: string): boolean {
  const units = Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));
  return units.every((c) => !inRanges(c, C.TEXT_NEVER_RANGES)) && units.some((c) => !inRanges(c, C.TEXT_BLANK_RANGES));
}
const name = (c: number) => `U+${c.toString(16).toUpperCase().padStart(4, '0')}`;
const spell = (text: string) => Array.from({ length: text.length }, (_, i) => name(text.charCodeAt(i))).join(' ');

describe.skipIf(!DB_EMU)('message text', () => {
  let w: World;
  let ann: Player;
  let ben: Player;
  let mid: string;
  beforeAll(async () => {
    w = await openSocial('text');
    [ann, ben] = [await w.player('ann'), await w.player('ben')];
    await w.befriend(ann, ben);
    mid = await w.match(ann, ben, 0);
    for (const p of [ann, ben]) await w.premium(p); // both type in their match
  });
  afterAll(() => w?.close());

  const CHATS: Record<string, { max: string; send: (t: string) => Promise<Update>; ring: () => string }> = {
    lobby: { max: 'chatMaxLen', send: (t) => w.post(ann, t), ring: C.lobbyMessagesPath },
    'in-match': { max: 'mchatMaxLen', send: (t) => w.say(ann, mid, t), ring: () => C.mchatMessagesPath(mid) },
    DM: { max: 'dmMaxLen', send: (t) => w.dm(ann, ben, t), ring: () => C.dmMessagesPath(ann.uid, ben.uid) },
  };
  const newest = async (chat: string): Promise<{ s: number; t: string }> => {
    const rows: Array<{ s: number; t: string }> = Object.values(await w.s.get(CHATS[chat].ring()));
    return rows.reduce((x, y) => (y.s > x.s ? y : x));
  };
  /** The server's verdict on each text must be the one of the words and the one of the pattern. */
  const judged = async (chat: string, texts: string[]) => {
    const { send, ring } = CHATS[chat];
    for (const t of texts) expect([spell(t), C.isMessageText(t)]).toEqual([spell(t), allowed(t)]);
    const good = await send('a text');
    const path = pathIn(good, `${ring()}/`);
    await w.refuses(ann, Object.fromEntries(texts.filter((t) => !allowed(t)).map((t) => [spell(t), changed(good, path, { t })])));
    for (const t of texts.filter(allowed)) {
      await w.takes(ann, await send(t), spell(t));
      expect(spell((await newest(chat)).t)).toBe(spell(t)); // and it is stored as it was sent
    }
  };

  it.each(Object.keys(CHATS))('%s: every edge of every range, alone, between letters, and first and last in the line', async (chat) => {
    const edges = [...new Set([...C.TEXT_NEVER_RANGES, ...C.TEXT_BLANK_RANGES].flatMap(([first, last]) => [first - 1, first, last, last + 1]))].filter((c) => c >= 0);
    const texts = edges.flatMap((c) => [unit(c), `a${unit(c)}b`, `${unit(c)}a`, `a${unit(c)}`]);
    expect([texts.some(allowed), texts.every(allowed)]).toEqual([true, false]);
    await judged(chat, texts);
  });

  it.each(Object.keys(CHATS))('%s: several lines, tricks with the direction, and nothing to see', async (chat) => {
    const c = { zwsp: '​', zwj: '‍', bom: '﻿', nbsp: ' ', rlo: '‮', rlm: '‏' };
    await judged(chat, [
      'a\nb', 'a\r\nb', 'a\n', '\na', 'a\tb', 'a b', 'a b', 'a\u0085b', 'a\u0000b', 'a\u001B[31mb', `a${c.rlo}b`, `a‪b`, `3:45 PM`,
      ' ', '   ', c.zwsp, c.zwj, c.bom, c.nbsp, c.rlm, `${c.zwsp} ${c.bom}${c.nbsp}`, '　 ', '⁠⁦⁩',
      // Not forbidden, only not enough by themselves.
      ' a ', `a${c.zwsp}b`, `a${c.nbsp}b`, `${c.bom}a`, 'a⁦b⁩',
      // Every script, marks and emoji, joined ones too.
      'é', 'é', 'Grüße', 'Привет', 'שלום', 'مرحبا', 'नमस्ते', '你好', 'こんにちは', '안녕', '\u{1F600}', `\u{1F468}${c.zwj}\u{1F469}${c.zwj}\u{1F467}`, '\u{1F44D}\u{1F3FD}', '\u{10000}', '\u{10FFFD}', '.', '！',
    ]);
  });

  it('every UTF-16 unit there is: the allowed ones together, the forbidden and the blank ones one by one', async () => {
    const every = Array.from({ length: 0x10000 }, (_, c) => c).filter((c) => c < 0xd800 || c > 0xdfff); // surrogates come in pairs
    const visible = every.filter((c) => !inRanges(c, C.TEXT_BLANK_RANGES));
    const blank = every.filter((c) => inRanges(c, C.TEXT_BLANK_RANGES) && !inRanges(c, C.TEXT_NEVER_RANGES));
    const never = every.filter((c) => inRanges(c, C.TEXT_NEVER_RANGES));
    expect([visible.length, blank.length, never.length]).toEqual([every.length - 42 - 74, 42, 74]);
    const max = (await w.s.get('config/limits')).chatMaxLen;
    await w.config({ 'limits/chatMaxLen': C.TEXT_HARD_MAX });
    const good = await w.post(ann, 'a text');
    const path = pathIn(good, `${C.lobbyMessagesPath()}/`);
    const put = (t: string) => changed(good, path, { t });
    await w.refuses(ann, Object.fromEntries(never.map((c) => [name(c), put(`a${unit(c)}b`)])));
    await w.refuses(ann, Object.fromEntries(blank.map((c) => [name(c), put(unit(c))])));
    const packed = (units: number[], around = '') => {
      const size = C.TEXT_HARD_MAX - around.length;
      return Array.from({ length: Math.ceil(units.length / size) }, (_, i) => `${around}${units.slice(i * size, (i + 1) * size).map((c) => unit(c)).join('')}`);
    };
    for (const t of [...packed(visible), ...packed(blank, 'a')]) await w.takes(ann, await w.post(ann, t), `${name(t.charCodeAt(1))} and after`);
    await w.config({ 'limits/chatMaxLen': max });
  });

  it.each(Object.keys(CHATS))('%s: the length is counted in UTF-16 units, as in JavaScript: an emoji is 2', async (chat) => {
    const { max, send, ring } = CHATS[chat];
    const full = '\u{1F600}'.repeat(10);
    expect(full).toHaveLength(20);
    await w.config({ [`limits/${max}`]: 20 });
    const good = await send(full);
    const path = pathIn(good, `${ring()}/`);
    await w.refusesThenTakes(ann, good, { 'one letter more': changed(good, path, { t: `${full}a` }), 'one emoji more': changed(good, path, { t: `${full}\u{1F600}` }), '21 letters': changed(good, path, { t: 'a'.repeat(21) }) });
  });
});
