import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SEED, installDeterminism, resolveDeterminism, type DeterminismInfo, type ResolvedDeterminism } from './determinism.ts';

interface FakeGlobal {
  Math: Math;
  crypto: Crypto;
  __e2eDeterminism?: DeterminismInfo;
}

function fakeGlobal(cfg: ResolvedDeterminism): FakeGlobal {
  const g = {
    Math: Object.create(Math) as Math,
    crypto: {
      getRandomValues: () => { throw new Error('real getRandomValues called'); },
      randomUUID: () => { throw new Error('real randomUUID called'); },
    } as unknown as Crypto,
  };
  installDeterminism(cfg, g as unknown as typeof globalThis);
  return g;
}

const randoms = (g: FakeGlobal, n: number) => Array.from({ length: n }, () => g.Math.random());

describe('installDeterminism', () => {
  it('pins the default streams (a change here changes every golden: bump DETERMINISM_VERSION)', () => {
    const g = fakeGlobal(resolveDeterminism({ seed: 'scape-e2e-1' }));
    expect(randoms(g, 3)).toEqual([0.47632010327652097, 0.27230954240076244, 0.5253135378006846]);
    const words = new Uint32Array(3);
    g.crypto.getRandomValues(words);
    expect(Array.from(words)).toEqual([1139101452, 1051298230, 3579041399]);
    expect(g.crypto.randomUUID()).toBe('3e72c135-27dc-4475-9641-7e0f1d8eb1e0');
  });

  it('repeats for the same seed and differs for another', () => {
    const a = randoms(fakeGlobal(resolveDeterminism({ seed: 's1' })), 50);
    const b = randoms(fakeGlobal(resolveDeterminism({ seed: 's1' })), 50);
    const c = randoms(fakeGlobal(resolveDeterminism({ seed: 's2' })), 50);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    for (const x of a) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });

  it('keeps the three APIs on separate streams', () => {
    const plain = fakeGlobal(resolveDeterminism({ seed: DEFAULT_SEED }));
    const busy = fakeGlobal(resolveDeterminism({ seed: DEFAULT_SEED }));
    busy.crypto.getRandomValues(new Uint8Array(64));
    busy.crypto.randomUUID();
    expect(randoms(busy, 10)).toEqual(randoms(plain, 10));
  });

  it('fills every integer typed array and returns it', () => {
    const g = fakeGlobal(resolveDeterminism({}));
    const bytes = new Uint8Array(7);
    expect(g.crypto.getRandomValues(bytes)).toBe(bytes);
    expect(Array.from(bytes).some((b) => b !== 0)).toBe(true);
    const big = new BigUint64Array(2);
    g.crypto.getRandomValues(big);
    expect(big[0] !== 0n || big[1] !== 0n).toBe(true);
    const offset = new Uint8Array(new ArrayBuffer(16), 4, 8);
    g.crypto.getRandomValues(offset);
    expect(new Uint8Array(offset.buffer).slice(0, 4)).toEqual(new Uint8Array(4));
  });

  it('rejects what the real API rejects', () => {
    const g = fakeGlobal(resolveDeterminism({}));
    expect(() => g.crypto.getRandomValues(new Float32Array(4) as unknown as Uint8Array)).toThrow(TypeError);
    expect(() => g.crypto.getRandomValues(new Uint8Array(65537))).toThrow(/65536/);
  });

  it('makes RFC 4122 version-4 UUIDs', () => {
    const g = fakeGlobal(resolveDeterminism({}));
    for (let i = 0; i < 20; i++) {
      expect(g.crypto.randomUUID()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });

  it('leaves an API alone when its flag is off', () => {
    const real = Math.random;
    const g = fakeGlobal(resolveDeterminism({ mathRandom: false, randomUUID: false }));
    expect(Object.prototype.hasOwnProperty.call(g.Math, 'random')).toBe(false);
    expect(g.Math.random).toBe(real);
    expect(() => g.crypto.randomUUID()).toThrow(/real randomUUID/);
    expect(() => g.crypto.getRandomValues(new Uint8Array(4))).not.toThrow();
  });

  it('counts calls on globalThis.__e2eDeterminism', () => {
    const g = fakeGlobal(resolveDeterminism({ seed: 'count' }));
    randoms(g, 3);
    g.crypto.randomUUID();
    expect(g.__e2eDeterminism).toEqual({ seed: 'count', calls: { mathRandom: 3, getRandomValues: 0, randomUUID: 1 } });
  });

  it('is self-contained once serialised the way addInitScript does it', () => {
    const cfg = resolveDeterminism({ seed: 'scape-e2e-1' });
    // Playwright sends `(${fn})(${JSON.stringify(arg)})`; run exactly that in an empty realm.
    const out = runInNewContext(`(${installDeterminism.toString()})(${JSON.stringify(cfg)}); [Math.random(), Math.random(), Math.random(), crypto.randomUUID()]`, {
      crypto: {},
    }) as unknown[];
    expect(out).toEqual([0.47632010327652097, 0.27230954240076244, 0.5253135378006846, '3e72c135-27dc-4475-9641-7e0f1d8eb1e0']);
  });
});
