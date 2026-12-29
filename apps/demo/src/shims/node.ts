/**
 * Stands in for the parts of Node that the server uses in the demo: hashes, random ids and path
 * joining. Encryption, signatures and real payment providers are left out, so tax forms and real
 * payouts are switched off there.
 */
import { sha256 } from '@noble/hashes/sha2.js';

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export function createHash(algorithm: string) {
  if (algorithm !== 'sha256') throw new Error(`The demo has no ${algorithm} hash.`);
  const hash = sha256.create();
  const self = {
    update(data: string | Uint8Array) {
      hash.update(typeof data === 'string' ? new TextEncoder().encode(data) : data);
      return self;
    },
    digest: (encoding?: 'hex') => (encoding === 'hex' ? hex(hash.digest()) : hashView(hash.digest())),
  };
  return self;
}

/** The two Buffer readers that the code calls on a hash. */
const hashView = (bytes: Uint8Array) => Object.assign(bytes, { readUInt32BE: (at = 0) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(at) });

export const randomBytes = (n: number) => {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Object.assign(bytes, { toString: () => hex(bytes) });
};
export const timingSafeEqual = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
export const join = (...parts: string[]) => parts.join('/').replace(/\/+/g, '/');

const missing = (name: string) => () => {
  throw new Error(`${name} is not available in the demo.`);
};
export const createCipheriv = missing('Encryption');
export const createDecipheriv = missing('Encryption');
export const createHmac = missing('Signing');
export const createVerify = missing('Signature checking');
export const createPublicKey = missing('Signature checking');
export const crc32 = missing('crc32');
export class X509Certificate {}
export default {};
