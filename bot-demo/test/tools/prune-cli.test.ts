// The prune command's options and its summary (tools/prune/prune.mjs), without a database.
// Nothing here passes --live: the real project's branch is the owner's alone (OPERATIONS.md).
import { describe, expect, it } from 'vitest';
import { emulatorDatabase } from '../../tools/prune/lib/db.mjs';
import { describe as summarize, parseArgs } from '../../tools/prune/prune.mjs';

const empty = () => ({
  listed: 0, go: 0, goBytes: 0, deleted: 0, chats: 0, freed: 0, young: 0,
  held: {
    broken: { n: 0, oldest: 0 }, pend: { n: 0, oldest: 0 }, running: { n: 0, oldest: 0 }, unreviewed: { n: 0, oldest: 0 }, unapplied: { n: 0, oldest: 0 },
    reported: { n: 0, oldest: 0 },
  },
  orphans: { found: 0, deleted: 0, freed: 0 },
  stoppedBy: null as null | 'max' | 'stopped',
});

describe('the options', () => {
  it('without any it is a dry run on the emulator of the app\'s emulator mode, keeping 14 days', () => {
    expect(parseArgs([], {})).toEqual({
      apply: false, exact: false, list: false, keepDays: 14, max: Infinity, project: 'demo-scape-fb', emulator: '127.0.0.1:9100',
    });
    expect(parseArgs([], { FIREBASE_DATABASE_EMULATOR_HOST: '127.0.0.1:9101' }).emulator).toBe('127.0.0.1:9101');
  });

  it('takes --apply, --exact, --list, --days, --max, --project and --emulator', () => {
    expect(parseArgs(['--apply', '--exact', '--list', '--days', '30', '--max', '5', '--project', 'demo-scape-x', '--emulator', 'localhost:9200'], {}))
      .toEqual({ apply: true, exact: true, list: true, keepDays: 30, max: 5, project: 'demo-scape-x', emulator: 'localhost:9200' });
  });

  it('never keeps less than 14 days, and refuses what it does not know', () => {
    expect(() => parseArgs(['--days', '13'], {})).toThrow(/at least 14/);
    expect(() => parseArgs(['--days', '7.5'], {})).toThrow(/whole number/);
    expect(() => parseArgs(['--max', '0'], {})).toThrow(/at least 1/);
    expect(() => parseArgs(['--max'], {})).toThrow(/needs a value/);
    expect(() => parseArgs(['--days', '--apply'], {})).toThrow(/needs a value/);
    expect(() => parseArgs(['--yes'], {})).toThrow(/unknown option --yes/);
    expect(() => parseArgs(['apply'], {})).toThrow(/unknown option apply/);
  });

  it('the emulator database takes only a loopback host and a demo- project', () => {
    expect(emulatorDatabase({ host: '127.0.0.1:9100', project: 'demo-scape-fb' }).label)
      .toBe('the emulator at 127.0.0.1:9100, namespace demo-scape-fb-default-rtdb');
    expect(emulatorDatabase({ host: '127.0.0.1:9100', project: 'demo-scape-fb' }).live).toBe(false);
    for (const host of ['10.0.0.5:9100', 'example.com:9100', '127.0.0.1', 'https://127.0.0.1:9100']) {
      expect(() => emulatorDatabase({ host, project: 'demo-scape-fb' }), host).toThrow(/on this machine/);
    }
    for (const project of ['scape', 'Demo-scape', 'demo-', 'demo-scape/../x', 'demo-scape?x=1']) {
      expect(() => emulatorDatabase({ host: '127.0.0.1:9100', project }), project).toThrow(/starts with demo-/);
    }
  });
});

describe('the summary', () => {
  it('a dry run says what would go and why the rest stays', () => {
    const s = { ...empty(), listed: 12, go: 3, goBytes: 123_456, young: 4 };
    s.held.running = { n: 2, oldest: 41 * 86_400_000 };
    s.held.unreviewed = { n: 1, oldest: 15 * 86_400_000 };
    s.orphans.found = 1;
    expect(summarize(s, { apply: false, exact: false, keepDays: 14 }).split('\n')).toEqual([
      'Would delete 3 matches older than 14 days: about 0.1 MB.',
      'Found 12 matches. Kept: 4 younger than 14 days.',
      'Kept although old: 2 still running (no final result) (oldest 41 days).',
      'Kept although old: 1 a dispute nobody reviewed (oldest 15 days).',
      'Chats whose match is gone: 1 would go too.',
      'Nothing was deleted. Add --apply to delete.',
    ]);
  });

  it('counts the old matches it keeps by reason, an open report about a player among them', () => {
    const s = { ...empty(), listed: 5, go: 1, goBytes: 30_000 };
    s.held.unreviewed = { n: 2, oldest: 60 * 86_400_000 };
    s.held.reported = { n: 1, oldest: 20 * 86_400_000 };
    expect(summarize(s, { apply: true, exact: false, keepDays: 14 }).split('\n')).toEqual([
      'Deleted 0 matches (0 with a chat): 0.000 MB freed (estimated from their move counts).',
      'Found 5 matches. Kept: 0 younger than 14 days.',
      'Kept although old: 2 a dispute nobody reviewed (oldest 60 days).',
      'Kept although old: 1 named by an open report about a player (oldest 20 days).',
    ]);
  });

  it('a run with --apply says what it freed, and how to go on after a stop', () => {
    const s = { ...empty(), listed: 9, go: 3, deleted: 2, chats: 1, freed: 61_000, stoppedBy: 'max' as const };
    expect(summarize(s, { apply: true, exact: true, keepDays: 14 }).split('\n')).toEqual([
      'Deleted 2 matches (1 with a chat): 0.061 MB freed (counted).',
      'Found 9 matches. Kept: 0 younger than 14 days.',
      'Stopped at --max. Run the same command again to go on.',
    ]);
    const one = { ...empty(), deleted: 1, freed: 2_500_000, stoppedBy: 'stopped' as const };
    expect(summarize(one, { apply: true, exact: false, keepDays: 30 }).split('\n')).toEqual([
      'Deleted 1 match (0 with a chat): 2.5 MB freed (estimated from their move counts).',
      'Found 0 matches. Kept: 0 younger than 30 days.',
      'Stopped. Every match is whole or gone; run the same command again to go on.',
    ]);
  });
});
