// Device identity: Ed25519 on node:crypto (works on Node >= 22 and in Electron's main process).
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomInt,
  sign as nodeSign,
  verify as nodeVerify,
  type KeyObject,
} from 'node:crypto';
import { b64u, ctEqual, encodeFields, fromB64u } from './encoding';

export const ED25519_PUBLIC_KEY_BYTES = 32;
export const ED25519_SEED_BYTES = 32;
export const ED25519_SIGNATURE_BYTES = 64;

// Fixed DER headers for Ed25519 keys (RFC 8410). The raw key is the last 32 bytes.
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex'); // + 32-byte public key = 44 bytes
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex'); // + 32-byte seed = 48 bytes

export interface DeviceIdentity {
  /** raw 32-byte Ed25519 public key */
  readonly publicKey: Buffer;
  /** non-extractable-by-accident handle; never serialise this object, use exportSeed() */
  readonly privateKey: KeyObject;
}

export function generateIdentity(): DeviceIdentity {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKey: exportPublicRaw(publicKey), privateKey };
}

export function exportPublicRaw(key: KeyObject): Buffer {
  const pub = key.type === 'private' ? createPublicKey(key) : key;
  if (pub.asymmetricKeyType !== 'ed25519') throw new TypeError('not an Ed25519 key');
  const der = pub.export({ format: 'der', type: 'spki' });
  if (der.length !== 44 || !der.subarray(0, 12).equals(SPKI_PREFIX)) throw new Error('unexpected SPKI encoding');
  return Buffer.from(der.subarray(12));
}

export function importPublicRaw(raw: Uint8Array): KeyObject {
  if (raw.byteLength !== ED25519_PUBLIC_KEY_BYTES) throw new RangeError('Ed25519 public key must be 32 bytes');
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

/** 32-byte private seed. The caller owns the buffer and should .fill(0) it after use. */
export function exportSeed(privateKey: KeyObject): Buffer {
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw new TypeError('not an Ed25519 private key');
  const der = privateKey.export({ format: 'der', type: 'pkcs8' });
  if (der.length !== 48 || !der.subarray(0, 16).equals(PKCS8_PREFIX)) throw new Error('unexpected PKCS#8 encoding');
  const seed = Buffer.from(der.subarray(16));
  der.fill(0);
  return seed;
}

export function importSeed(seed: Uint8Array): DeviceIdentity {
  if (seed.byteLength !== ED25519_SEED_BYTES) throw new RangeError('Ed25519 seed must be 32 bytes');
  const der = Buffer.concat([PKCS8_PREFIX, seed]);
  try {
    const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    return { publicKey: exportPublicRaw(privateKey), privateKey };
  } finally {
    der.fill(0);
  }
}

/** Serialised form used for storage: both values base64url. */
export interface SerializedIdentity {
  v: 1;
  alg: 'ed25519';
  publicKey: string;
  seed: string;
}

export function serializeIdentity(id: DeviceIdentity): SerializedIdentity {
  const seed = exportSeed(id.privateKey);
  try {
    return { v: 1, alg: 'ed25519', publicKey: b64u(id.publicKey), seed: b64u(seed) };
  } finally {
    seed.fill(0);
  }
}

export function deserializeIdentity(s: SerializedIdentity): DeviceIdentity {
  if (s.v !== 1 || s.alg !== 'ed25519') throw new Error('unsupported identity format');
  const id = importSeed(fromB64u(s.seed, ED25519_SEED_BYTES));
  // Detect a corrupted / mismatched file instead of silently changing identity.
  if (!ctEqual(id.publicKey, fromB64u(s.publicKey, ED25519_PUBLIC_KEY_BYTES))) throw new Error('identity file: public key does not match seed');
  return id;
}

/** Detached Ed25519 signature (64 bytes). Ed25519 hashes internally: pass the full message, not a digest. */
export function sign(privateKey: KeyObject, message: Uint8Array): Buffer {
  return nodeSign(null, message, privateKey);
}

/** Never throws: malformed keys / signatures simply return false. */
export function verify(publicKeyRaw: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (publicKeyRaw.byteLength !== ED25519_PUBLIC_KEY_BYTES || signature.byteLength !== ED25519_SIGNATURE_BYTES) return false;
  try {
    return nodeVerify(null, message, importPublicRaw(publicKeyRaw), signature);
  } catch {
    return false;
  }
}

/** Verify with an already imported KeyObject (about 2x faster in loops than verify()). */
export function verifyWithKey(publicKey: KeyObject, message: Uint8Array, signature: Uint8Array): boolean {
  if (signature.byteLength !== ED25519_SIGNATURE_BYTES) return false;
  try {
    return nodeVerify(null, message, publicKey, signature);
  } catch {
    return false;
  }
}

// ---- fingerprints -------------------------------------------------------------------------

// Crockford base32 alphabet: no I, L, O, U -> nothing that is confused when read aloud or typed.
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function fingerprintBytes(publicKeyRaw: Uint8Array): Buffer {
  if (publicKeyRaw.byteLength !== ED25519_PUBLIC_KEY_BYTES) throw new RangeError('Ed25519 public key must be 32 bytes');
  return createHash('sha256').update(encodeFields('GalmaDesk/v1/device-fingerprint', [publicKeyRaw])).digest();
}

/**
 * Human-checkable fingerprint of a device key: 100 bits of SHA-256 as 20 Crockford-base32
 * characters in 5 groups, e.g. "7Q2M-9XKT-4HBW-8PDA-C3NV".
 * 100 bits: a second pre-image (an attacker key with the same fingerprint as a victim key)
 * costs ~2^100 key generations. Do NOT shorten this below 80 bits: unlike a SAS it is not
 * protected by a commitment, the attacker can grind keys offline.
 */
export function fingerprint(publicKeyRaw: Uint8Array): string {
  const h = fingerprintBytes(publicKeyRaw);
  let bits = 0n;
  for (let i = 0; i < 13; i++) bits = (bits << 8n) | BigInt(h[i]!); // 104 bits
  bits >>= 4n; // keep the top 100 bits
  let out = '';
  for (let i = 19; i >= 0; i--) {
    out += CROCKFORD[Number((bits >> BigInt(i * 5)) & 31n)];
    if (i % 4 === 0 && i !== 0) out += '-';
  }
  return out;
}

/** Normalise user-typed fingerprints (case, separators, O/I/L confusions) before comparing. */
export function normalizeFingerprint(text: string): string {
  return text.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

// ---- 9-digit device IDs ----------------------------------------------------------------------

/** Uniform random ID in [100_000_000, 999_999_999] from the CSPRNG (no leading zero, no modulo bias). */
export function randomDeviceId(): string {
  return String(randomInt(100_000_000, 1_000_000_000));
}

export function isDeviceId(text: unknown): text is string {
  return typeof text === 'string' && /^[1-9][0-9]{8}$/.test(text);
}

/** "123456789" -> "123 456 789" */
export function formatDeviceId(id: string): string {
  return id.replace(/^(\d{3})(\d{3})(\d{3})$/, '$1 $2 $3');
}

/** Accepts "123 456 789", "123-456-789", "123456789". Returns null when it is not a valid ID. */
export function parseDeviceId(text: string): string | null {
  const digits = text.replace(/[\s-]/g, '');
  return isDeviceId(digits) ? digits : null;
}
