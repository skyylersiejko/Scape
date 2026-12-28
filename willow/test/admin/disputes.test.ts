// @vitest-environment happy-dom
// The staff screen's Disputes tab (admin/disputes/) on the fake database of chat-fakes.ts, with
// the rules of disputes-fakes.ts: whom open disputes keep out of ranked and how long each has
// waited, the replay of a whole match with its verdict on top, both hands at any move, a casual
// review and a ranked ruling with its rating change, and the tab closing when the admin role
// goes. The matches are real games around real commitments; the real rules are in
// test/net/disputes.emulator.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACT_TEXT } from '../../src/admin/acts';
import { tabsFor, type AdminTab, type AdminTabContext } from '../../src/admin/registry';
import * as tabItems from '../../src/admin/tab-items';
import { DZ_TEXT, disputesTab } from '../../src/admin/disputes/DisputesTab';
import { REPLAY_TEXT, WHY_WORDS, actionText, gapText, waitText } from '../../src/admin/disputes/ReplayView';
import { TAB_TEXT } from '../../src/admin/tabs/ReportsTab';
import { LIMITS, PROTOCOL_VERSION, actionKey, type ActionEntry, type MatchHead } from '../../src/net/contract';
import { DISPUTES_TEXT } from '../../src/net/disputes';
import { versionRefusal } from '../../src/match/replay/ReplayModel';
import type { MountedItem } from '../../src/screens/match/chrome';
import { FakeServer, guest, settle, type FakePage } from '../net/chat-fakes';
import { DISPUTE_CONFIG, disputesReads, disputesRules, ratingRow } from '../net/disputes-fakes';
import { withPush } from '../net/mod-fakes';
import { FakeMatchmaker } from '../screens/lobby-fakes';
import { movesOf, seatOf } from '../lib/log';
import { A, B, MID, PICK_A, PICK_B, playLog, type PlayedLog } from '../match/online/fixtures';
import { buildStartState } from '../../src/match/online/replay';
import { secretsFor, seedOf, setupOf } from '../match/replay/stored';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const AT = NOON - 3 * 3_600_000; // the match began three hours ago
const CASUAL = '-MmatchCasualFixtur1';

let server: FakeServer;
const ends: Array<() => void> = [];

/** A game of the fixtures' players as match `mid`, on this build's timers, around real commitments. */
async function game(mid: string, moves = 30): Promise<{ log: PlayedLog; setup: object }> {
  const secrets = secretsFor(`judge-${mid}`);
  const seed = await seedOf(secrets, mid);
  const picks = { [A]: { ...PICK_A, at: AT + 5_000 }, [B]: { ...PICK_B, at: AT + 6_000 } };
  const s0 = buildStartState({ mid, meta: { a: A, b: B, at: AT }, seed, picks, limits: LIMITS });
  if (!s0.ok) throw new Error(s0.reason);
  return { log: playLog(s0.state, moves, { seed: 3, t0: AT + 10_000 }), setup: await setupOf(A, B, secrets, picks, AT) };
}

/**
 * A ranked match where the writer of move 6 signed a wrong digest, and the other player's game
 * disputed it at once: the log stops there, both counts are up and the pair is kept apart.
 */
async function rankedCheat(): Promise<{ cheater: string; honest: string; log: PlayedLog }> {
  const { log, setup } = await game(MID);
  const bad: ActionEntry = { ...log.actions[actionKey(6)], h: 'deadbeefdeadbeef' };
  const cheater = { a: A, b: B }[bad.by];
  const honest = cheater === A ? B : A;
  const actions: Record<string, ActionEntry> = {};
  for (let n = 1; n <= 5; n++) actions[actionKey(n)] = log.actions[actionKey(n)];
  actions[actionKey(6)] = bad;
  const head: MatchHead = { seq: 6, by: cheater, at: bad.at, toAct: honest, h: bad.h, na: 3, nb: 3, ws: bad.at, pw: bad.at, ta: 0, tb: 0 };
  server.put({
    [`matches/${MID}`]: {
      meta: { a: A, b: B, mode: 'ranked', v: PROTOCOL_VERSION, at: AT, qa: 'r16', qb: 'r16', sa: 13, sb: 19, ra: 1250, rb: 1180, ga: 14, gb: 30, pl: false },
      setup, head, actions,
      result: { dispute: { [honest]: { seq: 6, why: 'digest', at: bad.at + 300 } } },
    },
    [`mod/disputes/${MID}_${honest}`]: { m: MID, u: honest, k: 'ranked', why: 'digest', seq: 6, at: bad.at + 300, x: { v: PROTOCOL_VERSION, hp: log.digests[5], hx: log.digests[6], d: 'digest mismatch at 6', ua: 'Test browser' } },
    [`rk/dz/${A}`]: { n: 3, m: MID },
    [`rk/dz/${B}`]: { n: 1, m: MID },
    [`rk/pz/${A}/${B}`]: MID,
    [`rk/pz/${B}/${A}`]: MID,
    [`ratings/${A}`]: ratingRow(1250, 14, AT - 86_400_000),
    [`ratings/${B}`]: ratingRow(1180, 30, AT - 86_400_000),
  });
  return { cheater, honest, log };
}

/** A casual match that a player disputed though nothing was wrong. */
async function casualDispute(): Promise<void> {
  const { log, setup } = await game(CASUAL, 12);
  server.put({
    [`matches/${CASUAL}`]: { meta: { a: A, b: B, mode: 'casual', v: PROTOCOL_VERSION, at: AT }, setup, head: log.head, actions: log.actions, result: { dispute: { [B]: { seq: 4, why: 'illegal', at: NOON - 600_000 } } } },
    [`mod/disputes/${CASUAL}_${B}`]: { m: CASUAL, u: B, k: 'casual', why: 'illegal', seq: 4, at: NOON - 600_000 },
  });
}

function adminCtx(uid = 'adm1'): { page: FakePage; ctx: AdminTabContext } {
  server.put({ [`admins/${uid}`]: true });
  const page = guest(server, uid);
  return { page, ctx: { ...withPush(page).ctx, mm: new FakeMatchmaker(), role: 'admin' } };
}

async function mount(tab: AdminTab, ctx: AdminTabContext): Promise<HTMLElement> {
  const item: MountedItem = tab.mount(ctx);
  ends.push(() => item.dispose());
  document.body.replaceChildren(item.el!);
  await settle(1_000);
  return item.el!;
}

/** Lets the timers run, a little at a time, until `ok` holds. */
async function until(what: string, ok: () => boolean, limitMs = 20_000): Promise<void> {
  for (let t = 0; t < limitMs; t += 50) {
    if (ok()) return;
    await vi.advanceTimersByTimeAsync(50);
  }
  throw new Error(`never: ${what}`);
}

const $ = <T extends HTMLElement = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const text = (selector: string): string | null => $(selector)?.textContent ?? null;
const press = (selector: string) => $<HTMLButtonElement>(selector)!.click();
const choose = (name: string, value: string) => {
  const radio = $<HTMLInputElement>(`input[name="${name}"][value="${value}"]`)!;
  radio.checked = true;
  radio.dispatchEvent(new Event('change', { bubbles: true }));
};
const openRow = async (key: string) => {
  document.querySelector<HTMLButtonElement>(`li[data-key="${key}"] button[data-act="open"]`)!.click();
  await until('the verdict', () => $('#dz-verdict') !== null);
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  // The pure-JS SHA-256: Web Crypto answers outside the fake clock.
  vi.stubGlobal('crypto', undefined);
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn');
  server = new FakeServer();
  server.put({
    ...DISPUTE_CONFIG,
    [`profiles/${A}`]: { n: 'Alice', k: 'alice', at: 1 },
    [`profiles/${B}`]: { n: 'Bob', k: 'bob', at: 1 },
  });
  server.rule = disputesRules();
  server.mayRead = disputesReads(server);
});
afterEach(() => {
  for (const end of ends.splice(0)) end();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the tab', () => {
  it('is for admins only, after Reports', () => {
    const all = Object.values(tabItems) as AdminTab[];
    expect(all).toContain(disputesTab);
    expect(tabsFor('mod', all).map((t) => t.id)).not.toContain('disputes');
    expect(tabsFor('admin', all).map((t) => t.id)).toContain('disputes');
    expect(disputesTab).toMatchObject({ label: 'Disputes', minRole: 'admin' });
    expect(disputesTab.order).toBeGreaterThan(10);
    expect(disputesTab.order).toBeLessThan(20);
  });

  it('shows first whom open disputes keep out of ranked, then open disputes with how long they have waited', async () => {
    const { honest } = await rankedCheat();
    await casualDispute();
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    await until('who waits', () => $('#dz-waiting-list') !== null);
    expect(text('#dz-summary')).toBe(DZ_TEXT.summary(2, 2));
    const waiting = [...document.querySelectorAll<HTMLElement>('#dz-waiting-list > li')];
    expect(waiting.map((li) => [li.dataset.uid, li.dataset.paused])).toEqual([[A, 'true'], [B, 'false']]);
    expect(waiting[0].textContent).toContain(`Alice ${A}${DZ_TEXT.paused(3, 3)}`);
    expect(waiting[1].textContent).toContain(DZ_TEXT.counted(1, 3));
    // Open disputes, the longest waiting first: the ranked one is three hours old.
    const open = [...document.querySelectorAll<HTMLElement>('#dz-open-list > li')];
    expect(open.map((li) => li.dataset.key)).toEqual([`${MID}_${honest}`, `${CASUAL}_${B}`]);
    expect(open[0].textContent).toContain(`move 6: ${WHY_WORDS.digest}`);
    expect(open[0].textContent).toMatch(/waiting 2 h 5\d min/);
    expect(open[1].textContent).toContain('waiting 10 min');
    expect(text('#dz-done')).toContain(DZ_TEXT.noDone);
    expect(text('#dz-often')).toContain(DZ_TEXT.noOften);
  });

  it('a ranked dispute under 100 newer records: no sentence speaks of more than the records read, and Load older finds who waits (review social, S4)', async () => {
    const { honest } = await rankedCheat();
    // 100 newer records, of casual disputes reviewed already.
    server.put(Object.fromEntries(Array.from({ length: 100 }, (_, i) => {
      const m = `-Ncasual${String(i).padStart(12, '0')}`;
      return [`mod/disputes/${m}_${B}`, { m, u: B, k: 'casual', why: 'illegal', seq: 4, at: NOON - 60_000 + i, rv: { r: 'rejected', by: 'adm2', at: NOON - 1_000, log: '-Nlog' } }];
    })));
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    expect(text('#dz-summary')).toBe(DZ_TEXT.summaryAmong(0, 100));
    expect(text('#btn-dz-older')).toBe(TAB_TEXT.older);
    expect(text('#dz-waiting')).toBe(`${DZ_TEXT.waiting}${DZ_TEXT.noRankedAmong(100)} ${TAB_TEXT.older}`);
    expect(text('#dz-open')).toContain(DZ_TEXT.noOpenAmong(100));
    press('#btn-dz-waiting-older');
    await until('who waits', () => $('#dz-waiting-list') !== null);
    // The oldest record shown comes again with its page: one more, and that is all there are.
    expect(text('#dz-summary')).toBe(DZ_TEXT.summary(1, 101));
    expect($('#btn-dz-older')).toBeNull();
    expect($('#btn-dz-waiting-older')).toBeNull();
    expect([...document.querySelectorAll<HTMLElement>('#dz-waiting-list > li')].map((li) => [li.dataset.uid, li.dataset.paused])).toEqual([[A, 'true'], [B, 'false']]);
    expect([...document.querySelectorAll<HTMLElement>('#dz-open-list > li')].map((li) => li.dataset.key)).toEqual([`${MID}_${honest}`]);
  });

  it('who waits, while the list has not been read to its end, says it speaks of the records read', async () => {
    await rankedCheat();
    // 99 newer records of reviewed casual disputes: with the ranked one, a full page.
    server.put(Object.fromEntries(Array.from({ length: 99 }, (_, i) => {
      const m = `-Ncasual${String(i).padStart(12, '0')}`;
      return [`mod/disputes/${m}_${B}`, { m, u: B, k: 'casual', why: 'illegal', seq: 4, at: NOON - 60_000 + i, rv: { r: 'rejected', by: 'adm2', at: NOON - 1_000, log: '-Nlog' } }];
    })));
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    await until('who waits', () => $('#dz-waiting-list') !== null);
    expect(text('#dz-summary')).toBe(DZ_TEXT.summaryAmong(1, 100));
    expect(text('#dz-waiting .dz-among')).toBe(`${DZ_TEXT.waitingAmong(100)} ${TAB_TEXT.older}`);
    press('#btn-dz-older');
    await until('the end of the list', () => text('#dz-summary') === DZ_TEXT.summary(1, 100));
    expect($('#dz-waiting .dz-among')).toBeNull();
    expect($('#dz-waiting-list')).not.toBeNull();
  });

  it('closes, with a sentence, when the admin role goes: the replay too', async () => {
    const { honest } = await rankedCheat();
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    await openRow(`${MID}_${honest}`);
    server.put({ 'admins/adm1': null });
    await until('the tab closes', () => text('#dz-status') === ACT_TEXT.adminGone);
    expect($('#dz-case')).toBeNull();
  });
});

describe('drawn again, every minute and at every change of the list, the tab leaves whoever works in it alone', () => {
  const openIn = (list: string, row: string) => $(`#${list} > li${row} button[data-act="open"]`)!;
  const type = (value: string): HTMLInputElement => {
    const input = $<HTMLInputElement>('#dz-find-mid')!;
    input.focus();
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input;
  };
  const MINUTE = 60_000;

  it('who types a match id goes on typing', async () => {
    await casualDispute();
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    const input = type('-Nma');
    input.setSelectionRange(2, 2);
    const here = () => [document.activeElement === input, input.isConnected, input.value, input.selectionStart];
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(text('#dz-open-list')).toContain('waiting 11 min'); // drawn again
    expect(here()).toEqual([true, true, '-Nma', 2]);
    await rankedCheat(); // a dispute comes in, and then who waits for a ruling
    await until('who waits', () => $('#dz-waiting-list') !== null);
    expect(text('#dz-summary')).toBe(DZ_TEXT.summary(2, 2));
    expect(here()).toEqual([true, true, '-Nma', 2]);
  });

  it('"Open the replay" keeps the focus, in both lists, and takes it along when somebody reviews the dispute', async () => {
    const { honest } = await rankedCheat();
    await casualDispute();
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    await until('who waits', () => $('#dz-waiting-list') !== null);
    const scrolled = vi.spyOn(HTMLElement.prototype, 'focus');

    openIn('dz-waiting-list', `[data-uid="${A}"]`).focus();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(text('#dz-open-list')).toContain('waiting 11 min');
    expect(document.activeElement).toBe(openIn('dz-waiting-list', `[data-uid="${A}"]`));
    expect(scrolled).toHaveBeenLastCalledWith({ preventScroll: true }); // who has scrolled on is not taken back

    const casual = `[data-key="${CASUAL}_${B}"]`;
    openIn('dz-open-list', casual).focus();
    server.put({ [`mod/disputes/${CASUAL}_${A}`]: { m: CASUAL, u: A, k: 'casual', why: 'illegal', seq: 4, at: NOON - 500_000 } });
    await settle(1_000);
    expect(text('#dz-summary')).toBe(DZ_TEXT.summary(3, 3));
    expect(document.activeElement).toBe(openIn('dz-open-list', casual));
    server.put({ [`mod/disputes/${CASUAL}_${B}/rv`]: { r: 'rejected', by: 'adm2', at: NOON, log: '-Nlog' } });
    await settle(1_000);
    expect(document.activeElement).toBe(openIn('dz-done-list', casual));
    expect($(`#dz-open-list > li[data-key="${MID}_${honest}"]`)).not.toBeNull();
  });

  it('what was typed is still there after a replay, and after the role was gone', async () => {
    await casualDispute();
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    type('-Nma');
    await openRow(`${CASUAL}_${B}`);
    expect($('#dz-find')).toBeNull();
    press('#btn-dz-back');
    expect($<HTMLInputElement>('#dz-find-mid')!.value).toBe('-Nma');
    server.put({ 'admins/adm1': null });
    await until('the tab closes', () => text('#disputes') === ACT_TEXT.adminGone);
    server.put({ 'admins/adm1': true });
    await until('the list again', () => $('#dz-open-list') !== null);
    expect($<HTMLInputElement>('#dz-find-mid')!.value).toBe('-Nma');
    expect([...document.querySelectorAll('#disputes h2, #disputes h3')].map((h) => h.textContent)).toEqual(
      [DZ_TEXT.title, DZ_TEXT.waiting, `${DZ_TEXT.open} (1)`, `${DZ_TEXT.done} (0)`, DZ_TEXT.often, DZ_TEXT.find]);
  });
});

describe('the replay of a ranked cheat', () => {
  it('puts the verdict on top: the move that failed, who wrote it, whose account it supports', async () => {
    const { cheater, honest } = await rankedCheat();
    const names: Record<string, string> = { [A]: 'Alice', [B]: 'Bob' };
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    await openRow(`${MID}_${honest}`);
    expect($('#dz-verdict')!.dataset.verdict).toBe('fault');
    expect(text('#dz-verdict-text')).toBe(`The replay fails at move 6: ${WHY_WORDS.digest}. ${names[cheater]} wrote it.`);
    const claim = $(`#dz-claims li[data-uid="${honest}"]`)!;
    expect(claim.dataset.supports).toBe('disputer');
    expect(claim.textContent).toContain('It finds the same move and reason.');
    expect(claim.textContent).toContain('Its digest after move 6: '); // what the disputer's game saw
    // The ruling: the no contest stands unless the admin picks a winner; the replay's reading beside it.
    expect($<HTMLInputElement>('input[name="dz-winner"][value=""]')!.checked).toBe(true);
    expect(text('#dz-suggest')).toContain(`ruling ${names[honest]} the winner fits it`);
    expect($<HTMLInputElement>(`input[name="dz-review-${honest}"][value="upheld"]`)!.checked).toBe(true);
    expect(text('#dz-counts')).toContain('3 ranked games wait for a ruling; kept apart from the opponent until this ruling');
  });

  it('says so when the dispute names another move than the one that fails', async () => {
    const { honest } = await rankedCheat();
    server.put({ [`mod/disputes/${MID}_${honest}/seq`]: 9 });
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    await openRow(`${MID}_${honest}`);
    expect(text(`#dz-claims li[data-uid="${honest}"]`)).toContain('It finds move 6 instead (digest).');
  });

  it('lists the moves, and shows both hands, boards, rituals and the stack at any of them', async () => {
    const { log, honest } = await rankedCheat();
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    await openRow(`${MID}_${honest}`);
    const rows = [...document.querySelectorAll<HTMLElement>('#dz-move-table tbody tr')];
    expect(rows.map((tr) => tr.className.split(' ')[0])).toEqual(['is-ok', 'is-ok', 'is-ok', 'is-ok', 'is-ok', 'is-fail']);
    expect(rows[5].textContent).toContain(`FAILS (the game: ${log.digests[6]})`);
    // The game just before what failed.
    expect(text('#dz-state-title')).toBe(`${REPLAY_TEXT.state}: ${REPLAY_TEXT.afterMove(5)}`);
    const s5 = log.states[5];
    for (const seat of ['a', 'b'] as const) {
      const p = seat === 'a' ? s5.p1State : s5.p2State;
      const hand = [...document.querySelectorAll(`#dz-state-${seat} [data-zone="hand"] li`)].map((li) => li.getAttribute('data-card'));
      expect(hand, `${seat}'s hand`).toEqual(p.hand.map((c) => c.id));
      expect($(`#dz-state-${seat} [data-zone="battlefield"]`)).not.toBeNull();
      expect($(`#dz-state-${seat} [data-zone="ritual"]`)).not.toBeNull();
    }
    expect($('#dz-stack')).not.toBeNull();
    press('#btn-dz-first');
    expect(text('#dz-state-title')).toBe(`${REPLAY_TEXT.state}: ${REPLAY_TEXT.afterMove(0)}`);
    press('#btn-dz-next');
    expect(text('#dz-state-title')).toBe(`${REPLAY_TEXT.state}: ${REPLAY_TEXT.afterMove(1)}`);
    expect($('#dz-move-table tr.is-shown')!.dataset.seq).toBe('1');
    press('#btn-dz-failing');
    expect(text('#dz-state-title')).toBe(REPLAY_TEXT.computedAfter(6));
    expect($('#btn-dz-failing')!.getAttribute('aria-pressed')).toBe('true');
    press('#btn-dz-last');
    expect(text('#dz-state-title')).toBe(`${REPLAY_TEXT.state}: ${REPLAY_TEXT.afterMove(5)}`);
  });

  it('rules a winner after a question, with the rating change in the same update', async () => {
    const { honest, cheater } = await rankedCheat();
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    await openRow(`${MID}_${honest}`);
    choose('dz-winner', honest);
    $<HTMLInputElement>('#dz-note')!.value = 'signed a state the game never reached';
    press('#btn-dz-rule');
    await until('the question', () => $('#btn-dz-confirm-confirm') !== null);
    press('#btn-dz-confirm-confirm');
    await until('the ruling', () => $('#dz-ruled') !== null);
    const name = honest === A ? 'Alice' : 'Bob';
    expect(text('#dz-decide-result')).toBe(DISPUTES_TEXT.ruled(name));
    expect(text('#dz-ruled')).toContain(`${name} wins. Note: signed a state the game never reached`);
    expect(text('#dz-applied')).toContain('The ratings changed');
    expect(server.asked.filter((a) => a.ok)).toHaveLength(1);
    expect(server.value(`matches/${MID}/result/applied/w`)).toBe(honest);
    expect(server.value(`history/${cheater}/${MID}/why`)).toBe('ruled');
    expect(server.value(`mod/disputes/${MID}_${honest}/rv/r`)).toBe('upheld');
    expect(server.value('rk/pz')).toBeNull();
  });

  it('on a game it played and did not dispute, an admin may only let the no contest stand, and is told why', async () => {
    const { honest, cheater } = await rankedCheat();
    const { ctx } = adminCtx(cheater);
    await mount(disputesTab, ctx);
    await openRow(`${MID}_${honest}`);
    expect(text('#dz-own')).toBe(DISPUTES_TEXT.own);
    expect([...document.querySelectorAll<HTMLInputElement>('input[name="dz-winner"]')].map((input) => input.value)).toEqual(['']);
    press('#btn-dz-rule');
    await until('the question', () => $('#btn-dz-confirm-confirm') !== null);
    expect(text('#dz-confirm')).toContain('The no contest stands.');
    press('#btn-dz-confirm-confirm');
    await until('the ruling', () => $('#dz-ruled') !== null);
    expect(text('#dz-decide-result')).toBe(DISPUTES_TEXT.upheld);
    expect(server.value(`matches/${MID}/result/ruling`)).toMatchObject({ w: '', by: cheater });
  });

  it('on a game it played and disputed itself, an admin gets no ruling, and is told why', async () => {
    const { honest } = await rankedCheat();
    const { ctx } = adminCtx(honest);
    await mount(disputesTab, ctx);
    await openRow(`${MID}_${honest}`);
    expect(text('#dz-own')).toBe(DISPUTES_TEXT.ownDisputed);
    expect($('input[name="dz-winner"]')).toBeNull();
    expect($('#btn-dz-rule')).toBeNull();
    expect(text('#dz-counts')).not.toBeNull(); // what waits is still shown
    expect(server.asked).toHaveLength(0);
  });

  it('asks before it rules, and Cancel sends nothing', async () => {
    const { honest } = await rankedCheat();
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    await openRow(`${MID}_${honest}`);
    press('#btn-dz-rule');
    await until('the question', () => $('#btn-dz-confirm-cancel') !== null);
    press('#btn-dz-confirm-cancel');
    await settle(1_000);
    expect(server.asked).toHaveLength(0);
    expect($('#dz-ruled')).toBeNull();
  });
});

describe('a casual dispute', () => {
  it('gets a review, the replay\'s reading checked by default, and nothing else', async () => {
    await casualDispute();
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    await openRow(`${CASUAL}_${B}`);
    expect($('#dz-verdict')!.dataset.verdict).toBe('clean');
    expect($(`#dz-claims li[data-uid="${B}"]`)!.dataset.supports).toBe('opponent');
    expect($<HTMLInputElement>(`input[name="dz-review-${B}"][value="rejected"]`)!.checked).toBe(true);
    expect($('#btn-dz-rule')).toBeNull();
    press(`#btn-dz-review-${B}`);
    await until('the review, read again', () => text('#dz-claims')?.includes('Reviewed: Rejected') === true);
    expect(text('#dz-decide-result')).toBe(DISPUTES_TEXT.reviewed);
    expect(server.value(`mod/disputes/${CASUAL}_${B}/rv`)).toMatchObject({ by: 'adm1', r: 'rejected' });
    expect(server.value(`matches/${CASUAL}/result/ruling`)).toBeNull();
    press('#btn-dz-back');
    await until('the list', () => $('#dz-done-list') !== null);
    expect(document.querySelector<HTMLElement>('#dz-done-list > li')!.dataset.key).toBe(`${CASUAL}_${B}`);
  });
});

describe('the players by name', () => {
  it("the replay's own words and the game's log name the players, never by their ids", async () => {
    const { log, setup } = await game(CASUAL, 60);
    // The last move that only the player to act may make, written by the other player instead.
    const move = movesOf({ a: A, b: B }, log.actions).filter(({ t }) => !['concede', 'claimAbandon', 'claimTimeout'].includes(t)).at(-1)!;
    const { n } = move;
    const other = move.by === A ? B : A;
    const named = (uid: string) => (uid === A ? 'Alice' : 'Bob');
    server.put({
      [`matches/${CASUAL}`]: {
        meta: { a: A, b: B, mode: 'casual', v: PROTOCOL_VERSION, at: AT }, setup, head: log.head,
        actions: { ...log.actions, [actionKey(n)]: { ...log.actions[actionKey(n)], by: seatOf(A, other) } },
      },
    });
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    $<HTMLInputElement>('#dz-find-mid')!.value = CASUAL;
    press('#btn-dz-find');
    await until('the verdict', () => $('#dz-verdict') !== null);
    expect(text('#dz-verdict-text')).toBe(`The replay fails at move ${n}: ${WHY_WORDS.toAct}. ${named(other)} wrote it.`);
    expect(text('#dz-verdict .dz-detail')).toBe(`The replay's own words: ${move.t} by ${named(other)}, but ${named(move.by)} is to act`);

    // What each move did, as the game wrote it, with the names in place of the ids.
    const said: string[] = [];
    press('#btn-dz-first');
    for (let seq = 1; seq < n; seq++) {
      press('#btn-dz-next');
      said.push(...[...document.querySelectorAll('#dz-events li')].map((li) => li.textContent!));
    }
    expect(said.some((line) => /^--- Turn \d+: (Alice|Bob) ---$/.test(line)), said.join('\n')).toBe(true);
    expect(said.filter((line) => line.includes(A) || line.includes(B))).toEqual([]);
  });
});

describe('opening a match by its id', () => {
  it('refuses what is not a match id, and opens one that is: another protocol version is refused with a sentence', async () => {
    const { log, setup } = await game(MID, 4);
    server.put({ [`matches/${MID}`]: { meta: { a: A, b: B, mode: 'ranked', v: 1, at: AT }, setup, head: log.head, actions: log.actions } });
    const { ctx } = adminCtx();
    await mount(disputesTab, ctx);
    const input = $<HTMLInputElement>('#dz-find-mid')!;
    input.value = 'not an id';
    press('#btn-dz-find');
    expect(text('#dz-find-status')).toBe(DZ_TEXT.badId);
    input.value = MID;
    press('#btn-dz-find');
    await until('the verdict', () => $('#dz-verdict') !== null);
    expect($('#dz-verdict')!.dataset.verdict).toBe('refused');
    expect(text('#dz-verdict-text')).toBe(versionRefusal(1));
  });
});

describe('the words', () => {
  it('say how long a dispute has waited, the gap between moves, and what a move did', async () => {
    expect([waitText(30_000), waitText(5 * 60_000), waitText(3 * 3_600_000 + 20 * 60_000), waitText(3 * 3_600_000), waitText(5 * 86_400_000)])
      .toEqual(['under a minute', '5 min', '3 h 20 min', '3 h', '5 days']);
    expect([gapText(1_234), gapText(-500), gapText(180_000), gapText(null)]).toEqual(['+1.2 s', '−0.5 s', '+3 min', '']);
    const { log } = await game(MID, 4);
    const names = (uid: string) => (uid === A ? 'Alice' : 'Bob');
    expect(actionText({ t: 'endTurn' }, log.states[0], names)).toBe('ends the turn');
    expect(actionText({ t: 'concede' }, null, names)).toBe('concedes');
    const card = log.states[0].p1State.hand[0];
    expect(actionText({ t: 'playCard', cardId: card.id, target: 'opponent' }, log.states[0], names)).toMatch(new RegExp(`^plays .+ \\(${card.id}\\) at the opponent$`));
    expect(actionText({ t: 'playCard', cardId: card.id, target: B }, log.states[0], names)).toMatch(/at Bob$/);
    expect(actionText(null, null, names)).toBe('an entry that does not read as a move');
  });
});
