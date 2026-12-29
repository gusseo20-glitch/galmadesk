/**
 * The cryptographic steps of the peer handshake (docs/PROTOCOL.md 2.2 and 2.5) for a VIEWER, on
 * WebCrypto: the browser twin of `src/core/handshake.ts` + `src/main/services/session/handshake.ts`.
 * Pure logic: no I/O, no timers. Every function that hashes or signs is asynchronous here.
 *
 * `core.test.ts` runs this file against the desktop implementation in both directions.
 */
import { COMMIT_BYTES, NONCE_BYTES, PROTOCOL_VERSION, PUBLIC_KEY_BYTES, SID_BYTES, SIGNATURE_BYTES } from '@shared/constants'
import type { AuthMode, AuthModes, ConnectAck, ConnectAuth, ConnectOpen, ConnectRequest, DeviceId, Platform, SdpMessage, SessionRole, Sid } from '@shared/protocol'
import { b64u, ctEqual, encodeFields, fromB64u, randomBytes, type Bytes } from './bytes'
import { sign, verify, type WebIdentity } from './ed25519'
import { hmacSha256, sha256 } from './hash'
import { SdpSecurityError, fingerprintsEqual, inspectSdp, parseFingerprint, sdpDigest, type DtlsFingerprint } from './sdp-fingerprint'

export interface HandshakeTranscript {
  sessionId: Uint8Array
  viewerId: string
  hostId: string
  viewerPub: Uint8Array
  hostPub: Uint8Array
  viewerNonce: Uint8Array
  hostNonce: Uint8Array
  authModes: string
}

/** What both sides hold once the transcript is agreed. */
export interface Transcript {
  /** TH */
  hash: Bytes
  /** "123 456" */
  sas: string
}

export function newSid(): Sid {
  return b64u(randomBytes(SID_BYTES))
}

/** Commitment to the viewer nonce: what makes a six-digit security code safe. */
export function commitNonce(nonce: Uint8Array): Promise<Bytes> {
  if (nonce.byteLength !== NONCE_BYTES) throw new RangeError('nonce must be 32 bytes')
  return sha256(encodeFields('GalmaDesk/v1/nonce-commit', [nonce]))
}

export async function verifyNonceCommitment(commitment: Uint8Array, revealedNonce: Uint8Array): Promise<boolean> {
  return revealedNonce.byteLength === NONCE_BYTES && commitment.byteLength === COMMIT_BYTES && ctEqual(commitment, await commitNonce(revealedNonce))
}

export function transcriptHash(t: HandshakeTranscript): Promise<Bytes> {
  if (t.sessionId.byteLength !== SID_BYTES || t.viewerNonce.byteLength !== NONCE_BYTES || t.hostNonce.byteLength !== NONCE_BYTES) throw new RangeError('bad transcript field length')
  if (t.viewerPub.byteLength !== PUBLIC_KEY_BYTES || t.hostPub.byteLength !== PUBLIC_KEY_BYTES) throw new RangeError('bad public key length')
  return sha256(encodeFields('GalmaDesk/v1/handshake', [PROTOCOL_VERSION, t.sessionId, t.viewerId, t.hostId, t.viewerPub, t.hostPub, t.viewerNonce, t.hostNonce, t.authModes]))
}

/** Security code: 6 decimal digits shown as "123 456" on both devices. */
export async function shortAuthString(th: Uint8Array): Promise<string> {
  const h = await sha256(encodeFields('GalmaDesk/v1/sas', [th]))
  let value = 0n
  for (let i = 0; i < 6; i++) value = (value << 8n) | BigInt(h[i]!)
  const digits = (value % 1_000_000n).toString().padStart(6, '0')
  return `${digits.slice(0, 3)} ${digits.slice(3)}`
}

const transcriptSignatureBytes = (role: SessionRole, th: Uint8Array): Bytes => encodeFields('GalmaDesk/v1/transcript-signature', [role, th])

export function signTranscript(role: SessionRole, privateKey: CryptoKey, th: Uint8Array): Promise<Bytes> {
  return sign(privateKey, transcriptSignatureBytes(role, th))
}

export function verifyTranscriptSignature(role: SessionRole, publicKey: Uint8Array, th: Uint8Array, signature: Uint8Array): Promise<boolean> {
  return verify(publicKey, transcriptSignatureBytes(role, th), signature)
}

// ───────────────────────────── viewer handshake ─────────────────────────────

export interface ViewerHandshakeInit {
  sid: Sid
  viewerId: DeviceId
  hostId: DeviceId
  identity: WebIdentity
  want: AuthMode
  viewerName: string
  platform: Platform
  appVersion: string
  /** Tests only: a fixed nonce. */
  nonce?: Uint8Array
}

export type ViewerAckResult =
  | { ok: true; hostPub: Bytes; authModes: AuthModes; transcript: Transcript }
  /** `relay.from` / `relay.fromPub` do not match what was dialled or what the message claims. */
  | { ok: false; reason: 'inconsistent' }

export interface ViewerHandshake {
  /** `connect-request` (commits to the viewer nonce). */
  readonly request: ConnectRequest
  onAck(ack: ConnectAck, relay: { from: DeviceId; fromPub: string }): Promise<ViewerAckResult>
  /** `connect-open`: reveals the nonce and signs the transcript. Only after `onAck` succeeded. */
  open(): Promise<ConnectOpen>
  /** True when `sigH` proves the host key over the same transcript. */
  onAuth(auth: ConnectAuth): Promise<boolean>
}

export async function createViewerHandshake(init: ViewerHandshakeInit): Promise<ViewerHandshake> {
  const sid = fromB64u(init.sid, SID_BYTES)
  const nonceV = init.nonce ? new Uint8Array(init.nonce) : randomBytes(NONCE_BYTES)
  let hostPub: Bytes | null = null
  let transcript: Transcript | null = null

  const request: ConnectRequest = {
    t: 'connect-request',
    v: PROTOCOL_VERSION,
    viewerId: init.viewerId,
    hostId: init.hostId,
    viewerPub: b64u(init.identity.publicKey),
    commitV: b64u(await commitNonce(nonceV)),
    want: init.want,
    viewerName: init.viewerName,
    platform: init.platform,
    appVersion: init.appVersion
  }

  return {
    request,
    async onAck(ack, relay) {
      if (relay.from !== init.hostId || relay.fromPub !== ack.hostPub) return { ok: false, reason: 'inconsistent' }
      const pub = fromB64u(ack.hostPub, PUBLIC_KEY_BYTES)
      const hash = await transcriptHash({
        sessionId: sid,
        viewerId: init.viewerId,
        hostId: init.hostId,
        viewerPub: init.identity.publicKey,
        hostPub: pub,
        viewerNonce: nonceV,
        hostNonce: fromB64u(ack.nonceH, NONCE_BYTES),
        authModes: ack.authModes
      })
      hostPub = pub
      transcript = { hash, sas: await shortAuthString(hash) }
      return { ok: true, hostPub: pub, authModes: ack.authModes, transcript }
    },
    async open() {
      if (!transcript) throw new Error('connect-open before connect-ack')
      return { t: 'connect-open', nonceV: b64u(nonceV), sigV: b64u(await signTranscript('viewer', init.identity.privateKey, transcript.hash)) }
    },
    async onAuth(auth) {
      if (!transcript || !hostPub) return false
      let sig: Bytes
      try {
        sig = fromB64u(auth.sigH, SIGNATURE_BYTES)
      } catch {
        return false
      }
      return verifyTranscriptSignature('host', hostPub, transcript.hash, sig)
    }
  }
}

// ───────────────────────────── signed session descriptions ─────────────────────────────

async function sdpAuthData(role: SessionRole, type: 'offer' | 'answer', seq: number, sdp: string, th: Uint8Array, canonicalFp: string): Promise<Bytes> {
  return encodeFields('GalmaDesk/v1/sdp', [th, role, type, seq, await sdpDigest(sdp), canonicalFp])
}

export interface SdpChannelInit {
  /** Role of THIS side. The host is always the offerer. */
  role: SessionRole
  transcript: Transcript
  identity: WebIdentity
  peerPublicKey: Uint8Array
  /** SRP session key of a password session: MACs become mandatory in both directions. */
  sessionKey?: Uint8Array | undefined
}

export type SdpOpenResult = { ok: true; type: 'offer' | 'answer'; sdp: string } | { ok: false; reason: string }
export type SdpSealResult = { ok: true; message: SdpMessage } | { ok: false; reason: string }

/**
 * Seals local descriptions and opens remote ones for one session (PROTOCOL.md 2.5 rules 1-4).
 * Calls must not overlap: the caller serialises them (the viewer core has one queue).
 */
export interface SdpChannel {
  seal(type: 'offer' | 'answer', sdp: string): Promise<SdpSealResult>
  open(message: SdpMessage): Promise<SdpOpenResult>
  /** Fingerprint pinned from the peer's first accepted description; null before that. */
  readonly pinned: DtlsFingerprint | null
  /** Rule 6: `reported` is `<algorithm> <fingerprint>` of the certificate the transport really uses. */
  matchesPinned(reported: string): boolean
}

export function createSdpChannel(init: SdpChannelInit): SdpChannel {
  const peerRole: SessionRole = init.role === 'host' ? 'viewer' : 'host'
  let lastSeq = 0
  let pinned: DtlsFingerprint | null = null
  /** Host: `seq` of the last offer sent. Viewer: `seq` of the last offer accepted and not yet answered. */
  let offerSeq = 0
  let answered = 0
  /** Our own fingerprint must not change either: the peer pinned it. */
  let ownFingerprint: DtlsFingerprint | null = null

  return {
    get pinned() {
      return pinned
    },
    async seal(type, sdp) {
      if ((init.role === 'host') !== (type === 'offer')) return { ok: false, reason: `a ${init.role} does not send an ${type}` }
      let seq: number
      if (type === 'offer') seq = offerSeq + 1
      else {
        if (offerSeq === 0 || answered >= offerSeq) return { ok: false, reason: 'no offer to answer' }
        seq = offerSeq
      }
      try {
        // never sign something we would refuse ourselves
        const info = inspectSdp(sdp)
        const data = await sdpAuthData(init.role, type, seq, sdp, init.transcript.hash, info.canonical)
        const sig = b64u(await sign(init.identity.privateKey, data))
        const mac = init.sessionKey ? b64u(await hmacSha256(init.sessionKey, data)) : undefined
        const own = parseOwnFingerprint(sdp)
        if (ownFingerprint && !fingerprintsEqual(ownFingerprint, own)) return { ok: false, reason: 'own DTLS fingerprint changed within the session' }
        ownFingerprint = own
        if (type === 'offer') offerSeq = seq
        else answered = seq
        return { ok: true, message: { t: 'sdp', type, seq, sdp, sig, ...(mac !== undefined ? { mac } : {}) } }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    },
    async open(message) {
      if ((peerRole === 'host') !== (message.type === 'offer')) return { ok: false, reason: `a ${peerRole} does not send an ${message.type}` }
      // An answer must carry the seq of the offer it answers.
      if (message.type === 'answer' && message.seq !== offerSeq) return { ok: false, reason: 'answer does not match the pending offer' }
      // A MAC on a session without a session key cannot be checked: refuse instead of ignoring it.
      if (!init.sessionKey && message.mac !== undefined) return { ok: false, reason: 'unexpected MAC' }
      try {
        if (!Number.isSafeInteger(message.seq) || message.seq <= lastSeq) throw new SdpSecurityError('stale or replayed SDP (sequence number)')
        if (typeof message.sdp !== 'string') throw new SdpSecurityError('bad envelope')
        const info = inspectSdp(message.sdp)
        const data = await sdpAuthData(peerRole, message.type, message.seq, message.sdp, init.transcript.hash, info.canonical)
        let sig: Bytes
        try {
          sig = fromB64u(message.sig, SIGNATURE_BYTES)
        } catch {
          throw new SdpSecurityError('malformed signature')
        }
        if (!(await verify(init.peerPublicKey, data, sig))) throw new SdpSecurityError('bad SDP signature')
        if (init.sessionKey) {
          let mac: Bytes
          try {
            mac = fromB64u(message.mac ?? '', 32)
          } catch {
            throw new SdpSecurityError('missing or malformed SDP MAC')
          }
          if (!ctEqual(mac, await hmacSha256(init.sessionKey, data))) throw new SdpSecurityError('bad SDP MAC')
        }
        if (pinned && !fingerprintsEqual(pinned, info.fingerprint)) throw new SdpSecurityError('DTLS fingerprint changed within the session')
        pinned = info.fingerprint
        lastSeq = message.seq
        if (message.type === 'offer') offerSeq = message.seq
        return { ok: true, type: message.type, sdp: message.sdp }
      } catch (error) {
        if (error instanceof SdpSecurityError) return { ok: false, reason: error.message }
        return { ok: false, reason: 'malformed description' }
      }
    },
    matchesPinned(reported) {
      if (!pinned) return false
      const space = reported.indexOf(' ')
      if (space <= 0) return false
      try {
        return fingerprintsEqual(pinned, parseFingerprint(reported.slice(0, space), reported.slice(space + 1).trim()))
      } catch {
        return false
      }
    }
  }
}

function parseOwnFingerprint(sdp: string): DtlsFingerprint {
  const match = /^a=fingerprint:([A-Za-z0-9-]+) ([0-9A-Fa-f:]+)$/m.exec(sdp.replace(/\r\n/g, '\n'))
  if (!match) throw new SdpSecurityError('no fingerprint in own description')
  return parseFingerprint(match[1]!, match[2]!)
}
