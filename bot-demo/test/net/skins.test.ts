// The card back that this browser keeps (src/net/skins.ts). What an account does with it: account.test.ts.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEVICE_SKIN_KEY, NO_SKIN, keepSkin, keptSkin } from '../../src/net/skins';

const data = new Map<string, string>();
const store = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) };

beforeEach(() => {
  data.clear();
  keepSkin(NO_SKIN, null); // what an earlier test's page remembers
});
afterEach(() => keepSkin(NO_SKIN, null));

describe('the kept card back', () => {
  it('is none at first; reading writes nothing', () => {
    expect(keptSkin(store)).toEqual({ of: null, skin: null });
    expect(data.size).toBe(0);
  });

  it('comes back as it was kept, also for the next page', () => {
    keepSkin({ of: null, skin: '13469' }, store);
    expect(keptSkin(store)).toEqual({ of: null, skin: '13469' });
    keepSkin({ of: 'u1', skin: '2cbe6' }, store);
    keepSkin(NO_SKIN, null); // another page, whose own memory is empty
    expect(keptSkin(store)).toEqual({ of: 'u1', skin: '2cbe6' });
    keepSkin(NO_SKIN, store);
    expect([keptSkin(store), JSON.parse(data.get(DEVICE_SKIN_KEY)!)]).toEqual([NO_SKIN, NO_SKIN]);
  });

  it('what is no record, or no card back, counts as none', () => {
    for (const text of ['', 'null', '7', 'what', '[]', '{"of":7,"skin":"zzzzz"}', '{"skin":12345}', '{}']) {
      data.set(DEVICE_SKIN_KEY, text);
      expect([text, keptSkin(store)]).toEqual([text, NO_SKIN]);
    }
  });

  it('without storage, or with one that refuses, it holds for the page', () => {
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('full'); } };
    for (const none of [null, broken]) {
      keepSkin({ of: null, skin: '13469' }, none);
      expect(keptSkin(none)).toEqual({ of: null, skin: '13469' });
      keepSkin(NO_SKIN, none);
      expect(keptSkin(none)).toEqual(NO_SKIN);
    }
  });
});
