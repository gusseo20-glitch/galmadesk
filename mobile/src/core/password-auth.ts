/**
 * Password access, viewer side (SRP client): the browser twin of the client half of
 * `src/core/password-auth.ts`. Same suite (RFC 5054 3072-bit group, SHA-256, scrypt), same
 * transcript binding and key schedule; proven against the desktop server half in core.test.ts.
 */
import { MAC_BYTES, SCRYPT_MAX_N, SCRYPT_MAX_P, SCRYPT_MIN_N, SCRYPT_MIN_P, SCRYPT_R } from '@shared/constants'
import type { ScryptParams } from '@shared/protocol'
import { b64u, bytesToBigint, ctEqual, encodeFields, fromB64u, randomBytes, utf8, type Bytes } from './bytes'
import { hkdf32, hmacSha256, sha256 } from './hash'
import { scrypt } from './scrypt'
import { RFC5054_3072, SrpError, assertValidPublic, clientPremaster, clientPublic, pad } from './srp'

export { SrpError }

const GROUP = RFC5054_3072
export const SUITE_NAME = `${GROUP.name}/sha256/scrypt`
const EPHEMERAL_BYTES = 32

export function assertScryptParams(k: ScryptParams): void {
  const okN = Number.isInteger(k.N) && k.N >= SCRYPT_MIN_N && k.N <= SCRYPT_MAX_N && (k.N & (k.N - 1)) === 0
  const okP = Number.isInteger(k.p) && k.p >= SCRYPT_MIN_P && k.p <= SCRYPT_MAX_P
  if (!okN || k.r !== SCRYPT_R || !okP) throw new SrpError('BAD_PARAMETER', 'scrypt parameters out of the accepted range')
}

/** x = scrypt(NFKC(password), salt). */
export async function derivePrivateKey(password: string, salt: Uint8Array, kdf: ScryptParams): Promise<bigint> {
  assertScryptParams(kdf)
  if (salt.byteLength < 8 || salt.byteLength > 64) throw new SrpError('BAD_PARAMETER', 'bad salt length')
  const pw = utf8(password.normalize('NFKC'))
  try {
    const dk = await scrypt(pw, salt, kdf, 32)
    const x = bytesToBigint(dk)
    dk.fill(0)
    return x
  } finally {
    pw.fill(0)
  }
}

export interface PakeChallenge {
  suite: string
  kdf: ScryptParams
  salt: string
  B: string
}

export interface ClientState1 {
  readonly step: 1
  readonly a: bigint
  readonly A: Bytes
}
export interface ClientState2 {
  readonly step: 2
  readonly expectedM2: Bytes
  readonly sessionKey: Bytes
}

function randomExponent(): bigint {
  for (;;) {
    const x = bytesToBigint(randomBytes(EPHEMERAL_BYTES))
    if (x > 1n) return x
  }
}

export function clientStart(): { state: ClientState1; message: { suite: string; A: string } } {
  const a = randomExponent()
  const A = pad(GROUP, clientPublic(GROUP, a))
  return { state: { step: 1, a, A }, message: { suite: SUITE_NAME, A: b64u(A) } }
}

/** Throws SrpError on malformed / out-of-range input from the host. One scrypt and two exponentiations. */
export async function clientProof(state: ClientState1, password: string, challenge: PakeChallenge, context: Uint8Array): Promise<{ state: ClientState2; message: { M1: string } }> {
  if (challenge.suite !== SUITE_NAME) throw new SrpError('BAD_PARAMETER', `unsupported PAKE suite ${JSON.stringify(challenge.suite)}`)
  assertScryptParams(challenge.kdf)
  let salt: Bytes
  try {
    salt = fromB64u(challenge.salt)
  } catch {
    throw new SrpError('BAD_PARAMETER', 'malformed base64url field')
  }
  let B: bigint
  try {
    B = bytesToBigint(fromB64u(challenge.B, GROUP.nBytes))
  } catch {
    throw new SrpError('BAD_PUBLIC_VALUE', 'malformed SRP public value B')
  }
  assertValidPublic(GROUP, B, 'B')
  const x = await derivePrivateKey(password, salt, challenge.kdf)
  const S = await clientPremaster(GROUP, state.a, B, x)
  const th = await sha256(encodeFields('GalmaDesk/v1/srp-transcript', [SUITE_NAME, challenge.kdf.N, challenge.kdf.r, challenge.kdf.p, salt, state.A, pad(GROUP, B), context]))
  const premaster = pad(GROUP, S)
  try {
    const clientKey = await hkdf32(premaster, th, 'GalmaDesk/v1/srp/client-confirm')
    const serverKey = await hkdf32(premaster, th, 'GalmaDesk/v1/srp/server-confirm')
    const sessionKey = await hkdf32(premaster, th, 'GalmaDesk/v1/srp/session-key')
    return {
      state: { step: 2, expectedM2: await hmacSha256(serverKey, th), sessionKey },
      message: { M1: b64u(await hmacSha256(clientKey, th)) }
    }
  } finally {
    premaster.fill(0)
  }
}

/** Returns the session key only when the host proved knowledge of the verifier. */
export function clientVerify(state: ClientState2, confirm: { M2: string }): { ok: true; sessionKey: Bytes } | { ok: false } {
  let m2: Bytes
  try {
    m2 = fromB64u(confirm.M2, MAC_BYTES)
  } catch {
    return { ok: false }
  }
  return ctEqual(m2, state.expectedM2) ? { ok: true, sessionKey: state.sessionKey } : { ok: false }
}
