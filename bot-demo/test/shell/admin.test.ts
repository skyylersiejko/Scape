// @vitest-environment happy-dom
// The staff screen (screens/AdminScreen.ts) and its tabs (admin/registry.ts), with a fake
// database: who counts as staff, which tabs a role gets, one tab open at a time, and that
// players who are not staff learn nothing from #/admin. The database rules decide what staff
// may really do; this only checks what the screen offers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminTab, AdminTabContext } from '../../src/admin/registry';
import { readStaffRole, type StaffRole } from '../../src/net/mod';
import type { ShellContext } from '../../src/main';
import type { FirebaseClient } from '../../src/net/firebase';
import { AdminScreen } from '../../src/screens/AdminScreen';
import { FakeMatchmaker, fakeContext } from '../screens/lobby-fakes';
import { boom, count, probe, type ProbeHooks } from './probes';

const DENIED = new Error('Permission denied');

/** A database holding `rows`; an Error as a row is what reading it fails with. */
function database(rows: Record<string, unknown>) {
  const reads: string[] = [];
  const client = {
    db: {},
    sdk: {
      database: {
        ref: (_db: unknown, path: string) => path,
        get: async (path: string) => {
          reads.push(path);
          if (rows[path] instanceof Error) throw rows[path];
          return { val: () => rows[path] ?? null };
        },
      },
    },
  };
  return { client: client as unknown as FirebaseClient, reads };
}

const STAFF: Record<StaffRole, Record<string, unknown>> = {
  admin: { 'admins/me1': true },
  mod: { 'mods/me1': true },
};

describe('readStaffRole', () => {
  const role = (rows: Record<string, unknown>) => readStaffRole({ client: database(rows).client, uid: 'me1' });

  it.each<[string, Record<string, unknown>, StaffRole | null]>([
    ['an admin', STAFF.admin, 'admin'],
    ['a moderator', STAFF.mod, 'mod'],
    ['both', { ...STAFF.admin, ...STAFF.mod }, 'admin'],
    ['someone else', {}, null],
    ['anything but true', { 'admins/me1': 'true', 'mods/me1': 1 }, null],
    ['another player\'s entry', { 'admins/opp1': true }, null],
    ['a moderator whose admin entry cannot be read', { ...STAFF.mod, 'admins/me1': DENIED }, 'mod'],
    ['entries that cannot be read', { 'admins/me1': DENIED, 'mods/me1': DENIED }, null],
  ])('%s', async (_who, rows, expected) => {
    expect(await role(rows)).toBe(expected);
  });
});

describe('AdminScreen', () => {
  let log: string[];
  let screen: AdminScreen | null;

  beforeEach(() => {
    log = [];
    screen = null;
  });

  afterEach(() => {
    screen?.destroy();
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  function tab(id: string, order: number, minRole: StaffRole = 'mod', hooks: ProbeHooks<AdminTabContext> = {}): AdminTab {
    return { id, label: `The ${id} tab`, order, minRole, mount: probe(log, id, hooks) };
  }

  function open(rows: Record<string, unknown>, tabs: readonly AdminTab[]) {
    const { ctx, navigate } = fakeContext();
    const { client, reads } = database(rows);
    const shell: ShellContext = { ...ctx, client, mm: new FakeMatchmaker() };
    screen = new AdminScreen(shell, tabs);
    document.body.replaceChildren(screen.getElement());
    return { navigate, reads };
  }

  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
  const tabButtons = () => [...document.querySelectorAll<HTMLElement>('[data-tab]')];
  const openTab = () => tabButtons().filter((button) => button.getAttribute('aria-current') === 'true')
    .map((button) => button.dataset.tab);

  it('without tabs says nothing is available, and does not look up who you are', async () => {
    const { reads } = open(STAFF.admin, []);
    await flush();
    expect($('#admin-message')!.textContent).toBe('Nothing is available here.');
    expect(reads).toEqual([]);
  });

  it('shows other players that same page: no tab, no name of one, nothing about staff', async () => {
    open({}, []);
    const empty = document.body.innerHTML;
    open({}, [tab('reports', 1), tab('switches', 2, 'admin')]);
    await flush();
    expect(document.body.innerHTML).toBe(empty);
    expect(document.body.textContent).not.toMatch(/admin|staff|moderat/i);
    expect(log).toEqual([]);
  });

  it('shows a moderator the tabs for moderators, the first one open', async () => {
    let role: StaffRole | null = null;
    open(STAFF.mod, [
      tab('log', 30), tab('switches', 10, 'admin'), tab('reports', 20, 'mod', { mount: (ctx) => { role = ctx.role; } }),
    ]);
    await flush();
    expect(tabButtons().map((button) => button.textContent)).toEqual(['The reports tab', 'The log tab']);
    expect(openTab()).toEqual(['reports']);
    expect($('#admin-tab #reports')).not.toBeNull();
    expect(role).toBe('mod');
  });

  it('shows an admin every tab, and one at a time', async () => {
    open(STAFF.admin, [tab('reports', 20), tab('switches', 10, 'admin')]);
    await flush();
    expect(openTab()).toEqual(['switches']);
    log.length = 0;
    $('[data-tab="reports"]')!.click();
    expect(log).toEqual(['dispose switches', 'mount reports', 'update reports']);
    expect(openTab()).toEqual(['reports']);
    expect([...$('#admin-tab')!.querySelectorAll('[id]')].map((node) => node.id)).toEqual(['reports']);
  });

  it('keeps going when a tab fails to open or to close', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    open(STAFF.mod, [tab('bad', 10, 'mod', { mount: boom }), tab('worse', 20, 'mod', { dispose: boom }), tab('good', 30)]);
    await flush();
    expect($('#admin-tab')!.textContent).toBe('This tab could not be opened.');
    $('[data-tab="worse"]')!.click();
    $('[data-tab="good"]')!.click();
    expect($('#admin-tab #good')).not.toBeNull();
    expect(errors).toHaveBeenCalledTimes(2);
  });

  it('disposes the open tab when the player leaves, and opens none after that', async () => {
    open(STAFF.mod, [tab('reports', 10)]);
    await flush();
    screen!.destroy();
    screen!.destroy();
    expect(count(log, 'dispose reports')).toBe(1);

    log.length = 0;
    open(STAFF.mod, [tab('reports', 10)]);
    screen!.destroy(); // while the role is still being read
    await flush();
    expect(log).toEqual([]);
  });

  it('goes back to the lobby from both pages', async () => {
    for (const rows of [{}, STAFF.mod]) {
      const { navigate } = open(rows, [tab('reports', 10)]);
      await flush();
      $('#btn-admin-back')!.click();
      expect(navigate.mock.calls).toEqual([[{ name: 'lobby' }, { replace: true }]]);
    }
  });
});
