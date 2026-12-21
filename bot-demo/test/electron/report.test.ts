import { describe, expect, it } from 'vitest';
import { Check, TITLES, differences, newChecks, table } from '../../tools/electron/lib/report.mjs';
import { CannotRun } from '../../tools/electron/lib/stage.mjs';

/** The report of the packaged-app check (tools/electron/lib/report.mjs): when a check passes, and when two runs agree. */

const check = () => new Check('C0', 'A check');

describe('a check\'s status', () => {
  it('is skipped while nobody has looked, and passes once something was found without a problem', () => {
    const c = check();
    expect(c.status).toBe('skipped');
    expect(c.reason).toMatch(/earlier step failed/);
    c.fact('origin', 'file://');
    expect(c.status).toBe('pass');
    expect(c.toJSON()).not.toHaveProperty('reason');
  });

  it('is fail with any problem, and says why, with its cause and cure', () => {
    const c = check();
    expect(c.expect(1 > 0, 'never shown')).toBe(true);
    expect(c.expect(false, 'It is dark.', { cause: 'No lamp.', fix: 'A lamp.', when: 'now' })).toBe(false);
    expect(c.toJSON()).toMatchObject({ status: 'fail', reason: 'It is dark.', problems: [{ what: 'It is dark.', cause: 'No lamp.', fix: 'A lamp.', when: 'now' }] });
  });

  it('a problem outweighs pending and skipped, so neither can hide one', () => {
    const c = check();
    c.pending('Waits for a screen.');
    expect(c.status).toBe('pending');
    c.problem('Broken already.');
    expect(c.status).toBe('fail');
    const s = check();
    s.skip('Not asked for.');
    s.problem('Broken.');
    expect(s.status).toBe('fail');
  });

  it('names the same problem once', () => {
    const c = check();
    c.problem('Again.');
    c.problem('Again.');
    expect(c.problems).toHaveLength(1);
  });
});

describe('part', () => {
  it('adds up the time and returns what the part returned', async () => {
    const c = check();
    expect(await c.part('One', async () => 7)).toBe(7);
    const first = c.ms;
    await c.part('Two', () => new Promise((done) => { setTimeout(done, 20); }));
    expect(c.ms).toBeGreaterThan(first + 10);
  });

  it('turns an error into a problem, with its first line only, and goes on', async () => {
    const c = check();
    let told: unknown = null;
    const result = await c.part('Opening', async () => { throw new Error('no window\n  at a secret place'); }, (error: unknown) => { told = error; });
    expect(result).toBeUndefined();
    expect(told).toBeInstanceOf(Error);
    expect(c.reason).toBe('Opening: no window');
  });

  it('lets an error through that says the check cannot do its work: that is no result', async () => {
    const c = check();
    await expect(c.part('Opening', async () => { throw new CannotRun('no Chrome'); })).rejects.toThrow('no Chrome');
    expect(c.problems).toEqual([]);
  });
});

it('a check can take over another one\'s findings and problems, under its name', () => {
  const c13 = check();
  const c1 = new Check('C1', 'Origin');
  c1.fact('origin', 'file://');
  c1.problem('No window.', { fix: 'A window.' });
  c13.include('C1', c1);
  expect(c13.toJSON()).toMatchObject({ status: 'fail', facts: { C1: { origin: 'file://' } }, problems: [{ what: 'C1: No window.', fix: 'A window.' }] });
});

describe('two runs', () => {
  const run = (change: (checks: ReturnType<typeof newChecks>) => void = () => {}) => {
    const checks = newChecks();
    checks.C1.fact('origin', 'file://');
    checks.C4.fact('screens', { Lobby: { back: 'Back', leadsTo: '#/' }, Start: { back: null } });
    checks.C10.measure('moves', 208);
    change(checks);
    return { checks: Object.fromEntries(Object.entries(checks).map(([id, c]) => [id, c.toJSON()])) };
  };

  it('agree when statuses and facts are equal, whatever was measured and however long it took', () => {
    const other = run((c) => {
      c.C10.measure('moves', 12);
      c.C1.ms = 99_000;
      c.C4.fact('screens', { Start: { back: null }, Lobby: { leadsTo: '#/', back: 'Back' } }); // another order
    });
    expect(differences(run(), other)).toEqual([]);
  });

  it('differ when a status changes', () => {
    expect(differences(run(), run((c) => c.C1.problem('Gone.')))).toEqual(['C1: pass, then fail']);
  });

  it('differ when a fact changes, appears or goes, at any depth', () => {
    expect(differences(run(), run((c) => c.C4.fact('screens', { Lobby: { back: 'Leave', leadsTo: '#/' }, Start: { back: null } })))).toHaveLength(1);
    expect(differences(run(), run((c) => c.C1.fact('secure', true)))).toEqual(['C1 secure: undefined, then true']);
    expect(differences(run((c) => c.C1.fact('list', [1, 2])), run((c) => c.C1.fact('list', [1])))).toHaveLength(1);
    expect(differences(run((c) => c.C1.fact('x', [])), run((c) => c.C1.fact('x', {})))).toHaveLength(1);
  });
});

it('has C1 to C15, in order, and the table shows each with its reason', () => {
  expect(Object.keys(TITLES)).toEqual(Array.from({ length: 15 }, (_, i) => `C${i + 1}`));
  const checks = newChecks();
  checks.C1.fact('origin', 'app://scape');
  checks.C2.problem('Wrong sum.');
  const lines = table(checks).split('\n');
  expect(lines[0]).toMatch(/^C1 +pass +0\.0 s {2}The page runs from app:\/\/scape$/);
  expect(lines[2].trim()).toBe('Wrong sum.');
});
