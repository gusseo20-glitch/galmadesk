import { describe, expect, it } from 'vitest'
import { b64u } from '@core/encoding'
import { generateIdentity } from '@core/identity'
import type { ConnectAck, ConnectOpen } from '@shared/protocol'
import { createHostHandshake, createSdpChannel, createViewerHandshake, newSid, samePublicKey, type Transcript } from './handshake'

const FP_1 = '77:22:BC:F9:A5:EA:C6:22:8B:FC:F4:0B:52:FD:2F:37:DA:1F:81:9F:FA:38:B2:51:0E:64:E8:30:CF:17:05:89'
const FP_2 = 'A4:98:51:58:7D:95:51:4A:E6:5C:4B:60:21:1D:E8:C7:9C:56:69:3A:C5:D9:14:CA:33:5A:52:EE:DB:86:41:4C'
const sdpWith = (fp: string, extra = ''): string =>
  ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', `a=fingerprint:sha-256 ${fp}`, 'a=mid:0', ...(extra ? [extra] : [])].join('\r\n') + '\r\n'

const VIEWER_ID = '222222222'
const HOST_ID = '111111111'

function pair() {
  const viewerIdentity = generateIdentity()
  const hostIdentity = generateIdentity()
  const sid = newSid()
  const viewer = createViewerHandshake({ sid, viewerId: VIEWER_ID, hostId: HOST_ID, identity: viewerIdentity, want: 'interactive', viewerName: 'v', platform: 'linux', appVersion: '0.1.0' })
  const host = createHostHandshake({ sid, request: viewer.request, identity: hostIdentity, authModes: 'interactive', hostName: 'h', platform: 'linux', appVersion: '0.1.0' })
  const fromHost = { from: HOST_ID, fromPub: b64u(hostIdentity.publicKey) }
  return { sid, viewer, host, viewerIdentity, hostIdentity, fromHost }
}

function agreed(): { p: ReturnType<typeof pair>; viewerT: Transcript; hostT: Transcript } {
  const p = pair()
  const ack = p.viewer.onAck(p.host.ack, p.fromHost)
  if (!ack.ok) throw new Error('ack refused')
  const open = p.host.onOpen(p.viewer.open())
  if (!open.ok) throw new Error('open refused')
  return { p, viewerT: ack.transcript, hostT: open.transcript }
}

describe('handshake', () => {
  it('both sides derive the same transcript and code, and prove their keys over it', () => {
    const p = pair()
    const ack = p.viewer.onAck(p.host.ack, p.fromHost)
    expect(ack.ok).toBe(true)
    if (!ack.ok) return
    expect(samePublicKey(ack.hostPub, b64u(p.hostIdentity.publicKey))).toBe(true)
    expect(ack.authModes).toBe('interactive')
    const open = p.host.onOpen(p.viewer.open())
    expect(open.ok).toBe(true)
    if (!open.ok) return
    expect(open.transcript.sas).toMatch(/^\d{3} \d{3}$/)
    expect(open.transcript.sas).toBe(ack.transcript.sas)
    expect(open.transcript.hash.equals(ack.transcript.hash)).toBe(true)
    expect(p.viewer.onAuth({ t: 'connect-auth', sigH: open.sigH, timeoutSec: 60, dialog: true })).toBe(true)
    expect(Buffer.from(p.host.viewerPub).equals(Buffer.from(p.viewerIdentity.publicKey))).toBe(true)
  })

  it('the request commits to the nonce without revealing it', () => {
    const p = pair()
    const open = p.viewer.onAck(p.host.ack, p.fromHost).ok ? p.viewer.open() : null
    expect(open).not.toBeNull()
    expect(JSON.stringify(p.viewer.request)).not.toContain(open!.nonceV)
  })

  it('the viewer refuses an ack whose sender or key is not what the server asserts or what was dialled', () => {
    const other = generateIdentity()
    for (const relay of [{ from: '333333333' }, { fromPub: b64u(other.publicKey) }]) {
      const p = pair()
      expect(p.viewer.onAck(p.host.ack, { ...p.fromHost, ...relay })).toEqual({ ok: false, reason: 'inconsistent' })
    }
    const p = pair()
    const forged: ConnectAck = { ...p.host.ack, hostPub: b64u(other.publicKey) }
    expect(p.viewer.onAck(forged, p.fromHost)).toEqual({ ok: false, reason: 'inconsistent' })
  })

  it('the host refuses a nonce that does not open the commitment, and a signature by another key', () => {
    const p = pair()
    p.viewer.onAck(p.host.ack, p.fromHost)
    const open = p.viewer.open()
    const wrongNonce: ConnectOpen = { ...open, nonceV: b64u(Buffer.alloc(32, 3)) }
    expect(p.host.onOpen(wrongNonce)).toEqual({ ok: false, reason: 'commitment' })

    const q = pair()
    q.viewer.onAck(q.host.ack, q.fromHost)
    const good = q.viewer.open()
    expect(q.host.onOpen({ ...good, sigV: b64u(Buffer.alloc(64, 1)) })).toEqual({ ok: false, reason: 'signature' })
  })

  it('a signature made over another transcript (other host nonce, other modes) does not verify', () => {
    const a = pair()
    a.viewer.onAck(a.host.ack, a.fromHost)
    // The same viewer request answered a second time by the same host key: a different nonce.
    const secondHost = createHostHandshake({ sid: a.sid, request: a.viewer.request, identity: a.hostIdentity, authModes: 'interactive', hostName: 'h', platform: 'linux', appVersion: '0.1.0' })
    expect(secondHost.onOpen(a.viewer.open())).toEqual({ ok: false, reason: 'signature' })
    // A man in the middle that changes the offered modes changes the transcript.
    const b = pair()
    const downgraded: ConnectAck = { ...b.host.ack, authModes: 'interactive,password' }
    const ack = b.viewer.onAck(downgraded, b.fromHost)
    expect(ack.ok).toBe(true)
    expect(b.host.onOpen(b.viewer.open())).toEqual({ ok: false, reason: 'signature' })
  })

  it('the viewer refuses connect-auth signed by another key or over another transcript', () => {
    const { p } = agreed()
    expect(p.viewer.onAuth({ t: 'connect-auth', sigH: b64u(Buffer.alloc(64, 5)), timeoutSec: 60, dialog: true })).toBe(false)
    const other = agreed()
    const foreign = other.p.host.onOpen(other.p.viewer.open())
    expect(foreign.ok && p.viewer.onAuth({ t: 'connect-auth', sigH: foreign.sigH, timeoutSec: 60, dialog: true })).toBe(false)
  })
})

describe('signed session descriptions', () => {
  function channels() {
    const { p, viewerT, hostT } = agreed()
    return {
      host: createSdpChannel({ role: 'host', transcript: hostT, identity: p.hostIdentity, peerPublicKey: p.viewerIdentity.publicKey }),
      viewer: createSdpChannel({ role: 'viewer', transcript: viewerT, identity: p.viewerIdentity, peerPublicKey: p.hostIdentity.publicKey }),
      p
    }
  }

  it('offer and answer travel sealed; the fingerprint of the first description is pinned', () => {
    const c = channels()
    const offer = c.host.seal('offer', sdpWith(FP_1))
    expect(offer.ok).toBe(true)
    if (!offer.ok) return
    expect(c.viewer.pinned).toBeNull()
    expect(c.viewer.matchesPinned(`sha-256 ${FP_1}`)).toBe(false)
    expect(c.viewer.open(offer.message)).toEqual({ ok: true, type: 'offer', sdp: sdpWith(FP_1) })
    expect(c.viewer.matchesPinned(`sha-256 ${FP_1}`)).toBe(true)
    expect(c.viewer.matchesPinned(`sha-256 ${FP_1.toLowerCase()}`)).toBe(true)
    expect(c.viewer.matchesPinned(`sha-256 ${FP_2}`)).toBe(false)
    expect(c.viewer.matchesPinned('garbage')).toBe(false)
    const answer = c.viewer.seal('answer', sdpWith(FP_2))
    expect(answer.ok && c.host.open(answer.message).ok).toBe(true)
    expect(c.host.matchesPinned(`sha-256 ${FP_2}`)).toBe(true)
  })

  it('refuses a modified text, a replay, a description of the wrong type and one signed for another session', () => {
    const c = channels()
    const offer = c.host.seal('offer', sdpWith(FP_1))
    if (!offer.ok) throw new Error('seal')
    expect(c.viewer.open({ ...offer.message, sdp: sdpWith(FP_2) }).ok).toBe(false)
    expect(c.viewer.open(offer.message).ok).toBe(true)
    expect(c.viewer.open(offer.message).ok).toBe(false) // replay
    const other = channels()
    const foreign = other.host.seal('offer', sdpWith(FP_1))
    if (!foreign.ok) throw new Error('seal')
    const fresh = channels()
    expect(fresh.viewer.open(foreign.message).ok).toBe(false)
    // the viewer never offers
    expect(fresh.viewer.seal('offer', sdpWith(FP_2)).ok).toBe(false)
  })

  it('a later description (ICE restart) must keep the pinned certificate', () => {
    const c = channels()
    const exchange = (offerSdp: string, answerSdp: string): boolean => {
      const offer = c.host.seal('offer', offerSdp)
      if (!offer.ok || !c.viewer.open(offer.message).ok) return false
      const answer = c.viewer.seal('answer', answerSdp)
      return answer.ok && c.host.open(answer.message).ok
    }
    expect(exchange(sdpWith(FP_1), sdpWith(FP_2))).toBe(true)
    expect(exchange(sdpWith(FP_1, 'a=ice-options:trickle'), sdpWith(FP_2, 'a=ice-options:trickle'))).toBe(true)
    // a changed certificate is refused (locally when sealing, or by the peer when opening)
    expect(exchange(sdpWith(FP_2), sdpWith(FP_2))).toBe(false)
    const c2 = channels()
    const offer = c2.host.seal('offer', sdpWith(FP_1))
    expect(offer.ok && c2.viewer.open(offer.message).ok).toBe(true)
    const answer = c2.viewer.seal('answer', sdpWith(FP_2))
    expect(answer.ok && c2.host.open(answer.message).ok).toBe(true)
    const restart = c2.host.seal('offer', sdpWith(FP_1))
    expect(restart.ok && c2.viewer.open(restart.message).ok).toBe(true)
    const changed = c2.viewer.seal('answer', sdpWith(FP_1))
    expect(changed.ok ? c2.host.open(changed.message).ok : false).toBe(false)
  })
})
