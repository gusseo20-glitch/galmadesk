import { beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  AttemptLimiter, SUITE_NAME, SrpError, clientProof, clientStart, clientVerify, createVerifier, generateSessionPassword,
  serverChallenge, serverVerify, type PakeChallenge, type PasswordVerifierRecord, type ScryptParams,
} from './password-auth';
import { b64u, fromB64u } from './encoding';
import { RFC5054_3072 } from './srp-groups';

const FAST: ScryptParams = { N: 2 ** 14, r: 8, p: 1 }; // smallest accepted work factor keeps the suite fast
const ctx = randomBytes(32);
let record: PasswordVerifierRecord;

beforeAll(async () => {
  record = await createVerifier('correct horse battery staple', FAST);
});

async function run(password: string, opts: {
  hostCtx?: Uint8Array; viewerCtx?: Uint8Array;
  tamperChallenge?: (c: PakeChallenge) => PakeChallenge;
  tamperA?: (a: string) => string;
} = {}) {
  const c1 = clientStart();
  const start = { ...c1.message, A: opts.tamperA ? opts.tamperA(c1.message.A) : c1.message.A };
  const s1 = serverChallenge(record, start, opts.hostCtx ?? ctx);
  const challenge = opts.tamperChallenge ? opts.tamperChallenge(s1.message) : s1.message;
  const c2 = await clientProof(c1.state, password, challenge, opts.viewerCtx ?? ctx);
  const s2 = serverVerify(s1.state, c2.message);
  return { c1, s1, c2, s2 };
}

describe('password authentication (SRP-6a 3072 / SHA-256 / scrypt)', () => {
  it('createVerifier returns salt + verifier and nothing password-equivalent', () => {
    expect(record.suite).toBe(SUITE_NAME);
    expect(fromB64u(record.salt)).toHaveLength(16);
    expect(fromB64u(record.verifier)).toHaveLength(RFC5054_3072.nBytes);
    expect(JSON.stringify(record)).not.toContain('correct horse');
  });

  it('correct password: both sides get the same 32-byte key, both proofs verify', async () => {
    const { s2, c2 } = await run('correct horse battery staple');
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    const v = clientVerify(c2.state, s2.message);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.sessionKey).toHaveLength(32);
    expect(v.sessionKey.equals(s2.sessionKey)).toBe(true);
  });

  it('two runs with the same password give different keys and messages', async () => {
    const r1 = await run('correct horse battery staple');
    const r2 = await run('correct horse battery staple');
    expect(r1.s2.ok && r2.s2.ok && !r1.s2.sessionKey.equals(r2.s2.sessionKey)).toBe(true);
    expect(r1.c1.message.A).not.toBe(r2.c1.message.A);
    expect(r1.s1.message.B).not.toBe(r2.s1.message.B);
  });

  it('wrong password is rejected and the host sends no M2', async () => {
    const { s2 } = await run('correct horse battery stapl');
    expect(s2).toEqual({ ok: false });
  });

  it('unicode passwords are NFKC-normalised (composed vs decomposed input)', async () => {
    const rec = await createVerifier('caf\u00e9-\u212b', FAST); // é precomposed, ANGSTROM SIGN
    const c1 = clientStart();
    const s1 = serverChallenge(rec, c1.message, ctx);
    const c2 = await clientProof(c1.state, 'cafe\u0301-\u00c5', s1.message, ctx); // e + combining acute, A-ring
    expect(serverVerify(s1.state, c2.message).ok).toBe(true);
  });

  it('context (channel binding) mismatch fails: a MITM that swapped identity keys is detected', async () => {
    const { s2 } = await run('correct horse battery staple', { viewerCtx: randomBytes(32) });
    expect(s2.ok).toBe(false);
  });

  it('tampered salt, B, or kdf parameters in the challenge fail', async () => {
    const flip = (s: string): string => { const b = fromB64u(s); b[b.length - 1]! ^= 1; return b64u(b); };
    expect((await run('correct horse battery staple', { tamperChallenge: (c) => ({ ...c, salt: flip(c.salt) }) })).s2.ok).toBe(false);
    expect((await run('correct horse battery staple', { tamperChallenge: (c) => ({ ...c, B: flip(c.B) }) })).s2.ok).toBe(false);
    expect((await run('correct horse battery staple', { tamperChallenge: (c) => ({ ...c, kdf: { ...c.kdf, N: c.kdf.N * 2 } }) })).s2.ok).toBe(false);
    expect((await run('correct horse battery staple', { tamperChallenge: (c) => ({ ...c, kdf: { ...c.kdf, p: 2 } }) })).s2.ok).toBe(false);
  });

  it('tampered A (changed in transit after the client computed it) fails', async () => {
    const flip = (s: string): string => { const b = fromB64u(s); b[b.length - 1]! ^= 1; return b64u(b); };
    expect((await run('correct horse battery staple', { tamperA: flip })).s2.ok).toBe(false);
  });

  it('tampered M1 fails; tampered M2 fails on the viewer; a challenge is single-use', async () => {
    const c1 = clientStart();
    const s1 = serverChallenge(record, c1.message, ctx);
    const c2 = await clientProof(c1.state, 'correct horse battery staple', s1.message, ctx);
    const bad = fromB64u(c2.message.M1); bad[0]! ^= 0x80;
    expect(serverVerify(s1.state, { M1: b64u(bad) }).ok).toBe(false);
    // the state is now consumed: even the correct proof is refused (one guess per challenge)
    expect(serverVerify(s1.state, c2.message).ok).toBe(false);

    const again = await run('correct horse battery staple');
    expect(again.s2.ok).toBe(true);
    if (!again.s2.ok) return;
    const m2 = fromB64u(again.s2.message.M2); m2[5]! ^= 1;
    expect(clientVerify(again.c2.state, { M2: b64u(m2) }).ok).toBe(false);
    expect(clientVerify(again.c2.state, { M2: 'short' }).ok).toBe(false);
    expect(serverVerify(serverChallenge(record, clientStart().message, ctx).state, { M1: '!!!' }).ok).toBe(false);
  });

  it('malicious public values are rejected before any secret-dependent computation', async () => {
    const nBytes = RFC5054_3072.nBytes;
    const zero = b64u(Buffer.alloc(nBytes));
    const N = b64u(Buffer.from(RFC5054_3072.N.toString(16), 'hex'));
    for (const A of [zero, N, 'AAAA', '', b64u(Buffer.alloc(nBytes + 1, 1))]) {
      expect(() => serverChallenge(record, { suite: SUITE_NAME, A }, ctx)).toThrow(SrpError);
    }
    const c1 = clientStart();
    const s1 = serverChallenge(record, c1.message, ctx);
    for (const B of [zero, N, 'AAAA']) {
      await expect(clientProof(c1.state, 'x', { ...s1.message, B }, ctx)).rejects.toThrow(SrpError);
    }
  });

  it('the viewer bounds the KDF cost requested by the host (memory DoS / nonsense parameters)', async () => {
    const c1 = clientStart();
    const s1 = serverChallenge(record, c1.message, ctx);
    for (const kdf of [{ N: 2 ** 24, r: 8, p: 1 }, { N: 2 ** 15, r: 64, p: 1 }, { N: 1000, r: 8, p: 1 }, { N: 2 ** 15, r: 8, p: 100 }, { N: 2, r: 8, p: 1 }]) {
      await expect(clientProof(c1.state, 'x', { ...s1.message, kdf }, ctx)).rejects.toThrow(/scrypt parameters/);
    }
    await expect(clientProof(c1.state, 'x', { ...s1.message, suite: 'rfc5054-1024/sha1/none' }, ctx)).rejects.toThrow(/unsupported PAKE suite/);
  });

  it('generateSessionPassword: length, alphabet, no obvious repeats', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const p = generateSessionPassword();
      expect(p).toMatch(/^[a-hjkmnp-z2-9]{8}$/);
      seen.add(p);
    }
    expect(seen.size).toBe(500);
  });
});

describe('AttemptLimiter', () => {
  it('per-key exponential back-off after 3 failures, reset on success', () => {
    let t = 0;
    const lim = new AttemptLimiter({ now: () => t });
    for (let i = 0; i < 2; i++) { expect(lim.check('k').allowed).toBe(true); lim.recordFailure('k'); }
    expect(lim.check('k').allowed).toBe(true);
    lim.recordFailure('k'); // 3rd failure -> 30 s
    expect(lim.check('k')).toMatchObject({ allowed: false, reason: 'key-backoff', retryAfterMs: 30_000 });
    t += 30_000;
    expect(lim.check('k').allowed).toBe(true);
    lim.recordFailure('k'); // 4th -> 60 s
    expect(lim.check('k').retryAfterMs).toBe(60_000);
    t += 60_000;
    lim.recordSuccess('k');
    expect(lim.check('k').allowed).toBe(true);
    for (let i = 0; i < 40; i++) lim.recordFailure('z');
    expect(lim.check('z').retryAfterMs).toBe(3_600_000); // capped at 1 h
  });

  it('global cap across freshly minted keys; previously successful keys are not locked out', () => {
    let t = 0;
    const lim = new AttemptLimiter({ now: () => t });
    lim.recordSuccess('owner');
    for (let i = 0; i < 10; i++) { expect(lim.check(`attacker-${i}`).allowed).toBe(true); lim.recordFailure(`attacker-${i}`); }
    expect(lim.check('attacker-new')).toMatchObject({ allowed: false, reason: 'global-throttle' });
    expect(lim.check('owner').allowed).toBe(true); // DoS resistance for the legitimate device
    t += 600_001;
    expect(lim.check('attacker-new').allowed).toBe(true);
  });
});
