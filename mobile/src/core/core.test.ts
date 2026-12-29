/**
 * The mobile viewer's WebCrypto code against the desktop implementation (src/core, node:crypto) as
 * the oracle: same bytes for the pure functions, and complete handshakes in which the desktop plays
 * the host and the mobile code the viewer, including the cases an attacker would try.
 */
import { createHash, createHmac, randomBytes as nodeRandomBytes, scryptSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import * as desktopEncoding from '@core/encoding'
import * as desktopHandshake from '@core/handshake'
import { fingerprint as desktopFingerprint, generateIdentity as desktopIdentity, sign as desktopSign, verify as desktopVerify } from '@core/identity'
import { SUITE_NAME as DESKTOP_SUITE, createVerifier, hkdf32 as desktopHkdf32, serverChallenge, serverVerify, type ScryptParams } from '@core/password-auth'
import * as desktopSdp from '@core/sdp-fingerprint'
import { RFC5054_1024 } from '@core/srp-groups'
import * as desktopSrp from '@core/srp'
import { createHostHandshake, createSdpChannel as desktopSdpChannel, createViewerHandshake as desktopViewerHandshake } from '../../../src/main/services/session/handshake'
import type { ConnectAck, SdpMessage } from '@shared/protocol'
import type { PakeChallenge } from './password-auth'
import type { Transcript } from './handshake'
import { b64u, bigintToBytes, bytesToBigint, ctEqual, encodeFields, fromB64u, fromHex, hex, randomBytes, utf8 } from './bytes'
import { ed25519Supported, fingerprint, generateIdentity, sign, verify } from './ed25519'
import { commitNonce, createSdpChannel, createViewerHandshake, newSid, shortAuthString, signTranscript, transcriptHash, verifyNonceCommitment, verifyTranscriptSignature } from './handshake'
import { hkdf32, hmacSha256, sha256 } from './hash'
import { SUITE_NAME, SrpError, clientProof, clientStart, clientVerify } from './password-auth'
import { scrypt } from './scrypt'
import { inspectSdp, parseFingerprint, sdpDigest } from './sdp-fingerprint'
import { clientPremaster, clientPublic, computeK, computeU, modPow, pad, RFC5054_3072 } from './srp'

const FP_A = '77:22:BC:F9:A5:EA:C6:22:8B:FC:F4:0B:52:FD:2F:37:DA:1F:81:9F:FA:38:B2:51:0E:64:E8:30:CF:17:05:89'
const FP_B = 'A4:98:51:58:7D:95:51:4A:E6:5C:4B:60:21:1D:E8:C7:9C:56:69:3A:C5:D9:14:CA:33:5A:52:EE:DB:86:41:4C'
const mkSdp = (fp: string, ufrag = 'u1'): string =>
  ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', `a=ice-ufrag:${ufrag}`, `a=fingerprint:sha-256 ${fp}`, 'a=setup:actpass', 'a=mid:0', ''].join('\r\n')

const same = (mine: Uint8Array, theirs: Uint8Array): void => expect(hex(mine)).toBe(Buffer.from(theirs).toString('hex'))

describe('bytes: same output as src/core/encoding', () => {
  it('base64url encodes like Buffer and decodes strictly', () => {
    for (const length of [0, 1, 2, 3, 4, 15, 16, 31, 32, 33, 64, 384, 5000]) {
      const bytes = nodeRandomBytes(length)
      expect(b64u(bytes)).toBe(desktopEncoding.b64u(bytes))
      same(fromB64u(b64u(bytes)), bytes)
    }
    // what the desktop decoder refuses, this one refuses too (and nothing else)
    for (const text of ['AA=', 'A', 'AB', 'AAB', 'a+b/', 'ab cd', 'AAAA\n', 'Zg==', 'QQ', 'QR', 'QUI', 'QUJ', '*', 'ÁÁÁÁ']) {
      const desktop = ((): boolean => {
        try {
          desktopEncoding.fromB64u(text)
          return true
        } catch {
          return false
        }
      })()
      const mobile = ((): boolean => {
        try {
          fromB64u(text)
          return true
        } catch {
          return false
        }
      })()
      expect([text, mobile]).toEqual([text, desktop])
    }
    expect(() => fromB64u(b64u(nodeRandomBytes(31)), 32)).toThrow(RangeError)
  })

  it('encodeFields is byte-identical for every field type', () => {
    const cases: [string, desktopEncoding.Field[]][] = [
      ['GalmaDesk/v1/x', []],
      ['GalmaDesk/v1/x', ['', 'añ\u0303o', 'e\u0301', '𝄞']],
      ['etiqueta ñ', [0, 1, 255, 65536, Number.MAX_SAFE_INTEGER]],
      ['l', [0n, 1n, 255n, 256n, 2n ** 3071n + 12345n]],
      ['l', [new Uint8Array(0), nodeRandomBytes(1), nodeRandomBytes(384)]],
      ['GalmaDesk/v1/handshake', [1, nodeRandomBytes(16), '123456789', '987654321', nodeRandomBytes(32), 'interactive,password']]
    ]
    for (const [label, fields] of cases) same(encodeFields(label, fields), desktopEncoding.encodeFields(label, fields))
    expect(() => encodeFields('l', [-1])).toThrow(RangeError)
    expect(() => encodeFields('l', [1.5])).toThrow(RangeError)
    expect(() => encodeFields('l', [-1n])).toThrow(RangeError)
  })

  it('bigint conversions and constant-time comparison agree', () => {
    for (const n of [0n, 1n, 255n, 256n, 2n ** 64n - 1n, bytesToBigint(nodeRandomBytes(384))]) {
      same(bigintToBytes(n), desktopEncoding.bigintToBytes(n))
      same(bigintToBytes(n, 400), desktopEncoding.bigintToBytes(n, 400))
      expect(bytesToBigint(bigintToBytes(n))).toBe(n)
    }
    expect(() => bigintToBytes(2n ** 16n, 2)).toThrow(RangeError)
    const a = nodeRandomBytes(32)
    expect(ctEqual(a, Buffer.from(a))).toBe(true)
    expect(ctEqual(a, a.subarray(0, 31))).toBe(false)
    const b = Buffer.from(a)
    b[31]! ^= 1
    expect(ctEqual(a, b)).toBe(false)
    same(fromHex('00ff10'), Buffer.from('00ff10', 'hex'))
  })
})

describe('hashes: same output as node:crypto', () => {
  it('SHA-256, HMAC-SHA-256 and HKDF', async () => {
    for (const length of [0, 1, 55, 56, 64, 1000]) {
      const data = nodeRandomBytes(length)
      same(await sha256(data), createHash('sha256').update(data).digest())
      for (const keyLength of [0, 1, 32, 64, 65, 200]) {
        const key = nodeRandomBytes(keyLength)
        same(await hmacSha256(key, data), createHmac('sha256', key).update(data).digest())
      }
    }
    const ikm = nodeRandomBytes(384)
    const salt = nodeRandomBytes(32)
    same(await hkdf32(ikm, salt, 'GalmaDesk/v1/srp/session-key'), desktopHkdf32(ikm, salt, 'GalmaDesk/v1/srp/session-key'))
  })

  it('scrypt: RFC 7914 vectors and node:crypto', async () => {
    // RFC 7914 section 12
    expect(hex(await scrypt(utf8(''), utf8(''), { N: 16, r: 1, p: 1 }, 64))).toBe(
      '77d6576238657b203b19ca42c18a0497f16b4844e3074ae8dfdffa3fede21442fcd0069ded0948f8326a753a0fc81f17e8d3e0fb2e0d3628cf35e20c38d18906'
    )
    expect(hex(await scrypt(utf8('password'), utf8('NaCl'), { N: 1024, r: 8, p: 16 }, 64))).toBe(
      'fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b3731622eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640'
    )
    for (const cost of [{ N: 2 ** 14, r: 8, p: 1 }, { N: 2 ** 14, r: 8, p: 2 }, { N: 2 ** 15, r: 8, p: 1 }]) {
      const password = nodeRandomBytes(20)
      const salt = nodeRandomBytes(16)
      same(await scrypt(password, salt, cost, 32), scryptSync(password, salt, 32, { ...cost, maxmem: 256 * 2 ** 20 }))
    }
    await expect(scrypt(utf8('x'), utf8('y'), { N: 1000, r: 8, p: 1 }, 32)).rejects.toThrow(RangeError)
  }, 60_000)
})

describe('identity: Ed25519 on WebCrypto against node:crypto', () => {
  it('the private key cannot be exported', async () => {
    expect(await ed25519Supported()).toBe(true)
    const id = await generateIdentity()
    expect(id.privateKey.extractable).toBe(false)
    expect(id.publicKey.byteLength).toBe(32)
    await expect(crypto.subtle.exportKey('pkcs8', id.privateKey)).rejects.toThrow()
    await expect(crypto.subtle.exportKey('jwk', id.privateKey)).rejects.toThrow()
  })

  it('signatures verify across both implementations, and tampering is caught by both', async () => {
    const mine = await generateIdentity()
    const theirs = desktopIdentity()
    const message = encodeFields('GalmaDesk/v1/register', ['127.0.0.1:42562', nodeRandomBytes(32), mine.publicKey])
    const sigMine = await sign(mine.privateKey, message)
    expect(sigMine.byteLength).toBe(64)
    expect(desktopVerify(mine.publicKey, message, sigMine)).toBe(true)
    expect(await verify(mine.publicKey, message, sigMine)).toBe(true)
    const sigTheirs = desktopSign(theirs.privateKey, message)
    expect(await verify(theirs.publicKey, message, sigTheirs)).toBe(true)
    // wrong key, changed message, changed signature, wrong lengths
    expect(await verify(mine.publicKey, message, sigTheirs)).toBe(false)
    const other = Buffer.from(message)
    other[other.length - 1]! ^= 1
    expect(await verify(theirs.publicKey, other, sigTheirs)).toBe(false)
    const bent = Buffer.from(sigTheirs)
    bent[0]! ^= 1
    expect(await verify(theirs.publicKey, message, bent)).toBe(false)
    expect(await verify(theirs.publicKey.subarray(0, 31), message, sigTheirs)).toBe(false)
    expect(await verify(theirs.publicKey, message, sigTheirs.subarray(0, 63))).toBe(false)
    expect(await verify(new Uint8Array(32), message, sigTheirs)).toBe(false)
  })

  it('the fingerprint shown to people is the same text', async () => {
    for (let i = 0; i < 5; i++) {
      const key = desktopIdentity().publicKey
      expect(await fingerprint(key)).toBe(desktopFingerprint(key))
    }
    expect(await fingerprint((await generateIdentity()).publicKey)).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){4}$/)
  })
})

describe('transcript, commitment, security code', () => {
  it('same commitment, transcript hash and code as the desktop, for many random transcripts', async () => {
    for (let i = 0; i < 25; i++) {
      const t = {
        sessionId: nodeRandomBytes(16),
        viewerId: '123456789',
        hostId: '987654321',
        viewerPub: nodeRandomBytes(32),
        hostPub: nodeRandomBytes(32),
        viewerNonce: nodeRandomBytes(32),
        hostNonce: nodeRandomBytes(32),
        authModes: (['interactive', 'password', 'interactive,password'] as const)[i % 3]!
      }
      const th = await transcriptHash(t)
      same(th, desktopHandshake.transcriptHash(t))
      expect(await shortAuthString(th)).toBe(desktopHandshake.shortAuthString(th))
      same(await commitNonce(t.viewerNonce), desktopHandshake.commitNonce(t.viewerNonce))
    }
  })

  it('every transcript field changes the hash', async () => {
    const t = { sessionId: randomBytes(16), viewerId: '123456789', hostId: '987654321', viewerPub: randomBytes(32), hostPub: randomBytes(32), viewerNonce: randomBytes(32), hostNonce: randomBytes(32), authModes: 'interactive,password' }
    const th = hex(await transcriptHash(t))
    const variants = [
      { ...t, sessionId: randomBytes(16) },
      { ...t, viewerId: '123456780' },
      { ...t, hostId: '987654320' },
      { ...t, viewerPub: randomBytes(32) },
      { ...t, hostPub: randomBytes(32) },
      { ...t, viewerNonce: randomBytes(32) },
      { ...t, hostNonce: randomBytes(32) },
      { ...t, authModes: 'interactive' },
      { ...t, viewerId: t.hostId, hostId: t.viewerId },
      { ...t, viewerPub: t.hostPub, hostPub: t.viewerPub }
    ]
    for (const variant of variants) expect(hex(await transcriptHash(variant))).not.toBe(th)
    await expect(async () => transcriptHash({ ...t, sessionId: randomBytes(15) })).rejects.toThrow(RangeError)
    await expect(async () => transcriptHash({ ...t, hostPub: randomBytes(31) })).rejects.toThrow(RangeError)
  })

  it('the commitment binds; signatures are separated by role and verify across implementations', async () => {
    const nonce = randomBytes(32)
    const commitment = await commitNonce(nonce)
    expect(await verifyNonceCommitment(commitment, nonce)).toBe(true)
    expect(desktopHandshake.verifyNonceCommitment(commitment, nonce)).toBe(true)
    expect(await verifyNonceCommitment(commitment, randomBytes(32))).toBe(false)
    expect(await verifyNonceCommitment(commitment, nonce.subarray(0, 31))).toBe(false)

    const mine = await generateIdentity()
    const theirs = desktopIdentity()
    const th = randomBytes(32)
    const sigV = await signTranscript('viewer', mine.privateKey, th)
    expect(desktopHandshake.verifyTranscriptSignature('viewer', mine.publicKey, th, sigV)).toBe(true)
    expect(desktopHandshake.verifyTranscriptSignature('host', mine.publicKey, th, sigV)).toBe(false)
    const sigH = desktopHandshake.signTranscript('host', theirs.privateKey, th)
    expect(await verifyTranscriptSignature('host', theirs.publicKey, th, sigH)).toBe(true)
    expect(await verifyTranscriptSignature('viewer', theirs.publicKey, th, sigH)).toBe(false)
    expect(await verifyTranscriptSignature('host', mine.publicKey, th, sigH)).toBe(false)
    expect(await verifyTranscriptSignature('host', theirs.publicKey, randomBytes(32), sigH)).toBe(false)
  })
})

// ───────────────────────────── full handshakes: mobile viewer, desktop host ─────────────────────────────

const VIEWER_ID = '123456789'
const HOST_ID = '987654321'

async function dial(authModes: 'interactive' | 'password' | 'interactive,password' = 'interactive,password') {
  const viewerIdentity = await generateIdentity()
  const hostIdentity = desktopIdentity()
  const sid = newSid()
  const viewer = await createViewerHandshake({ sid, viewerId: VIEWER_ID, hostId: HOST_ID, identity: viewerIdentity, want: 'interactive', viewerName: 'Móvil', platform: 'linux', appVersion: '0.1.0' })
  const host = createHostHandshake({ sid, request: viewer.request, identity: hostIdentity, authModes, hostName: 'PC', platform: 'linux', appVersion: '0.1.0' })
  return { sid, viewerIdentity, hostIdentity, viewer, host }
}

describe('handshake v2: a mobile viewer and a desktop host', () => {
  it('both derive the same transcript and the same six digits, and each proves its key to the other', async () => {
    const { viewer, host, hostIdentity } = await dial()
    const ack = await viewer.onAck(host.ack, { from: HOST_ID, fromPub: host.ack.hostPub })
    expect(ack.ok).toBe(true)
    if (!ack.ok) return
    same(ack.hostPub, hostIdentity.publicKey)
    const open = await viewer.open()
    // the request committed to the nonce without revealing it
    expect(JSON.stringify(viewer.request)).not.toContain(open.nonceV)
    expect(desktopHandshake.verifyNonceCommitment(fromB64u(viewer.request.commitV), fromB64u(open.nonceV))).toBe(true)
    const opened = host.onOpen(open)
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    same(ack.transcript.hash, opened.transcript.hash)
    expect(ack.transcript.sas).toBe(opened.transcript.sas)
    expect(ack.transcript.sas).toMatch(/^\d{3} \d{3}$/)
    expect(await viewer.onAuth({ t: 'connect-auth', sigH: opened.sigH, timeoutSec: 60, dialog: true })).toBe(true)
  })

  it('the same exchange with a DESKTOP viewer gives the code the mobile viewer computes (fixed nonces)', async () => {
    const hostIdentity = desktopIdentity()
    const desktopViewerIdentity = desktopIdentity()
    const mobileIdentity = await generateIdentity()
    const sid = newSid()
    const nonceV = nodeRandomBytes(32)
    const nonceH = nodeRandomBytes(32)
    // Two viewers with different keys cannot share a transcript; what must match is the function:
    // for each viewer, its own result equals what the desktop host computes for it.
    const desktopViewer = desktopViewerHandshake({ sid, viewerId: VIEWER_ID, hostId: HOST_ID, identity: desktopViewerIdentity, want: 'interactive', viewerName: 'PC', platform: 'linux', appVersion: '0.1.0', nonce: nonceV })
    const mobileViewer = await createViewerHandshake({ sid, viewerId: VIEWER_ID, hostId: HOST_ID, identity: mobileIdentity, want: 'interactive', viewerName: 'PC', platform: 'linux', appVersion: '0.1.0', nonce: nonceV })
    // same nonce -> same commitment on the wire
    expect(mobileViewer.request.commitV).toBe(desktopViewer.request.commitV)
    const host = createHostHandshake({ sid, request: mobileViewer.request, identity: hostIdentity, authModes: 'interactive', hostName: 'PC', platform: 'linux', appVersion: '0.1.0', nonce: nonceH })
    const ack = await mobileViewer.onAck(host.ack, { from: HOST_ID, fromPub: host.ack.hostPub })
    const opened = host.onOpen(await mobileViewer.open())
    expect(ack.ok && opened.ok && ack.transcript.sas === opened.transcript.sas).toBe(true)
  })

  it('the viewer refuses an ack whose sender or key is not what the server asserts or what was dialled', async () => {
    const { viewer, host } = await dial()
    const otherKey = b64u(desktopIdentity().publicKey)
    expect(await viewer.onAck(host.ack, { from: '111111111', fromPub: host.ack.hostPub })).toEqual({ ok: false, reason: 'inconsistent' })
    expect(await viewer.onAck(host.ack, { from: HOST_ID, fromPub: otherKey })).toEqual({ ok: false, reason: 'inconsistent' })
    expect(await viewer.onAck({ ...host.ack, hostPub: otherKey }, { from: HOST_ID, fromPub: host.ack.hostPub })).toEqual({ ok: false, reason: 'inconsistent' })
    await expect(viewer.open()).rejects.toThrow()
  })

  it('a host key substituted in transit (with the server lying consistently) changes the code and fails the signature', async () => {
    const { viewer, host } = await dial()
    const attacker = desktopIdentity()
    const forged: ConnectAck = { ...host.ack, hostPub: b64u(attacker.publicKey) }
    const ack = await viewer.onAck(forged, { from: HOST_ID, fromPub: forged.hostPub })
    expect(ack.ok).toBe(true)
    if (!ack.ok) return
    const opened = host.onOpen(await viewer.open())
    // the real host sees a signature over a transcript with another host key
    expect(opened).toEqual({ ok: false, reason: 'signature' })
    // and whatever the attacker signs with its own key covers a transcript the real host never agreed to
    const sigAttacker = b64u(desktopHandshake.signTranscript('host', attacker.privateKey, ack.transcript.hash))
    expect(await viewer.onAuth({ t: 'connect-auth', sigH: sigAttacker, timeoutSec: 60, dialog: true })).toBe(true) // it IS the attacker's key
    // …which is why the pin check and the code comparison exist: towards the real host the attacker needs
    // a second handshake with its own viewer key, and that transcript gives the host user another code.
    const attackerAsViewer = desktopViewerHandshake({ sid: newSid(), viewerId: VIEWER_ID, hostId: HOST_ID, identity: attacker, want: 'interactive', viewerName: 'Móvil', platform: 'linux', appVersion: '0.1.0' })
    const realHost = createHostHandshake({ sid: newSid(), request: attackerAsViewer.request, identity: desktopIdentity(), authModes: 'interactive,password', hostName: 'PC', platform: 'linux', appVersion: '0.1.0' })
    const hostSide = attackerAsViewer.onAck(realHost.ack, { from: HOST_ID, fromPub: realHost.ack.hostPub })
    expect(hostSide.ok && hex(hostSide.transcript.hash) !== hex(ack.transcript.hash)).toBe(true)
  })

  it('the viewer refuses connect-auth signed by another key, over another transcript, by the viewer role, or malformed', async () => {
    const { viewer, host, hostIdentity } = await dial()
    const ack = await viewer.onAck(host.ack, { from: HOST_ID, fromPub: host.ack.hostPub })
    expect(ack.ok).toBe(true)
    if (!ack.ok) return
    const opened = host.onOpen(await viewer.open())
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const auth = (sigH: string) => ({ t: 'connect-auth' as const, sigH, timeoutSec: 60, dialog: true })
    expect(await viewer.onAuth(auth(b64u(desktopHandshake.signTranscript('host', desktopIdentity().privateKey, ack.transcript.hash))))).toBe(false)
    expect(await viewer.onAuth(auth(b64u(desktopHandshake.signTranscript('host', hostIdentity.privateKey, nodeRandomBytes(32)))))).toBe(false)
    expect(await viewer.onAuth(auth(b64u(desktopHandshake.signTranscript('viewer', hostIdentity.privateKey, ack.transcript.hash))))).toBe(false)
    expect(await viewer.onAuth(auth('AAAA'))).toBe(false)
    expect(await viewer.onAuth(auth(b64u(nodeRandomBytes(64))))).toBe(false)
    expect(await viewer.onAuth(auth(opened.sigH))).toBe(true)
  })

  it('a different host nonce or different offered modes (downgrade) break the host signature check', async () => {
    const { viewer, host } = await dial('interactive,password')
    // the relay strips "password" from what the host offers
    const ack = await viewer.onAck({ ...host.ack, authModes: 'interactive' }, { from: HOST_ID, fromPub: host.ack.hostPub })
    expect(ack.ok).toBe(true)
    const opened = host.onOpen(await viewer.open())
    expect(opened).toEqual({ ok: false, reason: 'signature' })
    const second = await dial()
    const ack2 = await second.viewer.onAck({ ...second.host.ack, nonceH: b64u(nodeRandomBytes(32)) }, { from: HOST_ID, fromPub: second.host.ack.hostPub })
    expect(ack2.ok).toBe(true)
    expect(second.host.onOpen(await second.viewer.open())).toEqual({ ok: false, reason: 'signature' })
  })

  it('the host refuses a mobile connect-open whose nonce does not open the commitment', async () => {
    const { viewer, host } = await dial()
    await viewer.onAck(host.ack, { from: HOST_ID, fromPub: host.ack.hostPub })
    const open = await viewer.open()
    expect(host.onOpen({ ...open, nonceV: b64u(nodeRandomBytes(32)) })).toEqual({ ok: false, reason: 'commitment' })
  })
})

// ───────────────────────────── signed session descriptions ─────────────────────────────

async function agreed(sessionKey?: Uint8Array) {
  const { viewer, host, viewerIdentity, hostIdentity } = await dial()
  const ack = await viewer.onAck(host.ack, { from: HOST_ID, fromPub: host.ack.hostPub })
  const opened = host.onOpen(await viewer.open())
  if (!ack.ok || !opened.ok) throw new Error('handshake failed')
  const hostChannel = desktopSdpChannel({ role: 'host', transcript: opened.transcript, identity: hostIdentity, peerPublicKey: viewerIdentity.publicKey, sessionKey })
  const viewerChannel = createSdpChannel({ role: 'viewer', transcript: ack.transcript, identity: viewerIdentity, peerPublicKey: hostIdentity.publicKey, sessionKey })
  return { hostChannel, viewerChannel, viewerIdentity, hostIdentity, transcript: ack.transcript }
}
const sealed = (result: { ok: true; message: SdpMessage } | { ok: false; reason: string }): SdpMessage => {
  if (!result.ok) throw new Error(result.reason)
  return result.message
}

describe('signed session descriptions between a desktop host and a mobile viewer', () => {
  it('SDP inspection and digest agree with the desktop parser, also on what must be refused', async () => {
    same(await sdpDigest(mkSdp(FP_A)), desktopSdp.sdpDigest(mkSdp(FP_A)))
    const good = [mkSdp(FP_A), mkSdp(FP_B, 'x'), mkSdp(FP_A).replace('a=fingerprint:sha-256', 'a=fingerprint:SHA-256')]
    for (const sdp of good) expect(inspectSdp(sdp).canonical).toBe(desktopSdp.inspectSdp(sdp).canonical)
    const bad = [
      '',
      'x=1\r\n',
      mkSdp(FP_A).replace('a=fingerprint:sha-256 ' + FP_A + '\r\n', ''),
      mkSdp(FP_A) + `a=fingerprint:sha-256 ${FP_B}\r\n`,
      mkSdp(FP_A).replace('sha-256', 'sha-1'),
      mkSdp(FP_A).replace('a=fingerprint', 'A=Fingerprint'),
      mkSdp(FP_A).replace('a=fingerprint', ' a=fingerprint'),
      mkSdp(FP_A).replace(FP_A, FP_A.slice(0, -3)),
      mkSdp(FP_A).replace('UDP/DTLS/SCTP', 'RTP/AVP'),
      mkSdp(FP_A).replace('s=-', 's=-\u0000'),
      mkSdp(FP_A).replace('s=-\r\n', 's=-\r'),
      'v=0\r\ns=-\r\n',
      mkSdp(FP_A).replace('m=application 9', 'm=application nine')
    ]
    for (const sdp of bad) {
      expect(() => desktopSdp.inspectSdp(sdp)).toThrow()
      expect(() => inspectSdp(sdp)).toThrow()
    }
    expect(() => parseFingerprint('sha-1', 'AA')).toThrow()
    expect(() => parseFingerprint('sha-256', FP_A.replace(/:/g, ''))).toThrow()
  })

  it('offer (desktop) and answer (mobile) travel sealed; the first fingerprint is pinned on both sides', async () => {
    const { hostChannel, viewerChannel } = await agreed()
    const offer = sealed(hostChannel.seal('offer', mkSdp(FP_A)))
    const opened = await viewerChannel.open(offer)
    expect(opened).toEqual({ ok: true, type: 'offer', sdp: mkSdp(FP_A) })
    const answer = sealed(await viewerChannel.seal('answer', mkSdp(FP_B)))
    expect(answer.seq).toBe(1)
    expect(answer.mac).toBeUndefined()
    expect(hostChannel.open(answer)).toEqual({ ok: true, type: 'answer', sdp: mkSdp(FP_B) })
    // rule 6: the certificate really in use must be the pinned one
    expect(viewerChannel.matchesPinned(`sha-256 ${FP_A}`)).toBe(true)
    expect(viewerChannel.matchesPinned(`sha-256 ${FP_A.toLowerCase()}`)).toBe(true)
    expect(viewerChannel.matchesPinned(`sha-256 ${FP_B}`)).toBe(false)
    expect(viewerChannel.matchesPinned('garbage')).toBe(false)
    expect(viewerChannel.matchesPinned(`sha-1 ${FP_A}`)).toBe(false)
    expect(hostChannel.matchesPinned(`sha-256 ${FP_B}`)).toBe(true)
  })

  it('the viewer refuses: changed text, changed fingerprint, replay, wrong type, another session, another signer, no description before', async () => {
    const { hostChannel, viewerChannel, viewerIdentity } = await agreed()
    expect(viewerChannel.matchesPinned(`sha-256 ${FP_A}`)).toBe(false)
    expect((await viewerChannel.seal('answer', mkSdp(FP_B))).ok).toBe(false) // nothing to answer yet
    expect((await viewerChannel.seal('offer', mkSdp(FP_B))).ok).toBe(false) // a viewer never offers
    const offer = sealed(hostChannel.seal('offer', mkSdp(FP_A)))
    expect((await viewerChannel.open({ ...offer, sdp: mkSdp(FP_A, 'other') })).ok).toBe(false)
    expect((await viewerChannel.open({ ...offer, sdp: mkSdp(FP_B) })).ok).toBe(false)
    expect((await viewerChannel.open({ ...offer, seq: 2 })).ok).toBe(false)
    expect((await viewerChannel.open({ ...offer, type: 'answer' })).ok).toBe(false)
    expect((await viewerChannel.open({ ...offer, sig: b64u(nodeRandomBytes(64)) })).ok).toBe(false)
    expect((await viewerChannel.open({ ...offer, mac: b64u(nodeRandomBytes(32)) })).ok).toBe(false) // a MAC nobody can check
    // an offer of another session of the same two devices
    const other = await agreed()
    expect((await viewerChannel.open(sealed(other.hostChannel.seal('offer', mkSdp(FP_A))))).ok).toBe(false)
    // an offer signed by the viewer's own key (reflection)
    const reflect = desktopSdpChannel({ role: 'host', transcript: forDesktop(other.transcript), identity: desktopIdentity(), peerPublicKey: viewerIdentity.publicKey })
    expect((await viewerChannel.open(sealed(reflect.seal('offer', mkSdp(FP_A))))).ok).toBe(false)
    // nothing was pinned by any of the refused descriptions
    expect(viewerChannel.pinned).toBeNull()
    expect((await viewerChannel.open(offer)).ok).toBe(true)
    expect((await viewerChannel.open(offer)).ok).toBe(false) // replay
  })

  it('an ICE restart keeps the pinned certificate; a new certificate ends it', async () => {
    const { hostChannel, viewerChannel } = await agreed()
    expect((await viewerChannel.open(sealed(hostChannel.seal('offer', mkSdp(FP_A))))).ok).toBe(true)
    expect(hostChannel.open(sealed(await viewerChannel.seal('answer', mkSdp(FP_B)))).ok).toBe(true)
    const restart = sealed(hostChannel.seal('offer', mkSdp(FP_A, 'u2')))
    expect(restart.seq).toBe(2)
    expect((await viewerChannel.open(restart)).ok).toBe(true)
    // the viewer's own certificate must not change either
    expect((await viewerChannel.seal('answer', mkSdp(FP_A))).ok).toBe(false)
    const answer2 = sealed(await viewerChannel.seal('answer', mkSdp(FP_B, 'u3')))
    expect(answer2.seq).toBe(2)
    expect(hostChannel.open(answer2).ok).toBe(true)
    expect((await viewerChannel.seal('answer', mkSdp(FP_B, 'u4'))).ok).toBe(false) // already answered
    // a later offer with ANOTHER certificate, correctly signed with the host key (a second channel object
    // of the same host and session, which has not fixed its own certificate): refused by the pin
    const again = await agreed()
    expect((await again.viewerChannel.open(sealed(again.hostChannel.seal('offer', mkSdp(FP_A))))).ok).toBe(true)
    const sameHostOtherCert = desktopSdpChannel({ role: 'host', transcript: forDesktop(again.transcript), identity: again.hostIdentity, peerPublicKey: again.viewerIdentity.publicKey })
    sealed(sameHostOtherCert.seal('offer', mkSdp(FP_B, 'x1')))
    const second = sealed(sameHostOtherCert.seal('offer', mkSdp(FP_B, 'x2')))
    expect(second.seq).toBe(2)
    expect(await again.viewerChannel.open(second)).toEqual({ ok: false, reason: 'DTLS fingerprint changed within the session' })
  })

  it('password sessions: the MAC is mandatory in both directions and must be made with the session key', async () => {
    const key = nodeRandomBytes(32)
    const { hostChannel, viewerChannel } = await agreed(key)
    const offer = sealed(hostChannel.seal('offer', mkSdp(FP_A)))
    expect(offer.mac).toBeDefined()
    const { mac: _mac, ...withoutMac } = offer
    expect((await viewerChannel.open(withoutMac)).ok).toBe(false)
    expect((await viewerChannel.open({ ...offer, mac: b64u(nodeRandomBytes(32)) })).ok).toBe(false)
    expect((await viewerChannel.open({ ...offer, mac: 'AAAA' })).ok).toBe(false)
    expect((await viewerChannel.open(offer)).ok).toBe(true)
    const answer = sealed(await viewerChannel.seal('answer', mkSdp(FP_B)))
    expect(answer.mac).toBeDefined()
    expect(hostChannel.open(answer).ok).toBe(true)
    // a viewer holding another key produces answers the host refuses
    const wrong = await agreed(key)
    const wrongViewer = createSdpChannel({ role: 'viewer', transcript: wrong.transcript, identity: wrong.viewerIdentity, peerPublicKey: wrong.hostIdentity.publicKey, sessionKey: nodeRandomBytes(32) })
    const offer2 = sealed(wrong.hostChannel.seal('offer', mkSdp(FP_A)))
    expect((await wrongViewer.open(offer2)).ok).toBe(false)
  })
})

// ───────────────────────────── SRP ─────────────────────────────

const FAST = { N: 2 ** 14, r: 8, p: 1 } as const satisfies ScryptParams
/** The desktop types `r` as a number; on the wire (and here) it is the literal 8. */
const wire = (challenge: ReturnType<typeof serverChallenge>['message']): PakeChallenge => challenge as PakeChallenge
/** The desktop channel wants Buffers. */
const forDesktop = (t: Transcript) => ({ ...t, hash: Buffer.from(t.hash) })

describe('SRP arithmetic against src/core/srp', () => {
  it('k, u, A and the client premaster are the same numbers', async () => {
    const params = { group: RFC5054_3072, hash: 'sha256' as const }
    expect(await computeK(RFC5054_3072)).toBe(desktopSrp.computeK(params))
    for (let i = 0; i < 3; i++) {
      const a = bytesToBigint(nodeRandomBytes(32))
      const b = bytesToBigint(nodeRandomBytes(32))
      const x = bytesToBigint(nodeRandomBytes(32))
      const v = desktopSrp.computeVerifier(params, x)
      const A = clientPublic(RFC5054_3072, a)
      expect(A).toBe(desktopSrp.clientPublic(params, a))
      const B = desktopSrp.serverPublic(params, v, b)
      expect(await computeU(RFC5054_3072, A, B)).toBe(desktopSrp.computeU(params, A, B))
      const S = await clientPremaster(RFC5054_3072, a, B, x)
      expect(S).toBe(desktopSrp.clientPremaster(params, a, B, x))
      expect(S).toBe(desktopSrp.serverPremaster(params, b, A, v))
      same(pad(RFC5054_3072, S), desktopSrp.pad(params, S))
    }
    expect(modPow(4n, 13n, 497n)).toBe(445n)
    expect(() => modPow(2n, -1n, 5n)).toThrow(SrpError)
    await expect(clientPremaster(RFC5054_3072, 5n, 0n, 7n)).rejects.toThrow(SrpError)
    await expect(clientPremaster(RFC5054_3072, 5n, RFC5054_3072.N, 7n)).rejects.toThrow(SrpError)
    expect(RFC5054_1024.nBytes).toBe(128)
  })
})

describe('password access: mobile viewer (SRP client) against the desktop host (SRP server)', () => {
  it('the right password gives both sides the same session key, bound to the transcript', async () => {
    expect(SUITE_NAME).toBe(DESKTOP_SUITE)
    const record = await createVerifier('tres tristes tigres', FAST)
    const context = nodeRandomBytes(32)
    const start = clientStart()
    const challenge = serverChallenge(record, start.message, context)
    const proof = await clientProof(start.state, 'tres tristes tigres', wire(challenge.message), context)
    const verified = serverVerify(challenge.state, proof.message)
    expect(verified.ok).toBe(true)
    if (!verified.ok) return
    const done = clientVerify(proof.state, verified.message)
    expect(done.ok).toBe(true)
    if (!done.ok) return
    same(done.sessionKey, verified.sessionKey)
    // Unicode: the same password typed in a decomposed form is the same password (NFKC)
    const record2 = await createVerifier('contrase\u00f1a larga', FAST)
    const start2 = clientStart()
    const challenge2 = serverChallenge(record2, start2.message, context)
    const proof2 = await clientProof(start2.state, 'contrasen\u0303a larga', wire(challenge2.message), context)
    expect(serverVerify(challenge2.state, proof2.message).ok).toBe(true)
  }, 30_000)

  it('with the real work factor of new passwords (N = 2^16)', async () => {
    const record = await createVerifier('comen trigo en un trigal')
    expect(record.kdf.N).toBe(2 ** 16)
    const context = nodeRandomBytes(32)
    const start = clientStart()
    const challenge = serverChallenge(record, start.message, context)
    const proof = await clientProof(start.state, 'comen trigo en un trigal', wire(challenge.message), context)
    expect(serverVerify(challenge.state, proof.message).ok).toBe(true)
  }, 60_000)

  it('a wrong password, another transcript, or a modified challenge never verifies', async () => {
    const record = await createVerifier('tres tristes tigres', FAST)
    const context = nodeRandomBytes(32)
    const attempt = async (password: string, clientContext: Uint8Array, bend?: (c: ReturnType<typeof serverChallenge>['message']) => ReturnType<typeof serverChallenge>['message']) => {
      const start = clientStart()
      const challenge = serverChallenge(record, start.message, context)
      const proof = await clientProof(start.state, password, wire(bend ? bend(challenge.message) : challenge.message), clientContext)
      return { verified: serverVerify(challenge.state, proof.message), proof, challenge }
    }
    expect((await attempt('tres tristes tigre', context)).verified.ok).toBe(false)
    // a man in the middle with other identity keys has another transcript hash
    expect((await attempt('tres tristes tigres', nodeRandomBytes(32))).verified.ok).toBe(false)
    // the relay changes the salt or the work factor it forwards
    expect((await attempt('tres tristes tigres', context, (c) => ({ ...c, salt: b64u(nodeRandomBytes(16)) }))).verified.ok).toBe(false)
    expect((await attempt('tres tristes tigres', context, (c) => ({ ...c, kdf: { ...c.kdf, p: 2 } }))).verified.ok).toBe(false)
    // a host that does not know the verifier cannot produce M2, and a bent M2 is refused
    const ok = await attempt('tres tristes tigres', context)
    expect(ok.verified.ok).toBe(true)
    expect(clientVerify(ok.proof.state, { M2: b64u(nodeRandomBytes(32)) }).ok).toBe(false)
    expect(clientVerify(ok.proof.state, { M2: 'AAAA' }).ok).toBe(false)
    expect(clientVerify(ok.proof.state, { M2: ok.proof.message.M1 }).ok).toBe(false) // reflection of our own proof
  }, 60_000)

  it('refuses values no honest host sends: B outside the group, absurd work factors, another suite', async () => {
    const context = nodeRandomBytes(32)
    const start = clientStart()
    const salt = b64u(nodeRandomBytes(16))
    const zero = b64u(new Uint8Array(384))
    const n = b64u(pad(RFC5054_3072, RFC5054_3072.N))
    const good = b64u(pad(RFC5054_3072, 12345n))
    await expect(clientProof(start.state, 'x', { suite: SUITE_NAME, kdf: FAST, salt, B: zero }, context)).rejects.toThrow(SrpError)
    await expect(clientProof(start.state, 'x', { suite: SUITE_NAME, kdf: FAST, salt, B: n }, context)).rejects.toThrow(SrpError)
    await expect(clientProof(start.state, 'x', { suite: SUITE_NAME, kdf: FAST, salt, B: b64u(nodeRandomBytes(64)) }, context)).rejects.toThrow(SrpError)
    await expect(clientProof(start.state, 'x', { suite: SUITE_NAME, kdf: { N: 2 ** 20, r: 8, p: 1 }, salt, B: good }, context)).rejects.toThrow(SrpError)
    await expect(clientProof(start.state, 'x', { suite: SUITE_NAME, kdf: { N: 2 ** 13, r: 8, p: 1 }, salt, B: good }, context)).rejects.toThrow(SrpError)
    await expect(clientProof(start.state, 'x', { suite: SUITE_NAME, kdf: { N: 2 ** 14 + 2, r: 8, p: 1 }, salt, B: good }, context)).rejects.toThrow(SrpError)
    await expect(clientProof(start.state, 'x', { suite: SUITE_NAME, kdf: { N: 2 ** 14, r: 1 as 8, p: 1 }, salt, B: good }, context)).rejects.toThrow(SrpError)
    await expect(clientProof(start.state, 'x', { suite: SUITE_NAME, kdf: FAST, salt: b64u(nodeRandomBytes(4)), B: good }, context)).rejects.toThrow(SrpError)
    await expect(clientProof(start.state, 'x', { suite: 'rfc5054-1024/sha1/none', kdf: FAST, salt, B: good }, context)).rejects.toThrow(SrpError)
  })
})
