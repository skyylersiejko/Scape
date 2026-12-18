// @vitest-environment happy-dom
// "Export debug log" over a no contest (src/ui/match/ExportDebugLog.ts): shown only after a no
// contest, only while this device keeps its record of the match; the file holds that one record,
// nothing else of the device; the button says what is in it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEBUG_STORAGE_PREFIX, SECRET_STORAGE_PREFIX, type Outcome } from '../../src/net/contract';
import { memoryStore } from '../../src/match/online/storage';
import * as chromeItems from '../../src/screens/match/chrome-items';
import type { MountedItem } from '../../src/screens/match/chrome';
import { EXPORT_TEXT, debugFileName, debugLogText, exportDebugLog, mountExportDebugLog } from '../../src/ui/match/ExportDebugLog';

const MID = '-Nmatch0000000000001';
const OTHER = '-Nmatch0000000000002';
const RECORD = { v: 2, mid: MID, me: 'alice1', savedAt: 5, why: 'digest', seq: 6, meta: null, setup: null, head: null, actions: {}, presence: null, result: null, digests: ['0123456789abcdef'], userAgent: 'Test browser' };

let outcome: Outcome;
const session = { mid: MID, get outcome() { return outcome; } };
const mounted: MountedItem[] = [];
let blobs: Blob[];

function mount(store = memoryStore()): { item: MountedItem; box: () => HTMLElement } {
  const item = mountExportDebugLog({ session } as never, store);
  mounted.push(item);
  document.body.replaceChildren(item.el!);
  item.update?.();
  return { item, box: () => document.getElementById('match-debug-export')! };
}

beforeEach(() => {
  vi.useFakeTimers();
  outcome = { kind: 'open' };
  blobs = [];
  vi.spyOn(console, 'error');
  vi.stubGlobal('URL', Object.assign(Object.create(URL), {
    createObjectURL: (blob: Blob) => { blobs.push(blob); return `blob:test/${blobs.length}`; },
    revokeObjectURL: () => {},
  }));
});
afterEach(() => {
  for (const item of mounted.splice(0)) item.dispose();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Export debug log', () => {
  it('is a match chrome item over the result', () => {
    expect(Object.values(chromeItems)).toContain(exportDebugLog);
    expect(exportDebugLog).toMatchObject({ id: 'export-debug-log', slot: 'result' });
  });

  it('shows only after a no contest, while this device keeps its record, and says what is in it', () => {
    const store = memoryStore({ [DEBUG_STORAGE_PREFIX + MID]: JSON.stringify(RECORD) });
    const { item, box } = mount(store);
    expect(box().hidden).toBe(true);
    outcome = { kind: 'claimed', w: 'alice1', why: 'game' };
    item.update!();
    expect(box().hidden).toBe(true);
    outcome = { kind: 'nocontest', why: 'dispute' };
    item.update!();
    expect(box().hidden).toBe(false);
    expect(document.getElementById('btn-export-debug-log')!.textContent).toBe(EXPORT_TEXT.button);
    expect(box().textContent).toContain(EXPORT_TEXT.what);
  });

  it('appears when the record is written a moment after the no contest', async () => {
    const store = memoryStore();
    outcome = { kind: 'nocontest', why: 'stale' };
    const { box } = mount(store);
    expect(box().hidden).toBe(true);
    store.setItem(DEBUG_STORAGE_PREFIX + MID, JSON.stringify(RECORD));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(box().hidden).toBe(false);
  });

  it('saves a file with that one record, and nothing else of the device', async () => {
    const store = memoryStore({
      [DEBUG_STORAGE_PREFIX + MID]: JSON.stringify(RECORD),
      [DEBUG_STORAGE_PREFIX + OTHER]: JSON.stringify({ ...RECORD, mid: OTHER, why: 'other match' }),
      [SECRET_STORAGE_PREFIX + MID]: 'a'.repeat(64),
      'scape.autopass.v1': '{"on":false}',
    });
    outcome = { kind: 'nocontest', why: 'dispute' };
    mount(store);
    const clicked: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(`${this.getAttribute('download')} ${this.getAttribute('href')}`);
    });
    document.getElementById('btn-export-debug-log')!.click();
    expect(clicked).toEqual([`${debugFileName(MID)} blob:test/1`]);
    expect(debugFileName(MID)).toBe(`scape-debug-${MID}.json`);
    const text = await blobs[0].text();
    expect(JSON.parse(text)).toEqual(RECORD);
    expect(text).not.toContain(OTHER);
    expect(text).not.toContain('a'.repeat(64));
    expect(text).not.toContain('autopass');
    expect(document.getElementById('match-debug-said')!.textContent).toBe(EXPORT_TEXT.saved(debugFileName(MID)));
    expect(document.querySelector('a[download]')).toBeNull(); // the link went with the click
  });

  it('says so when the record is gone by the time of the click', () => {
    const store = memoryStore({ [DEBUG_STORAGE_PREFIX + MID]: JSON.stringify(RECORD) });
    outcome = { kind: 'nocontest', why: 'dispute' };
    mount(store);
    store.removeItem(DEBUG_STORAGE_PREFIX + MID);
    document.getElementById('btn-export-debug-log')!.click();
    expect(blobs).toEqual([]);
    expect(document.getElementById('match-debug-said')!.textContent).toBe(EXPORT_TEXT.missing);
  });

  it('reads a record that is not JSON as it is, and none from a device without storage', () => {
    expect(debugLogText(memoryStore({ [DEBUG_STORAGE_PREFIX + MID]: 'not json' }), MID)).toBe('not json');
    expect(debugLogText(null, MID)).toBeNull();
    expect(debugLogText(memoryStore(), MID)).toBeNull();
  });
});
