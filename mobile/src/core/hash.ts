/** SHA-256, HMAC-SHA-256 and one-block HKDF on WebCrypto (browser, WebView, and Node for the tests). */
import { concat, own, utf8, type Bytes } from './bytes'

export async function sha256(data: Uint8Array): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', own(data)))
}

export async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Bytes> {
  // An empty key is legal for HMAC but refused by importKey: HMAC pads the key with zeros, so one zero byte is the same key.
  const raw = key.byteLength === 0 ? new Uint8Array(1) : own(key)
  const imported = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, own(data)))
}

/** HKDF-SHA256 (RFC 5869) restricted to one output block (32 bytes), as in src/core/password-auth.ts. */
export async function hkdf32(ikm: Uint8Array, salt: Uint8Array, info: string): Promise<Bytes> {
  const prk = await hmacSha256(salt, ikm)
  const out = await hmacSha256(prk, concat([utf8(info), new Uint8Array([1])]))
  prk.fill(0)
  return out
}
