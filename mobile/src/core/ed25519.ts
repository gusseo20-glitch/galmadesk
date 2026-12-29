/**
 * Device identity on WebCrypto Ed25519. The private key is generated NON-extractable: script can
 * ask it to sign, but can never read it, and it is stored as a CryptoKey object (IndexedDB).
 */
import { encodeFields, own, type Bytes } from './bytes'
import { sha256 } from './hash'

export const ED25519_PUBLIC_KEY_BYTES = 32
export const ED25519_SIGNATURE_BYTES = 64

export interface WebIdentity {
  /** Raw 32-byte public key. */
  readonly publicKey: Bytes
  /** Non-extractable signing key. */
  readonly privateKey: CryptoKey
}

/** True when this engine has Ed25519 in WebCrypto (Chromium / Android System WebView 137+). */
export async function ed25519Supported(): Promise<boolean> {
  try {
    await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])
    return true
  } catch {
    return false
  }
}

export async function generateIdentity(): Promise<WebIdentity> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  return { publicKey, privateKey: pair.privateKey }
}

/** Detached signature (64 bytes) over the full message. */
export async function sign(privateKey: CryptoKey, message: Uint8Array): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, own(message)))
}

/** Never throws: malformed keys or signatures are simply not valid. */
export async function verify(publicKeyRaw: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  if (publicKeyRaw.byteLength !== ED25519_PUBLIC_KEY_BYTES || signature.byteLength !== ED25519_SIGNATURE_BYTES) return false
  try {
    const key = await crypto.subtle.importKey('raw', own(publicKeyRaw), { name: 'Ed25519' }, false, ['verify'])
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, own(signature), own(message))
  } catch {
    return false
  }
}

// Crockford base32: no I, L, O, U.
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** Human-checkable fingerprint of a device key: 100 bits as 5 groups of 4 characters (same as src/core/identity.ts). */
export async function fingerprint(publicKeyRaw: Uint8Array): Promise<string> {
  if (publicKeyRaw.byteLength !== ED25519_PUBLIC_KEY_BYTES) throw new RangeError('Ed25519 public key must be 32 bytes')
  const h = await sha256(encodeFields('GalmaDesk/v1/device-fingerprint', [publicKeyRaw]))
  let bits = 0n
  for (let i = 0; i < 13; i++) bits = (bits << 8n) | BigInt(h[i]!)
  bits >>= 4n
  let out = ''
  for (let i = 19; i >= 0; i--) {
    out += CROCKFORD[Number((bits >> BigInt(i * 5)) & 31n)]
    if (i % 4 === 0 && i !== 0) out += '-'
  }
  return out
}
