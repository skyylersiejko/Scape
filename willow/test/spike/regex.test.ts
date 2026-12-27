// Regex in RTDB rules (D2 §3.1 row "Regex quantifiers", PLAN "Rate-limit kinds are
// whitelisted"): $kind.matches(/^(a|b)$/) whitelists, character classes, and
// whether quantifiers like {3,16}, {64}, \d and the /i flag compile and behave.
// Rules: tools/rules/spike/regex.rules.json, tools/rules/spike/regex-quantifier.rules.json
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ref, serverTimestamp, set } from 'firebase/database';
import { clearNs, closeAll, DB_EMU, dbClient, loadRules, nsFor, outcome, putRules, rulesText, type Client } from './helpers';

const NS = nsFor('regex');
const NSQ = nsFor('regexq');

describe.skipIf(!DB_EMU)('regex whitelists and character classes', () => {
  let u: Client;
  const w = (path: string, v: unknown) => outcome(set(ref(u.db, path), v));

  beforeAll(async () => {
    await loadRules(NS, 'regex.rules.json');
    await clearNs(NS);
    u = dbClient(NS, 'u1');
  });
  afterAll(closeAll);

  it('allowed: every whitelisted rate kind', async () => {
    for (const k of ['chat', 'mchat', 'dm', 'rep', 'fr', 'chal']) expect(await w(`rate/u1/${k}`, serverTimestamp()), k).toBe('ok');
  });

  it('denied: kinds outside the whitelist (prefix, suffix, case, partial)', async () => {
    for (const k of ['chatx', 'xchat', 'CHAT', 'cha', 'chat_', 'dmdm', 'other']) {
      expect(await w(`rate/u1/${k}`, serverTimestamp()), k).toBe('denied');
    }
  });

  it('names: [a-z0-9_]+ with length checks, allowed and denied', async () => {
    for (const n of ['abc', 'a_1', 'x'.repeat(16)]) expect(await w(`names/${n}`, true), n).toBe('ok');
    for (const n of ['ab', 'x'.repeat(17), 'Abc', 'a-b', 'a b']) expect(await w(`names/${n}`, true), n).toBe('denied');
  });

  it('emote /^:[a-z_]+:$/ and 64-char lowercase hex', async () => {
    expect(await w('emote/e1', ':wave:')).toBe('ok');
    expect(await w('emote/e2', 'wave')).toBe('denied');
    expect(await w('emote/e3', ':wave: hi')).toBe('denied');
    expect(await w('hex/h1', 'ab'.repeat(32))).toBe('ok');
    expect(await w('hex/h2', 'AB'.repeat(32))).toBe('denied');
    expect(await w('hex/h3', 'ab'.repeat(31))).toBe('denied');
  });
});

describe.skipIf(!DB_EMU)('regex quantifiers {n,m}, {n}, \\d and the /i flag', () => {
  let u: Client;
  const w = (path: string, v: unknown) => outcome(set(ref(u.db, path), v));

  beforeAll(async () => {
    await clearNs(NSQ);
  });
  afterAll(closeAll);

  it('the rules compile (emulator accepts the file)', async () => {
    const r = await putRules(NSQ, rulesText('regex-quantifier.rules.json'));
    expect(r.ok, r.body).toBe(true);
    u = dbClient(NSQ, 'u1');
  });

  it('{3,16}: allowed 3 and 16 chars, denied 2 and 17 chars', async () => {
    expect(await w('q/abc', true)).toBe('ok');
    expect(await w(`q/${'a'.repeat(16)}`, true)).toBe('ok');
    expect(await w('q/ab', true)).toBe('denied');
    expect(await w(`q/${'a'.repeat(17)}`, true)).toBe('denied');
    expect(await w('q/ABC', true)).toBe('denied');
  });

  it('{64}: allowed exactly 64 hex chars, denied 63 and 65', async () => {
    expect(await w('hex/a', 'f'.repeat(64))).toBe('ok');
    expect(await w('hex/b', 'f'.repeat(63))).toBe('denied');
    expect(await w('hex/c', 'f'.repeat(65))).toBe('denied');
  });

  it('\\d{2,4}: allowed 12 and 1234, denied 1, 12345 and 1a', async () => {
    expect(await w('digits/a', '12')).toBe('ok');
    expect(await w('digits/b', '1234')).toBe('ok');
    expect(await w('digits/c', '1')).toBe('denied');
    expect(await w('digits/d', '12345')).toBe('denied');
    expect(await w('digits/e', '1a')).toBe('denied');
  });

  it('/i flag: allowed Guest-12 and GUEST-12, denied Guest-x', async () => {
    expect(await w('ci/a', 'Guest-12')).toBe('ok');
    expect(await w('ci/b', 'GUEST-12')).toBe('ok');
    expect(await w('ci/c', 'Guest-x')).toBe('denied');
  });
});
