// Handshake helpers that implement the fixes proposed in REPORT.md section 3:
//   - one injective transcript covering protocol version, session id, both device ids, both identity
//     keys, both nonces and the authentication modes offered by the host (anti-downgrade);
//   - a hash commitment to the viewer nonce, which is what makes a SHORT authentication string safe;
//   - proof-of-possession signatures with role separation (no reflection);
//   - signed (and, after a password login, MACed) SDP envelopes with a sequence number, the digest
//     of the exact SDP string, and the pinned DTLS fingerprint (covers renegotiation / ICE restart).
import { createHash, createHmac, randomBytes, type KeyObject } from 'node:crypto';
import { b64u, ctEqual, encodeFields, fromB64u } from './encoding';
import { sign, verify } from './identity';
import { SdpSecurityError, fingerprintsEqual, inspectSdp, sdpDigest, type DtlsFingerprint, type SdpSecurityInfo } from './sdp-fingerprint';

export const PROTOCOL_VERSION = 1;
export const NONCE_BYTES = 32;
export const SESSION_ID_BYTES = 16;

export type Role = 'viewer' | 'host';

export interface HandshakeTranscript {
  sessionId: Uint8Array; // 16 random bytes chosen by the viewer
  viewerId: string; // 9 digits, as claimed by the viewer
  hostId: string; // 9 digits, as typed by the viewer's user
  viewerPub: Uint8Array; // 32-byte Ed25519 identity keys
  hostPub: Uint8Array;
  viewerNonce: Uint8Array; // 32 bytes, committed in connect-request, revealed in connect-open
  hostNonce: Uint8Array; // 32 bytes, sent in connect-ack
  /** exactly what the host advertised, e.g. "interactive,password" (sorted, comma separated) */
  authModes: string;
}

const sha256 = (data: Uint8Array): Buffer => createHash('sha256').update(data).digest();

export function newNonce(): Buffer { return randomBytes(NONCE_BYTES); }
export function newSessionId(): Buffer { return randomBytes(SESSION_ID_BYTES); }

/** Hiding + binding commitment to the viewer nonce (the nonce is 256 random bits, so a plain hash is enough). */
export function commitNonce(nonce: Uint8Array): Buffer {
  if (nonce.byteLength !== NONCE_BYTES) throw new RangeError('nonce must be 32 bytes');
  return sha256(encodeFields('GalmaDesk/v1/nonce-commit', [nonce]));
}

export function verifyNonceCommitment(commitment: Uint8Array, revealedNonce: Uint8Array): boolean {
  return revealedNonce.byteLength === NONCE_BYTES && ctEqual(commitment, commitNonce(revealedNonce));
}

export function transcriptHash(t: HandshakeTranscript): Buffer {
  if (t.sessionId.byteLength !== SESSION_ID_BYTES || t.viewerNonce.byteLength !== NONCE_BYTES || t.hostNonce.byteLength !== NONCE_BYTES) throw new RangeError('bad transcript field length');
  if (t.viewerPub.byteLength !== 32 || t.hostPub.byteLength !== 32) throw new RangeError('bad public key length');
  return sha256(encodeFields('GalmaDesk/v1/handshake', [
    PROTOCOL_VERSION, t.sessionId, t.viewerId, t.hostId, t.viewerPub, t.hostPub, t.viewerNonce, t.hostNonce, t.authModes,
  ]));
}

/**
 * Short authentication string: 6 decimal digits (19.9 bits) shown as "123 456" on BOTH devices.
 * Safe at this length ONLY because the viewer committed to its nonce before seeing the host nonce:
 * a man-in-the-middle gets one blind 10^-6 chance per attempt and cannot grind. Without the
 * commitment a 6-digit code falls to ~1000 trial nonces (birthday) -- see test/handshake.test.ts.
 */
export function shortAuthString(th: Uint8Array): string {
  const h = sha256(encodeFields('GalmaDesk/v1/sas', [th]));
  // 48 bits mod 10^6: bias < 2^-28, irrelevant.
  const n = Number(h.readUIntBE(0, 6) % 1_000_000);
  const s = n.toString().padStart(6, '0');
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}

/** Proof of possession of the identity key, bound to this session and to the signer's role. */
export function signTranscript(role: Role, privateKey: KeyObject, th: Uint8Array): Buffer {
  return sign(privateKey, encodeFields('GalmaDesk/v1/transcript-signature', [role, th]));
}

export function verifyTranscriptSignature(role: Role, publicKey: Uint8Array, th: Uint8Array, signature: Uint8Array): boolean {
  return verify(publicKey, encodeFields('GalmaDesk/v1/transcript-signature', [role, th]), signature);
}

// ---- signed SDP envelopes ---------------------------------------------------------------------------

export interface SdpEnvelope {
  type: 'offer' | 'answer';
  /** strictly increasing per sender within a session; 1 for the first offer / answer */
  seq: number;
  sdp: string;
  /** base64url Ed25519 signature by the sender's identity key */
  sig: string;
  /** base64url HMAC-SHA256 under the PAKE session key; REQUIRED when the session was authorised by password */
  mac?: string;
}

function sdpAuthData(role: Role, type: 'offer' | 'answer', seq: number, sdp: string, th: Uint8Array, canonicalFp: string): Buffer {
  return encodeFields('GalmaDesk/v1/sdp', [th, role, type, seq, sdpDigest(sdp), canonicalFp]);
}

function sdpMac(sessionKey: Uint8Array, data: Uint8Array): Buffer {
  return createHmac('sha256', sessionKey).update(data).digest();
}

export function sealSdp(args: {
  role: Role; type: 'offer' | 'answer'; seq: number; sdp: string; th: Uint8Array; privateKey: KeyObject; sessionKey?: Uint8Array | undefined;
}): SdpEnvelope {
  const info = inspectSdp(args.sdp); // never sign something we would refuse ourselves
  const data = sdpAuthData(args.role, args.type, args.seq, args.sdp, args.th, info.canonical);
  const env: SdpEnvelope = { type: args.type, seq: args.seq, sdp: args.sdp, sig: b64u(sign(args.privateKey, data)) };
  if (args.sessionKey) env.mac = b64u(sdpMac(args.sessionKey, data));
  return env;
}

export interface OpenSdpState {
  /** highest seq accepted from this peer so far (0 before the first) */
  lastSeq: number;
  /** fingerprint pinned by the first accepted description of this session */
  pinnedFingerprint: DtlsFingerprint | null;
}

/**
 * Verifies an envelope from the peer. On success returns the SDP to pass UNCHANGED to
 * setRemoteDescription() and updates `state`. Throws SdpSecurityError otherwise.
 */
export function openSdp(args: {
  /** role of the SENDER we expect */
  fromRole: Role; envelope: SdpEnvelope; th: Uint8Array; peerPublicKey: Uint8Array;
  /** PAKE key: when given, a valid mac is mandatory */
  sessionKey?: Uint8Array | undefined;
  state: OpenSdpState;
}): { sdp: string; info: SdpSecurityInfo } {
  const { envelope: env, state } = args;
  if (env.type !== 'offer' && env.type !== 'answer') throw new SdpSecurityError('bad envelope type');
  if (!Number.isSafeInteger(env.seq) || env.seq <= state.lastSeq) throw new SdpSecurityError('stale or replayed SDP (sequence number)');
  if (typeof env.sdp !== 'string') throw new SdpSecurityError('bad envelope');
  const info = inspectSdp(env.sdp);
  const data = sdpAuthData(args.fromRole, env.type, env.seq, env.sdp, args.th, info.canonical);
  let sig: Buffer;
  try { sig = fromB64u(env.sig, 64); } catch { throw new SdpSecurityError('malformed signature'); }
  if (!verify(args.peerPublicKey, data, sig)) throw new SdpSecurityError('bad SDP signature');
  if (args.sessionKey) {
    let mac: Buffer;
    try { mac = fromB64u(env.mac ?? '', 32); } catch { throw new SdpSecurityError('missing or malformed SDP MAC'); }
    if (!ctEqual(mac, sdpMac(args.sessionKey, data))) throw new SdpSecurityError('bad SDP MAC');
  }
  if (state.pinnedFingerprint && !fingerprintsEqual(state.pinnedFingerprint, info.fingerprint)) {
    throw new SdpSecurityError('DTLS fingerprint changed within the session');
  }
  state.pinnedFingerprint = info.fingerprint;
  state.lastSeq = env.seq;
  return { sdp: env.sdp, info };
}
