// @vitest-environment happy-dom
// The result of the match as the player reads it (src/ui/match/ResultStatus.ts): who wins and
// why, the countdown while the result can still be disputed, and for a ranked match the rating
// and the SP from the rows the apply writes (src/net/contract.ts applyUpdate), and its points in the
// Saturday Cup, from a stand-in of src/net/cup.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLAIM_WHYS,
  LIMITS,
  VOID_WHYS,
  historyRowPath,
  newWalletRow,
  shopPath,
  utcDay,
  walletPath,
  type ClaimWhy,
  type CupRow,
  type HistoryRow,
  type MatchResult,
  type RankedMeta,
  type WalletRow,
} from '../../src/net/contract';
import * as chromeItems from '../../src/screens/match/chrome-items';
import { claimReason, mountResultStatus, noContestReason, resultStatus } from '../../src/ui/match/ResultStatus';
import { MID, T0 } from '../match/resilience/fixtures';
import { ME, OPP, RANKED, StatusSession, show, visible, words } from './match-status-fakes';

/** The page's cup: the player's row in it, and who hears of a change. */
const cup = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    mine: undefined as CupRow | null | undefined,
    listeners,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    set(mine: CupRow | null) {
      cup.mine = mine;
      for (const listener of [...listeners]) listener();
    },
  };
});
vi.mock('../../src/net/cup', () => ({ cupOf: () => cup }));

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const open: Array<() => void> = [];
const warn = vi.spyOn(console, 'warn');

type Take = (snap: { val(): unknown }) => void;

/**
 * The database as these items read it: rows by path, every path that was asked for, and the listeners.
 * put() is the server's: the listeners of that row hear it.
 */
function database(rows: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const listeners = new Map<string, Set<Take>>();
  const at = (path: string) => ({ val: () => rows[path] ?? null });
  const client = {
    db: {},
    sdk: {
      database: {
        ref: (_db: unknown, path: string) => path,
        get: async (path: string) => {
          asked.push(path);
          const value = rows[path];
          if (value instanceof Error) throw value;
          return at(path);
        },
        onValue: (path: string, take: Take, fail: (error: unknown) => void) => {
          asked.push(path);
          if (rows[path] instanceof Error) {
            fail(rows[path]);
            return () => {};
          }
          listeners.set(path, (listeners.get(path) ?? new Set()).add(take));
          take(at(path)); // as for a row that the page follows already
          return () => void listeners.get(path)?.delete(take);
        },
      },
    },
  };
  const put = (path: string, value: unknown) => {
    rows[path] = value;
    for (const take of [...(listeners.get(path) ?? [])]) take(at(path));
  };
  return { rows, asked, client, put, following: (path: string) => listeners.get(path)?.size ?? 0 };
}

function mount({ meta, rows }: { meta?: RankedMeta; rows?: Record<string, unknown> } = {}) {
  const session = new StatusSession();
  if (meta) session.metaValue = meta;
  const db = database(rows);
  const shown = show(session, mountResultStatus({ session, client: db.client, viewerUid: ME } as never));
  open.push(shown.close);
  return { session, ...db, ...shown };
}

const claim = (w: string, why: ClaimWhy, by = w): MatchResult => ({ claim: { w, why, by, at: T0, seq: 7 } });
const TITLE = '#match-result strong';
const WHY = '#match-result-why';
const RATING = '#match-result-rating';
const SP = '#match-result-sp';
const CUP = '#match-result-cup';

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  warn.mockReset().mockImplementation(() => {});
  cup.mine = undefined;
});
afterEach(() => {
  for (const close of open.splice(0)) close();
  expect(cup.listeners.size).toBe(0);
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('who wins', () => {
  it('nothing while the match goes on', () => {
    mount();
    expect(visible('#match-result')).toBeNull();
  });

  it('a win waits for the opponent, with the time that is left, and is then confirmed', async () => {
    const { session } = mount();
    session.end(claim(ME, 'game'));
    expect(words(TITLE)).toBe('You win: confirming (can be disputed for 3:00)');
    expect(words(WHY)).toBe("You don't have to wait here.");
    await wait(19_000);
    expect(words(TITLE)).toBe('You win: confirming (can be disputed for 2:41)');
    session.setResult({ ...claim(ME, 'game'), ok: { [OPP]: T0 + 19_000 } });
    expect(words(TITLE)).toBe('You win: confirmed');
    expect(visible(WHY)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a win that nobody answers is confirmed when the time is over', async () => {
    const { session } = mount();
    session.end(claim(ME, 'game'));
    await wait(LIMITS.disputeWindowMs - 1_000);
    expect(words(TITLE)).toBe('You win: confirming (can be disputed for 0:01)');
    await wait(1_000);
    expect(words(TITLE)).toBe('You win: confirmed');
  });

  it('the loser reads it from the other side', () => {
    const { session } = mount();
    session.end(claim(OPP, 'game', ME));
    expect(words(TITLE)).toBe('Your opponent wins: confirming (can be disputed for 3:00)');
    session.setResult({ ...claim(OPP, 'game', ME), ok: { [OPP]: T0 } });
    expect(words(TITLE)).toBe('Your opponent wins: confirmed');
  });

  it('a concede and a forfeit are confirmed at once, and say what happened', () => {
    const cases: Array<[ClaimWhy, string, string]> = [
      ['concede', 'Your opponent conceded.', 'You conceded.'],
      ['abandon', 'Your opponent was away for more than 1:30.', 'You were away for more than 1:30.'],
      ['noancient', 'Your opponent did not choose an Ancient in time.', 'You did not choose an Ancient in time.'],
      ['noreveal', 'Your opponent did not finish connecting.', 'This device did not finish connecting.'],
    ];
    for (const [why, won, lost] of cases) {
      const winner = mount();
      winner.session.end(claim(ME, why));
      expect([words(TITLE), words(WHY)], why).toEqual(['You win: confirmed', won]);
      winner.close();
      const loser = mount();
      loser.session.end(claim(OPP, why));
      expect([words(TITLE), words(WHY)], why).toEqual(['Your opponent wins: confirmed', lost]);
      loser.close();
    }
  });

  it('a game played to its end says how it was won, unless it was by life', () => {
    const cases: Array<[string, string | null, string | null]> = [
      ['imagination', 'You won by Imagination.', 'Your opponent won by Imagination.'],
      ['finalBlow', 'You won by a final blow.', 'Your opponent won by a final blow.'],
      ['landscapes', 'You won with 10 landscapes.', 'Your opponent won with 10 landscapes.'],
      ['everyKind', 'You won with one of each permanent in play and one of each spell in your yard.',
        'Your opponent won with one of each permanent in play and one of each spell in their yard.'],
      ['deck', 'You won with an empty deck at the end of your turn.', 'Your opponent won with an empty deck at the end of their turn.'],
      ['noLandscapes', 'Your opponent had no landscape in play at the end of a turn.', 'You had no landscape in play at the end of a turn.'],
      ['life', null, null],
      ['win', null, null],
    ];
    for (const [endReason, won, lost] of cases) {
      for (const [winner, says] of [[ME, won], [OPP, lost]] as const) {
        const { session, close } = mount();
        session.tip({ ...session.state()!, winner, endReason }, 7, session.head()!);
        session.end({ ...claim(winner, 'game'), ok: { [winner === ME ? OPP : ME]: T0 } });
        expect([words(TITLE), words(WHY)], `${endReason}, ${winner}`).toEqual([`${winner === ME ? 'You win' : 'Your opponent wins'}: confirmed`, says]);
        close();
      }
    }
  });

  it('says nothing of how until this page has the same winner (its game may still be catching up)', () => {
    const { session } = mount();
    session.end(claim(ME, 'game'));
    expect(words(WHY)).toBe("You don't have to wait here.");
    session.tip({ ...session.state()!, winner: OPP, endReason: 'imagination' }, 7, session.head()!);
    expect(words(WHY)).toBe("You don't have to wait here.");
    session.tip({ ...session.state()!, winner: ME, endReason: 'imagination' }, 7, session.head()!);
    expect(words(WHY)).toBe("You won by Imagination. You don't have to wait here.");
  });

  it('who had no time left, or did not answer, is said as well, while the result can be disputed', () => {
    const { session } = mount();
    session.end(claim(ME, 'afk'));
    expect(words(WHY)).toBe("Your opponent did not answer for 2:30 of playing time. You don't have to wait here.");
    session.setResult(claim(ME, 'time'));
    expect(words(WHY)).toBe("Your opponent used up the 15:00 of their game clock. You don't have to wait here.");
    session.setResult(claim(OPP, 'time'));
    expect(words(WHY)).toMatch(/^You used up the 15:00 of your game clock\./);
  });
});

describe('no contest', () => {
  it('names the reason, for a match that nobody wins', () => {
    const { session } = mount();
    session.end({ void: { why: 'noancient', by: ME, at: T0 } });
    expect([words(TITLE), words(WHY)]).toEqual(['No contest: nobody wins', 'An Ancient was not chosen in time.']);
    expect(visible(RATING)).toBeNull();
  });

  it('a dispute takes back a win that was already shown', () => {
    const { session } = mount();
    session.end(claim(ME, 'game'));
    session.setResult({ ...claim(ME, 'game'), dispute: { [OPP]: { seq: 7, why: 'digest', at: T0 } } });
    expect([words(TITLE), words(WHY)]).toEqual(['No contest: nobody wins', 'The two devices did not agree on what happened in the game.']);
  });

  it('only a ranked dispute is kept for review', () => {
    const { session } = mount({ meta: RANKED });
    session.end({ dispute: { [ME]: { seq: 7, why: 'digest', at: T0 } } });
    expect(words(TITLE)).toBe('No contest: recorded for review');
    expect(words(RATING)).toBe('Your rating stays as it is, unless the review names a winner.');
    session.setResult({ void: { why: 'stale', by: ME, at: T0 } });
    expect(words(TITLE)).toBe('No contest: nobody wins');
    expect(words(RATING)).toBe('Your rating stays as it is.');
  });
});

describe('the rating and the SP of a ranked match', () => {
  const SP_VALUES = { game: 10, firstWin: 20 };
  const TODAY = utcDay(T0);
  const applied = (w: string) => ({ w, da: w === ME ? 13 : -13, db: w === ME ? -19 : 19, by: OPP, at: T0 });
  const history = (d: number, r: number, w: boolean): HistoryRow => ({ o: OPP, n: 'Bob', w, d, r, why: 'concede', at: T0 });
  const OLD_WALLET: WalletRow = { sp: 100, fw: TODAY - 1, m: '-MolderMatch00000001' };

  /** A ranked match that ended by a concede; its result is counted once apply() is called. */
  async function played(won: boolean, options: { wallet?: WalletRow | null; change?: number; rating?: number; pl?: boolean } = {}) {
    const { wallet = OLD_WALLET, change = won ? 13 : -19, pl = false } = options;
    const { rating = 1250 + change } = options;
    const m = mount({ meta: { ...RANKED, pl }, rows: { [walletPath(ME)]: wallet } });
    await wait(0);
    const w = won ? ME : OPP;
    m.session.end(claim(w, 'concede'));
    const write = () => {
      m.put(historyRowPath(ME, MID), history(change, rating, won));
      m.put(walletPath(ME), newWalletRow(wallet, won, TODAY, SP_VALUES, MID));
    };
    const tell = async () => {
      m.session.setResult({ ...claim(w, 'concede'), applied: applied(w) });
      await wait(0);
    };
    return { ...m, write, tell, apply: () => { write(); return tell(); } };
  }

  it('says what will happen to the rating until the result is counted', async () => {
    const { session } = mount({ meta: RANKED });
    session.end(claim(ME, 'game'));
    expect(words(RATING)).toBe('Your rating changes once the result is confirmed.');
    session.setResult({ ...claim(ME, 'game'), ok: { [OPP]: T0 } });
    expect(words(RATING)).toBe('Your rating changes in a moment.');
    expect(visible(SP)).toBeNull();
  });

  it('a win: the new rating, and the SP with the bonus for the first win of the day', async () => {
    const { apply } = await played(true);
    await apply();
    expect(words(RATING)).toBe('Rating 1263 (+13)');
    expect(words(SP)).toBe('SP 130 (+30, first win of the day)');
  });

  it('what was spent is not there any more; what the game gave is the same', async () => {
    const { put, apply } = await played(true);
    put(shopPath(ME), { bone: 90 });
    await apply();
    expect(words(SP)).toBe('SP 40 (+30, first win of the day)');
  });

  it('a second win on the same day has no bonus, and neither has a loss', async () => {
    const second = await played(true, { wallet: { ...OLD_WALLET, fw: TODAY } });
    await second.apply();
    expect(words(SP)).toBe('SP 110 (+10)');
    second.close();
    const loss = await played(false);
    await loss.apply();
    expect(words(RATING)).toBe('Rating 1231 (−19)');
    expect(words(SP)).toBe('SP 110 (+10)');
  });

  it('the very first ranked match: there was no wallet', async () => {
    const { apply } = await played(true, { wallet: null });
    await apply();
    expect(words(SP)).toBe('SP 30 (+30, first win of the day)');
  });

  it('a placement game moves no rating but counts for SP; at the lowest rating a loss changes nothing', async () => {
    const placement = await played(true, { pl: true, change: 0, rating: 1200 });
    // "game", as the stakes line and the lobby say.
    expect(words(RATING)).toBe('Placement game: your rating stays as it is.');
    await placement.apply();
    expect(words(RATING)).toBe('Placement game: your rating stays at 1200.');
    expect(words(SP)).toBe('SP 130 (+30, first win of the day)');
    placement.close();
    const floor = await played(false, { change: 0, rating: 100 });
    await floor.apply();
    expect(words(RATING)).toBe('Rating 100 (no change)');
  });

  it('opened again after it was counted: only what is certain', async () => {
    const rows = { [walletPath(ME)]: newWalletRow(OLD_WALLET, true, TODAY, SP_VALUES, MID), [historyRowPath(ME, MID)]: history(13, 1263, true) };
    const { session } = mount({ meta: RANKED, rows });
    await wait(0);
    session.end({ ...claim(ME, 'concede'), applied: applied(ME) });
    await wait(0);
    expect(words(RATING)).toBe('Rating 1263 (+13)');
    expect(words(SP)).toBe('SP 130');
  });

  it('the page hears of the result before its own wallet: both show as soon as that comes, and nothing else has to change', async () => {
    const { asked, write, tell, following } = await played(true);
    await tell();
    expect([words(RATING), visible(SP)]).toEqual(['Your rating changes in a moment.', null]);
    write();
    await wait(0);
    expect([words(RATING), words(SP)]).toEqual(['Rating 1263 (+13)', 'SP 130 (+30, first win of the day)']);
    expect([following(walletPath(ME)), asked.filter((path) => path === historyRowPath(ME, MID)).length]).toEqual([1, 1]);
  });

  it('the wallet is not followed before the result is counted, nor after the player has left', async () => {
    const { apply, close, following } = await played(true);
    expect(following(walletPath(ME))).toBe(0);
    await apply();
    expect(following(walletPath(ME))).toBe(1);
    close();
    expect(following(walletPath(ME))).toBe(0);
  });

  it('rows that cannot be read are asked for once, and the result stays', async () => {
    for (const refused of [walletPath(ME), historyRowPath(ME, MID)]) {
      const { session, rows, asked, write, tell, close } = await played(true);
      write();
      rows[refused] = new Error('permission_denied');
      asked.length = 0;
      warn.mockClear();
      await tell();
      session.emit();
      await wait(0);
      expect(asked).toEqual(refused === walletPath(ME) ? [refused] : [walletPath(ME), refused, shopPath(ME)]);
      expect(words(TITLE)).toBe('You win: confirmed');
      expect(visible(SP)).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      close();
    }
  });

  it('a casual match reads nothing', async () => {
    const { session, asked } = mount();
    session.end(claim(ME, 'concede'));
    await wait(0);
    expect([asked, cup.listeners.size]).toEqual([[], 0]);
    expect([visible(RATING), visible(SP)]).toEqual([null, null]);
  });

  describe('its points in the Saturday Cup', () => {
    /** The player's row after its `g`th ranked game, handed in `ms` after the apply at T0. */
    const row = (p: number, g: number, ms: number): CupRow => ({ n: 'Ann', p, w: 1, l: 0, g, at: T0 + ms });

    it('what this match gave and what they are now, once the page has handed it in', async () => {
      cup.mine = row(6, 13, -60_000);
      const { apply } = await played(true);
      await apply();
      expect(visible(CUP)).toBeNull();
      cup.set(row(10, 14, 300));
      expect(words(CUP)).toBe('Saturday Cup: +4 points, 10 so far.');
      cup.set(row(10, 14, 305)); // the server's own time for what the page wrote
      expect(words(CUP)).toBe('Saturday Cup: +4 points, 10 so far.');
    });

    it('the first ones, and a single one', async () => {
      cup.mine = null;
      const { apply } = await played(false);
      await apply();
      cup.set(row(1, 14, 0)); // in the same millisecond
      expect(words(CUP)).toBe('Saturday Cup: +1 point, 1 so far.');
    });

    it('not those of the game before it, whose row came after this match had begun', async () => {
      cup.mine = row(3, 12, -90_000);
      const { apply } = await played(true);
      cup.set(row(6, 13, -60_000));
      await apply();
      expect(visible(CUP)).toBeNull();
      cup.set(row(9, 14, 300));
      expect(words(CUP)).toBe('Saturday Cup: +3 points, 9 so far.');
    });

    it('nothing when the points before it are not known', async () => {
      const { apply } = await played(true);
      await apply();
      cup.set(row(9, 14, 300)); // the first answer: it may be all of them
      expect(visible(CUP)).toBeNull();
    });
  });
});

it('stops its clock when the player leaves before the result is confirmed', () => {
  const { session, close } = mount();
  session.end(claim(ME, 'game'));
  expect(vi.getTimerCount()).toBe(1);
  close();
  expect(vi.getTimerCount()).toBe(0);
});

it('has a reason for everything that can end a match', () => {
  for (const why of CLAIM_WHYS) {
    if (why === 'game') continue;
    for (const won of [true, false]) expect(claimReason(why, won, LIMITS), why).toMatch(/^(your opponent|you|this device) .+[^.]$/);
  }
  for (const why of [...VOID_WHYS, 'dispute'] as const) expect(noContestReason(why), why).toMatch(/^(a|an|the) .+[^.]$/);
});

it('a reason that a later version has written is none that can be read out: never "undefined"', () => {
  for (const won of [true, false]) expect(claimReason('sleepwalking' as ClaimWhy, won, LIMITS)).toBe('');
  expect(noContestReason('sleepwalking' as (typeof VOID_WHYS)[number])).toBe('a newer version of the game ended the match');
});

it('is an item over the dialogs of the match screen', () => {
  expect(Object.values(chromeItems)).toContain(resultStatus);
  expect(resultStatus.slot).toBe('result');
});
