/**
 * The cryptographic steps of the peer handshake (PROTOCOL.md 2.2, 2.5) for both roles, as pure
 * logic: no I/O, no timers, no session bookkeeping. The session manager feeds it messages and
 * sends what it returns. Every check of the handshake lives here or in src/core.
 */
import { randomBytes, type KeyObject } from 'node:crypto'
import { b64u, ctEqual, fromB64u } from '@core/encoding'
import {
  commitNonce,
  openSdp,
  sealSdp,
  shortAuthString,
  signTranscript,
  transcriptHash,
  verifyNonceCommitment,
  verifyTranscriptSignature,
  type OpenSdpState
} from '@core/handshake'
import { SdpSecurityError, fingerprintsEqual, parseFingerprint, type DtlsFingerprint } from '@core/sdp-fingerprint'
import { COMMIT_BYTES, NONCE_BYTES, PROTOCOL_VERSION, PUBLIC_KEY_BYTES, SID_BYTES, SIGNATURE_BYTES } from '@shared/constants'
import type { AuthMode, AuthModes, ConnectAck, ConnectAuth, ConnectOpen, ConnectRequest, DeviceId, Platform, SdpMessage, SessionRole, Sid } from '@shared/protocol'

export interface LocalIdentity {
  readonly publicKey: Uint8Array
  readonly privateKey: KeyObject
}

/** What both sides hold once the transcript is agreed. */
export interface Transcript {
  /** TH */
  hash: Buffer
  /** "123 456" */
  sas: string
}

export function newSid(): Sid {
  return b64u(randomBytes(SID_BYTES))
}

// ───────────────────────────── viewer ─────────────────────────────

export interface ViewerHandshakeInit {
  sid: Sid
  viewerId: DeviceId
  hostId: DeviceId
  identity: LocalIdentity
  want: AuthMode
  viewerName: string
  platform: Platform
  appVersion: string
  /** Tests only: a fixed nonce. */
  nonce?: Uint8Array
}

export type ViewerAckResult =
  | { ok: true; hostPub: Uint8Array; authModes: AuthModes; transcript: Transcript }
  /** `relay.from` / `relay.fromPub` do not match what was dialled or what the message claims. */
  | { ok: false; reason: 'inconsistent' }

export interface ViewerHandshake {
  /** `connect-request` (commits to the viewer nonce). */
  readonly request: ConnectRequest
  /** Step 1 of PROTOCOL.md 2.2 "Viewer, on connect-ack"; the pin check is the caller's step 2. */
  onAck(ack: ConnectAck, relay: { from: DeviceId; fromPub: string }): ViewerAckResult
  /** `connect-open`: reveals the nonce and signs the transcript. Only after `onAck` succeeded. */
  open(): ConnectOpen
  /** True when `sigH` proves the host key over the same transcript. */
  onAuth(auth: ConnectAuth): boolean
}

export function createViewerHandshake(init: ViewerHandshakeInit): ViewerHandshake {
  const sid = fromB64u(init.sid, SID_BYTES)
  const nonceV = init.nonce ? Buffer.from(init.nonce) : randomBytes(NONCE_BYTES)
  let hostPub: Buffer | null = null
  let transcript: Transcript | null = null

  const request: ConnectRequest = {
    t: 'connect-request',
    v: PROTOCOL_VERSION,
    viewerId: init.viewerId,
    hostId: init.hostId,
    viewerPub: b64u(init.identity.publicKey),
    commitV: b64u(commitNonce(nonceV)),
    want: init.want,
    viewerName: init.viewerName,
    platform: init.platform,
    appVersion: init.appVersion
  }

  return {
    request,
    onAck(ack, relay) {
      if (relay.from !== init.hostId || relay.fromPub !== ack.hostPub) return { ok: false, reason: 'inconsistent' }
      const pub = fromB64u(ack.hostPub, PUBLIC_KEY_BYTES)
      const hash = transcriptHash({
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
      transcript = { hash, sas: shortAuthString(hash) }
      return { ok: true, hostPub: pub, authModes: ack.authModes, transcript }
    },
    open() {
      if (!transcript) throw new Error('connect-open before connect-ack')
      return { t: 'connect-open', nonceV: b64u(nonceV), sigV: b64u(signTranscript('viewer', init.identity.privateKey, transcript.hash)) }
    },
    onAuth(auth) {
      if (!transcript || !hostPub) return false
      let sig: Buffer
      try {
        sig = fromB64u(auth.sigH, SIGNATURE_BYTES)
      } catch {
        return false
      }
      return verifyTranscriptSignature('host', hostPub, transcript.hash, sig)
    }
  }
}

// ───────────────────────────── host ─────────────────────────────

export interface HostHandshakeInit {
  sid: Sid
  /** The viewer's `connect-request`, already checked against `relay.from` / `relay.fromPub`. */
  request: ConnectRequest
  identity: LocalIdentity
  /** What the host offers right now; part of the transcript. */
  authModes: AuthModes
  hostName: string
  platform: Platform
  appVersion: string
  /** Tests only: a fixed nonce. */
  nonce?: Uint8Array
}

export type HostOpenResult =
  | { ok: true; transcript: Transcript; sigH: string }
  /** The revealed nonce does not match `commitV`, or `sigV` does not verify. */
  | { ok: false; reason: 'commitment' | 'signature' }

export interface HostHandshake {
  readonly ack: ConnectAck
  readonly viewerPub: Uint8Array
  /** PROTOCOL.md 2.2 "Host, on connect-open". */
  onOpen(open: ConnectOpen): HostOpenResult
}

export function createHostHandshake(init: HostHandshakeInit): HostHandshake {
  const sid = fromB64u(init.sid, SID_BYTES)
  const nonceH = init.nonce ? Buffer.from(init.nonce) : randomBytes(NONCE_BYTES)
  const viewerPub = fromB64u(init.request.viewerPub, PUBLIC_KEY_BYTES)
  const commitV = fromB64u(init.request.commitV, COMMIT_BYTES)

  const ack: ConnectAck = {
    t: 'connect-ack',
    hostPub: b64u(init.identity.publicKey),
    nonceH: b64u(nonceH),
    authModes: init.authModes,
    hostName: init.hostName,
    platform: init.platform,
    appVersion: init.appVersion
  }

  return {
    ack,
    viewerPub,
    onOpen(open) {
      let nonceV: Buffer
      let sigV: Buffer
      try {
        nonceV = fromB64u(open.nonceV, NONCE_BYTES)
        sigV = fromB64u(open.sigV, SIGNATURE_BYTES)
      } catch {
        return { ok: false, reason: 'commitment' }
      }
      if (!verifyNonceCommitment(commitV, nonceV)) return { ok: false, reason: 'commitment' }
      const hash = transcriptHash({
        sessionId: sid,
        viewerId: init.request.viewerId,
        hostId: init.request.hostId,
        viewerPub,
        hostPub: init.identity.publicKey,
        viewerNonce: nonceV,
        hostNonce: nonceH,
        authModes: init.authModes
      })
      if (!verifyTranscriptSignature('viewer', viewerPub, hash, sigV)) return { ok: false, reason: 'signature' }
      return { ok: true, transcript: { hash, sas: shortAuthString(hash) }, sigH: b64u(signTranscript('host', init.identity.privateKey, hash)) }
    }
  }
}

// ───────────────────────────── signed session descriptions ─────────────────────────────

export interface SdpChannelInit {
  /** Role of THIS side. The host is always the offerer. */
  role: SessionRole
  transcript: Transcript
  identity: LocalIdentity
  peerPublicKey: Uint8Array
  /** SRP session key of a password session: MACs become mandatory in both directions. */
  sessionKey?: Uint8Array | undefined
}

export type SdpOpenResult = { ok: true; type: 'offer' | 'answer'; sdp: string } | { ok: false; reason: string }
export type SdpSealResult = { ok: true; message: SdpMessage } | { ok: false; reason: string }

/** Seals local descriptions and opens remote ones for one session (PROTOCOL.md 2.5 rules 1-4). */
export interface SdpChannel {
  seal(type: 'offer' | 'answer', sdp: string): SdpSealResult
  open(message: SdpMessage): SdpOpenResult
  /** Fingerprint pinned from the peer's first accepted description; null before that. */
  readonly pinned: DtlsFingerprint | null
  /** Rule 6: `reported` is `<algorithm> <fingerprint>` of the certificate the transport really uses. */
  matchesPinned(reported: string): boolean
}

export function createSdpChannel(init: SdpChannelInit): SdpChannel {
  const peerRole: SessionRole = init.role === 'host' ? 'viewer' : 'host'
  const state: OpenSdpState = { lastSeq: 0, pinnedFingerprint: null }
  /** Host: `seq` of the last offer sent. Viewer: `seq` of the last offer accepted and not yet answered. */
  let offerSeq = 0
  let answered = 0
  /** Our own fingerprint must not change either: the peer pinned it. */
  let ownFingerprint: DtlsFingerprint | null = null

  return {
    get pinned() {
      return state.pinnedFingerprint
    },
    seal(type, sdp) {
      if ((init.role === 'host') !== (type === 'offer')) return { ok: false, reason: `a ${init.role} does not send an ${type}` }
      let seq: number
      if (type === 'offer') seq = offerSeq + 1
      else {
        if (offerSeq === 0 || answered >= offerSeq) return { ok: false, reason: 'no offer to answer' }
        seq = offerSeq
      }
      try {
        const envelope = sealSdp({ role: init.role, type, seq, sdp, th: init.transcript.hash, privateKey: init.identity.privateKey, sessionKey: init.sessionKey })
        const own = parseOwnFingerprint(sdp)
        if (ownFingerprint && !fingerprintsEqual(ownFingerprint, own)) return { ok: false, reason: 'own DTLS fingerprint changed within the session' }
        ownFingerprint = own
        if (type === 'offer') offerSeq = seq
        else answered = seq
        return { ok: true, message: { t: 'sdp', type, seq, sdp, sig: envelope.sig, ...(envelope.mac !== undefined ? { mac: envelope.mac } : {}) } }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    },
    open(message) {
      if ((peerRole === 'host') !== (message.type === 'offer')) return { ok: false, reason: `a ${peerRole} does not send an ${message.type}` }
      // An answer must carry the seq of the offer it answers.
      if (message.type === 'answer' && message.seq !== offerSeq) return { ok: false, reason: 'answer does not match the pending offer' }
      // A MAC on a session without a session key cannot be checked: refuse instead of ignoring it.
      if (!init.sessionKey && message.mac !== undefined) return { ok: false, reason: 'unexpected MAC' }
      try {
        const opened = openSdp({
          fromRole: peerRole,
          envelope: { type: message.type, seq: message.seq, sdp: message.sdp, sig: message.sig, ...(message.mac !== undefined ? { mac: message.mac } : {}) },
          th: init.transcript.hash,
          peerPublicKey: init.peerPublicKey,
          sessionKey: init.sessionKey,
          state
        })
        if (message.type === 'offer') offerSeq = message.seq
        return { ok: true, type: message.type, sdp: opened.sdp }
      } catch (error) {
        if (error instanceof SdpSecurityError) return { ok: false, reason: error.message }
        return { ok: false, reason: 'malformed description' }
      }
    },
    matchesPinned(reported) {
      const pinned = state.pinnedFingerprint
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

/** Constant-time comparison of two public keys given as raw bytes and as wire text. */
export function samePublicKey(raw: Uint8Array, wire: string): boolean {
  try {
    return ctEqual(raw, fromB64u(wire, PUBLIC_KEY_BYTES))
  } catch {
    return false
  }
}
