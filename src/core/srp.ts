// SRP-6a core arithmetic (RFC 5054 / RFC 2945 formulas) on node:crypto + BigInt. No dependencies.
//
//   k = H(N | PAD(g))                  u = H(PAD(A) | PAD(B))
//   v = g^x mod N                      A = g^a mod N            B = (k*v + g^b) mod N
//   client: S = (B - k*g^x)^(a + u*x) mod N
//   server: S = (A * v^u)^b mod N
//
// This file is deliberately "pure": every function is deterministic given its inputs so that it
// can be checked against the RFC 5054 Appendix B vectors. Randomness, the slow password KDF,
// transcript binding and key confirmation live in password-auth.ts.
//
// Side channels: BigInt arithmetic is not constant-time. The exponents here are single-use
// ephemerals (a, b) or masked by them; a remote timing attack on one handshake is not practical,
// but do not reuse a/b and do not expose a per-step timing oracle with fixed secrets.
import { createHash } from 'node:crypto';
import { bigintToBytes, bytesToBigint } from './encoding';
import type { SrpGroup } from './srp-groups';

export type SrpHash = 'sha256' | 'sha512' | 'sha1'; // sha1 exists only to run the RFC 5054 vectors

export interface SrpParams {
  readonly group: SrpGroup;
  readonly hash: SrpHash;
}

export class SrpError extends Error {
  readonly code: 'BAD_PUBLIC_VALUE' | 'BAD_PARAMETER';
  constructor(code: 'BAD_PUBLIC_VALUE' | 'BAD_PARAMETER', message: string) {
    super(message);
    this.name = 'SrpError';
    this.code = code;
  }
}

export function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  if (mod <= 0n || exp < 0n) throw new SrpError('BAD_PARAMETER', 'modPow: bad arguments');
  if (mod === 1n) return 0n;
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    e >>= 1n;
    if (e > 0n) b = (b * b) % mod;
  }
  return result;
}

/** PAD(): big-endian, left-padded with zeros to the byte length of N. */
export function pad(params: SrpParams, n: bigint): Buffer {
  return bigintToBytes(n, params.group.nBytes);
}

function H(params: SrpParams, ...parts: Uint8Array[]): Buffer {
  const h = createHash(params.hash);
  for (const p of parts) h.update(p);
  return h.digest();
}

/** Multiplier k = H(N | PAD(g)) (SRP-6a; SRP-6 used the constant 3). */
export function computeK(params: SrpParams): bigint {
  return bytesToBigint(H(params, pad(params, params.group.N), pad(params, params.group.g)));
}

/** Scrambling parameter u = H(PAD(A) | PAD(B)). */
export function computeU(params: SrpParams, A: bigint, B: bigint): bigint {
  return bytesToBigint(H(params, pad(params, A), pad(params, B)));
}

/** Legacy RFC 5054 private key x = H(s | H(I | ":" | P)). ONLY for the test vectors: it is a fast hash. */
export function rfc5054PrivateKey(params: SrpParams, salt: Uint8Array, identity: string, password: string): bigint {
  const inner = H(params, Buffer.from(`${identity}:${password}`, 'utf8'));
  return bytesToBigint(H(params, salt, inner));
}

export function computeVerifier(params: SrpParams, x: bigint): bigint {
  return modPow(params.group.g, x, params.group.N);
}

export function clientPublic(params: SrpParams, a: bigint): bigint {
  return modPow(params.group.g, a, params.group.N);
}

export function serverPublic(params: SrpParams, v: bigint, b: bigint, k: bigint = computeK(params)): bigint {
  const { N, g } = params.group;
  return (k * v + modPow(g, b, N)) % N;
}

/** A value received from the peer must be in [1, N-1] and not congruent to 0 (RFC 5054 2.5.4 / 2.6). */
export function assertValidPublic(params: SrpParams, value: bigint, what: 'A' | 'B'): void {
  const { N } = params.group;
  if (value <= 0n || value >= N || value % N === 0n) {
    throw new SrpError('BAD_PUBLIC_VALUE', `invalid SRP public value ${what}`);
  }
}

/** Client premaster secret S = (B - k*g^x)^(a + u*x) mod N. */
export function clientPremaster(params: SrpParams, a: bigint, B: bigint, x: bigint, k: bigint = computeK(params)): bigint {
  const { N, g } = params.group;
  assertValidPublic(params, B, 'B');
  const A = modPow(g, a, N);
  const u = computeU(params, A, B);
  if (u === 0n) throw new SrpError('BAD_PUBLIC_VALUE', 'SRP u == 0');
  const base = (((B - k * modPow(g, x, N)) % N) + N) % N;
  // base 0 or 1 means S does not depend on the password in a useful way: refuse.
  if (base <= 1n) throw new SrpError('BAD_PUBLIC_VALUE', 'degenerate SRP base');
  return modPow(base, a + u * x, N);
}

/** Server premaster secret S = (A * v^u)^b mod N. */
export function serverPremaster(params: SrpParams, b: bigint, A: bigint, v: bigint, k: bigint = computeK(params)): bigint {
  const { N } = params.group;
  assertValidPublic(params, A, 'A');
  const B = serverPublic(params, v, b, k);
  const u = computeU(params, A, B);
  if (u === 0n) throw new SrpError('BAD_PUBLIC_VALUE', 'SRP u == 0');
  const base = (A * modPow(v, u, N)) % N;
  if (base <= 1n || base === N - 1n) throw new SrpError('BAD_PUBLIC_VALUE', 'degenerate SRP base');
  return modPow(base, b, N);
}
