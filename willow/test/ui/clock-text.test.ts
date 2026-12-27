import { expect, it } from 'vitest';
import { clockText } from '../../src/ui/clockText';

it('writes minutes and seconds, and hours when there are any; rounded up unless told otherwise', () => {
  expect([0, 1, 999, 1_000, 59_001, 90_000, 3_599_000, 3_600_000, 3_661_000].map((ms) => clockText(ms)))
    .toEqual(['0:00', '0:01', '0:01', '0:01', '1:00', '1:30', '59:59', '1:00:00', '1:01:01']);
  expect([0, 999, 1_000, 12_999, 61_999, 3_600_000].map((ms) => clockText(ms, Math.floor)))
    .toEqual(['0:00', '0:00', '0:01', '0:12', '1:01', '1:00:00']);
});

it('counts less than nothing, and what is no number, as nothing', () => {
  expect([-500, -5_000, Number.NaN].map((ms) => clockText(ms))).toEqual(['0:00', '0:00', '0:00']);
});
