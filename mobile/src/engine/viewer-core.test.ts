/**
 * The mobile viewer core against a host built from the DESKTOP handshake code (real keys, real
 * signatures), joined by an in-memory relay that can also behave like a malicious server.
 */
import { describe, expect, it } from 'vitest'
import { b64u as desktopB64u } from '@core/encoding'
import { generateIdentity as desktopIdentity } from '@core/identity'
import { SUITE_NAME, createVerifier, serverChallenge, serverVerify, type ScryptParams, type ServerState } from '@core/password-auth'
import { createEmitter } from '@shared/emitter'
import type { ServerStatus, ViewerState } from '@shared/ipc'
import type { AuthModes, DeviceId, PeerMessage, RelayFromServer, Sid } from '@shared/protocol'
import { createHostHandshake, createSdpChannel, type HostHandshake, type SdpChannel, type Transcript } from '../../../src/main/services/session/handshake'
import type { SignalingEvents, SignalingPort } from './signaling'
import { createMemoryStorage, type Storage } from './storage'
import { createMobileCore, wireDeviceName, type MobileCore } from './viewer-core'

const SERVER = 'test.example:1'
const ME: DeviceId = '222222222'
const HOST: DeviceId = '111111111'
const FP_1 = '77:22:BC:F9:A5:EA:C6:22:8B:FC:F4:0B:52:FD:2F:37:DA:1F:81:9F:FA:38:B2:51:0E:64:E8:30:CF:17:05:89'
const FP_2 = 'A4:98:51:58:7D:95:51:4A:E6:5C:4B:60:21:1D:E8:C7:9C:56:69:3A:C5:D9:14:CA:33:5A:52:EE:DB:86:41:4C'
const sdpWith = (fp: string): string =>
  ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', `a=fingerprint:sha-256 ${fp}`, 'a=mid:0'].join('\r\n') + '\r\n'
const FAST: ScryptParams = { N: 2 ** 14, r: 8, p: 1 }
const ALL = { control: true, clipboard: true, files: true }

const until = async (condition: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${what}`)
}

interface HostOptions {
  authModes?: AuthModes
  dialog?: boolean
  identity?: ReturnType<typeof desktopIdentity>
  password?: string
}

/** A scripted host: answers the handshake like the desktop app; the test decides about `accept`. */
class FakeHost {
  identity: ReturnType<typeof desktopIdentity>
  handshake: HostHandshake | null = null
  transcript: Transcript | null = null
  viewerPub: Uint8Array | null = null
  sid: Sid = ''
  received: PeerMessage[] = []
  sdp: SdpChannel | null = null
  srp: ServerState | null = null
  sessionKey: Uint8Array | null = null
  M2: string | null = null
  /** Rewrites or drops what the host sends (the malicious relay). */
  tamper: ((message: PeerMessage) => PeerMessage | null) | null = null
  /** What the server claims about the sender. */
  claim: { from: DeviceId; fromPub: string | null } = { from: HOST, fromPub: null }
  private readonly deliver: (message: RelayFromServer) => void
  options: HostOptions
  constructor(deliver: (message: RelayFromServer) => void, options: HostOptions = {}) {
    this.deliver = deliver
    this.options = options
    this.identity = options.identity ?? desktopIdentity()
  }
  send(message: PeerMessage): void {
    const out = this.tamper ? this.tamper(message) : message
    if (out) this.deliver({ t: 'relay', from: this.claim.from, fromPub: this.claim.fromPub ?? desktopB64u(this.identity.publicKey), sid: this.sid, msg: out })
  }
  async onMessage(sid: Sid, fromPub: string, message: PeerMessage): Promise<void> {
    this.received.push(message)
    switch (message.t) {
      case 'connect-request':
        this.sid = sid
        this.viewerPub = Buffer.from(fromPub, 'base64url')
        this.handshake = createHostHandshake({ sid, request: message, identity: this.identity, authModes: this.options.authModes ?? 'interactive,password', hostName: 'host-pc', platform: 'win32', appVersion: '0.1.0' })
        return this.send(this.handshake.ack)
      case 'connect-open': {
        const opened = this.handshake!.onOpen(message)
        if (!opened.ok) return this.send({ t: 'end', reason: 'security-error' })
        this.transcript = opened.transcript
        return this.send({ t: 'connect-auth', sigH: opened.sigH, timeoutSec: 60, dialog: this.options.dialog ?? true })
      }
      case 'auth-start': {
        const record = await createVerifier(this.options.password ?? 'la contraseña del host', FAST)
        const challenge = serverChallenge(record, { suite: SUITE_NAME, A: message.A }, this.transcript!.hash)
        this.srp = challenge.state
        return this.send({ t: 'auth-challenge', salt: challenge.message.salt, kdf: challenge.message.kdf as never, B: challenge.message.B })
      }
      case 'auth-proof': {
        const verified = serverVerify(this.srp!, { M1: message.M1 })
        if (!verified.ok) return this.send({ t: 'auth-failed', attemptsLeft: 4, retryAfterSec: 0 })
        this.sessionKey = verified.sessionKey
        this.M2 = verified.message.M2
        return this.send({ t: 'accept', mode: 'password', permissions: ALL, M2: verified.message.M2 })
      }
      default:
        return
    }
  }
  accept(): void {
    this.send({ t: 'accept', mode: 'interactive', permissions: ALL })
  }
  channel(): SdpChannel {
    return (this.sdp ??= createSdpChannel({ role: 'host', transcript: this.transcript!, identity: this.identity, peerPublicKey: this.viewerPub!, sessionKey: this.sessionKey ?? undefined }))
  }
  offer(fp = FP_1): void {
    const sealed = this.channel().seal('offer', sdpWith(fp))
    if (!sealed.ok) throw new Error(sealed.reason)
    this.send(sealed.message)
  }
  types(): string[] {
    return this.received.map((message) => message.t)
  }
}

interface World {
  core: MobileCore
  host: FakeHost
  storage: Storage
  states: ViewerState[]
  descriptions: { type: string; sdp: string }[]
  state(): ViewerState
  setHost(next: FakeHost): void
  newHost(options?: HostOptions): FakeHost
  online(up: boolean): void
}

async function world(options: HostOptions = {}, storage: Storage = createMemoryStorage({ settings: { serverUrl: `ws://${SERVER}/ws` } })): Promise<World> {
  const emitter = createEmitter<SignalingEvents>()
  let status: ServerStatus = { state: 'online', url: `ws://${SERVER}/ws`, source: 'config', name: SERVER, error: null, retryAt: null }
  let myPub = ''
  let host: FakeHost
  const deliver = (message: RelayFromServer): void => void setTimeout(() => emitter.emit('relay', message), 0)
  const port = (deps: { identity(): { publicKey: Uint8Array } | null }): SignalingPort => ({
    on: emitter.on,
    once: emitter.once,
    off: emitter.off,
    get status() {
      return status
    },
    deviceId: ME,
    serverName: SERVER,
    start() {
      myPub = desktopB64u(deps.identity()!.publicKey)
    },
    stop() {},
    reconnectNow() {},
    relay(to, sid, message) {
      if (status.state !== 'online') return false
      if (to !== HOST) setTimeout(() => emitter.emit('relayError', { sid, code: 'offline' }), 0)
      else setTimeout(() => void host.onMessage(sid, myPub, message), 0)
      return true
    },
    iceServers: () => Promise.resolve([])
  })
  const core = createMobileCore({ storage, appVersion: '0.1.0', language: 'es', theme: 'light', deviceName: 'Android · prueba', signaling: port as never, log: () => {} })
  await core.ready
  host = new FakeHost(deliver, options)
  const states: ViewerState[] = []
  const descriptions: { type: string; sdp: string }[] = []
  core.bridge.on('viewer:state', (state) => void states.push(state))
  core.bridge.on('rtc:description', (description) => void descriptions.push(description))
  return {
    core,
    get host() {
      return host
    },
    storage,
    states,
    descriptions,
    state: () => states.at(-1)!,
    setHost: (next) => void (host = next),
    newHost: (next = {}) => (host = new FakeHost(deliver, next)),
    online(up) {
      status = { ...status, state: up ? 'online' : 'connecting' }
      emitter.emit('status', status)
    }
  }
}

const phase = (w: World): string => w.states.at(-1)?.phase ?? 'none'
const dial = async (w: World): Promise<string> => {
  w.states.length = 0
  const result = await w.core.home.connect({ id: HOST, viewOnly: false })
  if (!result.ok) throw new Error(`connect failed: ${result.error}`)
  return result.sessionId
}
const awaitingAuth = async (w: World): Promise<void> => {
  await dial(w)
  await until(() => phase(w) === 'awaiting-auth', 'awaiting-auth')
}
/** Interactive accept, offer, answer and certificate check. */
const connected = async (w: World): Promise<void> => {
  await awaitingAuth(w)
  w.host.accept()
  await until(() => phase(w) === 'negotiating', 'negotiating')
  expect(await w.core.bridge.invoke('rtc:begin')).toMatchObject({ ok: true })
  w.host.offer()
  await until(() => w.descriptions.length === 1, 'the offer')
  expect(await w.core.bridge.invoke('rtc:sendDescription', { type: 'answer', sdp: sdpWith(FP_2) })).toEqual({ ok: true })
  expect(await w.core.bridge.invoke('rtc:verify', { fingerprint: `sha-256 ${FP_1}` })).toEqual({ ok: true })
  await until(() => phase(w) === 'connected', 'connected')
}
const ended = (w: World): Extract<ViewerState, { phase: 'ended' }> => {
  const state = w.state()
  if (state.phase !== 'ended') throw new Error(`phase is ${state.phase}`)
  return state
}

describe('interactive access', () => {
  it('request → ack → open → auth: same code as the host, then a verified connection pins the key', async () => {
    const w = await world()
    expect(w.core.home.get()).toMatchObject({ ready: true, identityError: null, id: ME })
    await awaitingAuth(w)
    expect(w.host.types()).toEqual(['connect-request', 'connect-open'])
    const state = w.state()
    if (state.phase !== 'awaiting-auth') throw new Error('phase')
    expect(state.sas).toBe(w.host.transcript!.sas)
    expect(state.sas).toMatch(/^\d{3} \d{3}$/)
    expect(state.trust).toBe('new')
    expect(state.peer).toMatchObject({ id: HOST, name: 'host-pc', platform: 'win32' })
    expect(state.offers).toEqual({ interactive: true, password: true })
    // the request says who is calling, and names a platform the protocol knows
    expect(w.host.received[0]).toMatchObject({ t: 'connect-request', viewerName: 'Android · prueba', platform: 'linux', want: 'interactive' })

    w.host.accept()
    await until(() => phase(w) === 'negotiating', 'negotiating')
    expect(await w.core.bridge.invoke('rtc:begin')).toEqual({ ok: true, config: { iceServers: [], relayOnly: false } })
    w.host.offer()
    await until(() => w.descriptions.length === 1, 'the offer')
    expect(w.descriptions[0]).toMatchObject({ type: 'offer', sdp: sdpWith(FP_1) })
    expect(await w.core.bridge.invoke('rtc:sendDescription', { type: 'answer', sdp: sdpWith(FP_2) })).toEqual({ ok: true })
    await until(() => w.host.types().includes('sdp'), 'the answer')
    // the desktop host accepts the phone's signed answer
    const answer = w.host.received.find((message) => message.t === 'sdp')!
    expect(w.host.channel().open(answer as never)).toEqual({ ok: true, type: 'answer', sdp: sdpWith(FP_2) })
    // no pin before the certificate in use was checked
    expect((await w.storage.loadPeers()).length).toBe(0)
    expect(await w.core.bridge.invoke('rtc:verify', { fingerprint: `sha-256 ${FP_1}` })).toEqual({ ok: true })
    await until(() => phase(w) === 'connected', 'connected')
    const peers = await w.storage.loadPeers()
    expect(peers).toHaveLength(1)
    expect(peers[0]).toMatchObject({ server: SERVER, id: HOST, name: 'host-pc', pin: { pub: desktopB64u(w.host.identity.publicKey) } })
    expect(w.core.home.get().recents).toMatchObject([{ id: HOST, name: 'host-pc' }])

    // hanging up tells the host and the connection object
    const commands: unknown[] = []
    w.core.bridge.on('session:command', (command) => void commands.push(command))
    await w.core.bridge.invoke('viewer:end')
    expect(ended(w).outcome).toEqual({ kind: 'ended', reason: 'hangup', by: 'local' })
    expect(commands).toMatchObject([{ cmd: 'end', reason: 'hangup' }])
    await until(() => w.host.types().at(-1) === 'end', 'end at the host')
  })

  it('a second connection to the same host is "known"', async () => {
    const w = await world()
    await connected(w)
    await w.core.bridge.invoke('viewer:end')
    await w.core.bridge.invoke('viewer:end') // closes the ended card
    const first = w.host
    await until(() => first.types().at(-1) === 'end', 'end at the host')
    expect(w.core.home.get().sessionId).toBeNull()
    const identity = w.host.identity
    w.newHost({ identity })
    await awaitingAuth(w)
    expect(w.state().trust).toBe('known')
  })

  it('refusals: invalid id, own id, offline device, server down', async () => {
    const w = await world()
    expect(await w.core.home.connect({ id: '12', viewOnly: false })).toEqual({ ok: false, error: 'id-invalid' })
    expect(await w.core.home.connect({ id: ME, viewOnly: false })).toEqual({ ok: false, error: 'id-self' })
    expect(await w.core.home.connect({ id: '333333333', viewOnly: false })).toEqual({ ok: false, error: 'peer-offline' })
    w.online(false)
    expect(await w.core.home.connect({ id: HOST, viewOnly: false })).toEqual({ ok: false, error: 'server-offline' })
    w.online(true)
    w.host.tamper = (message) => (message.t === 'connect-ack' ? { t: 'reject', reason: 'busy' } : message)
    expect(await w.core.home.connect({ id: HOST, viewOnly: false })).toEqual({ ok: false, error: 'busy' })
    expect(w.core.home.get().sessionId).toBeNull()
  })

  it('a declined request ends with the reason', async () => {
    const w = await world()
    await awaitingAuth(w)
    w.host.send({ t: 'reject', reason: 'declined' })
    await until(() => phase(w) === 'ended', 'ended')
    expect(ended(w).outcome).toEqual({ kind: 'rejected', reason: 'declined' })
  })
})

describe('what a malicious server or host cannot do', () => {
  it('a changed key for a pinned device blocks the attempt, and nothing but `end` is sent to it', async () => {
    const w = await world()
    await connected(w)
    const pinned = w.host.identity
    const realHost = w.host
    await w.core.bridge.invoke('viewer:end')
    await w.core.bridge.invoke('viewer:end')
    await until(() => realHost.types().at(-1) === 'end', 'end at the real host')

    const impostor = w.newHost()
    await dial(w)
    await until(() => phase(w) === 'ended', 'ended')
    const state = ended(w)
    expect(state.outcome.kind).toBe('identity-changed')
    expect(state.trust).toBe('key-changed')
    if (state.outcome.kind !== 'identity-changed') return
    expect(state.outcome.presentedFingerprint).not.toBe(state.outcome.pinnedFingerprint)
    expect(state.outcome.pinnedFingerprint).toMatch(/^[0-9A-Z]{4}-/)
    await until(() => impostor.types().length === 2, 'end at the impostor')
    // no connect-open: the nonce is not revealed and nothing is signed for this key
    expect(impostor.types()).toEqual(['connect-request', 'end'])
    // the pin is still the old key
    expect((await w.storage.loadPeers())[0]!.pin!.pub).toBe(desktopB64u(pinned.publicKey))

    // only an explicit decision of the user replaces the pin, and only with the key that was shown
    expect(await w.core.bridge.invoke('viewer:retry', { want: 'interactive', trustNewKey: true })).toEqual({ ok: true })
    await until(() => phase(w) === 'awaiting-auth', 'awaiting-auth after trusting the new key')
    expect(w.state().trust).toBe('known')
    expect((await w.storage.loadPeers())[0]!.pin!.pub).toBe(desktopB64u(impostor.identity.publicKey))
  })

  it('`trustNewKey` is refused when the attempt did not end with a changed key', async () => {
    const w = await world()
    await awaitingAuth(w)
    w.host.send({ t: 'reject', reason: 'declined' })
    await until(() => phase(w) === 'ended', 'ended')
    expect(await w.core.bridge.invoke('viewer:retry', { want: 'interactive', trustNewKey: true })).toEqual({ ok: false, error: 'internal' })
    expect(await w.storage.loadPeers()).toEqual([])
  })

  it('an ack whose key differs from what the server asserts ends with a security error', async () => {
    const w = await world()
    w.host.tamper = (message) => (message.t === 'connect-ack' ? { ...message, hostPub: desktopB64u(desktopIdentity().publicKey) } : message)
    // nothing was shown yet, so the attempt ends inside connect() (as on the desktop)
    expect(await w.core.home.connect({ id: HOST, viewOnly: false })).toEqual({ ok: false, error: 'internal' })
    await until(() => w.host.types().at(-1) === 'end', 'end at the host')
    expect(w.host.types()).toEqual(['connect-request', 'end'])
    expect(w.core.home.get().sessionId).toBeNull()
  })

  it('a connect-auth with a wrong signature ends with a security error', async () => {
    const w = await world()
    w.host.tamper = (message) => (message.t === 'connect-auth' ? { ...message, sigH: desktopB64u(Buffer.alloc(64, 7)) } : message)
    await dial(w)
    await until(() => phase(w) === 'ended', 'ended')
    expect(ended(w).outcome).toEqual({ kind: 'ended', reason: 'security-error', by: 'local' })
  })

  it('messages from another device, with another key or on another sid are ignored', async () => {
    const w = await world()
    await awaitingAuth(w)
    const before = w.states.length
    w.host.claim = { from: '999999999', fromPub: null }
    w.host.accept()
    w.host.claim = { from: HOST, fromPub: desktopB64u(desktopIdentity().publicKey) }
    w.host.accept()
    w.host.claim = { from: HOST, fromPub: null }
    const sid = w.host.sid
    w.host.sid = 'A'.repeat(22)
    w.host.accept()
    w.host.sid = sid
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(w.states.length).toBe(before)
    expect(phase(w)).toBe('awaiting-auth')
  })

  it('an interactive accept from a host that said it shows no dialog is refused', async () => {
    const w = await world({ dialog: false, authModes: 'password' })
    await awaitingAuth(w)
    w.host.accept()
    await until(() => phase(w) === 'ended', 'ended')
    expect(ended(w).outcome).toEqual({ kind: 'ended', reason: 'security-error', by: 'local' })
  })

  it('after a password was offered to an unpinned key, an interactive accept is refused (no downgrade)', async () => {
    const w = await world({ password: 'correcta' })
    await awaitingAuth(w)
    // the relay swallows the challenge and answers "accepted interactively" instead
    w.host.tamper = (message) => (message.t === 'auth-challenge' ? { t: 'accept', mode: 'interactive', permissions: ALL } : message)
    await w.core.bridge.invoke('viewer:submitPassword', { password: 'correcta', remember: false })
    await until(() => phase(w) === 'ended', 'ended')
    expect(ended(w).outcome).toEqual({ kind: 'ended', reason: 'security-error', by: 'local' })
  })

  it('a password accept without a valid M2 is refused', async () => {
    // a made-up M2 is a security error; a password accept without M2 is not even a valid message
    const cases: [(m: PeerMessage) => PeerMessage, string][] = [
      [(m) => ({ ...m, M2: desktopB64u(Buffer.alloc(32, 1)) }) as PeerMessage, 'security-error'],
      [(m) => ({ t: 'accept', mode: 'password', permissions: (m as { permissions: typeof ALL }).permissions }), 'protocol-error']
    ]
    for (const [forge, reason] of cases) {
      const w = await world({ password: 'correcta' })
      await awaitingAuth(w)
      w.host.tamper = (message) => (message.t === 'accept' ? forge(message) : message)
      await w.core.bridge.invoke('viewer:submitPassword', { password: 'correcta', remember: false })
      await until(() => phase(w) === 'ended', 'ended')
      expect(ended(w).outcome).toEqual({ kind: 'ended', reason, by: 'local' })
      expect(phase(w)).not.toBe('negotiating')
    }
  }, 30_000)

  it('a session description changed in transit, or signed for another certificate, ends the session', async () => {
    const w = await world()
    await awaitingAuth(w)
    w.host.accept()
    await until(() => phase(w) === 'negotiating', 'negotiating')
    await w.core.bridge.invoke('rtc:begin')
    w.host.tamper = (message) => (message.t === 'sdp' ? { ...message, sdp: sdpWith(FP_2) } : message)
    w.host.offer()
    await until(() => phase(w) === 'ended', 'ended')
    expect(ended(w).outcome).toEqual({ kind: 'ended', reason: 'security-error', by: 'local' })
    expect(w.descriptions).toEqual([])
  })

  it('a certificate in use that is not the signed one ends the session and pins nothing', async () => {
    const w = await world()
    await awaitingAuth(w)
    w.host.accept()
    await until(() => phase(w) === 'negotiating', 'negotiating')
    await w.core.bridge.invoke('rtc:begin')
    w.host.offer()
    await until(() => w.descriptions.length === 1, 'the offer')
    await w.core.bridge.invoke('rtc:sendDescription', { type: 'answer', sdp: sdpWith(FP_2) })
    expect(await w.core.bridge.invoke('rtc:verify', { fingerprint: `sha-256 ${FP_2}` })).toEqual({ ok: false })
    expect(ended(w).outcome).toEqual({ kind: 'ended', reason: 'security-error', by: 'local' })
    expect(await w.storage.loadPeers()).toEqual([])
  })

  it('a message only a viewer may send, or a malformed one, is a protocol error', async () => {
    for (const bad of [{ t: 'connect-open', nonceV: 'x', sigV: 'y' }, { t: 'accept', mode: 'root' }, { t: 'auth-start', A: desktopB64u(Buffer.alloc(384, 1)) }]) {
      const w = await world()
      await awaitingAuth(w)
      w.host.send(bad as never)
      await until(() => phase(w) === 'ended', 'ended')
      expect(ended(w).outcome).toEqual({ kind: 'ended', reason: 'protocol-error', by: 'local' })
    }
  })

  it('losing the server before the connection exists ends the attempt', async () => {
    const w = await world()
    await awaitingAuth(w)
    w.online(false)
    await until(() => phase(w) === 'ended', 'ended')
    expect(ended(w).outcome).toEqual({ kind: 'failed', reason: 'server-lost' })
  })
})

describe('password access', () => {
  it('the right password authorises the session; descriptions then carry a MAC the desktop host accepts', async () => {
    const w = await world({ password: 'tres tristes tigres', authModes: 'interactive,password' })
    await awaitingAuth(w)
    await w.core.bridge.invoke('viewer:submitPassword', { password: 'tres tristes tigres', remember: true })
    await until(() => phase(w) === 'negotiating', 'negotiating')
    const state = w.state()
    expect(state.phase === 'negotiating' && state.mode).toBe('password')
    expect(w.host.types()).toEqual(['connect-request', 'connect-open', 'auth-start', 'auth-proof'])
    await w.core.bridge.invoke('rtc:begin')
    w.host.offer()
    await until(() => w.descriptions.length === 1, 'the offer')
    await w.core.bridge.invoke('rtc:sendDescription', { type: 'answer', sdp: sdpWith(FP_2) })
    await until(() => w.host.types().includes('sdp'), 'the answer')
    const answer = w.host.received.find((message) => message.t === 'sdp') as { mac?: string }
    expect(answer.mac).toBeDefined()
    expect(w.host.channel().open(answer as never)).toMatchObject({ ok: true })
    // the phone keeps no password, whatever `remember` said
    expect(JSON.stringify([await w.storage.loadPeers(), await w.storage.loadSettings()])).not.toContain('tigres')
  }, 30_000)

  it('a wrong password comes back as "wrong" with the attempts left, and a second try can succeed', async () => {
    const w = await world({ password: 'tres tristes tigres' })
    await awaitingAuth(w)
    await w.core.bridge.invoke('viewer:submitPassword', { password: 'tres tristes tigre', remember: false })
    await until(() => phase(w) === 'awaiting-auth' && (w.state() as { password: { status: string } }).password.status === 'wrong', 'wrong password')
    expect((w.state() as { password: { attemptsLeft: number } }).password.attemptsLeft).toBe(4)
    await w.core.bridge.invoke('viewer:submitPassword', { password: 'tres tristes tigres', remember: false })
    await until(() => phase(w) === 'negotiating', 'negotiating')
  }, 30_000)

  it('a session MAC made with another key is refused by the phone', async () => {
    const w = await world({ password: 'tres tristes tigres' })
    await awaitingAuth(w)
    await w.core.bridge.invoke('viewer:submitPassword', { password: 'tres tristes tigres', remember: false })
    await until(() => phase(w) === 'negotiating', 'negotiating')
    await w.core.bridge.invoke('rtc:begin')
    w.host.sessionKey = Buffer.alloc(32, 9)
    w.host.offer()
    await until(() => phase(w) === 'ended', 'ended')
    expect(ended(w).outcome).toEqual({ kind: 'ended', reason: 'security-error', by: 'local' })
  }, 30_000)
})

describe('identity and storage', () => {
  it('the identity is created once, is not extractable, and is the same after a restart', async () => {
    const storage = createMemoryStorage({ settings: { serverUrl: `ws://${SERVER}/ws` } })
    const first = await world({}, storage)
    const stored = await storage.loadIdentity()
    expect(stored?.privateKey.extractable).toBe(false)
    const second = await world({}, storage)
    expect(second.core.home.get().fingerprint).toBe(first.core.home.get().fingerprint)
    expect(first.core.home.get().fingerprint).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/)
  })

  it('files are refused and the device name is cleaned for the wire', async () => {
    const w = await world()
    expect(await w.core.bridge.invoke('files:pick')).toEqual([])
    expect(await w.core.bridge.invoke('files:openRead', { sessionId: 'x', path: '/etc/passwd' } as never)).toMatchObject({ ok: false })
    expect(wireDeviceName('  Android\u0000 · Pixel\u202e 8  ')).toBe('Android · Pixel 8')
    expect(wireDeviceName('x'.repeat(200)).length).toBe(64)
  })
})
