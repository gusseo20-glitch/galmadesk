import { describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { generateIdentity } from './identity';
import {
  commitNonce, newNonce, newSessionId, openSdp, sealSdp, shortAuthString, signTranscript, transcriptHash, verifyNonceCommitment,
  verifyTranscriptSignature, type HandshakeTranscript, type OpenSdpState,
} from './handshake';
import { encodeFields } from './encoding';

const FP_A = '77:22:BC:F9:A5:EA:C6:22:8B:FC:F4:0B:52:FD:2F:37:DA:1F:81:9F:FA:38:B2:51:0E:64:E8:30:CF:17:05:89';
const FP_B = 'A4:98:51:58:7D:95:51:4A:E6:5C:4B:60:21:1D:E8:C7:9C:56:69:3A:C5:D9:14:CA:33:5A:52:EE:DB:86:41:4C';
const mkSdp = (fp: string, ufrag = 'u1'): string =>
  ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', `a=ice-ufrag:${ufrag}`, `a=fingerprint:sha-256 ${fp}`, 'a=setup:actpass', 'a=mid:0', ''].join('\r\n');

const viewer = generateIdentity();
const host = generateIdentity();
const base = (): HandshakeTranscript => ({
  sessionId: newSessionId(), viewerId: '123456789', hostId: '987654321', viewerPub: viewer.publicKey, hostPub: host.publicKey,
  viewerNonce: newNonce(), hostNonce: newNonce(), authModes: 'interactive,password',
});

describe('transcript, commitment, SAS', () => {
  it('every transcript field changes the hash and the SAS input', () => {
    const t = base();
    const th = transcriptHash(t);
    const variants: HandshakeTranscript[] = [
      { ...t, sessionId: newSessionId() }, { ...t, viewerId: '123456780' }, { ...t, hostId: '987654320' },
      { ...t, viewerPub: generateIdentity().publicKey }, { ...t, hostPub: generateIdentity().publicKey },
      { ...t, viewerNonce: newNonce() }, { ...t, hostNonce: newNonce() }, { ...t, authModes: 'interactive' },
      { ...t, viewerId: t.hostId, hostId: t.viewerId }, { ...t, viewerPub: t.hostPub, hostPub: t.viewerPub },
    ];
    for (const v of variants) expect(transcriptHash(v).equals(th)).toBe(false);
    expect(shortAuthString(th)).toMatch(/^\d{3} \d{3}$/);
    expect(shortAuthString(th)).toBe(shortAuthString(transcriptHash({ ...t })));
  });

  it('nonce commitment binds and verifies', () => {
    const n = newNonce();
    const c = commitNonce(n);
    expect(verifyNonceCommitment(c, n)).toBe(true);
    expect(verifyNonceCommitment(c, newNonce())).toBe(false);
    expect(verifyNonceCommitment(c, n.subarray(0, 31))).toBe(false);
  });

  it('transcript signatures are role-separated (a viewer signature is not a host signature)', () => {
    const th = transcriptHash(base());
    const sig = signTranscript('viewer', viewer.privateKey, th);
    expect(verifyTranscriptSignature('viewer', viewer.publicKey, th, sig)).toBe(true);
    expect(verifyTranscriptSignature('host', viewer.publicKey, th, sig)).toBe(false);
    expect(verifyTranscriptSignature('viewer', host.publicKey, th, sig)).toBe(false);
    expect(verifyTranscriptSignature('viewer', viewer.publicKey, transcriptHash(base()), sig)).toBe(false);
  });

  it('WHY the commitment is needed: without it a MITM grinds a 6-digit SAS collision in ~10^3 tries per side', () => {
    // MITM sits between viewer V and host H with its own keys. Without a commitment it can choose the
    // nonce it sends to each side AFTER seeing the other side's values, so it searches nonces until
    // SAS(V-side transcript) == SAS(H-side transcript).
    const mitmAsHost = generateIdentity();
    const mitmAsViewer = generateIdentity();
    const t = base();
    const sasOf = (x: HandshakeTranscript): string => shortAuthString(transcriptHash(x));
    const seen = new Map<string, Buffer>();
    let tries = 0;
    let found = false;
    // birthday search over (hostNonce' shown to the viewer) x (viewerNonce' shown to the host)
    for (let i = 0; i < 20000 && !found; i++) {
      tries++;
      const n1 = createHash('sha256').update(`v-side-${i}`).digest();
      const vSide = sasOf({ ...t, hostPub: mitmAsHost.publicKey, hostNonce: n1 });
      seen.set(vSide, n1);
      const n2 = createHash('sha256').update(`h-side-${i}`).digest();
      const hSide = sasOf({ ...t, viewerPub: mitmAsViewer.publicKey, viewerNonce: n2 });
      if (seen.has(hSide)) found = true;
    }
    console.log(`SAS collision without commitment found after ${tries} tries per side`);
    expect(found).toBe(true);
    expect(tries).toBeLessThan(20000);
  });
});

describe('signed SDP envelopes', () => {
  const th = transcriptHash(base());
  const newState = (): OpenSdpState => ({ lastSeq: 0, pinnedFingerprint: null });

  it('round trip without and with the PAKE key', () => {
    const env = sealSdp({ role: 'host', type: 'offer', seq: 1, sdp: mkSdp(FP_A), th, privateKey: host.privateKey });
    const st = newState();
    const res = openSdp({ fromRole: 'host', envelope: env, th, peerPublicKey: host.publicKey, state: st });
    expect(res.sdp).toBe(mkSdp(FP_A));
    expect(st).toMatchObject({ lastSeq: 1 });
    const K = randomBytes(32);
    const env2 = sealSdp({ role: 'host', type: 'offer', seq: 1, sdp: mkSdp(FP_A), th, privateKey: host.privateKey, sessionKey: K });
    expect(openSdp({ fromRole: 'host', envelope: env2, th, peerPublicKey: host.publicKey, sessionKey: K, state: newState() }).info.canonical).toBe(`sha-256 ${FP_A}`);
  });

  it('rejects: modified SDP, swapped fingerprint, wrong signer, wrong role (reflection), wrong session, wrong type', () => {
    const env = sealSdp({ role: 'host', type: 'offer', seq: 1, sdp: mkSdp(FP_A), th, privateKey: host.privateKey });
    const open = (e: typeof env, over: Partial<Parameters<typeof openSdp>[0]> = {}) =>
      openSdp({ fromRole: 'host', envelope: e, th, peerPublicKey: host.publicKey, state: newState(), ...over });
    expect(() => open({ ...env, sdp: mkSdp(FP_B) })).toThrow(/bad SDP signature/);
    expect(() => open({ ...env, sdp: env.sdp.replace('a=setup:actpass', 'a=setup:active') })).toThrow(/bad SDP signature/);
    expect(() => open({ ...env, sdp: env.sdp + 'a=candidate:1 1 udp 1 203.0.113.9 9 typ host\r\n' })).toThrow(/bad SDP signature/);
    expect(() => open(env, { peerPublicKey: viewer.publicKey })).toThrow(/bad SDP signature/);
    expect(() => open(env, { fromRole: 'viewer' })).toThrow(/bad SDP signature/);
    expect(() => open(env, { th: transcriptHash(base()) })).toThrow(/bad SDP signature/);
    expect(() => open({ ...env, type: 'answer' })).toThrow(/bad SDP signature/);
    expect(() => open({ ...env, seq: 2 })).toThrow(/bad SDP signature/);
    expect(() => open({ ...env, sig: 'AAAA' })).toThrow(/malformed signature/);
  });

  it('password sessions: MAC is mandatory and checked (a MITM with its own identity key but no K fails)', () => {
    const K = randomBytes(32);
    const mitm = generateIdentity();
    const noMac = sealSdp({ role: 'host', type: 'offer', seq: 1, sdp: mkSdp(FP_B), th, privateKey: mitm.privateKey });
    expect(() => openSdp({ fromRole: 'host', envelope: noMac, th, peerPublicKey: mitm.publicKey, sessionKey: K, state: newState() })).toThrow(/missing or malformed SDP MAC/);
    const wrongK = sealSdp({ role: 'host', type: 'offer', seq: 1, sdp: mkSdp(FP_B), th, privateKey: mitm.privateKey, sessionKey: randomBytes(32) });
    expect(() => openSdp({ fromRole: 'host', envelope: wrongK, th, peerPublicKey: mitm.publicKey, sessionKey: K, state: newState() })).toThrow(/bad SDP MAC/);
  });

  it('renegotiation / ICE restart: new seq + same fingerprint accepted; replay and fingerprint change refused', () => {
    const st = newState();
    const first = sealSdp({ role: 'host', type: 'offer', seq: 1, sdp: mkSdp(FP_A, 'u1'), th, privateKey: host.privateKey });
    openSdp({ fromRole: 'host', envelope: first, th, peerPublicKey: host.publicKey, state: st });
    const restart = sealSdp({ role: 'host', type: 'offer', seq: 2, sdp: mkSdp(FP_A, 'u2'), th, privateKey: host.privateKey });
    expect(openSdp({ fromRole: 'host', envelope: restart, th, peerPublicKey: host.publicKey, state: st }).info.iceUfrags).toEqual(['u2']);
    expect(() => openSdp({ fromRole: 'host', envelope: first, th, peerPublicKey: host.publicKey, state: st })).toThrow(/stale or replayed/);
    expect(() => openSdp({ fromRole: 'host', envelope: restart, th, peerPublicKey: host.publicKey, state: st })).toThrow(/stale or replayed/);
    // even a correctly signed description may not switch certificates mid-session
    const swap = sealSdp({ role: 'host', type: 'offer', seq: 3, sdp: mkSdp(FP_B, 'u3'), th, privateKey: host.privateKey });
    expect(() => openSdp({ fromRole: 'host', envelope: swap, th, peerPublicKey: host.publicKey, state: st })).toThrow(/fingerprint changed/);
    expect(st.lastSeq).toBe(2);
  });

  it('sealSdp refuses to sign an SDP that inspectSdp would refuse', () => {
    expect(() => sealSdp({ role: 'host', type: 'offer', seq: 1, sdp: 'v=0\r\nm=video 9 RTP/AVP 96\r\n', th, privateKey: host.privateKey })).toThrow();
  });

  it('encodeFields label separation: an SDP signature cannot be confused with a transcript signature', () => {
    expect(encodeFields('GalmaDesk/v1/sdp', [th]).equals(encodeFields('GalmaDesk/v1/transcript-signature', [th]))).toBe(false);
  });
});
