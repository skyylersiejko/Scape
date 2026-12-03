// The handshake's SHA-256: the pure-JS fallback against node:crypto, and the
// Web Crypto path of sha256() against the same vectors.
import { createHash, webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  bytesToHex, concatBytes, hexToBytes, sha256, sha256Sync, utf8Bytes, webCryptoDigest, type DigestProvider,
} from '../../../src/match/online/sha256';
import { seededRandom } from './driver';

const nodeHex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function bytesOf(n: number, seed: number): Uint8Array {
  const rand = seededRandom(seed);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.floor(rand() * 256);
  return out;
}

describe('sha256Sync (the pure-JS fallback)', () => {
  it('matches the FIPS 180-2 vectors', () => {
    expect(bytesToHex(sha256Sync(utf8Bytes('')))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(bytesToHex(sha256Sync(utf8Bytes('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(bytesToHex(sha256Sync(utf8Bytes('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))))
      .toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  });

  it('matches node:crypto for every length from 0 to 300 bytes', () => {
    for (let n = 0; n <= 300; n++) {
      const data = bytesOf(n, n + 1);
      expect(bytesToHex(sha256Sync(data)), `length ${n}`).toBe(nodeHex(data));
    }
  });

  it('matches node:crypto on the padding boundaries and on long inputs', () => {
    for (const n of [55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 4096, 100_003]) {
      const data = bytesOf(n, 1000 + n);
      expect(bytesToHex(sha256Sync(data)), `length ${n}`).toBe(nodeHex(data));
    }
    const million = new Uint8Array(1_000_000).fill(0x61); // one million 'a'
    expect(bytesToHex(sha256Sync(million))).toBe('cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0');
  });

  it('handshake-shaped inputs: 32-byte secrets and the seed preimage', () => {
    for (let i = 0; i < 50; i++) {
      const secret = bytesOf(32, 5000 + i);
      expect(bytesToHex(sha256Sync(secret))).toBe(nodeHex(secret));
      const preimage = concatBytes(secret, bytesOf(32, 6000 + i), utf8Bytes('-Nabcdefghij_KLMNOPq'));
      expect(preimage.length).toBe(84);
      expect(bytesToHex(sha256Sync(preimage))).toBe(nodeHex(preimage));
    }
  });

  it('does not change its input', () => {
    const data = bytesOf(70, 9);
    const copy = data.slice();
    sha256Sync(data);
    expect(data).toEqual(copy);
  });
});

describe('sha256()', () => {
  it('uses the JS implementation when the provider is null (plain-http pages)', async () => {
    const data = bytesOf(32, 3);
    expect(bytesToHex(await sha256(data, null))).toBe(nodeHex(data));
  });

  it('uses Web Crypto when there is a provider, with the same result', async () => {
    const calls: number[] = [];
    const provider: DigestProvider = {
      digest: (alg, d) => {
        calls.push(d.length);
        return webcrypto.subtle.digest(alg, d);
      },
    };
    const data = bytesOf(84, 4);
    expect(bytesToHex(await sha256(data, provider))).toBe(nodeHex(data));
    expect(calls).toEqual([84]);
  });

  it('falls back to the JS implementation when Web Crypto fails', async () => {
    const provider: DigestProvider = { digest: () => Promise.reject(new Error('not allowed')) };
    const data = bytesOf(10, 5);
    expect(bytesToHex(await sha256(data, provider))).toBe(nodeHex(data));
  });

  it('finds the page Web Crypto when it exists (Node has crypto.subtle)', () => {
    expect(webCryptoDigest()).not.toBeNull();
  });
});

describe('hex helpers', () => {
  it('round-trip bytes through lowercase hex', () => {
    const data = bytesOf(40, 11);
    expect(hexToBytes(bytesToHex(data))).toEqual(data);
    expect(bytesToHex(new Uint8Array([0, 1, 255]))).toBe('0001ff');
  });

  it('refuse odd lengths, uppercase and other characters', () => {
    expect(() => hexToBytes('abc')).toThrow();
    expect(() => hexToBytes('ABCD')).toThrow();
    expect(() => hexToBytes('zz')).toThrow();
    expect(hexToBytes('')).toEqual(new Uint8Array(0));
  });
});
