// The handshake's cryptography (CONTRACT.md §6.4) against node:crypto, and the
// setup deadlines it plans (§4.9).
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  SECRET_BYTES, commitFor, deriveSeed, newSecret, nextSetupDeadline, revealMatchesCommit,
} from '../../../src/match/online/handshake';
import { TEST_LIMITS, type MatchSetup } from '../../../src/net/contract';
import { A, B, META } from './fixtures';

const hex64 = (label: string) => createHash('sha256').update(label).digest('hex');
const S_A = hex64('secret a');
const S_B = hex64('secret b');
const MID = '-Nabcdefghij_KLMNOPq';

describe('commit and reveal', () => {
  it('the commit is SHA-256 over the 32 secret bytes, not their hex text', async () => {
    const expected = createHash('sha256').update(Buffer.from(S_A, 'hex')).digest('hex');
    for (const provider of [undefined, null] as const) {
      expect(await commitFor(S_A, provider)).toBe(expected);
    }
    expect(await commitFor(S_A)).not.toBe(createHash('sha256').update(S_A).digest('hex'));
  });

  it('a reveal matches its own commit only', async () => {
    const c = await commitFor(S_A, null);
    expect(await revealMatchesCommit(S_A, c, null)).toBe(true);
    expect(await revealMatchesCommit(S_B, c, null)).toBe(false);
    expect(await revealMatchesCommit(S_A.toUpperCase(), c, null)).toBe(false);
    expect(await revealMatchesCommit(S_A.slice(2), c, null)).toBe(false);
    expect(await revealMatchesCommit(undefined, c, null)).toBe(false);
    expect(await revealMatchesCommit(S_A, 'nope', null)).toBe(false);
  });

  it('newSecret is 32 bytes of the random source as lowercase hex', () => {
    const seen: number[] = [];
    const secret = newSecret((n) => {
      seen.push(n);
      return Uint8Array.from({ length: n }, (_, i) => (i * 37) & 0xff);
    });
    expect(seen).toEqual([SECRET_BYTES]);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(secret.slice(0, 6)).toBe('00254a');
    expect(newSecret()).toMatch(/^[0-9a-f]{64}$/);
    expect(newSecret()).not.toBe(newSecret());
    expect(() => newSecret(() => new Uint8Array(31))).toThrow();
  });
});

describe('deriveSeed', () => {
  const expected = (sa: string, sb: string, mid: string) =>
    createHash('sha256')
      .update(Buffer.concat([Buffer.from(sa, 'hex'), Buffer.from(sb, 'hex'), Buffer.from(mid, 'utf8')]))
      .digest('hex')
      .slice(0, 32);

  it('is the first 16 bytes of SHA-256(bytes(s_a) ‖ bytes(s_b) ‖ UTF-8(mid))', async () => {
    for (const provider of [undefined, null] as const) {
      expect(await deriveSeed(S_A, S_B, MID, provider)).toBe(expected(S_A, S_B, MID));
    }
  });

  it('depends on the order of the reveals and on the match id', async () => {
    const ab = await deriveSeed(S_A, S_B, MID, null);
    expect(await deriveSeed(S_B, S_A, MID, null)).not.toBe(ab);
    expect(await deriveSeed(S_A, S_B, '-Nabcdefghij_KLMNOPr', null)).not.toBe(ab);
    expect(ab).toMatch(/^[0-9a-f]{32}$/);
  });

  it('agrees between the JS and the Web Crypto implementations over many inputs', async () => {
    for (let i = 0; i < 25; i++) {
      const sa = hex64(`a${i}`);
      const sb = hex64(`b${i}`);
      const mid = `-Mseed${String(i).padStart(14, '0')}`;
      const js = await deriveSeed(sa, sb, mid, null);
      expect(await deriveSeed(sa, sb, mid)).toBe(js);
      expect(js).toBe(expected(sa, sb, mid));
    }
  });

  it('refuses malformed reveals', async () => {
    await expect(deriveSeed('x', S_B, MID)).rejects.toThrow();
  });
});

describe('nextSetupDeadline', () => {
  const L = TEST_LIMITS;
  const c = (at: number) => ({ h: hex64(`c${at}`), at });
  const r = (at: number) => ({ s: hex64(`r${at}`), at });

  it('noshow: I committed, the opponent did not, from meta.at + noShowMs', () => {
    const setup: MatchSetup = { c: { [A]: c(META.at + 100) } };
    expect(nextSetupDeadline(META, setup, A, L, false)).toEqual({ deadline: { kind: 'void', why: 'noshow' }, at: META.at + L.noShowMs });
    expect(nextSetupDeadline(META, setup, B, L, false)).toBeNull();
  });

  it('noreveal: both committed, I revealed, from the later commit + revealMs', () => {
    const setup: MatchSetup = { c: { [A]: c(META.at + 100), [B]: c(META.at + 900) }, r: { [B]: r(META.at + 1000) } };
    expect(nextSetupDeadline(META, setup, B, L, false)).toEqual({ deadline: { kind: 'claim', why: 'noreveal' }, at: META.at + 900 + L.revealMs });
    expect(nextSetupDeadline(META, setup, A, L, false)).toBeNull();
  });

  it('noancient: both revealed, I picked, from the later reveal + ancientMs', () => {
    const setup: MatchSetup = {
      c: { [A]: c(META.at + 100), [B]: c(META.at + 200) },
      r: { [A]: r(META.at + 700), [B]: r(META.at + 300) },
      anc: { [A]: { d: 'misty_isle', at: META.at + 800 } },
    };
    expect(nextSetupDeadline(META, setup, A, L, false)).toEqual({ deadline: { kind: 'void', why: 'noancient' }, at: META.at + 700 + L.ancientMs });
    expect(nextSetupDeadline(META, setup, B, L, false)).toBeNull();
  });

  it('noancient in a ranked match: a forfeit claim that I win, at the same time', () => {
    const setup: MatchSetup = {
      c: { [A]: c(META.at + 100), [B]: c(META.at + 200) },
      r: { [A]: r(META.at + 700), [B]: r(META.at + 300) },
      anc: { [A]: { d: 'misty_isle', at: META.at + 800 } },
    };
    const ranked = { ...META, mode: 'ranked' as const };
    expect(nextSetupDeadline(ranked, setup, A, L, false)).toEqual({ deadline: { kind: 'claim', why: 'noancient' }, at: META.at + 700 + L.ancientMs });
    expect(nextSetupDeadline(ranked, setup, B, L, false)).toBeNull();
    expect(nextSetupDeadline({ ...META, mode: 'casual' }, setup, A, L, false)?.deadline).toEqual({ kind: 'void', why: 'noancient' });
  });

  it('nothing once the start marker exists, before my own step, or with both picks', () => {
    const picked: MatchSetup = {
      c: { [A]: c(1), [B]: c(2) },
      r: { [A]: r(3), [B]: r(4) },
      anc: { [A]: { d: 'misty_isle', at: 5 }, [B]: { d: 'misty_isle', at: 6 } },
    };
    expect(nextSetupDeadline(META, picked, A, L, false)).toBeNull();
    expect(nextSetupDeadline(META, { c: { [A]: c(1) } }, A, L, true)).toBeNull();
    expect(nextSetupDeadline(META, {}, A, L, false)).toBeNull();
    expect(nextSetupDeadline(META, null, A, L, false)).toBeNull();
  });
});
