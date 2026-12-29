// Encoding helpers shared by identity / SRP / handshake code.
// Runs on Node >= 22 and in the Electron main process (node:crypto only, no deps).
import { timingSafeEqual } from 'node:crypto';

const B64U_RE = /^[A-Za-z0-9_-]*$/;

/** base64url without padding (RFC 4648 section 5). */
export function b64u(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

/**
 * STRICT base64url decoder. Buffer.from(s, 'base64url') is lenient: it silently skips
 * invalid characters, accepts '+' '/' '=' and non-canonical trailing bits. For protocol
 * fields that are compared, signed or pinned we need exactly one valid encoding per value.
 */
export function fromB64u(text: string, expectedLength?: number): Buffer {
  if (typeof text !== 'string' || !B64U_RE.test(text) || text.length % 4 === 1) {
    throw new TypeError('invalid base64url');
  }
  const buf = Buffer.from(text, 'base64url');
  if (buf.toString('base64url') !== text) throw new TypeError('non-canonical base64url');
  if (expectedLength !== undefined && buf.length !== expectedLength) {
    throw new RangeError(`expected ${expectedLength} bytes, got ${buf.length}`);
  }
  return buf;
}

/** Constant-time comparison that does not throw on length mismatch. */
export function ctEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

function u32(n: number): Buffer {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError('u32 out of range');
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32BE(n, 0);
  return b;
}

export type Field = Uint8Array | string | number | bigint;

/**
 * Unambiguous ("injective") serialisation of a list of fields under a domain-separation label:
 *
 *   u32(len(label)) || label || u32(fieldCount) || ( u32(len(field_i)) || field_i )*
 *
 * strings are UTF-8, numbers are u64 big-endian, bigint is minimal big-endian magnitude.
 * Everything that is signed, MACed or hashed in the GalmaDesk handshake goes through this
 * function, so two different field lists can never produce the same byte string and a
 * signature made for one purpose (label) can never be replayed for another.
 */
export function encodeFields(label: string, fields: readonly Field[]): Buffer {
  const parts: Buffer[] = [];
  const lab = Buffer.from(label, 'utf8');
  parts.push(u32(lab.length), lab, u32(fields.length));
  for (const f of fields) {
    let b: Buffer;
    if (typeof f === 'string') b = Buffer.from(f.normalize('NFC'), 'utf8');
    else if (typeof f === 'number') {
      if (!Number.isSafeInteger(f) || f < 0) throw new RangeError('numbers must be non-negative safe integers');
      b = Buffer.allocUnsafe(8);
      b.writeBigUInt64BE(BigInt(f), 0);
    } else if (typeof f === 'bigint') b = bigintToBytes(f);
    else b = Buffer.from(f.buffer, f.byteOffset, f.byteLength);
    parts.push(u32(b.length), b);
  }
  return Buffer.concat(parts);
}

/** Minimal big-endian magnitude of a non-negative bigint (0n -> empty buffer). */
export function bigintToBytes(n: bigint, padToBytes?: number): Buffer {
  if (n < 0n) throw new RangeError('negative bigint');
  let hex = n === 0n ? '' : n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const raw = Buffer.from(hex, 'hex');
  if (padToBytes === undefined) return raw;
  if (raw.length > padToBytes) throw new RangeError('integer does not fit');
  if (raw.length === padToBytes) return raw;
  const out = Buffer.alloc(padToBytes);
  raw.copy(out, padToBytes - raw.length);
  return out;
}

export function bytesToBigint(bytes: Uint8Array): bigint {
  if (bytes.byteLength === 0) return 0n;
  return BigInt('0x' + Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex'));
}
