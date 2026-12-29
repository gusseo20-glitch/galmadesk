import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { SdpSecurityError, canonicalFingerprint, fingerprintsEqual, inspectSdp, parseFingerprint, sdpDigest } from './sdp-fingerprint';

const FP_A = '77:22:BC:F9:A5:EA:C6:22:8B:FC:F4:0B:52:FD:2F:37:DA:1F:81:9F:FA:38:B2:51:0E:64:E8:30:CF:17:05:89';
const FP_B = 'A4:98:51:58:7D:95:51:4A:E6:5C:4B:60:21:1D:E8:C7:9C:56:69:3A:C5:D9:14:CA:33:5A:52:EE:DB:86:41:4C';

function sdp(parts: { session?: string[]; media: { m: string; attrs: string[] }[] }, eol = '\r\n'): string {
  const lines = ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0 1', ...(parts.session ?? [])];
  for (const m of parts.media) lines.push(m.m, 'c=IN IP4 0.0.0.0', ...m.attrs);
  return lines.join(eol) + eol;
}
const VIDEO = 'm=video 9 UDP/TLS/RTP/SAVPF 96';
const DATA = 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel';

describe('inspectSdp on real Chromium 156 (Electron 45.8.2) descriptions', () => {
  const offerPath = new URL('../../test/fixtures/sdp/electron45-offer.sdp', import.meta.url);
  const answerPath = new URL('../../test/fixtures/sdp/electron45-answer.sdp', import.meta.url);
  it.runIf(existsSync(offerPath))('offer: 3 bundled m-sections, media-level fingerprints, one distinct value', () => {
    const offer = readFileSync(offerPath, 'utf8');
    const info = inspectSdp(offer);
    expect(info.media.map((m) => [m.kind, m.fingerprintLevel, m.setup])).toEqual([
      ['video', 'media', 'actpass'], ['audio', 'media', 'actpass'], ['application', 'media', 'actpass'],
    ]);
    expect(info.fingerprint.algorithm).toBe('sha-256');
    expect(info.canonical).toMatch(/^sha-256 ([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(offer).toContain(`a=fingerprint:${info.canonical}`); // canonical form == Chromium's own spelling
    expect(info.iceUfrags).toHaveLength(1);
    const answer = inspectSdp(readFileSync(answerPath, 'utf8'));
    expect(answer.media.every((m) => m.setup === 'active')).toBe(true);
    expect(fingerprintsEqual(answer.fingerprint, info.fingerprint)).toBe(false);
  });
});

describe('inspectSdp policy', () => {
  it('media-level fingerprints, identical in every section', () => {
    const info = inspectSdp(sdp({ media: [{ m: VIDEO, attrs: [`a=fingerprint:sha-256 ${FP_A}`, 'a=mid:0'] }, { m: DATA, attrs: [`a=fingerprint:sha-256 ${FP_A}`, 'a=mid:1'] }] }));
    expect(info.canonical).toBe(`sha-256 ${FP_A}`);
    expect(info.media.map((m) => m.mid)).toEqual(['0', '1']);
  });

  it('session-level fingerprint covers all m-sections; LF-only line endings are tolerated', () => {
    const info = inspectSdp(sdp({ session: [`a=fingerprint:sha-256 ${FP_A}`], media: [{ m: VIDEO, attrs: [] }, { m: DATA, attrs: [] }] }, '\n'));
    expect(info.media.map((m) => m.fingerprintLevel)).toEqual(['session', 'session']);
  });

  it('session-level + identical media-level is fine; a DIFFERENT media-level value is refused', () => {
    expect(inspectSdp(sdp({ session: [`a=fingerprint:sha-256 ${FP_A}`], media: [{ m: VIDEO, attrs: [`a=fingerprint:sha-256 ${FP_A}`] }] })).media[0]!.fingerprintLevel).toBe('media');
    expect(() => inspectSdp(sdp({ session: [`a=fingerprint:sha-256 ${FP_A}`], media: [{ m: VIDEO, attrs: [] }, { m: DATA, attrs: [`a=fingerprint:sha-256 ${FP_B}`] }] }))).toThrow(/more than one distinct/);
    expect(() => inspectSdp(sdp({ media: [{ m: VIDEO, attrs: [`a=fingerprint:sha-256 ${FP_A}`] }, { m: DATA, attrs: [`a=fingerprint:sha-256 ${FP_B}`] }] }))).toThrow(/more than one distinct/);
  });

  it('an active m-section without any fingerprint is refused; a rejected one (port 0) is ignored', () => {
    expect(() => inspectSdp(sdp({ media: [{ m: VIDEO, attrs: [`a=fingerprint:sha-256 ${FP_A}`] }, { m: DATA, attrs: [] }] }))).toThrow(/no DTLS fingerprint/);
    expect(() => inspectSdp(sdp({ media: [{ m: VIDEO, attrs: [] }] }))).toThrow(/no DTLS fingerprint/);
    const info = inspectSdp(sdp({ media: [{ m: VIDEO, attrs: [`a=fingerprint:sha-256 ${FP_A}`] }, { m: 'm=audio 0 UDP/TLS/RTP/SAVPF 111', attrs: [] }] }));
    expect(info.media[1]!.fingerprintLevel).toBe('none');
  });

  it('case differences are canonicalised (Chromium accepts "SHA-256" and lowercase hex)', () => {
    const info = inspectSdp(sdp({ media: [{ m: VIDEO, attrs: [`a=fingerprint:SHA-256 ${FP_A.toLowerCase()}`] }, { m: DATA, attrs: [`a=fingerprint:sha-256 ${FP_A}`] }] }));
    expect(info.canonical).toBe(`sha-256 ${FP_A}`);
    // RTCCertificate.getFingerprints() returns lowercase hex, RTCStats uppercase: both compare equal
    expect(fingerprintsEqual(parseFingerprint('sha-256', FP_A.toLowerCase()), info.fingerprint)).toBe(true);
    expect(canonicalFingerprint(parseFingerprint('SHA-256', FP_A.toLowerCase()))).toBe(`sha-256 ${FP_A}`);
  });

  it('weak or unknown hashes and wrong lengths are refused', () => {
    const sha1 = Array(20).fill('AB').join(':');
    expect(() => inspectSdp(sdp({ media: [{ m: VIDEO, attrs: [`a=fingerprint:sha-1 ${sha1}`] }] }))).toThrow(/weak fingerprint hash/);
    expect(() => inspectSdp(sdp({ media: [{ m: VIDEO, attrs: [`a=fingerprint:sha-256 ${sha1}`] }] }))).toThrow(/length does not match/);
    expect(() => inspectSdp(sdp({ media: [{ m: VIDEO, attrs: [`a=fingerprint:sha3-256 ${FP_A}`] }] }))).toThrow(/unsupported fingerprint hash/);
    // sha-256 + an extra sha-1 line for the same section: two distinct values -> refused (weak one named first)
    expect(() => inspectSdp(sdp({ media: [{ m: VIDEO, attrs: [`a=fingerprint:sha-256 ${FP_A}`, `a=fingerprint:sha-1 ${sha1}`] }] }))).toThrow(SdpSecurityError);
  });

  it('anything that looks like a fingerprint line but is not well-formed rejects the whole SDP', () => {
    for (const bad of [
      `a=fingerprint:sha-256  ${FP_A}`, // two spaces
      `a=fingerprint:sha-256\t${FP_A}`, // tab is a control character
      `a=fingerprint: sha-256 ${FP_A}`,
      `a=Fingerprint:sha-256 ${FP_B}`, // Chromium would ignore it (case-sensitive attribute name): we fail closed
      ` a=fingerprint:sha-256 ${FP_B}`,
      `a=fingerprint:sha-256 ${FP_A} `,
      `a=fingerprint:sha-256 ${FP_A.replace(/:/g, '')}`,
      'a=fingerprint:sha-256',
    ]) {
      expect(() => inspectSdp(sdp({ media: [{ m: VIDEO, attrs: [`a=fingerprint:sha-256 ${FP_A}`, bad] }] })), bad).toThrow(SdpSecurityError);
    }
  });

  it('line-structure tricks: bare CR, NUL, unicode line separators', () => {
    const good = sdp({ media: [{ m: VIDEO, attrs: [`a=fingerprint:sha-256 ${FP_A}`] }] });
    expect(() => inspectSdp(good.replace('s=-\r\n', `s=-\ra=fingerprint:sha-256 ${FP_B}\r\n`))).toThrow(/control characters/);
    expect(() => inspectSdp(good.replace('s=-', 's=-\u0000'))).toThrow(/control characters/);
    expect(() => inspectSdp(good.replace('s=-', 's=-\u2028'))).toThrow(/control characters/);
    expect(() => inspectSdp('')).toThrow(SdpSecurityError);
    expect(() => inspectSdp('garbage')).toThrow(/v=0/);
    expect(() => inspectSdp('v=0\r\ns=-\r\n')).toThrow(/no media sections/);
  });

  it('a fingerprint-looking string inside another attribute value is not a fingerprint', () => {
    const info = inspectSdp(sdp({ media: [{ m: VIDEO, attrs: [`a=fingerprint:sha-256 ${FP_A}`, `a=msid:x a=fingerprint:sha-256 ${FP_B}`] }] }));
    expect(info.canonical).toBe(`sha-256 ${FP_A}`);
  });

  it('non-DTLS transports are refused; candidates and ufrags are reported', () => {
    expect(() => inspectSdp(sdp({ media: [{ m: 'm=video 9 RTP/AVP 96', attrs: [`a=fingerprint:sha-256 ${FP_A}`] }] }))).toThrow(/does not use DTLS/);
    const info = inspectSdp(sdp({ media: [{ m: VIDEO, attrs: [`a=fingerprint:sha-256 ${FP_A}`, 'a=ice-ufrag:abcd', 'a=candidate:1 1 udp 2122260223 192.0.2.1 54321 typ host'] }] }));
    expect(info.iceUfrags).toEqual(['abcd']);
    expect(info.candidateCount).toBe(1);
  });

  it('sdpDigest is over the exact string (CRLF vs LF differ)', () => {
    expect(sdpDigest('v=0\r\n').equals(sdpDigest('v=0\n'))).toBe(false);
  });
});
