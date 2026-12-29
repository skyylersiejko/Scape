// The two contracts side by side (PLAN §7.2, "the two contracts fit"). contract.ts writes rows
// that social-contract.ts describes (the mod/log entries of a review, a ruling and a switch, and
// the dispute's stamp in rate/), and both read the same /config and launch seed. Started from
// the check the social contract ran by hand before the merge; the id formats and the export
// names of the two are in social-contract.test.ts ("next to contract.ts").
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as C from '../../src/net/contract';
import * as S from '../../src/net/social-contract';
import { buildRules, expressions } from '../../tools/rules/lib/rules.mjs';
import { SOCIAL_CONFIG_KEYS } from './social-config-keys';

const TS = { '.sv': 'timestamp' }; // what firebase's serverTimestamp() returns
const MID = '-NtestMatch000000001';
const DAY = 20_805; // 18 Dec 2026
const NOW = DAY * 86_400_000 + 3_600_000;
/** A fresh push id for the n-th log entry. */
const log = (n: number) => `-NtestLogEntry${String(n).padStart(6, '0')}`;
const META: C.RankedMeta = {
  a: 'ann', b: 'bob', mode: 'ranked', v: 2, at: 1_000, ra: 1_200, rb: 1_200, ga: 0, gb: 0, qa: 'r1', qb: 'r2', sa: 16, sb: 16, pl: true,
};
const json = (name: string) => JSON.parse(readFileSync(new URL(`../../tools/config/${name}`, import.meta.url), 'utf8'));

/** The mod/log entries of one update, by path. */
const entries = (u: Record<string, unknown>) =>
  Object.entries(u).filter(([path]) => path.startsWith(`${S.MODLOG_ROOT}/`)) as Array<[string, Record<string, unknown>]>;
/** Whether a builder takes its input or throws. */
const takes = (build: () => unknown) => {
  try {
    build();
    return true;
  } catch {
    return false;
  }
};

describe("contract.ts's entries in the mod log", () => {
  const updates = {
    disputeReviewUpdate: C.disputeReviewUpdate({ mid: MID, uid: 'bob', by: 'boss', r: 'upheld', note: 'seen', log: log(1) }, TS),
    rulingUpdate: C.rulingUpdate({
      mid: MID,
      meta: META,
      by: 'boss',
      w: 'ann',
      note: 'seen',
      log: log(1),
      disputed: { dz: { a: { n: 1, m: MID }, b: { n: 2, m: MID } }, logs: { a: log(2), b: log(3) } },
      reviews: [{ uid: 'ann', r: 'upheld', log: log(4) }],
    }, TS),
    configFlagUpdate: C.configFlagUpdate('chat', false, 'boss', log(1), TS),
  };

  it('carry exactly the fields that social-contract.ts gives their act', () => {
    const all = Object.values(updates).flatMap(entries);
    expect(all.map(([, e]) => e.act).sort()).toEqual(['dz', 'dz', 'flag', 'review', 'review', 'ruling']);
    for (const [path, e] of all) {
      expect(S.MOD_ACTS, path).toContain(e.act);
      expect(Object.keys(e).sort(), `${path}: ${String(e.act)}`).toEqual(['by', 'act', 'tgt', 'at', ...S.MOD_ACT_FIELDS[e.act as S.ModAct]].sort());
    }
  });

  it('sit where social-contract.ts puts an entry of that id', () => {
    for (const [path] of Object.values(updates).flatMap(entries)) expect(S.modLogPath(path.slice(`${S.MODLOG_ROOT}/`.length))).toBe(path);
  });

  it("take the same ids as the social acts: push ids, never one of the lobby deletions' g-ids", () => {
    const ids = [log(1), 'abcdefghijklmnopqrst', 'g0000000000000000000', 'gNtestLogEntry000001', 'g1', '-short', `${log(1)}x`, '-NtestLogEntry00000/', '-NtestLogEntry00000.'];
    const byContract = ids.map((id) => takes(() => C.configFlagUpdate('chat', true, 'boss', id, TS)));
    const bySocial = ids.map((id) => takes(() => S.muteUpdate({ by: 'boss', uid: 'bob', mu: NOW + S.MUTE_MS.h1, why: 'spam', log: id }, TS)));
    expect(byContract).toEqual(bySocial);
    expect(byContract).toEqual([true, true, false, false, false, false, false, false, false]);
  });
});

describe("a casual dispute's stamp in rate/", () => {
  it('is the stamp of the social rate kind disp: the first of a day, the next, and a new day', () => {
    for (const prev of [null, { at: 1, d: DAY, n: 3 }, { at: 1, d: DAY - 1, n: 9 }]) {
      const u = C.disputeRecordUpdate({ mid: MID, by: 'ann', seq: 3, why: 'illegal', day: DAY, rate: prev }, TS);
      expect(u[S.ratePath('ann', 'disp')], JSON.stringify(prev)).toEqual(S.rateStamp(prev, DAY, TS, MID));
    }
  });
});

describe('/config and the launch seed, for what social-contract.ts reads', () => {
  for (const name of ['config.prod.json', 'config.test.json']) {
    it(`${name} holds every key it reads, and text limits within the hard ceiling`, () => {
      const config = json(name);
      const missing = SOCIAL_CONFIG_KEYS.filter((key) => key.split('/').reduce((node, k) => node?.[k], config) === undefined);
      expect(missing).toEqual([]);
      const texts = SOCIAL_CONFIG_KEYS.filter((key) => key.endsWith('MaxLen'));
      expect(texts).toEqual(['limits/chatMaxLen', 'limits/mchatMaxLen', 'limits/dmMaxLen']);
      for (const key of texts) {
        const max = config.limits[key.slice('limits/'.length)];
        expect([key, max >= 1 && max <= S.TEXT_HARD_MAX]).toEqual([key, true]);
      }
    });
  }

  it("every switch it reads is one of contract.ts's", () => {
    const flags = SOCIAL_CONFIG_KEYS.filter((key) => key.startsWith('flags/')).map((key) => key.slice('flags/'.length));
    expect(flags.length).toBeGreaterThan(0);
    expect(flags.filter((f) => !(C.CONFIG_FLAGS as readonly string[]).includes(f))).toEqual([]);
  });

  it('the limits each feature needs are the ones its rules read, and no rule reads another', () => {
    /** Whose limits the rules below each top-level name read; a row of rate/ reads the two of its own kind. */
    const whose: Record<string, keyof typeof S.FEATURE_LIMITS> = { mm: 'ranked', matches: 'ranked', rk: 'ranked', chal: 'chal', chat: 'chat', mchat: 'mchat', dm: 'dm' };
    const read = Object.fromEntries(Object.keys(S.FEATURE_LIMITS).map((feature) => [feature, new Set<string>()]));
    for (const [where, , expression] of expressions(buildRules())) {
      const limits = [...expression.matchAll(/child\('config\/limits\/(\w*)'(?: \+ \$kind \+ '(\w+)')?\)/g)];
      expect(limits.length, where).toBe(expression.split('config/limits').length - 1);
      for (const [, name, ofKind] of limits) {
        if (ofKind) for (const kind of S.RATE_KINDS) read[kind].add(`${kind}${ofKind}`);
        else read[whose[where.split('/')[1]]].add(name);
      }
    }
    const sorted = (lists: Record<string, Iterable<string>>) => Object.fromEntries(Object.entries(lists).map(([feature, names]) => [feature, [...names].sort()]));
    expect(sorted(read)).toEqual(sorted(S.FEATURE_LIMITS));
  });

  it('the launch seed opens the lobby with the head it starts from', () => {
    expect(json('seed.json')[S.lobbyHeadPath()]).toEqual(S.LOBBY_HEAD_SEED);
  });
});

describe('the database tree', () => {
  const roots = (m: object) => Object.entries(m).filter(([k, v]) => k.endsWith('_ROOT') && typeof v === 'string').map(([, v]) => v as string);
  const [ours, theirs] = [roots(C), roots(S)];

  it("holds every social root under one of contract.ts's top-level names", () => {
    expect(theirs.length).toBeGreaterThan(10);
    expect(theirs.filter((r) => !(C.TOP_LEVEL_NAMES as readonly string[]).includes(r.split('/')[0]))).toEqual([]);
  });

  it('keeps the two apart: no root of one is, or lies inside, a root of the other', () => {
    const clash = ours.flatMap((c) => theirs.filter((s) => c === s || c.startsWith(`${s}/`) || s.startsWith(`${c}/`)).map((s) => `${c} ~ ${s}`));
    expect(clash).toEqual([]);
  });
});
