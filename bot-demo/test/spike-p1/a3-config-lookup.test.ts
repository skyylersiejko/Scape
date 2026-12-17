// A3 (PLAN §3.4 step 5, §5.1): can a rule look a row up in /config by a key the
// writer sent (root.child('config/elo/rows/' + qa + '/lo')), and does a missing
// or malformed key deny cleanly? Tested through the real ranked pairing update.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { DB_EMU, awayFromMidnight, closeAll, newMid, openSpace, type Space } from './helpers';
import { CONFIG, ELO, rankedPairUpdate, seedQueue, stakeFor } from './world';

describe.skipIf(!DB_EMU)('A3 config lookups keyed by written data', () => {
  let s: Space;
  beforeAll(async () => {
    await awayFromMidnight(60_000);
    s = await openSpace('a3', p1RulesText());
    await s.put('config', CONFIG);
  });
  afterAll(closeAll);

  it('allowed: both ends of all 33 rows with their own row; denied: a neighbouring row, or the right row with another gain', async () => {
    const keys = Object.keys(ELO);
    let allowed = 0;
    let denied = 0;
    const seen = new Set<string>();
    for (const [i, key] of keys.entries()) {
      const row = ELO[key];
      // maxGap is 400, so the two open-ended rows are tested from -400 and to 400.
      for (const d of new Set([Math.max(row.lo, -400), Math.min(row.hi - 1, 400)])) {
        const q = await seedQueue(s, { r: 1500 + d }, { r: 1500 });
        const mid = newMid();
        const me = s.account(q.a);
        expect(stakeFor(d).q).toBe(key);
        for (const wrong of [keys[i - 1], keys[i + 1]].filter(Boolean)) {
          expect(await me.update(rankedPairUpdate(q, mid, { qa: wrong, sa: ELO[wrong].g })), `d=${d} with ${wrong}`).toBe('denied');
          denied++;
        }
        expect(await me.update(rankedPairUpdate(q, mid, { sa: row.g + 1 }))).toBe('denied');
        expect(await me.update(rankedPairUpdate(q, mid, { sb: stakeFor(-d).s - 1 }))).toBe('denied');
        denied += 2;
        expect(await me.update(rankedPairUpdate(q, mid)), `d=${d} with ${key}`).toBe('ok');
        allowed++;
        seen.add(key).add(stakeFor(-d).q);
        await me.close();
      }
    }
    console.log(`[A3] ${allowed} pairings allowed over ${seen.size} rows, ${denied} wrong rows or gains denied`);
    expect(seen.size).toBe(33);
  }, 60_000);

  it('denied cleanly: rows that do not exist, malformed keys; the right key passes straight after', async () => {
    const q = await seedQueue(s, { r: 1250 }, { r: 1180 });
    const me = s.account(q.a);
    const mid = newMid();
    for (const qa of ['r33', 'r99', 'r1', 'r001', 'R19', '', 'r19/lo', 'r19/', '/r19', 'r 9', 'r19\n', '../r19', 'r.9', 'r#9', '[r19]', '$q', 7, true, null]) {
      expect(await me.update(rankedPairUpdate(q, mid, { qa: qa as string })), `qa ${JSON.stringify(qa)}`).toBe('denied');
    }
    expect(await me.update(rankedPairUpdate(q, mid))).toBe('ok');
  });

  it('denied cleanly: a row without lo, hi or g, with a text bound, and no table at all', async () => {
    const q = await seedQueue(s, { r: 1250 }, { r: 1180 });
    const me = s.account(q.a);
    const mid = newMid();
    for (const [path, bad] of [['r19/lo', null], ['r19/hi', null], ['r19/g', null], ['r19/lo', '63'], ['', null]] as Array<[string, unknown]>) {
      const p = `config/elo/rows${path ? `/${path}` : ''}`;
      const old = await s.get(p);
      await s.put(p, bad);
      expect(await me.update(rankedPairUpdate(q, mid)), `${p} = ${JSON.stringify(bad)}`).toBe('denied');
      await s.put(p, old);
    }
    expect(await me.update(rankedPairUpdate(q, mid))).toBe('ok');
  });

  it('without the format check in front, an odd key still only denies: no crash, and the namespace keeps answering', async () => {
    const bare = "auth != null && root.child('config/rows/' + newData.child('q').val() + '/lo').val() <= newData.child('d').val()";
    const n = await openSpace('a3-bare', JSON.stringify({ rules: { t: { $k: { '.write': bare } } } }));
    await n.put('config/rows/r19', { lo: 63 });
    const me = n.guest('keysp1');
    for (const q of ['r33', '', '/', '//', 'a.b', 'a#b', 'a$b', 'a[b', 'a]b', 'a\u0000b', 'x'.repeat(800), 5, true, null]) {
      expect(await me.set('t/x', { q, d: 70 }), `q ${JSON.stringify(q)?.slice(0, 20)}`).toBe('denied');
    }
    expect(await me.set('t/x', { q: 'r19', d: 62 })).toBe('denied');
    expect(await me.set('t/x', { q: 'r19', d: 63 })).toBe('ok');
    // A slash in the key walks the tree: 'r19/lo/..' is not a thing, but 'r19' + '/lo' is reachable as 'r19/' too.
    await n.put('config/rows/deep', { er: { lo: 1 } });
    expect(await me.set('t/x', { q: 'deep/er', d: 70 })).toBe('ok');
  });
});
