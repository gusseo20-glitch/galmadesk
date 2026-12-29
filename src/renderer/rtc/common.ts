/**
 * Pieces shared by the host engine and the viewer connection.
 */
import { CODEC_ORDER, CONTROL_MAX_FRAME_BYTES } from '@shared/constants'
import type { RtcConfig } from '@shared/ipc'
import type { IceCandidate } from '@shared/protocol'
import { utf8ByteLength } from '@shared/protocol'

export function peerConnectionConfig(config: RtcConfig): RTCConfiguration {
  return {
    iceServers: config.iceServers.map((server) => ({
      urls: server.urls,
      ...(server.username !== undefined ? { username: server.username } : {}),
      ...(server.credential !== undefined ? { credential: server.credential } : {})
    })),
    iceTransportPolicy: config.relayOnly ? 'relay' : 'all',
    bundlePolicy: 'max-bundle'
  }
}

/** `RTCIceCandidate` -> the wire shape (`IceCandidateSchema`). */
export function candidateToWire(candidate: RTCIceCandidate): IceCandidate {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid ?? null,
    sdpMLineIndex: candidate.sdpMLineIndex ?? null,
    usernameFragment: candidate.usernameFragment ?? null
  }
}

/**
 * `<algorithm> <fingerprint>` of the certificate the REMOTE end of the DTLS transport really uses
 * (PROTOCOL.md 2.5 rule 6), or null while the transport has none.
 */
export async function remoteCertificateFingerprint(pc: RTCPeerConnection): Promise<string | null> {
  const report = await pc.getStats()
  let certificateId: string | null = null
  report.forEach((entry: { type: string; remoteCertificateId?: string }) => {
    if (entry.type === 'transport' && typeof entry.remoteCertificateId === 'string') certificateId = entry.remoteCertificateId
  })
  if (certificateId === null) return null
  const certificate = report.get(certificateId) as { fingerprint?: string; fingerprintAlgorithm?: string } | undefined
  if (!certificate || typeof certificate.fingerprint !== 'string' || typeof certificate.fingerprintAlgorithm !== 'string') return null
  return `${certificate.fingerprintAlgorithm} ${certificate.fingerprint}`
}

const CODEC_MIME: Record<(typeof CODEC_ORDER)[number], string> = { av1: 'video/av1', vp9: 'video/vp9', vp8: 'video/vp8', h264: 'video/h264' }

/** Orders the codecs of a video transceiver: `first` (if any), then CODEC_ORDER, then the helpers (rtx, red…). */
export function applyCodecOrder(transceiver: RTCRtpTransceiver, kind: 'send' | 'receive', first: (typeof CODEC_ORDER)[number] | null = null): void {
  const capabilities = kind === 'send' ? RTCRtpSender.getCapabilities('video') : RTCRtpReceiver.getCapabilities('video')
  if (!capabilities) return
  const order = first ? [first, ...CODEC_ORDER.filter((codec) => codec !== first)] : [...CODEC_ORDER]
  const rank = (mime: string): number => {
    const index = order.findIndex((codec) => CODEC_MIME[codec] === mime.toLowerCase())
    return index === -1 ? order.length : index
  }
  const codecs = [...capabilities.codecs].sort((a, b) => rank(a.mimeType) - rank(b.mimeType))
  try {
    transceiver.setCodecPreferences(codecs)
  } catch {
    // The default order of the browser is used.
  }
}

/** Sends one JSON message on a data channel when it is open and the frame is within the limit. */
export function sendJson(channel: RTCDataChannel | null, message: unknown, maxBytes: number = CONTROL_MAX_FRAME_BYTES): boolean {
  if (!channel || channel.readyState !== 'open') return false
  const frame = JSON.stringify(message)
  if (utf8ByteLength(frame) > maxBytes) return false
  try {
    channel.send(frame)
    return true
  } catch {
    return false
  }
}

/** A text frame within the limit, parsed; undefined for anything else (a violation). */
export function parseFrame(data: unknown, maxBytes: number): unknown {
  if (typeof data !== 'string' || data.length > maxBytes || utf8ByteLength(data) > maxBytes) return undefined
  try {
    return JSON.parse(data) as unknown
  } catch {
    return undefined
  }
}

/** Control frames that may wait for this side's certificate verification; later ones are dropped. */
export const HELD_FRAMES_MAX = 8
