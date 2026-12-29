// Password-authenticated unattended access for GalmaDesk: SRP-6a (RFC 5054 3072-bit group,
// SHA-256) with a scrypt-derived private key, transcript ("channel") binding and explicit key
// confirmation in both directions. Viewer = SRP client, host = SRP server (holds only the
// verifier). The signaling server merely relays the four messages and learns nothing that
// allows an offline dictionary attack.
//
//   viewer                                           host (has {salt, kdf, verifier})
//   clientStart()            -- PakeStart{A} -->     serverChallenge(record, start, context)
//   clientProof(pw, ...)     <-- PakeChallenge{salt,kdf,B} --
//                            -- PakeProof{M1} -->    serverVerify(state, proof)  -> ok + key | fail
//   clientVerify(...)        <-- PakeConfirm{M2} --
//   => both sides hold the same 32-byte sessionKey, bound to `context`
//
// `context` must be the handshake transcript hash (session id, both device ids, both identity
// public keys, both nonces): a man-in-the-middle that swapped identity keys makes the proofs fail.
import { createHash, createHmac, randomBytes, randomInt, scrypt } from 'node:crypto';
import { b64u, bytesToBigint, ctEqual, encodeFields, fromB64u } from './encoding';
import { RFC5054_3072 } from './srp-groups';
import {
  SrpError, assertValidPublic, clientPremaster, clientPublic, computeVerifier, pad, serverPremaster, serverPublic,
  type SrpParams,
} from './srp';

// ---- parameters -----------------------------------------------------------------------------

/** Protocol v1 has exactly one suite: no negotiation, therefore no downgrade. */
export const SRP_SUITE: SrpParams = Object.freeze({ group: RFC5054_3072, hash: 'sha256' as const });
export const SUITE_NAME = `${RFC5054_3072.name}/sha256/scrypt`;

export interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

/** Default work factor for NEW verifiers: 64 MiB, see REPORT.md for timings. */
export const DEFAULT_SCRYPT: Readonly<ScryptParams> = Object.freeze({ N: 2 ** 16, r: 8, p: 1 });

/**
 * The KDF parameters arrive from the peer (the host, or whoever pretends to be it). They must be
 * bounded BEFORE use, otherwise a malicious peer makes the viewer allocate gigabytes.
 * Memory = 128 * N * r bytes: the upper bound below is 256 MiB.
 */
export const SCRYPT_LIMITS = Object.freeze({ minN: 2 ** 14, maxN: 2 ** 18, r: 8, minP: 1, maxP: 4 });

export function assertScryptParams(k: ScryptParams): void {
  const okN = Number.isInteger(k.N) && k.N >= SCRYPT_LIMITS.minN && k.N <= SCRYPT_LIMITS.maxN && (k.N & (k.N - 1)) === 0;
  const okP = Number.isInteger(k.p) && k.p >= SCRYPT_LIMITS.minP && k.p <= SCRYPT_LIMITS.maxP;
  if (!okN || k.r !== SCRYPT_LIMITS.r || !okP) throw new SrpError('BAD_PARAMETER', 'scrypt parameters out of the accepted range');
}

export const SALT_BYTES = 16;
const EPHEMERAL_BYTES = 32; // 256-bit private exponents (RFC 5054: "at least 256 bits")
const MAC_BYTES = 32;

// ---- stored verifier ----------------------------------------------------------------------------

/** What the host persists (in the SecretStore). It is NOT password-equivalent, but it allows an
 *  offline dictionary attack at scrypt cost per guess, so it is still a secret. */
export interface PasswordVerifierRecord {
  v: 1;
  suite: string;
  kdf: ScryptParams;
  /** base64url, 16 random bytes */
  salt: string;
  /** base64url, g^x mod N left-padded to 384 bytes */
  verifier: string;
}

function scryptAsync(password: Buffer, salt: Uint8Array, k: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // maxmem: node's default (32 MiB) is too small from N=2^15,r=8 on. Needs 128*r*(N+2+p) bytes.
    scrypt(password, salt, 32, { N: k.N, r: k.r, p: k.p, maxmem: 128 * k.N * k.r + 2 ** 20 }, (err, dk) => (err ? reject(err) : resolve(dk)));
  });
}

/** x = scrypt(NFKC(password), salt). Runs on the libuv thread pool: does not block the event loop. */
export async function derivePrivateKey(password: string, salt: Uint8Array, kdf: ScryptParams): Promise<bigint> {
  assertScryptParams(kdf);
  if (salt.byteLength < 8 || salt.byteLength > 64) throw new SrpError('BAD_PARAMETER', 'bad salt length');
  // NFKC: the same password typed on macOS / Windows / Linux keyboards must give the same bytes.
  const pw = Buffer.from(password.normalize('NFKC'), 'utf8');
  try {
    const dk = await scryptAsync(pw, salt, kdf);
    const x = bytesToBigint(dk);
    dk.fill(0);
    return x;
  } finally {
    pw.fill(0);
  }
}

/** Run on the host when the user sets (or the app generates) an access password. */
export async function createVerifier(password: string, kdf: ScryptParams = DEFAULT_SCRYPT): Promise<PasswordVerifierRecord> {
  if (password.length === 0) throw new SrpError('BAD_PARAMETER', 'empty password');
  const salt = randomBytes(SALT_BYTES);
  const x = await derivePrivateKey(password, salt, kdf);
  const v = computeVerifier(SRP_SUITE, x);
  return { v: 1, suite: SUITE_NAME, kdf: { N: kdf.N, r: kdf.r, p: kdf.p }, salt: b64u(salt), verifier: b64u(pad(SRP_SUITE, v)) };
}

// ---- wire messages (binary values are base64url) --------------------------------------------------

export interface PakeStart { suite: string; A: string }
export interface PakeChallenge { suite: string; kdf: ScryptParams; salt: string; B: string }
export interface PakeProof { M1: string }
export interface PakeConfirm { M2: string }

// ---- key schedule -------------------------------------------------------------------------------

function hmac(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/** HKDF-SHA256 (RFC 5869) restricted to one output block (32 bytes). */
export function hkdf32(ikm: Uint8Array, salt: Uint8Array, info: string): Buffer {
  const prk = hmac(salt, ikm);
  const out = hmac(prk, Buffer.concat([Buffer.from(info, 'utf8'), Buffer.from([1])]));
  prk.fill(0);
  return out;
}

function transcriptHash(kdf: ScryptParams, salt: Uint8Array, A: Uint8Array, B: Uint8Array, context: Uint8Array): Buffer {
  return createHash('sha256')
    .update(encodeFields('GalmaDesk/v1/srp-transcript', [SUITE_NAME, kdf.N, kdf.r, kdf.p, salt, A, B, context]))
    .digest();
}

interface Keys { th: Buffer; clientMac: Buffer; serverMac: Buffer; sessionKey: Buffer }

function deriveKeys(S: bigint, th: Buffer): Keys {
  const premaster = pad(SRP_SUITE, S);
  try {
    const clientKey = hkdf32(premaster, th, 'GalmaDesk/v1/srp/client-confirm');
    const serverKey = hkdf32(premaster, th, 'GalmaDesk/v1/srp/server-confirm');
    return {
      th,
      clientMac: hmac(clientKey, th),
      serverMac: hmac(serverKey, th),
      sessionKey: hkdf32(premaster, th, 'GalmaDesk/v1/srp/session-key'),
    };
  } finally {
    premaster.fill(0);
  }
}

function randomExponent(): bigint {
  for (;;) {
    const x = bytesToBigint(randomBytes(EPHEMERAL_BYTES));
    if (x > 1n) return x;
  }
}

function parseElement(text: string, what: 'A' | 'B'): bigint {
  let bytes: Buffer;
  try {
    bytes = fromB64u(text, SRP_SUITE.group.nBytes);
  } catch {
    throw new SrpError('BAD_PUBLIC_VALUE', `malformed SRP public value ${what}`);
  }
  const n = bytesToBigint(bytes);
  assertValidPublic(SRP_SUITE, n, what);
  return n;
}

function assertSuite(suite: string): void {
  if (suite !== SUITE_NAME) throw new SrpError('BAD_PARAMETER', `unsupported PAKE suite ${JSON.stringify(suite)}`);
}

// ---- viewer (SRP client) ------------------------------------------------------------------------

export interface ClientState1 { readonly step: 1; readonly a: bigint; readonly A: Buffer }
export interface ClientState2 { readonly step: 2; readonly expectedM2: Buffer; readonly sessionKey: Buffer }

export function clientStart(): { state: ClientState1; message: PakeStart } {
  const a = randomExponent();
  const A = pad(SRP_SUITE, clientPublic(SRP_SUITE, a));
  return { state: { step: 1, a, A }, message: { suite: SUITE_NAME, A: b64u(A) } };
}

/** Throws SrpError on malformed / out-of-range input from the host. Costs one scrypt + two modexps. */
export async function clientProof(
  state: ClientState1,
  password: string,
  challenge: PakeChallenge,
  context: Uint8Array,
): Promise<{ state: ClientState2; message: PakeProof }> {
  assertSuite(challenge.suite);
  assertScryptParams(challenge.kdf);
  const salt = fromB64uOrThrow(challenge.salt);
  const B = parseElement(challenge.B, 'B');
  const x = await derivePrivateKey(password, salt, challenge.kdf);
  const S = clientPremaster(SRP_SUITE, state.a, B, x);
  const keys = deriveKeys(S, transcriptHash(challenge.kdf, salt, state.A, pad(SRP_SUITE, B), context));
  return {
    state: { step: 2, expectedM2: keys.serverMac, sessionKey: keys.sessionKey },
    message: { M1: b64u(keys.clientMac) },
  };
}

/** Returns the session key only when the host proved knowledge of the verifier. */
export function clientVerify(state: ClientState2, confirm: PakeConfirm): { ok: true; sessionKey: Buffer } | { ok: false } {
  let m2: Buffer;
  try {
    m2 = fromB64u(confirm.M2, MAC_BYTES);
  } catch {
    return { ok: false };
  }
  return ctEqual(m2, state.expectedM2) ? { ok: true, sessionKey: state.sessionKey } : { ok: false };
}

function fromB64uOrThrow(text: string): Buffer {
  try {
    return fromB64u(text);
  } catch {
    throw new SrpError('BAD_PARAMETER', 'malformed base64url field');
  }
}

// ---- host (SRP server) --------------------------------------------------------------------------

export interface ServerState {
  /** single use: serverVerify() flips this, a second proof for the same challenge is refused */
  used: boolean;
  readonly expectedM1: Buffer;
  readonly m2: Buffer;
  readonly sessionKey: Buffer;
}

/** Throws SrpError when the viewer sent an invalid A. Costs three modexps (about 10-15 ms). */
export function serverChallenge(
  record: PasswordVerifierRecord,
  start: PakeStart,
  context: Uint8Array,
): { state: ServerState; message: PakeChallenge } {
  if (record.v !== 1) throw new SrpError('BAD_PARAMETER', 'unsupported verifier record');
  assertSuite(record.suite);
  assertSuite(start.suite);
  assertScryptParams(record.kdf);
  const A = parseElement(start.A, 'A');
  const salt = fromB64uOrThrow(record.salt);
  const v = bytesToBigint(fromB64u(record.verifier, SRP_SUITE.group.nBytes));
  const b = randomExponent();
  const B = serverPublic(SRP_SUITE, v, b);
  const S = serverPremaster(SRP_SUITE, b, A, v);
  const keys = deriveKeys(S, transcriptHash(record.kdf, salt, pad(SRP_SUITE, A), pad(SRP_SUITE, B), context));
  return {
    state: { used: false, expectedM1: keys.clientMac, m2: keys.serverMac, sessionKey: keys.sessionKey },
    message: { suite: SUITE_NAME, kdf: { ...record.kdf }, salt: record.salt, B: b64u(pad(SRP_SUITE, B)) },
  };
}

/**
 * Exactly one attempt per challenge. `ok:false` = wrong password OR tampered transcript:
 * count it as a failed attempt in the AttemptLimiter and send a generic error (never M2).
 */
export function serverVerify(state: ServerState, proof: PakeProof): { ok: true; sessionKey: Buffer; message: PakeConfirm } | { ok: false } {
  if (state.used) return { ok: false };
  state.used = true;
  let m1: Buffer;
  try {
    m1 = fromB64u(proof.M1, MAC_BYTES);
  } catch {
    return { ok: false };
  }
  if (!ctEqual(m1, state.expectedM1)) return { ok: false };
  return { ok: true, sessionKey: state.sessionKey, message: { M2: b64u(state.m2) } };
}

// ---- one-time session passwords -------------------------------------------------------------------

// 31 symbols, no 0/o, 1/l/i -> 4.95 bits per character.
const OTP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** Random session password shown on the host (TeamViewer/AnyDesk style). 8 chars = 39.6 bits. */
export function generateSessionPassword(length = 8): string {
  let out = '';
  for (let i = 0; i < length; i++) out += OTP_ALPHABET[randomInt(OTP_ALPHABET.length)];
  return out;
}

// ---- host-side attempt limiter (lockout without giving attackers a cheap DoS) -------------------------

export interface AttemptLimiterOptions {
  /** consecutive failures per viewer key before delays start (default 3) */
  freeFailures?: number;
  /** first delay; doubles with every further failure (default 30 s) */
  baseDelayMs?: number;
  /** cap for the per-key delay (default 1 h) */
  maxDelayMs?: number;
  /** failures from ALL keys allowed per window before unknown keys are refused (default 10) */
  globalFailures?: number;
  /** length of the global window (default 10 min) */
  globalWindowMs?: number;
  now?: () => number;
}

export interface AttemptDecision { allowed: boolean; retryAfterMs: number; reason: 'ok' | 'key-backoff' | 'global-throttle' }

/**
 * Two layers:
 *  - per viewer identity key: exponential back-off after `freeFailures` consecutive failures;
 *  - global: identity keys are free to mint, so the total number of failures per window is capped
 *    too. Keys that authenticated successfully before ("trusted") are exempt from the global
 *    cap, so an attacker cannot lock the legitimate owner out by burning the global budget.
 * With the defaults an attacker gets at most ~1440 guesses per day against a host.
 */
export class AttemptLimiter {
  private readonly o: Required<AttemptLimiterOptions>;
  private readonly perKey = new Map<string, { failures: number; blockedUntil: number; last: number }>();
  private readonly trusted = new Set<string>();
  private globalFailureTimes: number[] = [];

  constructor(opts: AttemptLimiterOptions = {}) {
    this.o = {
      freeFailures: opts.freeFailures ?? 3,
      baseDelayMs: opts.baseDelayMs ?? 30_000,
      maxDelayMs: opts.maxDelayMs ?? 3_600_000,
      globalFailures: opts.globalFailures ?? 10,
      globalWindowMs: opts.globalWindowMs ?? 600_000,
      now: opts.now ?? Date.now,
    };
  }

  /** Call BEFORE serverChallenge(). */
  check(viewerKey: string): AttemptDecision {
    const now = this.o.now();
    const e = this.perKey.get(viewerKey);
    if (e && e.blockedUntil > now) return { allowed: false, retryAfterMs: e.blockedUntil - now, reason: 'key-backoff' };
    if (!this.trusted.has(viewerKey)) {
      this.globalFailureTimes = this.globalFailureTimes.filter((t) => t > now - this.o.globalWindowMs);
      if (this.globalFailureTimes.length >= this.o.globalFailures) {
        return { allowed: false, retryAfterMs: this.globalFailureTimes[0]! + this.o.globalWindowMs - now, reason: 'global-throttle' };
      }
    }
    return { allowed: true, retryAfterMs: 0, reason: 'ok' };
  }

  /** Call when serverVerify() returned ok:false. */
  recordFailure(viewerKey: string): void {
    const now = this.o.now();
    const e = this.perKey.get(viewerKey) ?? { failures: 0, blockedUntil: 0, last: now };
    e.failures += 1;
    e.last = now;
    if (e.failures >= this.o.freeFailures) {
      const delay = Math.min(this.o.maxDelayMs, this.o.baseDelayMs * 2 ** Math.min(30, e.failures - this.o.freeFailures));
      e.blockedUntil = now + delay;
    }
    this.perKey.set(viewerKey, e);
    this.globalFailureTimes.push(now);
    if (this.perKey.size > 10_000) this.prune(now);
  }

  /** Call when serverVerify() returned ok:true. */
  recordSuccess(viewerKey: string): void {
    this.perKey.delete(viewerKey);
    this.trusted.add(viewerKey);
  }

  /** Call when the password is changed: previously trusted keys lose their exemption. */
  reset(): void {
    this.perKey.clear();
    this.trusted.clear();
    this.globalFailureTimes = [];
  }

  private prune(now: number): void {
    for (const [k, e] of this.perKey) if (e.blockedUntil < now && now - e.last > this.o.maxDelayMs) this.perKey.delete(k);
  }
}

export { SrpError } from './srp';
