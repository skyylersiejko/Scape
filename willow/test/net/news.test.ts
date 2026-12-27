import { describe, expect, it } from 'vitest';
import { NEWS_PLACES, NEWS_SLOTS, NEWS_TEXT_MAX, NEWS_TITLE_MAX, newsUpdate, type NewsRow } from '../../src/net/contract';
import { readConfig } from '../../src/net/config';
import { newsAt, nextNewsChange, readNews, type NewsItem } from '../../src/net/news';

const TS = { '.sv': 'timestamp' };
const ROW: NewsRow = { t: 'The Saturday Cup is new', b: 'Three hours, every ranked game counts.', go: 'cup', from: 1_000, end: 2_000, log: 'x' };
const item = (slot: NewsItem['slot'], from: number, end: number): NewsItem => ({ slot, title: slot, text: '', go: null, from, end });

describe('readNews', () => {
  it('takes every slot, in the order of the slots, with the place it leads to', () => {
    const raw = Object.fromEntries([...NEWS_SLOTS].reverse().map((slot, i) => [slot, { ...ROW, t: slot, go: NEWS_PLACES[i] }]));
    expect(readNews(raw).map(({ slot, title, go }) => [slot, title, go])).toEqual(NEWS_SLOTS.map((slot, i) => [slot, slot, NEWS_PLACES[4 - i]]));
    expect(readConfig({ news: { n3: ROW } }).news).toEqual([{ slot: 'n3', title: ROW.t, text: ROW.b, go: 'cup', from: 1_000, end: 2_000 }]);
  });

  it('has nothing for nothing, and leaves out a slot that is malformed or unknown', () => {
    for (const raw of [null, undefined, 5, 'x', [], {}, { n5: ROW, x: ROW }]) expect(readNews(raw), JSON.stringify(raw)).toEqual([]);
    const bent: Array<[string, unknown]> = [
      ['no title', { ...ROW, t: undefined }], ['an empty title', { ...ROW, t: ' ' }], ['a long title', { ...ROW, t: 'x'.repeat(NEWS_TITLE_MAX + 1) }],
      ['no text', { ...ROW, b: undefined }], ['a long text', { ...ROW, b: 'x'.repeat(NEWS_TEXT_MAX + 1) }],
      ['no start', { ...ROW, from: undefined }], ['an end that is a word', { ...ROW, end: 'soon' }], ['a word', 'news'], ['nothing', null],
    ];
    for (const [what, n1] of bent) expect(readNews({ n0: ROW, n1, n2: ROW }).map(({ slot }) => slot), what).toEqual(['n0', 'n2']);
  });

  it('a place that this build does not know leads nowhere, and the news still show', () => {
    for (const go of ['tournament', 'https://example.com', 5, undefined]) expect(readNews({ n0: { ...ROW, go } })[0]).toMatchObject({ title: ROW.t, go: null });
  });

  it('reads back what newsUpdate() writes', () => {
    const { log: _log, ...row } = ROW;
    expect(readNews({ n2: newsUpdate('n2', row, 'boss', '-Mx00000000000000001', TS)['config/news/n2'] })).toEqual([{ slot: 'n2', title: ROW.t, text: ROW.b, go: 'cup', from: 1_000, end: 2_000 }]);
    const { go: _go, ...nowhere } = row;
    expect(newsUpdate('n2', nowhere, 'boss', '-Mx00000000000000001', TS)).toEqual({
      'config/news/n2': { t: ROW.t, b: ROW.b, from: 1_000, end: 2_000, log: '-Mx00000000000000001' },
      'mod/log/-Mx00000000000000001': { by: 'boss', act: 'news', tgt: 'n2', t: ROW.t, end: 2_000, at: TS },
    });
    expect(() => newsUpdate('n9' as 'n0', row, 'boss', '-Mx00000000000000001', TS)).toThrow(/news slot/);
  });
});

describe('what shows when', () => {
  const items = [item('n0', 0, 100), item('n1', 50, 200), item('n2', 300, 400), item('n3', 90, 90)];

  it('from its start until just before its end', () => {
    const at = (now: number) => newsAt(items, now).map(({ slot }) => slot);
    expect([at(0), at(49), at(50), at(99), at(100), at(199), at(200), at(300), at(400)]).toEqual([['n0'], ['n0'], ['n0', 'n1'], ['n0', 'n1'], ['n1'], ['n1'], [], ['n2'], []]);
  });

  it('the next change is the next start or end; a piece taken down has none', () => {
    expect([0, 50, 100, 200, 300, 400].map((now) => nextNewsChange(items, now))).toEqual([50, 100, 200, 300, 400, null]);
    expect(nextNewsChange([item('n3', 500, 500)], 0)).toBeNull();
  });
});
