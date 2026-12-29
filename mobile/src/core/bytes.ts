/**
 * Byte helpers of the mobile viewer core: the browser twin of `src/core/encoding.ts` (which is
 * built on node:crypto / Buffer). Same outputs, byte for byte: `core.test.ts` runs both against
 * the same inputs.
 */

export type Bytes = Uint8Array<ArrayBuffer>

const B64U_RE = /^[A-Za-z0-9_-]*$/
const encoder = new TextEncoder()

export function utf8(text: string): Bytes {
  return encoder.encode(text) as Bytes
}

export function concat(parts: readonly Uint8Array[]): Bytes {
  let length = 0
  for (const part of parts) length += part.byteLength
  const out = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

/** A copy backed by its own ArrayBuffer (what WebCrypto wants). */
export function own(bytes: Uint8Array): Bytes {
  const out = new Uint8Array(bytes.byteLength)
  out.set(bytes)
  return out
}

export function randomBytes(length: number): Bytes {
  const out = new Uint8Array(length)
  crypto.getRandomValues(out)
  return out
}

/** base64url without padding (RFC 4648 section 5). */
export function b64u(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.byteLength; i += 0x4000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x4000))
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * STRICT base64url decoder: only the alphabet, no padding, and exactly one valid encoding per
 * value (non-canonical trailing bits are refused), like `fromB64u` of src/core.
 */
export function fromB64u(text: string, expectedLength?: number): Bytes {
  if (typeof text !== 'string' || !B64U_RE.test(text) || text.length % 4 === 1) throw new TypeError('invalid base64url')
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4))
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  if (b64u(out) !== text) throw new TypeError('non-canonical base64url')
  if (expectedLength !== undefined && out.byteLength !== expectedLength) throw new RangeError(`expected ${expectedLength} bytes, got ${out.byteLength}`)
  return out
}

/** Comparison whose duration does not depend on where the inputs differ; false on length mismatch. */
export function ctEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  let diff = 0
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

function u32(n: number): Bytes {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError('u32 out of range')
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n, false)
  return out
}

export type Field = Uint8Array | string | number | bigint

/**
 * Injective serialisation of a list of fields under a domain-separation label:
 *   u32(len(label)) || label || u32(fieldCount) || ( u32(len(field_i)) || field_i )*
 * strings are UTF-8 (NFC), numbers u64 big-endian, bigint minimal big-endian magnitude.
 */
export function encodeFields(label: string, fields: readonly Field[]): Bytes {
  const lab = utf8(label)
  const parts: Uint8Array[] = [u32(lab.byteLength), lab, u32(fields.length)]
  for (const field of fields) {
    let bytes: Uint8Array
    if (typeof field === 'string') bytes = utf8(field.normalize('NFC'))
    else if (typeof field === 'number') {
      if (!Number.isSafeInteger(field) || field < 0) throw new RangeError('numbers must be non-negative safe integers')
      const out = new Uint8Array(8)
      new DataView(out.buffer).setBigUint64(0, BigInt(field), false)
      bytes = out
    } else if (typeof field === 'bigint') bytes = bigintToBytes(field)
    else bytes = field
    parts.push(u32(bytes.byteLength), bytes)
  }
  return concat(parts)
}

export function hex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.byteLength; i++) out += bytes[i]!.toString(16).padStart(2, '0')
  return out
}

export function fromHex(text: string): Bytes {
  if (text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) throw new TypeError('invalid hex')
  const out = new Uint8Array(text.length / 2)
  for (let i = 0; i < out.byteLength; i++) out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16)
  return out
}

/** Minimal big-endian magnitude of a non-negative bigint (0n -> empty), optionally left-padded. */
export function bigintToBytes(n: bigint, padToBytes?: number): Bytes {
  if (n < 0n) throw new RangeError('negative bigint')
  let text = n === 0n ? '' : n.toString(16)
  if (text.length % 2) text = '0' + text
  const raw = fromHex(text)
  if (padToBytes === undefined) return raw
  if (raw.byteLength > padToBytes) throw new RangeError('integer does not fit')
  const out = new Uint8Array(padToBytes)
  out.set(raw, padToBytes - raw.byteLength)
  return out
}

export function bytesToBigint(bytes: Uint8Array): bigint {
  return bytes.byteLength === 0 ? 0n : BigInt('0x' + hex(bytes))
}
