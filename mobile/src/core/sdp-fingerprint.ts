/**
 * Strict, fail-closed extraction of the DTLS certificate fingerprint from a WebRTC SDP: the
 * browser twin of `src/core/sdp-fingerprint.ts` (same policy, same results; see core.test.ts).
 */
import { utf8, type Bytes } from './bytes'
import { sha256 } from './hash'

export class SdpSecurityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SdpSecurityError'
  }
}

const HASH_BYTES: Readonly<Record<string, number>> = Object.freeze({ 'sha-256': 32, 'sha-384': 48, 'sha-512': 64 })
const WEAK_HASHES = new Set(['sha-1', 'sha-224', 'md5', 'md2'])

export interface DtlsFingerprint {
  /** lowercase, e.g. "sha-256" */
  algorithm: string
  /** lowercase hex without separators */
  hex: string
}

export interface SdpSecurityInfo {
  fingerprint: DtlsFingerprint
  /** "sha-256 AB:CD:..." */
  canonical: string
}

export function parseFingerprint(algorithm: string, value: string): DtlsFingerprint {
  const alg = algorithm.toLowerCase()
  if (WEAK_HASHES.has(alg)) throw new SdpSecurityError(`weak fingerprint hash ${alg} refused`)
  const bytes = HASH_BYTES[alg]
  if (bytes === undefined) throw new SdpSecurityError(`unsupported fingerprint hash ${JSON.stringify(algorithm)}`)
  if (!/^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2})*$/.test(value)) throw new SdpSecurityError('malformed fingerprint value')
  const hex = value.replace(/:/g, '').toLowerCase()
  if (hex.length !== bytes * 2) throw new SdpSecurityError(`fingerprint length does not match ${alg}`)
  return { algorithm: alg, hex }
}

export function canonicalFingerprint(fp: DtlsFingerprint): string {
  return `${fp.algorithm} ${fp.hex.toUpperCase().match(/../g)!.join(':')}`
}

export function fingerprintsEqual(a: DtlsFingerprint, b: DtlsFingerprint): boolean {
  return a.algorithm === b.algorithm && a.hex === b.hex
}

/** SHA-256 over the exact UTF-8 bytes of the SDP string (this is what gets signed). */
export function sdpDigest(sdp: string): Promise<Bytes> {
  return sha256(utf8(sdp))
}

const MAX_SDP_BYTES = 256 * 1024
const LOOKS_LIKE_FINGERPRINT = /^\s*a\s*=\s*fingerprint/i
const STRICT_FINGERPRINT = /^a=fingerprint:([A-Za-z0-9-]+) ([0-9A-Fa-f:]+)$/

interface Section {
  port: number
  protocol: string
  name: string
  fps: DtlsFingerprint[]
}

export function inspectSdp(sdp: string): SdpSecurityInfo {
  if (typeof sdp !== 'string' || sdp.length === 0) throw new SdpSecurityError('empty SDP')
  if (utf8(sdp).byteLength > MAX_SDP_BYTES) throw new SdpSecurityError('SDP too large')
  if (/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029]/.test(sdp) || /\r(?!\n)/.test(sdp)) {
    throw new SdpSecurityError('SDP contains control characters or bare CR')
  }
  const lines = sdp.split(/\r?\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  if (lines[0] !== 'v=0') throw new SdpSecurityError('SDP must start with v=0')

  const sessionFps: DtlsFingerprint[] = []
  const media: Section[] = []
  let current: Section | null = null
  for (const line of lines) {
    if (line.startsWith('m=')) {
      const m = /^m=([A-Za-z0-9]+) (\d{1,5})(?:\/\d+)? ([A-Za-z0-9/]+)(?: .*)?$/.exec(line)
      if (!m) throw new SdpSecurityError('malformed m= line')
      current = { name: m[1]!, port: Number(m[2]), protocol: m[3]!, fps: [] }
      media.push(current)
      continue
    }
    if (LOOKS_LIKE_FINGERPRINT.test(line)) {
      const f = STRICT_FINGERPRINT.exec(line)
      if (!f) throw new SdpSecurityError('malformed a=fingerprint line')
      ;(current ? current.fps : sessionFps).push(parseFingerprint(f[1]!, f[2]!))
      continue
    }
    if (current && line.startsWith('a=mid:')) current.name = line.slice('a=mid:'.length)
  }
  if (media.length === 0) throw new SdpSecurityError('SDP has no media sections')

  const distinct = new Map<string, DtlsFingerprint>()
  for (const fp of sessionFps) distinct.set(canonicalFingerprint(fp), fp)
  for (const m of media) {
    for (const fp of m.fps) distinct.set(canonicalFingerprint(fp), fp)
    const covered = m.fps.length > 0 || sessionFps.length > 0
    if (m.port !== 0 && !covered) throw new SdpSecurityError(`m-section ${m.name} has no DTLS fingerprint`)
    if (m.port !== 0 && !/^(UDP|TCP)\/(TLS\/RTP\/SAVPF?|DTLS\/SCTP)$/.test(m.protocol)) {
      throw new SdpSecurityError(`m-section ${m.name} does not use DTLS (${m.protocol})`)
    }
  }
  if (distinct.size === 0) throw new SdpSecurityError('SDP has no DTLS fingerprint')
  if (distinct.size > 1) throw new SdpSecurityError('SDP carries more than one distinct DTLS fingerprint')
  const [canonical, fingerprint] = [...distinct.entries()][0]!
  return { fingerprint, canonical }
}
