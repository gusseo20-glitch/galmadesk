import { describe, expect, it } from 'vitest';
import { checkPrimeSync, createHash, getDiffieHellman, hkdfSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { bigintToBytes, bytesToBigint } from './encoding';
import { RFC5054_1024, RFC5054_2048, RFC5054_3072 } from './srp-groups';
import {
  SrpError, clientPremaster, clientPublic, computeK, computeU, computeVerifier, modPow, pad, rfc5054PrivateKey,
  serverPremaster, serverPublic, type SrpParams,
} from './srp';
import { hkdf32 } from './password-auth';

const hex = (s: string): string => s.replace(/\s+/g, '').toLowerCase();
const toHex = (n: bigint, bytes?: number): string => bigintToBytes(n, bytes).toString('hex');

describe('RFC 5054 Appendix B test vectors (SHA-1, 1024-bit group)', () => {
  // Vectors as transcribed in mozilla/node-srp test/test_rfc_5054.js (refs/dl/node-srp-test_rfc_5054.js).
  const P: SrpParams = { group: RFC5054_1024, hash: 'sha1' };
  const I = 'alice';
  const pw = 'password123';
  const s = Buffer.from('beb25379d1a8581eb5a727673a2441ee', 'hex');
  const a = BigInt('0x60975527035cf2ad1989806f0407210bc81edc04e2762a56afd529ddda2d4393');
  const b = BigInt('0xe487cb59d31ac550471e81f00f6928e01dda08e974a004f49e61f5d105284d20');
  const expected = {
    k: '7556aa045aef2cdd07abaf0f665c3e818913186f',
    x: '94b7555aabe9127cc58ccf4993db6cf84d16c124',
    v: hex(`7e273de8 696ffc4f 4e337d05 b4b375be b0dde156 9e8fa00a 9886d812 9bada1f1 822223ca 1a605b53 0e379ba4 729fdc59
            f105b478 7e5186f5 c671085a 1447b52a 48cf1970 b4fb6f84 00bbf4ce bfbb1681 52e08ab5 ea53d15c 1aff87b2 b9da6e04
            e058ad51 cc72bfc9 033b564e 26480d78 e955a5e2 9e7ab245 db2be315 e2099afb`),
    A: hex(`61d5e490 f6f1b795 47b0704c 436f523d d0e560f0 c64115bb 72557ec4 4352e890 3211c046 92272d8b 2d1a5358 a2cf1b6e
            0bfcf99f 921530ec 8e393561 79eae45e 42ba92ae aced8251 71e1e8b9 af6d9c03 e1327f44 be087ef0 6530e69f 66615261
            eef54073 ca11cf58 58f0edfd fe15efea b349ef5d 76988a36 72fac47b 0769447b`),
    B: hex(`bd0c6151 2c692c0c b6d041fa 01bb152d 4916a1e7 7af46ae1 05393011 baf38964 dc46a067 0dd125b9 5a981652 236f99d9
            b681cbf8 7837ec99 6c6da044 53728610 d0c6ddb5 8b318885 d7d82c7f 8deb75ce 7bd4fbaa 37089e6f 9c6059f3 88838e7a
            00030b33 1eb76840 910440b1 b27aaeae eb4012b7 d7665238 a8e3fb00 4b117b58`),
    u: 'ce38b9593487da98554ed47d70a7ae5f462ef019',
    S: hex(`b0dc82ba bcf30674 ae450c02 87745e79 90a3381f 63b387aa f271a10d 233861e3 59b48220 f7c4693c 9ae12b0a 6f67809f
            0876e2d0 13800d6c 41bb59b6 d5979b5c 00a172b4 a2a5903a 0bdcaf8a 709585eb 2afafa8f 3499b200 210dcc1f 10eb3394
            3cd67fc8 8a2f39a4 be5bec4e c0a3212d c346d7e4 74b29ede 8a469ffe ca686e5a`),
  };

  it('k, x, v, A, B, u and the premaster secret on both sides', () => {
    const k = computeK(P);
    expect(toHex(k)).toBe(expected.k);
    const x = rfc5054PrivateKey(P, s, I, pw);
    expect(toHex(x)).toBe(expected.x);
    const v = computeVerifier(P, x);
    expect(toHex(v, 128)).toBe(expected.v);
    const A = clientPublic(P, a);
    expect(toHex(A, 128)).toBe(expected.A);
    const B = serverPublic(P, v, b);
    expect(toHex(B, 128)).toBe(expected.B);
    expect(toHex(computeU(P, A, B))).toBe(expected.u);
    expect(toHex(clientPremaster(P, a, B, x), 128)).toBe(expected.S);
    expect(toHex(serverPremaster(P, b, A, v), 128)).toBe(expected.S);
  });
});

describe('group parameters', () => {
  it('3072-bit modulus is RFC 3526 group 15 (node modp15); 2048-bit equals secure-remote-password', () => {
    expect(RFC5054_3072.N).toBe(bytesToBigint(getDiffieHellman('modp15').getPrime()));
    expect(RFC5054_3072.g).toBe(5n);
    expect(RFC5054_3072.nBytes).toBe(384);
    const srpParams = readFileSync(new URL('../../node_modules/secure-remote-password/lib/params.js', import.meta.url), 'utf8');
    const srpN = /largeSafePrime: `([\s\S]*?)`/.exec(srpParams)![1]!.replace(/\s+/g, '');
    expect(RFC5054_2048.N).toBe(BigInt('0x' + srpN));
    expect(RFC5054_2048.nBytes).toBe(256);
  });

  it.each([RFC5054_1024, RFC5054_2048, RFC5054_3072])('$name: N is a safe prime and g a primitive root', (grp) => {
    const q = (grp.N - 1n) / 2n;
    expect(checkPrimeSync(grp.N, { checks: 16 })).toBe(true);
    expect(checkPrimeSync(q, { checks: 16 })).toBe(true);
    // primitive root of a safe prime: g^2 != 1 and g^q == -1 (mod N)
    expect(modPow(grp.g, 2n, grp.N)).not.toBe(1n);
    expect(modPow(grp.g, q, grp.N)).toBe(grp.N - 1n);
  });

  it('known digests of the moduli (guards against accidental edits)', () => {
    const d = (n: bigint): string => createHash('sha256').update(bigintToBytes(n)).digest('hex');
    console.log('sha256(N_2048) =', d(RFC5054_2048.N));
    console.log('sha256(N_3072) =', d(RFC5054_3072.N));
    expect(d(RFC5054_3072.N)).toBe(createHash('sha256').update(getDiffieHellman('modp15').getPrime()).digest('hex'));
  });
});

describe('SRP core robustness', () => {
  const P: SrpParams = { group: RFC5054_2048, hash: 'sha256' };
  const x = 0x1234567890abcdefn ** 4n;
  const v = computeVerifier(P, x);

  it('modPow agrees with a reference for small numbers and handles edge cases', () => {
    expect(modPow(4n, 13n, 497n)).toBe(445n);
    expect(modPow(0n, 0n, 7n)).toBe(1n);
    expect(modPow(5n, 0n, 7n)).toBe(1n);
    expect(modPow(-3n, 3n, 7n)).toBe(((-27n % 7n) + 7n) % 7n);
    expect(modPow(123n, 456n, 1n)).toBe(0n);
  });

  it('rejects A = 0, N, 2N, negative and B = 0, N, kN', () => {
    const { N } = P.group;
    for (const A of [0n, N, 2n * N, -1n]) expect(() => serverPremaster(P, 5n, A, v)).toThrow(SrpError);
    for (const B of [0n, N, 3n * N]) expect(() => clientPremaster(P, 5n, B, x)).toThrow(SrpError);
  });

  it('client and server agree for random exponents', () => {
    for (let i = 0; i < 5; i++) {
      const a = BigInt(1000 + i) ** 20n;
      const b = BigInt(2000 + i) ** 20n;
      const A = clientPublic(P, a);
      const B = serverPublic(P, v, b);
      expect(clientPremaster(P, a, B, x)).toBe(serverPremaster(P, b, A, v));
      expect(clientPremaster(P, a, B, x + 1n)).not.toBe(serverPremaster(P, b, A, v));
    }
  });
});

describe('interop: our arithmetic vs secure-remote-password@0.3.1 (2048-bit, SHA-256)', () => {
  it('derives the same session key K = SHA256(S) as the library, in both roles', () => {
    const require = createRequire(import.meta.url);
    const libClient = require('secure-remote-password/client.js') as typeof import('secure-remote-password/client.js');
    const libServer = require('secure-remote-password/server.js') as typeof import('secure-remote-password/server.js');
    const P: SrpParams = { group: RFC5054_2048, hash: 'sha256' };
    // The library computes k = H(N | g) WITHOUT padding g (not RFC 5054): reproduce that here.
    const kLib = bytesToBigint(createHash('sha256').update(bigintToBytes(P.group.N)).update(Buffer.from('02', 'hex')).digest());
    expect(kLib).not.toBe(computeK(P));

    const salt = libClient.generateSalt();
    const xHex = libClient.derivePrivateKey(salt, 'user', 'correct horse');
    const vHex = libClient.deriveVerifier(xHex);
    const ce = libClient.generateEphemeral();
    const se = libServer.generateEphemeral(vHex);
    const libSession = libClient.deriveSession(ce.secret, se.public, salt, 'user', xHex);
    const libServerSession = libServer.deriveSession(se.secret, ce.public, salt, 'user', vHex, libSession.proof);
    expect(libServerSession.key).toBe(libSession.key);

    const x = BigInt('0x' + xHex);
    expect(toHex(computeVerifier(P, x), 256)).toBe(vHex);
    const ourClientS = clientPremaster(P, BigInt('0x' + ce.secret), BigInt('0x' + se.public), x, kLib);
    const ourServerS = serverPremaster(P, BigInt('0x' + se.secret), BigInt('0x' + ce.public), BigInt('0x' + vHex), kLib);
    const K = (S: bigint): string => createHash('sha256').update(pad(P, S)).digest('hex');
    expect(K(ourClientS)).toBe(libSession.key);
    expect(K(ourServerS)).toBe(libSession.key);
  });
});

describe('hkdf32', () => {
  it('equals node:crypto hkdfSync (RFC 5869) for a 32-byte output', () => {
    const ikm = Buffer.from('0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b', 'hex');
    const salt = Buffer.from('000102030405060708090a0b0c', 'hex');
    const ref = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('info-label'), 32));
    expect(hkdf32(ikm, salt, 'info-label').equals(ref)).toBe(true);
  });
});
