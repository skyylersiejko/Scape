/// <reference types="vite/client" />
// An action's payload, matches/{mid}/actions/{key}/a (CONTRACT.md §4.8, §5): 1 to
// actionMaxLen characters of printable ASCII that begin with {"t":"<t>". Before, any
// character passed, so two scripted guests could store 1,600 bytes an action with a
// 3-byte character, and keep 4.8 MB in one match.
//
// The first part needs no emulator. Every canonical action is printable ASCII, since
// encodeAction() writes only letters, digits and _ - { } [ ] " : ,: so refusing every
// other character refuses no action an honest client sends. The five list shapes fill
// the cap with valid ids, so the cap is the longest canonical action, and it stays
// (CONTRACT §5, "Size"). The second part writes actions under the generated rules.
// parse.ts reads the game's constants, which use Vite's import.meta.env: hence the reference above.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeAction, parseAction } from '../../src/game/actions/parse';
import type { ActionType, GameAction } from '../../src/game/actions/types';
import { ACTION_MAX_IDS, ACTION_TYPES, ANCIENT_IDS, EVOLVE_MAX_WP, LIMITS } from '../../src/net/contract';
import { DB_EMU, L, assertFails, assertSucceeds, cast, key, move, newMid, openSuite, seedMatch, upd, type Suite } from './helpers';

/** What encodeAction() writes: the alphabet of every canonical action. */
const CANONICAL_CHARS = /^[A-Za-z0-9_\-{}[\]":,]+$/;
/** What the rules let through: printable ASCII, space to tilde. */
const PRINTABLE = /^[ -~]+$/;

// The longest value of each kind that an action may carry.
const SHORT_ID = 'c0';
const LONG_ID = 'c999999';
const UUID_ID = 'ci_0f8fad5b-d9cb-469f-a165-70867728950e';
const MS_ID = `ci_${'9'.repeat(16)}_${'z9'.repeat(16)}`;
const IDS = [SHORT_ID, LONG_ID, UUID_ID, MS_ID];
const LONG_UID = `${'U'.repeat(64)}${'u9'.repeat(32)}`; // 128 characters, the most UID_RE takes
const TARGETS = ['opponent', SHORT_ID, LONG_ID, UUID_ID, MS_ID, 'p2', LONG_UID];

/** n distinct card ids as long as `like`: c<digits>, or legacy ci_<16 digits>_<letters>. */
function idsLike(like: string, n: number): string[] {
  if (like.startsWith('ci_')) return Array.from({ length: n }, (_, i) => `ci_${String(i).padStart(16, '0')}_${'z'.repeat(like.length - 20)}`);
  const digits = like.length - 1;
  const first = digits === 1 ? 0 : 10 ** (digits - 1);
  return Array.from({ length: n }, (_, i) => `c${first + i}`);
}
/** An attacker id of the blocker's kind and length that is none of the blockers idsLike() makes: all nines. */
function attackerLike(id: string): string {
  if (id.startsWith('ci_')) return `ci_${'9'.repeat(16)}_${'z'.repeat(id.length - 20)}`;
  const nines = `c${'9'.repeat(Math.max(1, id.length - 1))}`;
  return nines === id ? 'c99999' : nines;
}
const pairsOf = (ids: string[]) => ids.map((id) => [id, attackerLike(id)]);

/** For each type there is, raw actions with every kind of value it takes, the longest included. */
const EXTREMES: Record<ActionType, unknown[]> = {
  selectAncient: ANCIENT_IDS.map((defId) => ({ t: 'selectAncient', defId })),
  reselectAncient: ANCIENT_IDS.map((defId) => ({ t: 'reselectAncient', defId })),
  advancePhase: [{ t: 'advancePhase' }],
  endTurn: [{ t: 'endTurn' }],
  passPriority: [{ t: 'passPriority' }],
  playCard: IDS.flatMap((cardId) => TARGETS.flatMap((target) => [
    { t: 'playCard', cardId, target },
    { t: 'playCard', cardId, target, pay: { k: 'discard', cardId: cardId === MS_ID ? UUID_ID : MS_ID } },
    { t: 'playCard', cardId, target, pay: { k: 'extraLandscape' } },
    { t: 'playCard', cardId, target, pay: { k: 'sacrificeLandscape' } },
  ])),
  declareAttackers: IDS.flatMap((id) => [1, 20, ACTION_MAX_IDS].flatMap((n) => [
    { t: 'declareAttackers', cardIds: idsLike(id, n), on: true },
    { t: 'declareAttackers', cardIds: idsLike(id, n), on: false },
  ])),
  declareBlockers: IDS.flatMap((id) => [1, 12, ACTION_MAX_IDS].map((n) => ({ t: 'declareBlockers', pairs: pairsOf(idsLike(id, n)) }))),
  withdrawBlockers: IDS.flatMap((id) => [1, 20, ACTION_MAX_IDS].map((n) => ({ t: 'withdrawBlockers', cardIds: idsLike(id, n) }))),
  finishBlocks: [{ t: 'finishBlocks' }],
  chooseDamageMode: [{ t: 'chooseDamageMode', mode: 'additive' }, { t: 'chooseDamageMode', mode: 'multiplicative' }],
  useAncient: [{ t: 'useAncient' }, ...TARGETS.map((target) => ({ t: 'useAncient', target }))],
  recycle: IDS.map((cardId) => ({ t: 'recycle', cardId })),
  exileCancel: IDS.map((cardId) => ({ t: 'exileCancel', cardId })),
  sacrificeLandscape: IDS.map((cardId) => ({ t: 'sacrificeLandscape', cardId })),
  ritualAdd: IDS.map((cardId) => ({ t: 'ritualAdd', cardId })),
  ritualRemove: IDS.map((cardId) => ({ t: 'ritualRemove', cardId })),
  ritualDraw: [{ t: 'ritualDraw' }],
  ritualForm: [{ t: 'ritualForm' }],
  resolveRitualTarget: TARGETS.map((target) => ({ t: 'resolveRitualTarget', target })),
  cancelRitualTarget: [{ t: 'cancelRitualTarget' }],
  cultivate: IDS.flatMap((id) => [1, ACTION_MAX_IDS].map((n) => ({ t: 'cultivate', yardBeingId: 'c888888', sacrificeIds: idsLike(id, n) }))),
  study: IDS.flatMap((id) => [1, ACTION_MAX_IDS].flatMap((n) => [
    { t: 'study', yardSpellId: 'c888888', sacrificeIds: idsLike(id, n) },
    { t: 'study', yardSpellId: 'c888888', sacrificeIds: idsLike(id, n), target: LONG_UID },
  ])),
  evolve: IDS.flatMap((landscapeId) => [0, 7, EVOLVE_MAX_WP].map((wp) => ({ t: 'evolve', landscapeId, wp }))),
  nourish: [{ t: 'nourish', beingId: MS_ID, yardLandscapeId: UUID_ID }, { t: 'nourish', beingId: SHORT_ID, yardLandscapeId: LONG_ID }],
  lastBreath: [{ t: 'lastBreath' }],
  sacAncientAndLandscapes: [{ t: 'sacAncientAndLandscapes', landscapeIds: [MS_ID, UUID_ID] }, { t: 'sacAncientAndLandscapes', landscapeIds: [SHORT_ID, LONG_ID] }],
  discard: IDS.map((cardId) => ({ t: 'discard', cardId })),
  discardThree: IDS.map((id) => ({ t: 'discardThree', cardIds: idsLike(id, 3) })),
  concede: [{ t: 'concede' }],
  claimTimeout: [{ t: 'claimTimeout' }],
  claimAbandon: [{ t: 'claimAbandon' }],
};

/** The five shapes whose length grows with an id list. */
const LIST_SHAPES: Record<string, (ids: string[]) => unknown> = {
  declareAttackers: (cardIds) => ({ t: 'declareAttackers', cardIds, on: true }),
  declareBlockers: (ids) => ({ t: 'declareBlockers', pairs: pairsOf(ids) }),
  withdrawBlockers: (cardIds) => ({ t: 'withdrawBlockers', cardIds }),
  cultivate: (sacrificeIds) => ({ t: 'cultivate', yardBeingId: 'c888888', sacrificeIds }),
  study: (sacrificeIds) => ({ t: 'study', yardSpellId: 'c888888', sacrificeIds, target: 'opponent' }),
};

/** The longest action of a list shape that parseAction takes, with ids like `like`; how many ids it holds; why one more fails. */
function longest(build: (ids: string[]) => unknown, like: string): { action: GameAction; ids: number; next: string } {
  let n = 1;
  while (n < ACTION_MAX_IDS && parseAction(build(idsLike(like, n + 1))).ok) n += 1;
  const r = parseAction(build(idsLike(like, n)));
  if (!r.ok) throw new Error(`no ${like} action of this shape fits: ${r.reason}`);
  const more = parseAction(build(idsLike(like, n + 1)));
  return { action: r.action, ids: n, next: more.ok ? 'fits' : more.reason };
}

describe('which characters a canonical action can hold (no emulator)', () => {
  it('every action of every type, with the longest ids, uids and targets, is printable ASCII', () => {
    let tooLong = 0;
    for (const [t, actions] of Object.entries(EXTREMES)) {
      let ok = 0;
      for (const action of actions) {
        const r = parseAction(action);
        // A shape that is valid can only be refused for its length: anything else means this list is wrong.
        if (!r.ok) {
          expect(r.reason, `${t}: ${JSON.stringify(action).slice(0, 80)}`).toBe('too long');
          tooLong += 1;
          continue;
        }
        const text = encodeAction(r.action);
        expect(text, t).toMatch(CANONICAL_CHARS);
        expect(text, t).toMatch(PRINTABLE);
        ok += 1;
      }
      expect(ok, `${t}: no example fits`).toBeGreaterThan(0);
    }
    // The examples reach past the cap, so the longest ones that fit were among them.
    expect(tooLong).toBeGreaterThan(0);
  });

  it('the five list shapes fill the cap with valid ids: one more item is refused for its length alone', () => {
    for (const [t, build] of Object.entries(LIST_SHAPES)) {
      for (const like of ['c111', LONG_ID]) {
        const { action, ids, next } = longest(build, like);
        const text = encodeAction(action);
        expect(text.length, t).toBeLessThanOrEqual(LIMITS.actionMaxLen);
        if (ids === ACTION_MAX_IDS) continue; // the id list is full before the text is
        expect(next, `${t} with ${ids + 1} ids like ${like}`).toBe('too long');
        // Within one more item of the cap: no action of these shapes is shorter than it for certain.
        expect(text.length, t).toBeGreaterThan(LIMITS.actionMaxLen - 2 * (like.length + 4));
      }
    }
    // With the ids of a game's first 128 cards (up to three digits), blocks are what reach it:
    // 29 blocking pairs fit, a 30th doesn't.
    const blocks = longest(LIST_SHAPES.declareBlockers, 'c111');
    expect(blocks).toMatchObject({ ids: 29, next: 'too long' });
    expect(encodeAction(blocks.action).length).toBe(497);
  });
});

describe.skipIf(!DB_EMU)('matches/{mid}/actions/{key}/a: printable ASCII, 1 to actionMaxLen characters', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('action-text');
  });
  afterAll(() => s?.close());

  async function started() {
    const { a, b } = cast();
    const m = newMid();
    await seedMatch(s, m, { a, b, stage: 'started' });
    return { a, m };
  }
  /** A passPriority payload of exactly `len` UTF-16 units, filled with `fill` after the type. */
  function padded(fill: string, len = L.actionMaxLen): string {
    const head = '{"t":"passPriority","x":"';
    const tail = '"}';
    let body = '';
    while (head.length + body.length + fill.length + tail.length <= len) body += fill;
    const text = head + body + 'y'.repeat(len - head.length - body.length - tail.length) + tail;
    expect(text.length).toBe(len);
    return text;
  }
  /** assertFails and assertSucceeds, with the case in the message. */
  const refused = (label: string, p: Promise<unknown>) => assertFails(p).catch((e: Error) => { throw new Error(`${label}: ${e.message}`); });
  const allowed = (label: string, p: Promise<unknown>) => assertSucceeds(p).catch((e: Error) => { throw new Error(`${label}: ${e.message}`); });
  /** Move seq by a, who keeps the turn: only the payload can be refused. */
  const by = (a: string, m: string, seq: number, text: string) => move(m, seq, a, a, { a: text });

  it('refused: any character outside space to tilde, alone, filling the payload or after it; the same move in ASCII passes', async () => {
    const { a, m } = await started();
    // Two and three bytes in UTF-8, a CJK one as in the review, an astral one (two units),
    // the controls on both sides of the class, line ends, and invisible ones.
    const bad = ['é', '€', '一', '\u{1F600}', '\u007f', '\u0080', '\u001f', '\u0001', '\t', '\n', '\r', ' ', ' ', '﻿'];
    for (const ch of bad) {
      const name = `U+${ch.codePointAt(0)!.toString(16).padStart(4, '0')}`;
      await refused(name, upd(s.as(a), by(a, m, 1, `{"t":"passPriority","x":"${ch}"}`)));
      await refused(`${name}, filling it`, upd(s.as(a), by(a, m, 1, padded(ch))));
      await refused(`${name}, after it`, upd(s.as(a), by(a, m, 1, `{"t":"passPriority"}${ch}`)));
    }
    expect(await s.get(`matches/${m}/actions`)).toBeNull();
    await assertSucceeds(upd(s.as(a), by(a, m, 1, padded('y'))));
    expect((await s.get(`matches/${m}/actions/${key(1)}`)).a).toBe(padded('y'));
  });

  it("allowed: the class's two ends, space and tilde, and every printable character; refused: one past the cap", async () => {
    const { a, m } = await started();
    let printable = '';
    for (let c = 0x20; c <= 0x7e; c += 1) printable += String.fromCharCode(c);
    await assertSucceeds(upd(s.as(a), by(a, m, 1, padded(' '))));
    await assertSucceeds(upd(s.as(a), by(a, m, 2, padded('~'))));
    await assertSucceeds(upd(s.as(a), by(a, m, 3, `{"t":"passPriority","x":${JSON.stringify(printable)}}`)));
    await assertFails(upd(s.as(a), by(a, m, 4, padded('y', L.actionMaxLen + 1))));
    await assertSucceeds(upd(s.as(a), by(a, m, 4, padded('y', L.actionMaxLen))));
    expect((await s.get(`matches/${m}/head`)).seq).toBe(4);
  });

  it('allowed: the longest action of every type, as the client encodes it', async () => {
    let checked = 0;
    for (const [t, actions] of Object.entries(EXTREMES)) {
      if (t === 'concede' || t === 'claimAbandon') continue; // they end the game: moves.test.ts
      const { a, m } = await started();
      const texts = actions.flatMap((action) => {
        const r = parseAction(action);
        return r.ok ? [encodeAction(r.action)] : [];
      });
      const text = texts.reduce((x, y) => (y.length > x.length ? y : x));
      await allowed(`${t}, ${text.length} characters`, upd(s.as(a), by(a, m, 1, text)));
      checked += 1;
    }
    expect(checked).toBe(ACTION_TYPES.length - 2);
  });

  it('allowed: the longest canonical action of each list shape, as the client encodes it', async () => {
    const { a, m } = await started();
    let seq = 0;
    for (const [t, build] of Object.entries(LIST_SHAPES)) {
      for (const like of ['c111', LONG_ID]) {
        const text = encodeAction(longest(build, like).action);
        seq += 1;
        await allowed(`${t}, ${text.length} characters`, upd(s.as(a), by(a, m, seq, text)));
      }
    }
    expect((await s.get(`matches/${m}/head`)).seq).toBe(seq);
  });
});
