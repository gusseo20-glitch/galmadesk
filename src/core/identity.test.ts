import { describe, expect, it } from 'vitest';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import {
  deserializeIdentity, exportPublicRaw, exportSeed, fingerprint, formatDeviceId, generateIdentity, importPublicRaw,
  importSeed, isDeviceId, normalizeFingerprint, parseDeviceId, randomDeviceId, serializeIdentity, sign, verify,
} from './identity';
import { b64u, encodeFields, fromB64u } from './encoding';

describe('Ed25519 device identity', () => {
  it('generates 32-byte raw public keys and seeds, round-trips through base64url', () => {
    const id = generateIdentity();
    expect(id.publicKey).toHaveLength(32);
    const ser = serializeIdentity(id);
    expect(ser.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(ser.seed).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const back = deserializeIdentity(JSON.parse(JSON.stringify(ser)));
    expect(back.publicKey.equals(id.publicKey)).toBe(true);
    const msg = Buffer.from('hello');
    expect(verify(id.publicKey, msg, sign(back.privateKey, msg))).toBe(true);
  });

  it('raw export agrees with the JWK export of node:crypto', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const jwk = privateKey.export({ format: 'jwk' });
    expect(b64u(exportPublicRaw(publicKey))).toBe(jwk.x);
    expect(b64u(exportSeed(privateKey))).toBe(jwk.d);
    expect(importPublicRaw(exportPublicRaw(publicKey)).equals(createPublicKey(privateKey))).toBe(true);
  });

  it('matches RFC 8032 section 7.1 TEST 1 (empty message)', () => {
    const seed = Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex');
    const id = importSeed(seed);
    expect(id.publicKey.toString('hex')).toBe('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
    const sig = sign(id.privateKey, Buffer.alloc(0));
    expect(sig.toString('hex')).toBe(
      'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
    );
    expect(verify(id.publicKey, Buffer.alloc(0), sig)).toBe(true);
  });

  it('rejects tampered message / signature / key and never throws on garbage', () => {
    const a = generateIdentity();
    const b = generateIdentity();
    const msg = Buffer.from('transcript');
    const sig = sign(a.privateKey, msg);
    expect(sig).toHaveLength(64);
    expect(verify(a.publicKey, Buffer.from('transcripT'), sig)).toBe(false);
    const bad = Buffer.from(sig); bad[10]! ^= 1;
    expect(verify(a.publicKey, msg, bad)).toBe(false);
    expect(verify(b.publicKey, msg, sig)).toBe(false);
    expect(verify(Buffer.alloc(31), msg, sig)).toBe(false);
    expect(verify(a.publicKey, msg, Buffer.alloc(63))).toBe(false);
    expect(verify(Buffer.alloc(32, 0xff), msg, sig)).toBe(false);
  });

  it('signatures are deterministic (Ed25519), so equal inputs give equal signatures', () => {
    const a = generateIdentity();
    expect(sign(a.privateKey, Buffer.from('x')).equals(sign(a.privateKey, Buffer.from('x')))).toBe(true);
  });

  it('detects a seed / public key mismatch in the stored identity', () => {
    const a = serializeIdentity(generateIdentity());
    const b = serializeIdentity(generateIdentity());
    expect(() => deserializeIdentity({ ...a, publicKey: b.publicKey })).toThrow(/does not match/);
  });

  it('fingerprint is 20 Crockford chars in 5 groups, stable, and distinct per key', () => {
    const seed = Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex');
    const fp = fingerprint(importSeed(seed).publicKey);
    expect(fp).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){4}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(fingerprint(importSeed(seed).publicKey)).toBe(fp);
    expect(fingerprint(generateIdentity().publicKey)).not.toBe(fp);
    expect(normalizeFingerprint(fp.toLowerCase().replace(/-/g, ' '))).toBe(fp.replace(/-/g, ''));
    console.log('fingerprint of RFC 8032 test key 1:', fp);
  });

  it('device ids', () => {
    for (let i = 0; i < 1000; i++) expect(isDeviceId(randomDeviceId())).toBe(true);
    expect(formatDeviceId('123456789')).toBe('123 456 789');
    expect(parseDeviceId('123 456-789')).toBe('123456789');
    expect(parseDeviceId('023456789')).toBeNull();
    expect(parseDeviceId('12345678')).toBeNull();
  });
});

describe('strict base64url + injective field encoding', () => {
  it('rejects what Buffer.from(...,"base64url") silently accepts', () => {
    expect(fromB64u('AQID').equals(Buffer.from([1, 2, 3]))).toBe(true);
    expect(() => fromB64u('AQID=')).toThrow();
    expect(() => fromB64u('AQ+D')).toThrow();
    expect(() => fromB64u('AQ D')).toThrow();
    expect(() => fromB64u('AR')).toThrow(/non-canonical/); // trailing bits set: decodes to 0x01 like 'AQ'
    expect(Buffer.from('AR', 'base64url').equals(Buffer.from('AQ', 'base64url'))).toBe(true); // the leniency we guard against
    expect(() => fromB64u('AQID', 32)).toThrow(/expected 32 bytes/);
  });

  it('encodeFields is unambiguous', () => {
    const a = encodeFields('L', ['ab', 'c']);
    const b = encodeFields('L', ['a', 'bc']);
    const c = encodeFields('La', ['b', 'c']);
    expect(a.equals(b)).toBe(false);
    expect(a.equals(c)).toBe(false);
    expect(encodeFields('L', [1]).equals(encodeFields('L', ['\u0000\u0000\u0000\u0000\u0000\u0000\u0000\u0001']))).toBe(true); // same bytes, by design: types are fixed per position
    expect(encodeFields('L', []).equals(encodeFields('L', ['']))).toBe(false);
  });
});
