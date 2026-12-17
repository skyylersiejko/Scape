// A6 (PLAN §2.1, §5.1): does replace() replace every occurrence, and does the
// rules' username fold equal the client's usernameKey()?
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FOLD } from '../../tools/rules/spike-p1/lib/macros.mjs';
import { p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { DB_EMU, TS, closeAll, openSpace, type Space } from './helpers';
import { usernameKey } from './world';

const V = 'newData.val()';

describe.skipIf(!DB_EMU)('A6 replace() and the username fold', () => {
  let s: Space;
  afterAll(closeAll);

  describe('raw string functions', () => {
    /** node -> [expression over the written text, the text, what JavaScript gives] */
    const CASES: Array<[string, string, string, string]> = [
      ['rep', `${V}.child('t').val().replace('i', 'l')`, 'liilli', 'liilli'.replaceAll('i', 'l')],
      ['dots', `${V}.child('t').val().replace('.', '')`, 'a.b..c.', 'a.b..c.'.replaceAll('.', '')],
      ['comma', `${V}.child('t').val().replace('.', ',')`, 'x.y.z', 'x.y.z'.replaceAll('.', ',')],
      ['two', `${V}.child('t').val().replace('rn', 'm')`, 'rrnnrn', 'rrnnrn'.replaceAll('rn', 'm')],
      ['overlap', `${V}.child('t').val().replace('vv', 'w')`, 'vvvvv', 'vvvvv'.replaceAll('vv', 'w')],
      ['shrink', `${V}.child('t').val().replace('aa', 'a')`, 'aaaaa', 'aaaaa'.replaceAll('aa', 'a')],
      ['lower', `${V}.child('t').val().toLowerCase()`, 'AbC_09Z', 'abc_09z'],
      ['noregex', `${V}.child('t').val().replace('[a-z]', 'x')`, 'a[a-z]b', 'a[a-z]b'.replaceAll('[a-z]', 'x')],
      ['dollar', `${V}.child('t').val().replace('a', '$0$1')`, 'bab', 'b$0$1b'],
    ];
    beforeAll(async () => {
      const tree = Object.fromEntries(CASES.map(([k, e]) => [k, { '.write': true, '.validate': `newData.child('out').val() === ${e.replace(`${V}.child`, 'newData.child')}` }]));
      s = await openSpace('a6', JSON.stringify({ rules: tree }));
    });
    it.each(CASES)('%s: the rules agree with JavaScript replaceAll, and refuse a first-only replace', async (node, _e, t, out) => {
      const c = s.guest('textp1');
      expect(await c.set(node, { t, out })).toBe('ok');
      expect(await c.set(node, { t, out: `${out}x` })).toBe('denied');
      if (node === 'rep') expect(await c.set(node, { t, out: 'liilli'.replace('i', 'l') })).toBe('denied'); // 'llilli'
    });
  });

  describe('fold(name) === usernameKey(name), through the real claim update', () => {
    let w: Space;
    beforeAll(async () => {
      w = await openSpace('a6-claim', p1RulesText());
    });
    const claim = (u: string, n: string, k: string) => ({ [`usernames/${k}`]: u, [`profiles/${u}`]: { n, k, at: TS } });

    it('the corpus: each name claims exactly its own key', async () => {
      const names = ['Willow', 'WiIlow', 'W1LL0W', 'liilli', 'Admin_1', 'rnrnrn', 'rrnn_rn', 'vvvvv', 'VVizard', 'O0o0O0', '___', 'a_1', 'RnVv01iI', 'Mmmm', 'XxX_2026_xXx', '1111111111111111'];
      let i = 0;
      const taken = new Map<string, string>();
      for (const n of names) {
        const u = `foldp${++i}`;
        const c = w.account(u);
        const k = usernameKey(n);
        if (k !== n) expect(await c.update(claim(u, n, n.toLowerCase() === k ? `${k}x` : n.toLowerCase())), `${n} with its plain lowercase`).toBe('denied');
        const want = taken.has(k) ? 'denied' : 'ok';
        expect(await c.update(claim(u, n, k)), `${n} -> ${k}`).toBe(want);
        taken.set(k, n);
      }
      expect(usernameKey('WiIlow')).toBe(usernameKey('Willow'));
      console.log(`[A6] ${names.length} names -> ${taken.size} keys; e.g. ${['Willow', 'W1LL0W', 'rrnn_rn', 'vvvvv'].map((n) => `${n}->${usernameKey(n)}`).join(', ')}`);
    });

    it('denied: guest… keys, a reserved key, a second username, a guest, an unlinked profile, a bad name', async () => {
      await w.put(`usernames/${usernameKey('admin')}`, '-');
      const c = w.account('foldpx1');
      expect(await c.update(claim('foldpx1', 'Guest_9', usernameKey('Guest_9')))).toBe('denied');
      expect(await c.update(claim('foldpx1', 'ADM1N', usernameKey('admin')))).toBe('denied');
      expect(await w.guest('foldpx1').update(claim('foldpx1', 'Zed_42', usernameKey('Zed_42')))).toBe('denied');
      expect(await c.set('usernames/zed_42', 'foldpx1')).toBe('denied');
      expect(await c.set('profiles/foldpx1', { n: 'Zed_42', k: 'zed_42', at: TS })).toBe('denied');
      for (const n of ['ab', 'x'.repeat(17), 'sp ace', 'é_name', 'nl\nname', 'tail_nl\n']) expect(await c.update(claim('foldpx1', n, 'anykey')), JSON.stringify(n)).toBe('denied');
      expect(await c.update(claim('foldpx1', 'Zed_42', 'zed_42'))).toBe('ok');
      expect(await c.update(claim('foldpx1', 'Other_7', usernameKey('Other_7')))).toBe('denied');
      expect(await c.set('profiles/foldpx1/c', '#12ab9f')).toBe('ok');
      expect(await c.set('profiles/foldpx1/n', 'ZED_42')).toBe('denied');
    });
  });

  it('size: one fold is short enough to use inline', () => {
    console.log(`[A6] fold(x) macro: ${Buffer.byteLength(FOLD('newData.val()'))} B`);
    expect(Buffer.byteLength(FOLD('newData.val()'))).toBeLessThan(200);
  });
});
