// The rank titles (src/ui/titles.ts): the bands of /config, the built-in copy when the database has
// none, and "Provisional 4/10" during placement.
import { describe, expect, it } from 'vitest';
import { CLOSED_CONFIG, readConfig } from '../../src/net/config';
import { RANK_TITLES, type ConfigTitle } from '../../src/net/contract';
import { PROVISIONAL, bandOf, titleOf } from '../../src/ui/titles';
import { productionConfig, testConfig } from '../../tools/config/lib/config.mjs';

const PRODUCTION = readConfig(productionConfig());
const TEST = readConfig(testConfig());

describe('bandOf', () => {
  it.each<[number, string]>([
    [100, 'Novice'], [1099, 'Novice'],
    [1100, 'Apprentice'], [1249, 'Apprentice'],
    [1250, 'Adept'], [1399, 'Adept'],
    [1400, 'Expert'], [1599, 'Expert'],
    [1600, 'Master'], [1799, 'Master'],
    [1800, 'Grand Master'], [3000, 'Grand Master'],
  ])('the built-in bands: %i is %s', (rating, name) => {
    expect(bandOf(rating)?.name).toBe(name);
    expect(bandOf(rating, PRODUCTION.titles)?.name).toBe(name);
  });

  it('takes the bands of /config, in whatever order the database lists them', () => {
    const titles: Record<string, ConfigTitle> = { gold: { min: 1500, name: 'Gold' }, bronze: { min: 0, name: 'Bronze' }, silver: { min: 1300, name: 'Silver' } };
    const reversed = Object.fromEntries(Object.entries(titles).reverse());
    for (const list of [titles, reversed]) {
      expect([1299, 1300, 1499, 1500, 2400].map((r) => bandOf(r, list)?.name)).toEqual(['Bronze', 'Silver', 'Silver', 'Gold', 'Gold']);
    }
  });

  it('a rating below every band has none, as config/titles defines them; no band at all means the built-in ones', () => {
    expect(bandOf(150, { a: { min: 500, name: 'Rookie' }, b: { min: 900, name: 'Pro' } })).toBeNull();
    expect(bandOf(500, { a: { min: 500, name: 'Rookie' }, b: { min: 900, name: 'Pro' } })?.name).toBe('Rookie');
    expect(bandOf(1250, {})?.name).toBe('Adept');
  });

  it('two bands from the same rating: always the one with the smaller key, whatever the order', () => {
    const one = { x: { min: 1000, name: 'Second' }, a: { min: 1000, name: 'First' } };
    const two = { a: { min: 1000, name: 'First' }, x: { min: 1000, name: 'Second' } };
    expect([bandOf(1200, one)?.name, bandOf(1200, two)?.name]).toEqual(['First', 'First']);
  });
});

describe('titleOf', () => {
  it('during placement: "Provisional" with the games played and the games it takes', () => {
    for (let g = 0; g < 10; g++) {
      expect(titleOf(PRODUCTION, { r: 1200, g })).toEqual({ name: PROVISIONAL, placement: { played: g, of: 10 }, text: `Provisional ${g}/10` });
    }
    expect(titleOf(PRODUCTION, { r: 1200, g: 4 }).text).toBe('Provisional 4/10');
    expect(titleOf(TEST, { r: 1200, g: 1 }).text).toBe('Provisional 1/2');
  });

  it('once placed: the band of the rating', () => {
    expect(titleOf(PRODUCTION, { r: 1200, g: 10 })).toEqual({ name: 'Apprentice', placement: null, text: 'Apprentice' });
    expect(titleOf(PRODUCTION, { r: 1834, g: 412 }).text).toBe('Grand Master');
    expect(titleOf(TEST, { r: 1420, g: 2 }).text).toBe('Expert');
  });

  it('a row of the board, whose games are not known, is placed', () => {
    expect(titleOf(PRODUCTION, { r: 1420 }).text).toBe('Expert');
    expect(titleOf(PRODUCTION, { r: 900 }).text).toBe('Novice');
  });

  it('during placement the band stays hidden, however high or low the rating is', () => {
    expect(titleOf(PRODUCTION, { r: 1900, g: 9 }).text).toBe('Provisional 9/10');
    expect(titleOf(PRODUCTION, { r: 150, g: 0 }).text).toBe('Provisional 0/10');
  });

  it('a missing /config: the built-in bands, and nobody is called provisional, because placement can\'t be known', () => {
    expect(CLOSED_CONFIG.titles).toBe(RANK_TITLES);
    expect(titleOf(CLOSED_CONFIG, { r: 1300, g: 3 })).toEqual({ name: 'Adept', placement: null, text: 'Adept' });
    expect(titleOf(readConfig({ titles: PRODUCTION.titles }), { r: 1650, g: 0 }).text).toBe('Master');
  });

  it('/config without titles: the built-in copy', () => {
    const raw = productionConfig() as { titles?: unknown };
    delete raw.titles;
    const config = readConfig(raw);
    expect(config.titles).toBe(RANK_TITLES);
    expect(titleOf(config, { r: 1450, g: 30 }).text).toBe('Expert');
    expect(titleOf(config, { r: 1450, g: 3 }).text).toBe('Provisional 3/10');
  });

  it('a rating below every band of /config: no title, and nothing in its place', () => {
    const raw = productionConfig() as { titles: Record<string, ConfigTitle> };
    raw.titles = { t0: { min: 1000, name: 'Rookie' } };
    expect(titleOf(readConfig(raw), { r: 950, g: 40 })).toEqual({ name: '', placement: null, text: '' });
  });

  it('titles the owner changed in /config take effect at once', () => {
    const raw = productionConfig() as { titles: Record<string, ConfigTitle> };
    raw.titles = { t0: { min: 0, name: 'Seedling' }, t1: { min: 1300, name: 'Oak' } };
    const config = readConfig(raw);
    expect([titleOf(config, { r: 1299, g: 50 }).text, titleOf(config, { r: 1300, g: 50 }).text]).toEqual(['Seedling', 'Oak']);
  });

  it('placement with fewer than 0 or a fraction of games never shows nonsense', () => {
    expect(titleOf(PRODUCTION, { r: 1200, g: -3 }).text).toBe('Provisional 0/10');
    expect(titleOf(PRODUCTION, { r: 1200, g: 2.7 }).text).toBe('Provisional 2/10');
  });
});
