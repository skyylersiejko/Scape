/**
 * Seeded replacements for the browser's random sources, injected with
 * `context.addInitScript` so they are in place before any app code runs.
 *
 * Each replaced API gets its own sfc32 stream, derived from the master seed and
 * the API's name with cyrb128. Separate streams mean that, for example, the
 * engine switching its shuffle from Math.random to crypto.getRandomValues (the
 * `rng` agent's change) does not shift the numbers any other caller sees.
 *
 * Changing anything in `installDeterminism` changes every recorded golden
 * transcript: bump DETERMINISM_VERSION and re-record (see test/e2e/README.md).
 */

/** Bump when the streams below would produce different numbers. Stored in goldens. */
export const DETERMINISM_VERSION = 1;

/** Master seed used when a test does not pass one. */
export const DEFAULT_SEED = 'scape-e2e-1';

export interface DeterminismOptions {
  /** Master seed; any string. Every stream is derived from it. */
  seed?: string;
  /** Replace Math.random (default true). */
  mathRandom?: boolean;
  /** Replace crypto.getRandomValues (default true). */
  getRandomValues?: boolean;
  /** Replace crypto.randomUUID (default true). */
  randomUUID?: boolean;
}

/** The fully resolved form that is serialised into the page. */
export interface ResolvedDeterminism {
  seed: string;
  mathRandom: boolean;
  getRandomValues: boolean;
  randomUUID: boolean;
}

export function resolveDeterminism(opts: DeterminismOptions = {}): ResolvedDeterminism {
  return {
    seed: opts.seed ?? DEFAULT_SEED,
    mathRandom: opts.mathRandom ?? true,
    getRandomValues: opts.getRandomValues ?? true,
    randomUUID: opts.randomUUID ?? true,
  };
}

/** What the page exposes as `globalThis.__e2eDeterminism` (handy when debugging). */
export interface DeterminismInfo {
  seed: string;
  calls: { mathRandom: number; getRandomValues: number; randomUUID: number };
}

/**
 * Runs inside the page (Playwright serialises it with `toString()`), so it must
 * stay self-contained: no imports, no references to anything outside its body.
 * `g` is the global object to patch; unit tests pass a stand-in.
 */
export function installDeterminism(cfg: ResolvedDeterminism, g: typeof globalThis = globalThis): void {
  function cyrb128(str: string): [number, number, number, number] {
    let h1 = 1779033703;
    let h2 = 3144134277;
    let h3 = 1013904242;
    let h4 = 2773480762;
    for (let i = 0; i < str.length; i++) {
      const k = str.charCodeAt(i);
      h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
      h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
      h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
      h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
    }
    h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
    h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
    h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
    h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
    h1 ^= h2 ^ h3 ^ h4;
    h2 ^= h1;
    h3 ^= h1;
    h4 ^= h1;
    return [h1 >>> 0, h2 >>> 0, h3 >>> 0, h4 >>> 0];
  }

  function sfc32(a: number, b: number, c: number, d: number): () => number {
    return function next(): number {
      a >>>= 0;
      b >>>= 0;
      c >>>= 0;
      d >>>= 0;
      let t = (a + b) | 0;
      a = b ^ (b >>> 9);
      b = (c + (c << 3)) | 0;
      c = (c << 21) | (c >>> 11);
      d = (d + 1) | 0;
      t = (t + d) | 0;
      c = (c + t) | 0;
      return t >>> 0;
    };
  }

  /** A u32 stream for one API: seed and label hashed together, first 15 outputs dropped. */
  function stream(label: string): () => number {
    const [a, b, c, d] = cyrb128(`${cfg.seed}\u0000${label}`);
    const next = sfc32(a, b, c, d);
    for (let i = 0; i < 15; i++) next();
    return next;
  }

  const info = { seed: cfg.seed, calls: { mathRandom: 0, getRandomValues: 0, randomUUID: 0 } };
  (g as unknown as { __e2eDeterminism: typeof info }).__e2eDeterminism = info;

  if (cfg.mathRandom) {
    const next = stream('Math.random');
    g.Math.random = function random(): number {
      info.calls.mathRandom++;
      return next() / 4294967296;
    };
  }

  const cryptoObj = g.crypto as Crypto | undefined;
  if (cfg.getRandomValues && cryptoObj) {
    const next = stream('crypto.getRandomValues');
    const integerViews = [
      'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
      'Int32Array', 'Uint32Array', 'BigInt64Array', 'BigUint64Array',
    ];
    const getRandomValues = function getRandomValues<T extends ArrayBufferView | null>(array: T): T {
      const tag = array === null || typeof array !== 'object' ? '' : Object.prototype.toString.call(array).slice(8, -1);
      if (!integerViews.includes(tag)) {
        throw new TypeError(`Failed to execute 'getRandomValues' on 'Crypto': The provided ArrayBufferView is of type '${tag || typeof array}', which is not an integer array type.`);
      }
      const view = array as unknown as ArrayBufferView;
      if (view.byteLength > 65536) {
        throw new DOMException(`Failed to execute 'getRandomValues' on 'Crypto': The ArrayBufferView's byte length (${view.byteLength}) exceeds the number of bytes of entropy available via this API (65536).`, 'QuotaExceededError');
      }
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      for (let i = 0; i < bytes.length; i += 4) {
        let word = next();
        for (let j = 0; j < 4 && i + j < bytes.length; j++) {
          bytes[i + j] = word & 0xff;
          word >>>= 8;
        }
      }
      info.calls.getRandomValues++;
      return array;
    };
    cryptoObj.getRandomValues = getRandomValues as Crypto['getRandomValues'];
  }

  if (cfg.randomUUID && cryptoObj) {
    const next = stream('crypto.randomUUID');
    const randomUUID = function randomUUID(): `${string}-${string}-${string}-${string}-${string}` {
      const b = new Uint8Array(16);
      for (let i = 0; i < 16; i += 4) {
        let word = next();
        for (let j = 0; j < 4; j++) {
          b[i + j] = word & 0xff;
          word >>>= 8;
        }
      }
      b[6] = (b[6] & 0x0f) | 0x40; // version 4
      b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
      let h = '';
      for (let i = 0; i < 16; i++) h += b[i].toString(16).padStart(2, '0');
      info.calls.randomUUID++;
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    };
    cryptoObj.randomUUID = randomUUID;
  }
}
