// The paths and updates of challenges to friends (CONTRACT.md §4.20).
import { describe, expect, it } from 'vitest';
import {
  CHALLENGE_NO,
  PROTOCOL_VERSION,
  acceptChallengeUpdate,
  challengeAnswerPath,
  challengePath,
  challengeUpdate,
  declineChallengeUpdate,
  isMatchId,
} from '../../src/net/contract';
import { rateStamp, ratePath } from '../../src/net/social-contract';

const MID = '-NtestMatch000000001';
const TS = { '.sv': 'timestamp' }; // what firebase's serverTimestamp() returns
const DAY = 20_000;

describe('challenges to friends', () => {
  it('paths: from the root, and none for a malformed uid', () => {
    expect([challengePath('ann'), challengeAnswerPath('ann')]).toEqual(['chal/ann', 'chal/ann/r']);
    for (const uid of ['', 'a/b', 'a.b', 'willow_opponent']) for (const path of [challengePath, challengeAnswerPath]) expect(() => path(uid), uid).toThrow(/bad uid/);
  });

  it('a challenge: the row, its stamp, and no place left in a queue', () => {
    expect(challengeUpdate({ from: 'ann', n: 'Ann', to: 'ben', day: DAY, rate: null }, TS)).toEqual({
      'chal/ann': { to: 'ben', n: 'Ann', at: TS, v: PROTOCOL_VERSION },
      'rate/ann/chal': { at: TS, d: DAY, n: 1, x: 'ben' },
      'mm/q/ann': null,
      'mm/r/ann': null,
    });
    for (const to of ['ann', 'a/b']) expect(() => challengeUpdate({ from: 'ann', n: 'Ann', to, day: DAY, rate: null }, TS), to).toThrow();
  });

  it('its stamp is the one of the social rate kind chal: the first of a day, the next, and a new day', () => {
    for (const prev of [null, { at: 1, d: DAY, n: 3, x: 'cyd' }, { at: 1, d: DAY - 1, n: 9 }]) {
      const update = challengeUpdate({ from: 'ann', n: 'Ann', to: 'ben', day: DAY, rate: prev }, TS);
      expect(update[ratePath('ann', 'chal')], JSON.stringify(prev)).toEqual(rateStamp(prev, DAY, TS, 'ben'));
    }
  });

  it('a yes: the casual match with its writer in the first seat, the answer, both locks, and nothing of their own left', () => {
    expect(acceptChallengeUpdate(MID, 'ben', 'ann', TS)).toEqual({
      [`matches/${MID}/meta`]: { a: 'ben', b: 'ann', mode: 'casual', v: PROTOCOL_VERSION, at: TS },
      'chal/ann/r': MID,
      'active/ben': MID,
      'active/ann': MID,
      'chal/ben': null,
      'mm/q/ben': null,
      'mm/r/ben': null,
    });
    expect(() => acceptChallengeUpdate(MID, 'ben', 'ben', TS)).toThrow(/themselves/);
    expect(() => acceptChallengeUpdate('m1', 'ben', 'ann', TS)).toThrow(/bad match id/);
  });

  it('a no can not be taken for a match', () => {
    expect(declineChallengeUpdate('ann')).toEqual({ 'chal/ann/r': CHALLENGE_NO });
    expect(isMatchId(CHALLENGE_NO)).toBe(false);
  });
});
