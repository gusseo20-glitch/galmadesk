// Strict, fail-closed extraction of the DTLS certificate fingerprint from a WebRTC SDP.
//
// Security model: the handshake signs SHA-256 of the EXACT sdp string that is later passed to
// setRemoteDescription(), so nothing depends on this parser agreeing with Chromium's parser.
// The parser is used (a) to pin one fingerprint per session and refuse any later offer/answer
// that changes it, (b) to refuse weak / ambiguous SDPs early, (c) to compare with the certificate
// that the DTLS transport really negotiated (RTCStats 'certificate'.fingerprint).
//
// Policy (deliberately narrower than RFC 8122, matching what Chromium generates):
//   - exactly ONE distinct fingerprint in the whole SDP, and it must be sha-256 (or sha-384/512);
//   - every active m-section (port != 0) must be covered, at media level or by a session-level line;
//   - any line that looks like a fingerprint attribute but is not well-formed rejects the SDP.
import { createHash } from 'node:crypto';

export class SdpSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SdpSecurityError';
  }
}

const HASH_BYTES: Readonly<Record<string, number>> = Object.freeze({ 'sha-256': 32, 'sha-384': 48, 'sha-512': 64 });
/** Known but refused: Chromium still ACCEPTS a sha-1 fingerprint in setRemoteDescription (verified in Electron 45). */
const WEAK_HASHES = new Set(['sha-1', 'sha-224', 'md5', 'md2']);

export interface DtlsFingerprint {
  /** lowercase, e.g. "sha-256" */
  algorithm: string;
  /** lowercase hex without separators */
  hex: string;
}

export interface SdpMediaSection {
  kind: string;
  port: number;
  protocol: string;
  mid: string | null;
  setup: string | null;
  fingerprintLevel: 'media' | 'session' | 'none';
}

export interface SdpSecurityInfo {
  fingerprint: DtlsFingerprint;
  /** canonical text form: "sha-256 AB:CD:..." (lowercase algorithm, uppercase hex) */
  canonical: string;
  media: SdpMediaSection[];
  /** distinct ICE username fragments: a change between two descriptions of a session = ICE restart */
  iceUfrags: string[];
  candidateCount: number;
}

/** "sha-256 ab:CD:.." / RTCCertificate.getFingerprints() / RTCStats values -> canonical object. Throws when malformed or weak. */
export function parseFingerprint(algorithm: string, value: string): DtlsFingerprint {
  const alg = algorithm.toLowerCase();
  if (WEAK_HASHES.has(alg)) throw new SdpSecurityError(`weak fingerprint hash ${alg} refused`);
  const bytes = HASH_BYTES[alg];
  if (bytes === undefined) throw new SdpSecurityError(`unsupported fingerprint hash ${JSON.stringify(algorithm)}`);
  if (!/^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2})*$/.test(value)) throw new SdpSecurityError('malformed fingerprint value');
  const hex = value.replace(/:/g, '').toLowerCase();
  if (hex.length !== bytes * 2) throw new SdpSecurityError(`fingerprint length does not match ${alg}`);
  return { algorithm: alg, hex };
}

export function canonicalFingerprint(fp: DtlsFingerprint): string {
  return `${fp.algorithm} ${fp.hex.toUpperCase().match(/../g)!.join(':')}`;
}

export function fingerprintsEqual(a: DtlsFingerprint, b: DtlsFingerprint): boolean {
  return a.algorithm === b.algorithm && a.hex === b.hex;
}

/** SHA-256 over the exact UTF-8 bytes of the SDP string (this is what gets signed). */
export function sdpDigest(sdp: string): Buffer {
  return createHash('sha256').update(sdp, 'utf8').digest();
}

const MAX_SDP_BYTES = 256 * 1024;
// Anything that starts like the attribute, in any case, with optional stray whitespace.
const LOOKS_LIKE_FINGERPRINT = /^\s*a\s*=\s*fingerprint/i;
const STRICT_FINGERPRINT = /^a=fingerprint:([A-Za-z0-9-]+) ([0-9A-Fa-f:]+)$/;

export function inspectSdp(sdp: string): SdpSecurityInfo {
  if (typeof sdp !== 'string' || sdp.length === 0) throw new SdpSecurityError('empty SDP');
  if (Buffer.byteLength(sdp, 'utf8') > MAX_SDP_BYTES) throw new SdpSecurityError('SDP too large');
  // Control characters other than CR LF, or a CR that is not part of CRLF, could make two parsers
  // see different line structures.
  if (/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029]/.test(sdp) || /\r(?!\n)/.test(sdp)) {
    throw new SdpSecurityError('SDP contains control characters or bare CR');
  }
  const lines = sdp.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines[0] !== 'v=0') throw new SdpSecurityError('SDP must start with v=0');

  const sessionFps: DtlsFingerprint[] = [];
  const media: (SdpMediaSection & { fps: DtlsFingerprint[] })[] = [];
  const ufrags = new Set<string>();
  let candidateCount = 0;
  let current: (SdpMediaSection & { fps: DtlsFingerprint[] }) | null = null;

  for (const line of lines) {
    if (line.startsWith('m=')) {
      const m = /^m=([A-Za-z0-9]+) (\d{1,5})(?:\/\d+)? ([A-Za-z0-9/]+)(?: .*)?$/.exec(line);
      if (!m) throw new SdpSecurityError('malformed m= line');
      current = { kind: m[1]!, port: Number(m[2]), protocol: m[3]!, mid: null, setup: null, fingerprintLevel: 'none', fps: [] };
      media.push(current);
      continue;
    }
    if (LOOKS_LIKE_FINGERPRINT.test(line)) {
      const f = STRICT_FINGERPRINT.exec(line);
      if (!f) throw new SdpSecurityError('malformed a=fingerprint line');
      (current ? current.fps : sessionFps).push(parseFingerprint(f[1]!, f[2]!));
      continue;
    }
    if (line.startsWith('a=ice-ufrag:')) ufrags.add(line.slice('a=ice-ufrag:'.length));
    else if (line.startsWith('a=candidate:')) candidateCount++;
    else if (current && line.startsWith('a=mid:')) current.mid = line.slice('a=mid:'.length);
    else if (current && line.startsWith('a=setup:')) current.setup = line.slice('a=setup:'.length);
  }
  if (media.length === 0) throw new SdpSecurityError('SDP has no media sections');

  const distinct = new Map<string, DtlsFingerprint>();
  for (const fp of sessionFps) distinct.set(canonicalFingerprint(fp), fp);
  for (const m of media) {
    for (const fp of m.fps) distinct.set(canonicalFingerprint(fp), fp);
    m.fingerprintLevel = m.fps.length > 0 ? 'media' : sessionFps.length > 0 ? 'session' : 'none';
    if (m.port !== 0 && m.fingerprintLevel === 'none') throw new SdpSecurityError(`m-section ${m.mid ?? m.kind} has no DTLS fingerprint`);
    if (m.port !== 0 && !/^(UDP|TCP)\/(TLS\/RTP\/SAVPF?|DTLS\/SCTP)$/.test(m.protocol)) {
      throw new SdpSecurityError(`m-section ${m.mid ?? m.kind} does not use DTLS (${m.protocol})`);
    }
  }
  if (distinct.size === 0) throw new SdpSecurityError('SDP has no DTLS fingerprint');
  if (distinct.size > 1) throw new SdpSecurityError('SDP carries more than one distinct DTLS fingerprint');
  const [canonical, fingerprint] = [...distinct.entries()][0]!;
  return {
    fingerprint,
    canonical,
    media: media.map(({ fps: _fps, ...rest }) => rest),
    iceUfrags: [...ufrags],
    candidateCount,
  };
}
