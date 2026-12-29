/**
 * SRP-6a arithmetic (RFC 5054 formulas) on BigInt + WebCrypto hashing: the browser twin of
 * `src/core/srp.ts`, client side only. The group is imported from src/core (pure data).
 */
import { RFC5054_3072, type SrpGroup } from '../../../src/core/srp-groups'
import { bigintToBytes, bytesToBigint, concat, type Bytes } from './bytes'
import { sha256 } from './hash'

export { RFC5054_3072 }
export type { SrpGroup }

export class SrpError extends Error {
  readonly code: 'BAD_PUBLIC_VALUE' | 'BAD_PARAMETER'
  constructor(code: 'BAD_PUBLIC_VALUE' | 'BAD_PARAMETER', message: string) {
    super(message)
    this.name = 'SrpError'
    this.code = code
  }
}

export function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  if (mod <= 0n || exp < 0n) throw new SrpError('BAD_PARAMETER', 'modPow: bad arguments')
  if (mod === 1n) return 0n
  let result = 1n
  let b = ((base % mod) + mod) % mod
  let e = exp
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod
    e >>= 1n
    if (e > 0n) b = (b * b) % mod
  }
  return result
}

/** PAD(): big-endian, left-padded with zeros to the byte length of N. */
export function pad(group: SrpGroup, n: bigint): Bytes {
  return bigintToBytes(n, group.nBytes)
}

/** Multiplier k = H(N | PAD(g)). */
export async function computeK(group: SrpGroup): Promise<bigint> {
  return bytesToBigint(await sha256(concat([pad(group, group.N), pad(group, group.g)])))
}

/** Scrambling parameter u = H(PAD(A) | PAD(B)). */
export async function computeU(group: SrpGroup, A: bigint, B: bigint): Promise<bigint> {
  return bytesToBigint(await sha256(concat([pad(group, A), pad(group, B)])))
}

export function clientPublic(group: SrpGroup, a: bigint): bigint {
  return modPow(group.g, a, group.N)
}

/** A value received from the peer must be in [1, N-1]. */
export function assertValidPublic(group: SrpGroup, value: bigint, what: 'A' | 'B'): void {
  if (value <= 0n || value >= group.N || value % group.N === 0n) throw new SrpError('BAD_PUBLIC_VALUE', `invalid SRP public value ${what}`)
}

/** Client premaster secret S = (B - k*g^x)^(a + u*x) mod N. */
export async function clientPremaster(group: SrpGroup, a: bigint, B: bigint, x: bigint): Promise<bigint> {
  const { N, g } = group
  assertValidPublic(group, B, 'B')
  const k = await computeK(group)
  const A = modPow(g, a, N)
  const u = await computeU(group, A, B)
  if (u === 0n) throw new SrpError('BAD_PUBLIC_VALUE', 'SRP u == 0')
  const base = (((B - k * modPow(g, x, N)) % N) + N) % N
  // base 0 or 1 means S does not depend on the password in a useful way: refuse.
  if (base <= 1n) throw new SrpError('BAD_PUBLIC_VALUE', 'degenerate SRP base')
  return modPow(base, a + u * x, N)
}
