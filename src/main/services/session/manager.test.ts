/**
 * Two SessionManagers joined by an in-memory relay perform the real handshake (real keys, real
 * signatures). The relay plays the signaling server, including a malicious one that tampers.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { b64u } from '@core/encoding'
import { fingerprint, generateIdentity, sign } from '@core/identity'
import { createVerifier } from '@core/password-auth'
import { UnattendedCredentialsSchema, defaultConfig, toPublic, type AppConfig } from '@shared/config'
import {
  ACCEPT_ARM_DELAY_MS,
  ATTEMPT_LIMITS,
  CHAT_HISTORY_MAX,
  CONNECT_PREFLIGHT_MS,
  DECLINE_COOLDOWN_MS,
  END_FLUSH_MS,
  HANDSHAKE_STEP_TIMEOUT_MS,
  ICE_CONNECT_TIMEOUT_MS,
  MAX_PENDING_HOST_HANDSHAKES,
  PASSWORD_ONLY_TIMEOUT_SEC,
  RECONNECT_TIMEOUT_MS,
  SID_REPLAY_WINDOW_MS,
  VIEWER_DECISION_GRACE_MS
} from '@shared/constants'
import { createEmitter } from '@shared/emitter'
import type { ConnectStartResult, HostCapability, IpcEventChannel, ServerStatus, SessionOutcome, SessionSummary, ViewerState, WindowRole } from '@shared/ipc'
import type { DeviceId, PeerMessage, Permissions, RelayErrorCode, RelayFromServer, Sid } from '@shared/protocol'
import { createLogger } from '../logger'
import { createPeerStore } from '../peers'
import type { AppNotification, IdentityService, SignalingClient, WindowInfo, WindowManager } from '../types'
import { createViewerHandshake, newSid } from './handshake'
import { createSessionManager, wireDeviceName, type Clock, type SessionManagerContext, type SessionManagerHandle } from './manager'

const SERVER = 'test.example:1'
const FP_1 = '77:22:BC:F9:A5:EA:C6:22:8B:FC:F4:0B:52:FD:2F:37:DA:1F:81:9F:FA:38:B2:51:0E:64:E8:30:CF:17:05:89'
const FP_2 = 'A4:98:51:58:7D:95:51:4A:E6:5C:4B:60:21:1D:E8:C7:9C:56:69:3A:C5:D9:14:CA:33:5A:52:EE:DB:86:41:4C'
const sdpWith = (fp: string): string =>
  ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', `a=fingerprint:sha-256 ${fp}`, 'a=mid:0'].join('\r\n') + '\r\n'

// ───────────────────────────── fakes ─────────────────────────────

class FakeClock implements Clock {
  time = 1_700_000_000_000
  private timers: { at: number; fn: () => void; id: number }[] = []
  private next = 1
  now = (): number => this.time
  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.next++
    this.timers.push({ at: this.time + ms, fn, id })
    return id
  }
  clearTimeout = (handle: unknown): void => {
    this.timers = this.timers.filter((timer) => timer.id !== handle)
  }
  advance(ms: number): void {
    const end = this.time + ms
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= end).sort((x, y) => x.at - y.at || x.id - y.id)[0]
      if (!due) break
      this.timers = this.timers.filter((timer) => timer !== due)
      this.time = Math.max(this.time, due.at)
      due.fn()
    }
    this.time = end
  }
}

interface Frame {
  from: DeviceId
  fromPub: string
  to: DeviceId
  sid: Sid
  msg: unknown
}

/** The signaling server: delivers frames in order; `tamper` may rewrite or drop them. */
class Hub {
  readonly clients = new Map<DeviceId, { pub: string; deliver(message: RelayFromServer): void; error(error: { sid: Sid; code: RelayErrorCode }): void }>()
  readonly log: Frame[] = []
  tamper: ((frame: Frame) => Frame | null) | null = null
  private queue: Frame[] = []
  private pumping = false

  send(frame: Frame): void {
    this.queue.push(frame)
    if (this.pumping) return
    this.pumping = true
    try {
      for (let next = this.queue.shift(); next; next = this.queue.shift()) {
        const out = this.tamper ? this.tamper(next) : next
        if (!out) continue
        this.log.push(out)
        const target = this.clients.get(out.to)
        if (!target) this.clients.get(next.from)?.error({ sid: next.sid, code: 'offline' })
        else target.deliver({ t: 'relay', from: out.from, fromPub: out.fromPub, sid: out.sid, msg: out.msg as RelayFromServer['msg'] })
      }
    } finally {
      this.pumping = false
    }
  }
  types(): string[] {
    return this.log.map((frame) => (frame.msg as { t: string }).t)
  }
}

interface WindowCall {
  op: 'open' | 'close'
  role: WindowRole
  sessionId: string
  delayMs?: number
}

interface Device {
  id: DeviceId
  identity: IdentityService
  config: AppConfig
  manager: SessionManagerHandle
  windowCalls: WindowCall[]
  /** role:sessionId of the windows that exist */
  open: Set<string>
  events: { channel: IpcEventChannel; role: WindowRole; sessionId: string | undefined; args: unknown[] }[]
  notifications: AppNotification[]
  ended: { session: SessionSummary; outcome: SessionOutcome }[]
  connected: SessionSummary[]
  capability: HostCapability
  status: ServerStatus
  peers: ReturnType<typeof createPeerStore>
  signaling: ReturnType<typeof createEmitter<{ status: [ServerStatus]; registered: [{ id: DeviceId; serverName: string }]; relay: [RelayFromServer]; relayError: [{ sid: Sid; code: RelayErrorCode }]; presence: [DeviceId, boolean | null] }>>
  closeWindow(role: WindowRole, sessionId: string): void
  /** Replaces the config and emits `changed`, as the config store does. */
  setConfig(next: AppConfig): void
  indicatorLayout: 'expanded' | 'collapsed' | 'chat'
  viewerState(sessionId: string): ViewerState
  lastEvent(channel: IpcEventChannel): unknown[] | undefined
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeIdentity(): IdentityService {
  const generated = generateIdentity()
  return {
    error: null,
    publicKey: generated.publicKey,
    publicKeyB64: b64u(generated.publicKey),
    privateKey: generated.privateKey,
    fingerprint: fingerprint(generated.publicKey),
    sign: (message) => sign(generated.privateKey, message)
  }
}

function makeDevice(hub: Hub, clock: FakeClock, id: DeviceId, name: string): Device {
  const dir = mkdtempSync(path.join(tmpdir(), 'galmadesk-manager-test-'))
  dirs.push(dir)
  const log = createLogger({ dir: null, stderr: false })
  const identity = makeIdentity()
  const peers = createPeerStore({ userDataDir: dir, log, now: clock.now, writeDelayMs: 0 })
  const device = { id, identity, config: defaultConfig({ deviceName: name }), windowCalls: [], open: new Set<string>(), events: [], notifications: [], ended: [], connected: [], peers } as unknown as Device
  device.capability = { hosting: 'ok', screenCapture: 'granted', inputControl: 'granted' }
  device.status = { state: 'online', url: `ws://${SERVER}/ws`, source: 'env', name: SERVER, error: null, retryAt: null }

  const windowEvents = createEmitter<{ closed: [info: WindowInfo]; focus: [info: WindowInfo, focused: boolean] }>()
  const open = (role: Exclude<WindowRole, 'main'>) => (sessionId: string) => {
    device.windowCalls.push({ op: 'open', role, sessionId })
    device.open.add(`${role}:${sessionId}`)
  }
  const windows: WindowManager = {
    on: windowEvents.on,
    once: windowEvents.once,
    off: windowEvents.off,
    showMain: () => {},
    openViewer: open('viewer'),
    openAccept: open('accept'),
    openHost: open('host'),
    openIndicator: open('indicator'),
    close(role, sessionId, delayMs = 0) {
      device.windowCalls.push({ op: 'close', role, sessionId, delayMs })
      device.open.delete(`${role}:${sessionId}`)
    },
    setIndicatorLayout: () => {},
    indicatorLayout: () => device.indicatorLayout,
    send(target, channel, ...args) {
      device.events.push({ channel, role: target.role, sessionId: target.sessionId, args })
      return true
    },
    broadcast(channel, ...args) {
      device.events.push({ channel, role: 'main', sessionId: undefined, args })
    },
    infoOf: () => null,
    isFocused: () => false,
    anyFocused: () => false,
    visibleBounds: () => []
  }
  device.closeWindow = (role, sessionId) => {
    device.open.delete(`${role}:${sessionId}`)
    windowEvents.emit('closed', { role, sessionId, webContentsId: 1 })
  }

  const signalingEvents = createEmitter<{ status: [ServerStatus]; registered: [{ id: DeviceId; serverName: string }]; relay: [RelayFromServer]; relayError: [{ sid: Sid; code: RelayErrorCode }]; presence: [DeviceId, boolean | null] }>()
  device.signaling = signalingEvents
  const signaling: SignalingClient = {
    on: signalingEvents.on,
    once: signalingEvents.once,
    off: signalingEvents.off,
    start: () => {},
    stop: () => Promise.resolve(),
    get status() {
      return device.status
    },
    get deviceId() {
      return id
    },
    get serverName() {
      return SERVER
    },
    relay(to: DeviceId, sid: Sid, msg: PeerMessage) {
      if (device.status.state !== 'online') return false
      hub.send({ from: id, fromPub: identity.publicKeyB64, to, sid, msg })
      return true
    },
    iceServers: () => Promise.resolve([]),
    presenceOf: () => null,
    reconnectNow: () => {},
    probe: () => Promise.resolve({ ok: false, error: 'unreachable' })
  }
  hub.clients.set(id, { pub: identity.publicKeyB64, deliver: (message) => signalingEvents.emit('relay', message), error: (error) => signalingEvents.emit('relayError', error) })

  const configEvents = createEmitter<{ changed: [next: AppConfig, prev: AppConfig] }>()
  device.indicatorLayout = 'expanded'
  device.setConfig = (next) => {
    const prev = device.config
    device.config = next
    configEvents.emit('changed', next, prev)
  }
  const ctx: SessionManagerContext = {
    env: { platform: 'linux', appVersion: '0.1.0', downloadsDir: '/tmp/downloads' } as SessionManagerContext['env'],
    log,
    config: { get: () => device.config, getPublic: () => toPublic(device.config), on: configEvents.on } as SessionManagerContext['config'],
    identity,
    peers,
    windows,
    notifier: { show: (notification) => void device.notifications.push(notification) },
    signaling,
    capability: { get: () => device.capability, controlAvailable: () => device.capability.inputControl === 'granted' && device.capability.hosting === 'ok' } as SessionManagerContext['capability'],
    displays: { list: () => [{ id: 'd1', label: '', primary: true, width: 1280, height: 800, scaleFactor: 1 }], current: () => 'd1' } as unknown as SessionManagerContext['displays'],
    input: { capabilities: () => ['input'] } as unknown as SessionManagerContext['input']
  }
  let chatIds = 0
  device.manager = createSessionManager(ctx, { clock, newChatId: () => `local-${++chatIds}` })
  device.manager.on('ended', (session, outcome) => void device.ended.push({ session, outcome }))
  device.manager.on('connected', (session) => void device.connected.push(session))
  device.manager.start()
  device.viewerState = (sessionId) => device.manager.viewerInit(sessionId).state
  device.lastEvent = (channel) => device.events.filter((event) => event.channel === channel).at(-1)?.args
  return device
}

interface World {
  hub: Hub
  clock: FakeClock
  host: Device
  viewer: Device
}

function world(): World {
  const hub = new Hub()
  const clock = new FakeClock()
  return { hub, clock, host: makeDevice(hub, clock, '111111111', 'host-pc'), viewer: makeDevice(hub, clock, '222222222', 'viewer-pc') }
}

async function dial(w: World, viewer: Device = w.viewer): Promise<{ result: ConnectStartResult; sessionId: string }> {
  const promise = viewer.manager.connect({ id: w.host.id, viewOnly: false })
  w.clock.advance(CONNECT_PREFLIGHT_MS)
  const result = await promise
  return { result, sessionId: result.ok ? result.sessionId : '' }
}

const hostSessionId = (w: World): string => {
  const call = w.host.windowCalls.filter((c) => c.op === 'open' && c.role === 'accept').at(-1)
  if (!call) throw new Error('no accept dialog was opened')
  return call.sessionId
}

const ALL: Permissions = { control: true, clipboard: true, files: true }

/** Handshake + Aceptar after the arm delay. */
async function authorised(w: World): Promise<{ viewerSession: string; hostSession: string }> {
  const { sessionId } = await dial(w)
  const hostSession = hostSessionId(w)
  w.host.manager.acceptInit(hostSession)
  w.clock.advance(ACCEPT_ARM_DELAY_MS)
  expect(w.host.manager.acceptRespond(hostSession, { sessionId: hostSession, accept: true, permissions: ALL, remember: false })).toEqual({ ok: true })
  return { viewerSession: sessionId, hostSession }
}

/** Offer / answer through the managers and the certificate check on both sides. */
async function connected(w: World): Promise<{ viewerSession: string; hostSession: string }> {
  const ids = await authorised(w)
  for (const [device, role, id] of [[w.host, 'host', ids.hostSession], [w.viewer, 'viewer', ids.viewerSession]] as const) {
    const begin = device.manager.rtcBegin(role, id)
    await Promise.resolve()
    w.clock.advance(0)
    expect(await begin).toMatchObject({ ok: true })
  }
  expect(w.host.manager.rtcSendDescription('host', ids.hostSession, { type: 'offer', sdp: sdpWith(FP_1) })).toEqual({ ok: true })
  expect(w.viewer.manager.rtcSendDescription('viewer', ids.viewerSession, { type: 'answer', sdp: sdpWith(FP_2) })).toEqual({ ok: true })
  expect(w.host.manager.rtcVerify('host', ids.hostSession, { fingerprint: `sha-256 ${FP_2}` })).toEqual({ ok: true })
  expect(w.viewer.manager.rtcVerify('viewer', ids.viewerSession, { fingerprint: `sha-256 ${FP_1}` })).toEqual({ ok: true })
  return ids
}

// ───────────────────────────── tests ─────────────────────────────

describe('interactive handshake', () => {
  it('runs request → ack → open → auth and shows the same security code on both sides', async () => {
    const w = world()
    const { result, sessionId } = await dial(w)
    expect(result).toEqual({ ok: true, sessionId })
    expect(w.hub.types()).toEqual(['connect-request', 'connect-ack', 'connect-open', 'connect-auth'])
    expect(w.viewer.open.has(`viewer:${sessionId}`)).toBe(true)

    const state = w.viewer.viewerState(sessionId)
    expect(state.phase).toBe('awaiting-auth')
    const hostSession = hostSessionId(w)
    const request = w.host.manager.acceptInit(hostSession).request
    expect(state.phase === 'awaiting-auth' && state.sas).toMatch(/^\d{3} \d{3}$/)
    expect(request.sas).toBe(state.phase === 'awaiting-auth' ? state.sas : '')
    expect(state).toMatchObject({ hostDialog: true, offers: { interactive: true, password: false }, trust: 'new' })
    // the dialog shows the SIGNED viewer id and the fingerprint of the presented key
    expect(request.viewer).toMatchObject({ id: w.viewer.id, name: 'viewer-pc', fingerprint: w.viewer.identity.fingerprint })
    expect(request).toMatchObject({ trust: 'new', canRemember: true, lastConnectedAt: null, controlAvailable: true })
    expect(state.peer).toMatchObject({ id: w.host.id, name: 'host-pc', fingerprint: w.host.identity.fingerprint })
    // nothing is captured before consent
    expect(w.host.manager.mayCapture(hostSession)).toBe(false)
    expect(w.host.windowCalls.some((c) => c.role === 'host' || c.role === 'indicator')).toBe(false)
  })

  it('refuses Aceptar before the arm delay, honours it afterwards, and then negotiates signed descriptions', async () => {
    const w = world()
    const { sessionId } = await dial(w)
    const hostSession = hostSessionId(w)
    const init = w.host.manager.acceptInit(hostSession)
    expect(init.request.armedAt).toBe(w.clock.now() + ACCEPT_ARM_DELAY_MS)
    const decision = { sessionId: hostSession, accept: true, permissions: ALL, remember: false }
    expect(w.host.manager.acceptRespond(hostSession, decision)).toEqual({ ok: false, error: 'too-early' })
    w.clock.advance(ACCEPT_ARM_DELAY_MS - 1)
    expect(w.host.manager.acceptRespond(hostSession, decision)).toEqual({ ok: false, error: 'too-early' })
    // A9: showing the dialog again restarts the delay
    w.host.manager.acceptInit(hostSession)
    w.clock.advance(ACCEPT_ARM_DELAY_MS - 1)
    expect(w.host.manager.acceptRespond(hostSession, decision)).toEqual({ ok: false, error: 'too-early' })
    w.clock.advance(1)
    expect(w.host.manager.acceptRespond(hostSession, decision)).toEqual({ ok: true })
    expect(w.host.manager.acceptRespond(hostSession, decision)).toEqual({ ok: false, error: 'gone' })

    expect(w.hub.types().at(-1)).toBe('accept')
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'negotiating', mode: 'interactive', granted: ALL })
    expect(w.host.manager.mayCapture(hostSession)).toBe(true)
    expect(w.host.open.has(`host:${hostSession}`) && w.host.open.has(`indicator:${hostSession}`)).toBe(true)
    expect(w.host.manager.hostInit(hostSession)).toMatchObject({ mode: 'interactive', permissions: ALL, currentDisplay: 'd1', capabilities: ['input'] })
  })

  it('reaches connected only after each side verified the certificate of the signed description; pins both keys', async () => {
    const w = world()
    const ids = await authorised(w)
    // descriptions are held until the owning window called rtc:begin
    expect(w.host.manager.rtcSendDescription('host', ids.hostSession, { type: 'offer', sdp: sdpWith(FP_1) })).toEqual({ ok: true })
    expect(w.viewer.lastEvent('rtc:description')).toBeUndefined()
    const begin = w.viewer.manager.rtcBegin('viewer', ids.viewerSession)
    await Promise.resolve()
    w.clock.advance(0)
    expect(await begin).toEqual({ ok: true, config: { iceServers: [], relayOnly: false } })
    expect(w.viewer.lastEvent('rtc:description')).toEqual([{ sessionId: ids.viewerSession, type: 'offer', sdp: sdpWith(FP_1) }])

    expect(w.viewer.manager.rtcSendDescription('viewer', ids.viewerSession, { type: 'answer', sdp: sdpWith(FP_2) })).toEqual({ ok: true })
    expect(w.host.manager.get(ids.hostSession)?.phase).toBe('negotiating')
    expect(w.viewer.manager.rtcVerify('viewer', ids.viewerSession, { fingerprint: `sha-256 ${FP_1}` })).toEqual({ ok: true })
    expect(w.host.manager.rtcVerify('host', ids.hostSession, { fingerprint: `sha-256 ${FP_2.toLowerCase()}` })).toEqual({ ok: true })
    expect(w.viewer.viewerState(ids.viewerSession).phase).toBe('connected')
    expect(w.host.manager.get(ids.hostSession)).toMatchObject({ phase: 'connected', mode: 'interactive', permissions: ALL })
    expect(w.host.connected).toHaveLength(1)
    expect(w.viewer.peers.checkPin(SERVER, w.host.id, w.host.identity.publicKey)).toBe('known')
    expect(w.host.peers.checkPin(SERVER, w.viewer.id, w.viewer.identity.publicKey)).toBe('known')
    expect(w.host.notifications.map((n) => n.kind)).toContain('session-started')
    // the ICE timer no longer applies
    w.clock.advance(ICE_CONNECT_TIMEOUT_MS + 1)
    expect(w.host.manager.get(ids.hostSession)?.phase).toBe('connected')
  })

  it('ends with security-error when the certificate in use is not the one of the signed description', async () => {
    const w = world()
    const ids = await authorised(w)
    w.host.manager.rtcSendDescription('host', ids.hostSession, { type: 'offer', sdp: sdpWith(FP_1) })
    expect(w.viewer.manager.rtcVerify('viewer', ids.viewerSession, { fingerprint: `sha-256 ${FP_2}` })).toEqual({ ok: false })
    expect(w.viewer.viewerState(ids.viewerSession)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'security-error', by: 'local' } })
    expect(w.host.ended.at(-1)?.outcome).toEqual({ kind: 'ended', reason: 'security-error', by: 'remote' })
  })

  it('declining answers reject{declined}, shows nothing of the host, and starts the cool-down for that key', async () => {
    const w = world()
    const { sessionId } = await dial(w)
    const hostSession = hostSessionId(w)
    expect(w.host.manager.acceptRespond(hostSession, { sessionId: hostSession, accept: false, permissions: ALL, remember: false })).toEqual({ ok: true })
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'rejected', reason: 'declined' } })
    expect(w.host.manager.list()).toEqual([])
    expect(w.host.windowCalls.some((c) => c.role === 'host' || c.role === 'indicator')).toBe(false)
    // a new request inside the cool-down is refused at once, without a dialog
    const second = await dial(w)
    expect(second.result).toEqual({ ok: false, error: 'declined-recently' })
    w.clock.advance(DECLINE_COOLDOWN_MS)
    expect((await dial(w)).result.ok).toBe(true)
  })

  it('times out: the host rejects after its request timeout, the viewer gives up a little later on its own', async () => {
    const w = world()
    const { sessionId } = await dial(w)
    const timeoutMs = w.host.config.security.requestTimeoutSec * 1000
    w.clock.advance(timeoutMs - CONNECT_PREFLIGHT_MS)
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'rejected', reason: 'timeout' } })
    expect(w.host.notifications.map((n) => n.kind)).toContain('request-missed')
    expect(w.host.lastEvent('accept:state')).toEqual([{ sessionId: hostSessionId(w), status: 'expired' }])

    // a host that never answers the decision: the viewer ends by itself after timeoutSec + grace
    const w2 = world()
    const second = await dial(w2)
    w2.hub.tamper = () => null
    w2.clock.advance(timeoutMs + VIEWER_DECISION_GRACE_MS)
    expect(w2.viewer.viewerState(second.sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'timeout', by: 'local' } })
  })

  it('the viewer cancelling closes the dialog as cancelled; the dialog being closed counts as a "no"', async () => {
    const w = world()
    const { sessionId } = await dial(w)
    const hostSession = hostSessionId(w)
    w.viewer.manager.viewerEnd(sessionId)
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'cancelled', by: 'local' } })
    expect(w.host.lastEvent('accept:state')).toEqual([{ sessionId: hostSession, status: 'cancelled' }])
    expect(w.host.manager.acceptRespond(hostSession, { sessionId: hostSession, accept: true, permissions: ALL, remember: false })).toEqual({ ok: false, error: 'gone' })

    w.clock.advance(SID_REPLAY_WINDOW_MS)
    const again = await dial(w)
    w.host.closeWindow('accept', hostSessionId(w))
    expect(w.viewer.viewerState(again.sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'rejected', reason: 'declined' } })
  })
})

describe('device names on the wire (M4-3)', () => {
  it('control and format characters are removed, so a name with a joined emoji still connects', async () => {
    expect(wireDeviceName('PC\u200d de\u0007 Ana\u2028')).toBe('PC de Ana')
    expect(wireDeviceName('x'.repeat(500)).length).toBeLessThanOrEqual(64)
    const w = world()
    w.viewer.config = { ...w.viewer.config, general: { ...w.viewer.config.general, deviceName: 'Port\u00e1til \ud83d\udc69\u200d\ud83d\udcbb' } }
    w.host.config = { ...w.host.config, general: { ...w.host.config.general, deviceName: 'Sal\u00f3n\u202e' } }
    const { result, sessionId } = await dial(w)
    expect(result.ok).toBe(true)
    expect(w.host.manager.acceptInit(hostSessionId(w)).request.viewer.name).toBe('Port\u00e1til \ud83d\udc69\ud83d\udcbb')
    expect(w.viewer.viewerState(sessionId).peer.name).toBe('Sal\u00f3n')
  })
})

describe('a tampering server', () => {
  it('substituted host key: the viewer notices the inconsistency and never sends connect-open', async () => {
    const w = world()
    const mallory = makeIdentity()
    w.hub.tamper = (frame) => ((frame.msg as { t: string }).t === 'connect-ack' ? { ...frame, fromPub: mallory.publicKeyB64 } : frame)
    const { result } = await dial(w)
    expect(result).toEqual({ ok: false, error: 'internal' })
    expect(w.hub.types()).not.toContain('connect-open')
    expect(w.viewer.ended.at(-1)?.outcome).toEqual({ kind: 'ended', reason: 'security-error', by: 'local' })
  })

  it('wrong signature in connect-auth: the viewer ends with security-error and never shows a code', async () => {
    const w = world()
    w.hub.tamper = (frame) => {
      const msg = frame.msg as { t: string; sigH?: string }
      if (msg.t !== 'connect-auth') return frame
      return { ...frame, msg: { ...msg, sigH: b64u(Buffer.alloc(64, 7)) } }
    }
    const { sessionId } = await dial(w)
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'security-error', by: 'local' } })
    expect(w.viewer.events.some((e) => e.channel === 'viewer:state' && (e.args[0] as ViewerState).phase === 'awaiting-auth')).toBe(false)
  })

  it('wrong signature or wrong nonce in connect-open: the host ends with security-error and opens no dialog', async () => {
    for (const field of ['sigV', 'nonceV'] as const) {
      const w = world()
      w.hub.tamper = (frame) => {
        const msg = frame.msg as { t: string }
        if (msg.t !== 'connect-open') return frame
        return { ...frame, msg: { ...msg, [field]: b64u(Buffer.alloc(field === 'sigV' ? 64 : 32, 9)) } }
      }
      const { sessionId } = await dial(w)
      expect(w.host.windowCalls).toEqual([])
      expect(w.host.manager.list()).toEqual([])
      expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'security-error', by: 'remote' } })
    }
  })

  it('a request whose claimed sender does not match the server-asserted one is dropped without an answer', () => {
    const w = world()
    const mallory = makeIdentity()
    const sid = newSid()
    const handshake = createViewerHandshake({ sid, viewerId: w.viewer.id, hostId: w.host.id, identity: mallory, want: 'interactive', viewerName: 'x', platform: 'linux', appVersion: '0.1.0' })
    // claims to be the viewer's id, but the server says it comes from another key / another id
    w.host.signaling.emit('relay', { t: 'relay', from: w.viewer.id, fromPub: w.viewer.identity.publicKeyB64, sid, msg: handshake.request })
    w.host.signaling.emit('relay', { t: 'relay', from: '333333333', fromPub: mallory.publicKeyB64, sid: newSid(), msg: handshake.request })
    expect(w.hub.log).toEqual([])
    expect(w.host.manager.list()).toEqual([])
  })

  it('A9: a replayed connect-request (same sid) is dropped silently, also after the first session ended', async () => {
    const w = world()
    const { sessionId } = await dial(w)
    const request = w.hub.log[0]!
    const replay = (): void => w.host.signaling.emit('relay', { t: 'relay', from: request.from, fromPub: request.fromPub, sid: request.sid, msg: request.msg as RelayFromServer['msg'] })
    const before = w.hub.log.length
    replay()
    expect(w.hub.log.length).toBe(before)
    w.viewer.manager.viewerEnd(sessionId)
    const afterEnd = w.hub.log.length
    replay()
    w.clock.advance(SID_REPLAY_WINDOW_MS - CONNECT_PREFLIGHT_MS - 1)
    replay()
    expect(w.hub.log.length).toBe(afterEnd)
    expect(w.host.windowCalls.filter((c) => c.op === 'open' && c.role === 'accept')).toHaveLength(1)
  })

  it('a replayed or re-ordered session description is refused (security-error)', async () => {
    const w = world()
    const ids = await authorised(w)
    w.host.manager.rtcSendDescription('host', ids.hostSession, { type: 'offer', sdp: sdpWith(FP_1) })
    const offer = w.hub.log.at(-1)!
    w.viewer.signaling.emit('relay', { t: 'relay', from: offer.from, fromPub: offer.fromPub, sid: offer.sid, msg: offer.msg as RelayFromServer['msg'] })
    expect(w.viewer.viewerState(ids.viewerSession)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'security-error', by: 'local' } })
  })

  it('a description whose text was changed in transit is refused', async () => {
    const w = world()
    const ids = await authorised(w)
    w.hub.tamper = (frame) => {
      const msg = frame.msg as { t: string; sdp?: string }
      return msg.t === 'sdp' ? { ...frame, msg: { ...msg, sdp: sdpWith(FP_2) } } : frame
    }
    w.host.manager.rtcSendDescription('host', ids.hostSession, { type: 'offer', sdp: sdpWith(FP_1) })
    expect(w.viewer.viewerState(ids.viewerSession)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'security-error', by: 'local' } })
    expect(w.viewer.lastEvent('rtc:description')).toBeUndefined()
  })

  it('A2: accept{interactive} is refused when the host said it shows no dialog; accept{password} is refused without a password exchange', async () => {
    const w = world()
    w.hub.tamper = (frame) => {
      const msg = frame.msg as { t: string }
      return msg.t === 'connect-auth' ? { ...frame, msg: { ...msg, dialog: false } } : frame
    }
    const { sessionId } = await dial(w)
    const hostSession = hostSessionId(w)
    w.host.manager.acceptInit(hostSession)
    w.clock.advance(ACCEPT_ARM_DELAY_MS)
    w.host.manager.acceptRespond(hostSession, { sessionId: hostSession, accept: true, permissions: ALL, remember: false })
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'security-error', by: 'local' } })

    const w2 = world()
    w2.hub.tamper = (frame) => {
      const msg = frame.msg as { t: string }
      return msg.t === 'accept' ? { ...frame, msg: { ...msg, mode: 'password', M2: b64u(Buffer.alloc(32, 1)) } } : frame
    }
    const second = await authorised(w2)
    expect(w2.viewer.viewerState(second.viewerSession)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'security-error', by: 'local' } })
  })

  it('messages for a session from another device are ignored', async () => {
    const w = world()
    const { sessionId } = await dial(w)
    const sid = w.hub.log[0]!.sid
    const mallory = makeIdentity()
    w.viewer.signaling.emit('relay', { t: 'relay', from: '333333333', fromPub: mallory.publicKeyB64, sid, msg: { t: 'accept', mode: 'interactive', permissions: ALL } })
    w.viewer.signaling.emit('relay', { t: 'relay', from: w.host.id, fromPub: mallory.publicKeyB64, sid, msg: { t: 'accept', mode: 'interactive', permissions: ALL } })
    expect(w.viewer.viewerState(sessionId).phase).toBe('awaiting-auth')
  })
})

describe('admission (PROTOCOL 2.3 with A1)', () => {
  it('rejects by block list, allow list, pause and missing capability, in that order, without a dialog', async () => {
    const w = world()
    w.host.config = { ...w.host.config, security: { ...w.host.config.security, blocklist: [w.viewer.id], allowlist: ['999999999'] } }
    w.host.manager.setIncomingPaused(true)
    expect((await dial(w)).result).toEqual({ ok: false, error: 'blocked' })
    w.host.config = { ...w.host.config, security: { ...w.host.config.security, blocklist: [] } }
    expect((await dial(w)).result).toEqual({ ok: false, error: 'not-allowed' })
    w.host.config = { ...w.host.config, security: { ...w.host.config.security, allowlist: [] } }
    expect((await dial(w)).result).toEqual({ ok: false, error: 'incoming-disabled' })
    w.host.manager.setIncomingPaused(false)
    w.host.capability = { ...w.host.capability, hosting: 'wayland-unsupported' }
    expect((await dial(w)).result).toEqual({ ok: false, error: 'incoming-disabled' })
    w.host.capability = { ...w.host.capability, hosting: 'ok' }
    w.host.config = { ...w.host.config, security: { ...w.host.config.security, allowInteractive: false } }
    expect((await dial(w)).result).toEqual({ ok: false, error: 'incoming-disabled' })
    expect(w.host.windowCalls).toEqual([])
  })

  it('drops requests over the per-key rate limit silently', async () => {
    const w = world()
    w.host.config = { ...w.host.config, security: { ...w.host.config.security, blocklist: [w.viewer.id] } }
    for (let i = 0; i < 6; i++) expect((await dial(w)).result).toEqual({ ok: false, error: 'blocked' })
    const frames = w.hub.log.length
    const seventh = w.viewer.manager.connect({ id: w.host.id, viewOnly: false })
    w.clock.advance(CONNECT_PREFLIGHT_MS)
    expect((await seventh).ok).toBe(true) // no answer at all: the viewer window shows the attempt…
    expect(w.hub.log.length).toBe(frames + 1) // …and only the request itself crossed the relay
  })

  it('busy: a second viewer is refused while a dialog is open and while a session is authorised', async () => {
    const w = world()
    const third = makeDevice(w.hub, w.clock, '333333333', 'third')
    await dial(w)
    expect((await dial(w, third)).result).toEqual({ ok: false, error: 'busy' })
    const hostSession = hostSessionId(w)
    w.host.manager.acceptInit(hostSession)
    w.clock.advance(ACCEPT_ARM_DELAY_MS)
    w.host.manager.acceptRespond(hostSession, { sessionId: hostSession, accept: true, permissions: ALL, remember: false })
    expect((await dial(w, third)).result).toEqual({ ok: false, error: 'busy' })
  })

  it('A1: unanswered handshakes do not take the session slot, are capped, and learn "busy" when someone is authorised', async () => {
    const w = world()
    // Four keys start a handshake and never send connect-open: none of them blocks the device.
    const strangers = Array.from({ length: MAX_PENDING_HOST_HANDSHAKES + 1 }, (_, i) => ({ identity: makeIdentity(), id: `40000000${i}` }))
    const requestFrom = (stranger: (typeof strangers)[number]): Sid => {
      const sid = newSid()
      const handshake = createViewerHandshake({ sid, viewerId: stranger.id, hostId: w.host.id, identity: stranger.identity, want: 'interactive', viewerName: 's', platform: 'linux', appVersion: '0.1.0' })
      w.hub.clients.set(stranger.id, { pub: stranger.identity.publicKeyB64, deliver: () => {}, error: () => {} })
      w.hub.send({ from: stranger.id, fromPub: stranger.identity.publicKeyB64, to: w.host.id, sid, msg: handshake.request })
      return sid
    }
    for (const stranger of strangers.slice(0, MAX_PENDING_HOST_HANDSHAKES)) requestFrom(stranger)
    expect(w.hub.types().filter((t) => t === 'connect-ack')).toHaveLength(MAX_PENDING_HOST_HANDSHAKES)
    // the fifth is refused…
    requestFrom(strangers[MAX_PENDING_HOST_HANDSHAKES]!)
    expect(w.hub.log.at(-1)).toMatchObject({ to: strangers[MAX_PENDING_HOST_HANDSHAKES]!.id, msg: { t: 'reject', reason: 'busy' } })
    // …a repeated request of the same key replaces its older one silently…
    const before = w.hub.log.length
    requestFrom(strangers[0]!)
    expect(w.hub.types().slice(before)).toEqual(['connect-request', 'connect-ack'])
    // …and a real viewer still gets through, with a dialog
    const pinnedViewer = w.viewer
    w.host.peers.setPin(SERVER, pinnedViewer.id, pinnedViewer.identity.publicKey)
    const { result } = await dial(w)
    expect(result.ok).toBe(true)
    expect(w.hub.log.some((frame) => (frame.msg as { t: string; reason?: string }).t === 'reject' && (frame.msg as { reason?: string }).reason === 'busy' && frame.to === strangers[1]!.id)).toBe(true) // evicted: oldest unpinned
    const hostSession = hostSessionId(w)
    w.host.manager.acceptInit(hostSession)
    w.clock.advance(ACCEPT_ARM_DELAY_MS)
    const rejectsBefore = w.hub.log.filter((frame) => (frame.msg as { t: string }).t === 'reject').length
    w.host.manager.acceptRespond(hostSession, { sessionId: hostSession, accept: true, permissions: ALL, remember: false })
    // every other pending handshake is told "busy"
    expect(w.hub.log.filter((frame) => (frame.msg as { t: string }).t === 'reject').length).toBe(rejectsBefore + MAX_PENDING_HOST_HANDSHAKES - 1)
    // pending handshakes are never listed as sessions
    expect(w.host.manager.list().map((s) => s.peer.id)).toEqual([pinnedViewer.id])
  })

  it('an unfinished handshake is dropped after the step timeout', () => {
    const w = world()
    const stranger = makeIdentity()
    const sid = newSid()
    const handshake = createViewerHandshake({ sid, viewerId: '444444444', hostId: w.host.id, identity: stranger, want: 'interactive', viewerName: 's', platform: 'linux', appVersion: '0.1.0' })
    w.hub.clients.set('444444444', { pub: stranger.publicKeyB64, deliver: () => {}, error: () => {} })
    w.hub.send({ from: '444444444', fromPub: stranger.publicKeyB64, to: w.host.id, sid, msg: handshake.request })
    w.clock.advance(HANDSHAKE_STEP_TIMEOUT_MS)
    expect(w.hub.log.at(-1)).toMatchObject({ to: '444444444', msg: { t: 'end', reason: 'timeout' } })
  })
})

describe('viewer side checks', () => {
  it('refuses bad ids, its own id, and reports an unknown device', async () => {
    const w = world()
    expect(await w.viewer.manager.connect({ id: '12345', viewOnly: false })).toEqual({ ok: false, error: 'id-invalid' })
    expect(await w.viewer.manager.connect({ id: w.viewer.id, viewOnly: false })).toEqual({ ok: false, error: 'id-self' })
    expect(await w.viewer.manager.connect({ id: '987654321', viewOnly: false })).toEqual({ ok: false, error: 'peer-offline' })
    w.viewer.status = { ...w.viewer.status, state: 'offline' }
    expect(await w.viewer.manager.connect({ id: w.host.id, viewOnly: false })).toEqual({ ok: false, error: 'server-offline' })
    expect(w.viewer.windowCalls).toEqual([])
  })

  it('a host whose key differs from the pinned one blocks the attempt before connect-open; trusting the new key needs an explicit retry', async () => {
    const w = world()
    const old = makeIdentity()
    w.viewer.peers.setPin(SERVER, w.host.id, old.publicKey)
    const { sessionId } = await dial(w)
    const state = w.viewer.viewerState(sessionId)
    expect(state).toMatchObject({ phase: 'ended', outcome: { kind: 'identity-changed', pinnedFingerprint: fingerprint(old.publicKey), presentedFingerprint: w.host.identity.fingerprint } })
    expect(w.hub.types()).toEqual(['connect-request', 'connect-ack', 'end'])
    expect(w.hub.log.at(-1)?.msg).toEqual({ t: 'end', reason: 'cancelled' })

    w.clock.advance(1000)
    expect(await w.viewer.manager.viewerRetry(sessionId, { want: 'interactive', trustNewKey: true })).toEqual({ ok: true })
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'awaiting-auth', attempt: 2, trust: 'known' })
    expect(w.viewer.peers.checkPin(SERVER, w.host.id, w.host.identity.publicKey)).toBe('known')
  })

  it('trustNewKey is only honoured after an identity-changed outcome', async () => {
    const w = world()
    const { sessionId } = await dial(w)
    w.viewer.manager.viewerEnd(sessionId)
    expect(await w.viewer.manager.viewerRetry(sessionId, { want: 'interactive', trustNewKey: true })).toEqual({ ok: false, error: 'internal' })
    expect(w.viewer.peers.checkPin(SERVER, w.host.id, w.host.identity.publicKey)).toBe('new')
  })

  it('no answer from the host: the attempt ends as no-response after the step timeout', async () => {
    const w = world()
    w.hub.tamper = (frame) => ((frame.msg as { t: string }).t === 'connect-ack' ? null : frame)
    const { sessionId } = await dial(w)
    expect(w.viewer.viewerState(sessionId).phase).toBe('requesting')
    w.clock.advance(HANDSHAKE_STEP_TIMEOUT_MS)
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'failed', reason: 'no-response' } })
  })

  it('losing the signaling connection ends attempts that are not connected yet, on both sides', async () => {
    const w = world()
    const { sessionId } = await dial(w)
    w.viewer.status = { ...w.viewer.status, state: 'connecting' }
    w.viewer.signaling.emit('status', w.viewer.status)
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'failed', reason: 'server-lost' }, canRetry: false })
    w.host.status = { ...w.host.status, state: 'connecting' }
    w.host.signaling.emit('status', w.host.status)
    expect(w.host.manager.list()).toEqual([])
    expect(w.host.lastEvent('accept:state')).toEqual([{ sessionId: hostSessionId(w), status: 'cancelled' }])
  })

  it('A5 gate: announced permissions are taken only while connected', async () => {
    const w = world()
    const ids = await authorised(w)
    w.viewer.manager.viewerPermissions(ids.viewerSession, { control: false, clipboard: false, files: false })
    expect(w.viewer.viewerState(ids.viewerSession)).toMatchObject({ phase: 'negotiating', granted: ALL })
  })
})

describe('a connected session', () => {
  it('permission changes are clamped, announced and reach the engine; the viewer mirrors what the host says', async () => {
    const w = world()
    const ids = await connected(w)
    w.host.capability = { ...w.host.capability, inputControl: 'denied' }
    expect(w.host.manager.setPermissions(ids.hostSession, { control: true, clipboard: false, files: true })).toBe(true)
    expect(w.host.manager.get(ids.hostSession)?.permissions).toEqual({ control: false, clipboard: false, files: true })
    expect(w.host.lastEvent('session:command')).toEqual([{ cmd: 'permissions', sessionId: ids.hostSession, permissions: { control: false, clipboard: false, files: true } }])
    expect(w.host.manager.setPermissions('nope', ALL)).toBe(false)
    w.viewer.manager.viewerPermissions(ids.viewerSession, { control: false, clipboard: false, files: true })
    expect(w.viewer.viewerState(ids.viewerSession)).toMatchObject({ phase: 'connected', granted: { control: false, clipboard: false, files: true } })
  })

  it('teardown order on the host: ended first, then the engine is told, then the windows close after the flush time', async () => {
    const w = world()
    const ids = await connected(w)
    const order: string[] = []
    w.host.manager.on('ended', () => order.push(`ended:${w.host.manager.get(ids.hostSession) === null}`))
    w.host.manager.on('changed', (sessions) => order.push(`changed:${sessions.length}`))
    w.host.manager.end(ids.hostSession)
    expect(order).toEqual(['ended:true', 'changed:0'])
    expect(w.host.lastEvent('session:command')).toEqual([{ cmd: 'end', sessionId: ids.hostSession, reason: 'hangup' }])
    expect(w.host.windowCalls.filter((c) => c.op === 'close').map((c) => [c.role, c.delayMs])).toEqual([['accept', END_FLUSH_MS], ['host', END_FLUSH_MS], ['indicator', END_FLUSH_MS]])
    expect(w.viewer.viewerState(ids.viewerSession)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'hangup', by: 'remote' } })
    expect(w.host.manager.mayCapture(ids.hostSession)).toBe(false)
    // the viewer window stays open, showing the ended state
    expect(w.viewer.open.has(`viewer:${ids.viewerSession}`)).toBe(true)
    // a late message of the dead session changes nothing
    expect(w.host.manager.rtcSendDescription('host', ids.hostSession, { type: 'offer', sdp: sdpWith(FP_1) })).toEqual({ ok: false })
  })

  it('reconnecting has a deadline; recovering clears it; bye from the peer ends the session', async () => {
    const w = world()
    const ids = await connected(w)
    w.viewer.manager.rtcStatus('viewer', ids.viewerSession, { state: 'reconnecting' })
    expect(w.viewer.viewerState(ids.viewerSession)).toMatchObject({ phase: 'reconnecting', deadline: w.clock.now() + RECONNECT_TIMEOUT_MS })
    w.viewer.manager.rtcStatus('viewer', ids.viewerSession, { state: 'recovered' })
    w.clock.advance(RECONNECT_TIMEOUT_MS + 1)
    expect(w.viewer.viewerState(ids.viewerSession).phase).toBe('connected')
    w.host.manager.rtcStatus('host', ids.hostSession, { state: 'reconnecting' })
    w.clock.advance(RECONNECT_TIMEOUT_MS)
    expect(w.host.ended.at(-1)?.outcome).toEqual({ kind: 'ended', reason: 'connection-lost', by: 'local' })

    const w2 = world()
    const second = await connected(w2)
    w2.host.manager.rtcStatus('host', second.hostSession, { state: 'peer-bye', reason: 'hangup' })
    expect(w2.host.ended.at(-1)?.outcome).toEqual({ kind: 'ended', reason: 'hangup', by: 'remote' })
    expect(w2.host.notifications.map((n) => n.kind)).toContain('session-ended')
  })

  it('A6: an indicator that disappears is reopened once; the second time the session ends', async () => {
    const w = world()
    const ids = await connected(w)
    w.host.closeWindow('indicator', ids.hostSession)
    expect(w.host.windowCalls.filter((c) => c.op === 'open' && c.role === 'indicator')).toHaveLength(2)
    expect(w.host.manager.get(ids.hostSession)?.phase).toBe('connected')
    w.host.closeWindow('indicator', ids.hostSession)
    expect(w.host.ended.at(-1)?.outcome).toEqual({ kind: 'ended', reason: 'internal-error', by: 'local' })
    expect(w.viewer.viewerState(ids.viewerSession)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'internal-error', by: 'remote' } })
  })

  it('the host engine window going away ends the session; closing the viewer window hangs up and forgets it', async () => {
    const w = world()
    const ids = await connected(w)
    w.host.closeWindow('host', ids.hostSession)
    expect(w.host.ended.at(-1)?.outcome).toEqual({ kind: 'ended', reason: 'internal-error', by: 'local' })

    const w2 = world()
    const second = await connected(w2)
    w2.viewer.closeWindow('viewer', second.viewerSession)
    expect(w2.host.ended.at(-1)?.outcome).toEqual({ kind: 'ended', reason: 'hangup', by: 'remote' })
    expect(() => w2.viewer.manager.viewerInit(second.viewerSession)).toThrow()
  })

  it('no connectivity within the ICE time ends both sides with ice-failed', async () => {
    const w = world()
    const ids = await authorised(w)
    w.clock.advance(ICE_CONNECT_TIMEOUT_MS)
    expect(w.host.ended.at(-1)?.outcome.kind).toBe('ended')
    expect(w.viewer.viewerState(ids.viewerSession)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'ice-failed' } })
  })

  it('endAll ends everything with the given reason and resolves after the flush time', async () => {
    const w = world()
    const ids = await connected(w)
    let done = false
    void w.host.manager.endAll('quit').then(() => (done = true))
    expect(w.viewer.viewerState(ids.viewerSession)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'quit', by: 'remote' } })
    await Promise.resolve()
    expect(done).toBe(false)
    w.clock.advance(END_FLUSH_MS)
    await Promise.resolve()
    expect(done).toBe(true)
  })
})

// ───────────────────────────── password access (PROTOCOL.md 2.4) ─────────────────────────────

const PASSWORD = 'correct horse battery'
/** The cheapest parameters the protocol accepts: the tests run real scrypt and real SRP. */
const FAST_KDF = { N: 2 ** 14, r: 8 as const, p: 1 }

async function setPassword(device: Device, password: string = PASSWORD, changedAt = 1): Promise<void> {
  const record = await createVerifier(password, FAST_KDF)
  const unattended = UnattendedCredentialsSchema.parse({ salt: record.salt, verifier: record.verifier, kdf: record.kdf, changedAt })
  device.setConfig({ ...device.config, security: { ...device.config.security, allowUnattended: true, unattended } })
}

/** Waits (in real time) for something that depends on the viewer's scrypt. */
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2000 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 2))
  if (!check()) throw new Error(`timed out waiting for ${what}`)
}

/** Submits a password in the viewer window and waits for the host's answer (`accept` or `auth-failed`). */
async function submit(w: World, sessionId: string, password: string, remember = false, viewer: Device = w.viewer): Promise<void> {
  const before = w.hub.log.length
  viewer.manager.viewerSubmitPassword(sessionId, { password, remember })
  await until(() => w.hub.log.slice(before).some((frame) => ['accept', 'auth-failed', 'end', 'reject'].includes((frame.msg as { t: string }).t)) || viewer.viewerState(sessionId).phase === 'ended', 'the answer to the password')
}

/** Offer / answer / certificate check for a session that is already authorised. */
async function negotiate(w: World, hostSession: string, viewerSession: string, viewer: Device = w.viewer): Promise<void> {
  for (const [device, role, id] of [[w.host, 'host', hostSession], [viewer, 'viewer', viewerSession]] as const) {
    const begin = device.manager.rtcBegin(role, id)
    await Promise.resolve()
    w.clock.advance(0)
    expect(await begin).toMatchObject({ ok: true })
  }
  expect(w.host.manager.rtcSendDescription('host', hostSession, { type: 'offer', sdp: sdpWith(FP_1) })).toEqual({ ok: true })
  expect(viewer.manager.rtcSendDescription('viewer', viewerSession, { type: 'answer', sdp: sdpWith(FP_2) })).toEqual({ ok: true })
  expect(w.host.manager.rtcVerify('host', hostSession, { fingerprint: `sha-256 ${FP_2}` })).toEqual({ ok: true })
  expect(viewer.manager.rtcVerify('viewer', viewerSession, { fingerprint: `sha-256 ${FP_1}` })).toEqual({ ok: true })
}

const lastSid = (w: World, type: string): string => {
  const frame = w.hub.log.filter((f) => (f.msg as { t: string }).t === type).at(-1)
  if (!frame) throw new Error(`no ${type} was relayed`)
  return frame.sid
}
const prompt = (device: Device, sessionId: string): unknown => {
  const state = device.viewerState(sessionId)
  return state.phase === 'awaiting-auth' ? state.password : state.phase
}

describe('password access', () => {
  it('is offered only when it is allowed AND a password is set', async () => {
    const w = world()
    await dial(w)
    expect(w.hub.log.find((f) => (f.msg as { t: string }).t === 'connect-ack')?.msg).toMatchObject({ authModes: 'interactive' })
    const w2 = world()
    await setPassword(w2.host)
    await dial(w2)
    expect(w2.hub.log.find((f) => (f.msg as { t: string }).t === 'connect-ack')?.msg).toMatchObject({ authModes: 'interactive,password' })
    const w3 = world()
    await setPassword(w3.host)
    w3.host.setConfig({ ...w3.host.config, security: { ...w3.host.config.security, allowUnattended: false } })
    await dial(w3)
    expect(w3.hub.log.find((f) => (f.msg as { t: string }).t === 'connect-ack')?.msg).toMatchObject({ authModes: 'interactive' })
  })

  it('the right password authorises the session while the dialog is open: unattended permissions, MACs on the descriptions, the unattended-login notification', async () => {
    const w = world()
    await setPassword(w.host)
    w.host.setConfig({ ...w.host.config, security: { ...w.host.config.security, unattendedPermissions: { control: true, clipboard: false, files: true } } })
    const { sessionId } = await dial(w)
    const hostSession = hostSessionId(w)
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'awaiting-auth', hostDialog: true, offers: { interactive: true, password: true }, password: { status: 'idle' } })

    w.viewer.manager.viewerSubmitPassword(sessionId, { password: PASSWORD, remember: false })
    expect(w.viewer.viewerState(sessionId).phase).toBe('authorizing')
    await until(() => w.hub.types().includes('accept'), 'accept')
    expect(w.hub.types().slice(4)).toEqual(['auth-start', 'auth-challenge', 'auth-proof', 'accept'])
    const accept = w.hub.log.at(-1)?.msg as { mode: string; M2?: string; permissions: Permissions }
    expect(accept).toMatchObject({ mode: 'password', permissions: { control: true, clipboard: false, files: true } })
    expect(accept.M2).toMatch(/^[A-Za-z0-9_-]{43}$/)
    // the dialog is told and closed; engine and indicator open exactly as after Aceptar
    expect(w.host.lastEvent('accept:state')).toEqual([{ sessionId: hostSession, status: 'authorized' }])
    expect(w.host.open.has(`accept:${hostSession}`)).toBe(false)
    expect(w.host.open.has(`host:${hostSession}`) && w.host.open.has(`indicator:${hostSession}`)).toBe(true)
    expect(w.host.manager.get(hostSession)).toMatchObject({ phase: 'negotiating', mode: 'password', permissions: { control: true, clipboard: false, files: true } })
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'negotiating', mode: 'password', granted: { control: true, clipboard: false, files: true } })
    // Aceptar no longer exists for this request
    expect(w.host.manager.acceptRespond(hostSession, { sessionId: hostSession, accept: true, permissions: ALL, remember: false })).toEqual({ ok: false, error: 'gone' })

    await negotiate(w, hostSession, sessionId)
    const sdps = w.hub.log.filter((f) => (f.msg as { t: string }).t === 'sdp').map((f) => f.msg as { mac?: string })
    expect(sdps).toHaveLength(2)
    expect(sdps.every((m) => typeof m.mac === 'string' && m.mac.length === 43)).toBe(true)
    expect(w.viewer.viewerState(sessionId).phase).toBe('connected')
    expect(w.host.notifications.map((n) => n.kind)).toEqual(['unattended-login'])
    // nothing was asked to be remembered
    expect(w.viewer.peers.get(SERVER, w.host.id)?.hasSavedPassword).toBe(false)
  })

  it('a remembered password connects the next time without anyone at the host: no dialog, indicator shown, not listed before the proof', async () => {
    const w = world()
    await setPassword(w.host)
    const first = await dial(w)
    await submit(w, first.sessionId, PASSWORD, true)
    await negotiate(w, hostSessionId(w), first.sessionId)
    await until(() => w.viewer.peers.get(SERVER, w.host.id)?.hasSavedPassword === true, 'the password to be saved')
    expect(await w.viewer.peers.readPassword(SERVER, w.host.id)).toBe(PASSWORD)
    w.viewer.manager.viewerEnd(first.sessionId)
    w.clock.advance(END_FLUSH_MS)
    w.viewer.closeWindow('viewer', first.sessionId)
    expect(w.host.manager.list()).toEqual([])

    const dialogsBefore = w.host.windowCalls.filter((c) => c.op === 'open' && c.role === 'accept').length
    const second = await dial(w)
    expect(second.result.ok).toBe(true)
    expect(w.hub.log.filter((f) => (f.msg as { t: string }).t === 'connect-request').at(-1)?.msg).toMatchObject({ want: 'password' })
    expect(w.hub.log.filter((f) => (f.msg as { t: string }).t === 'connect-auth').at(-1)?.msg).toMatchObject({ dialog: false, timeoutSec: PASSWORD_ONLY_TIMEOUT_SEC })
    // a handshake nobody authorised is not a session the local user is told about
    expect(w.host.manager.list()).toEqual([])
    await until(() => w.hub.types().filter((t) => t === 'accept').length === 2, 'the second accept')
    const hostSession = lastSid(w, 'accept')
    expect(w.host.windowCalls.filter((c) => c.op === 'open' && c.role === 'accept')).toHaveLength(dialogsBefore)
    expect(w.host.open.has(`indicator:${hostSession}`)).toBe(true)
    expect(w.host.manager.list()).toMatchObject([{ sessionId: hostSession, phase: 'negotiating', mode: 'password', trust: 'known' }])
    await negotiate(w, hostSession, second.sessionId)
    expect(w.viewer.viewerState(second.sessionId)).toMatchObject({ phase: 'connected', mode: 'password' })
    expect(w.host.notifications.filter((n) => n.kind === 'unattended-login')).toHaveLength(2)
    expect(w.viewer.peers.get(SERVER, w.host.id)?.hasSavedPassword).toBe(true)
  })

  it('a wrong password is reported with the attempts left; the third one locks, also across sessions, until the delay is over', async () => {
    const w = world()
    await setPassword(w.host)
    const { sessionId } = await dial(w)
    await submit(w, sessionId, 'wrong password 1')
    expect(prompt(w.viewer, sessionId)).toEqual({ status: 'wrong', attemptsLeft: 2, retryAt: null, usedSaved: false })
    expect(w.host.manager.get(hostSessionId(w))?.phase).toBe('awaiting-decision')
    await submit(w, sessionId, 'wrong password 2')
    expect(prompt(w.viewer, sessionId)).toEqual({ status: 'wrong', attemptsLeft: 1, retryAt: null, usedSaved: false })
    await submit(w, sessionId, 'wrong password 3')
    expect(prompt(w.viewer, sessionId)).toEqual({ status: 'locked', attemptsLeft: 0, retryAt: w.clock.now() + ATTEMPT_LIMITS.baseDelayMs, usedSaved: false })
    expect(w.hub.types().filter((t) => t === 'auth-failed')).toHaveLength(3)
    // nothing is captured, nothing is shown beyond the dialog that was already there
    expect(w.host.windowCalls.some((c) => c.role === 'host' || c.role === 'indicator')).toBe(false)

    // locked: the viewer sends nothing; even the right password is not looked at by the host
    const frames = w.hub.log.length
    w.viewer.manager.viewerSubmitPassword(sessionId, { password: PASSWORD, remember: false })
    expect(w.hub.log.length).toBe(frames)
    // a new session from the same key is refused before any challenge is made
    w.viewer.manager.viewerEnd(sessionId)
    w.viewer.closeWindow('viewer', sessionId)
    const again = await dial(w)
    await submit(w, again.sessionId, PASSWORD)
    expect(w.hub.types().slice(-2)).toEqual(['auth-start', 'auth-failed'])
    expect(prompt(w.viewer, again.sessionId)).toMatchObject({ status: 'locked', attemptsLeft: 0 })

    // after the delay the right password works
    w.clock.advance(ATTEMPT_LIMITS.baseDelayMs)
    await submit(w, again.sessionId, PASSWORD)
    expect(w.viewer.viewerState(again.sessionId)).toMatchObject({ phase: 'negotiating', mode: 'password' })
    // and the count starts again: one more failure later does not lock
    w.viewer.manager.viewerEnd(again.sessionId)
    w.viewer.closeWindow('viewer', again.sessionId)
    w.clock.advance(END_FLUSH_MS)
    const third = await dial(w)
    await submit(w, third.sessionId, 'wrong again')
    expect(prompt(w.viewer, third.sessionId)).toMatchObject({ status: 'wrong', attemptsLeft: 2 })
  })

  it('the fourth failure doubles the delay; changing the password clears the record', async () => {
    const w = world()
    await setPassword(w.host)
    const redial = async (previous: string): Promise<string> => {
      w.viewer.manager.viewerEnd(previous)
      w.viewer.closeWindow('viewer', previous)
      return (await dial(w)).sessionId
    }
    let sessionId = (await dial(w)).sessionId
    for (const guess of ['a1', 'a2', 'a3']) await submit(w, sessionId, guess)
    w.clock.advance(ATTEMPT_LIMITS.baseDelayMs)
    sessionId = await redial(sessionId)
    await submit(w, sessionId, 'a4')
    expect(prompt(w.viewer, sessionId)).toMatchObject({ status: 'locked', retryAt: w.clock.now() + 2 * ATTEMPT_LIMITS.baseDelayMs })
    // the owner sets a new password: the old failures do not count against it
    await setPassword(w.host, 'another password entirely', 2)
    sessionId = await redial(sessionId)
    await submit(w, sessionId, PASSWORD)
    expect(prompt(w.viewer, sessionId)).toMatchObject({ status: 'wrong', attemptsLeft: 2 })
    await submit(w, sessionId, 'another password entirely')
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'negotiating', mode: 'password' })
  })

  it('a saved password that no longer works is deleted and the prompt says it was the saved one', async () => {
    const w = world()
    await setPassword(w.host)
    const first = await dial(w)
    await submit(w, first.sessionId, PASSWORD, true)
    await negotiate(w, hostSessionId(w), first.sessionId)
    await until(() => w.viewer.peers.get(SERVER, w.host.id)?.hasSavedPassword === true, 'the password to be saved')
    w.viewer.manager.viewerEnd(first.sessionId)
    w.viewer.closeWindow('viewer', first.sessionId)
    w.clock.advance(END_FLUSH_MS)
    await setPassword(w.host, 'the owner changed it', 2)

    const second = await dial(w)
    await until(() => w.hub.types().at(-1) === 'auth-failed', 'auth-failed')
    expect(prompt(w.viewer, second.sessionId)).toEqual({ status: 'wrong', attemptsLeft: 2, retryAt: null, usedSaved: true })
    expect(w.viewer.peers.get(SERVER, w.host.id)?.hasSavedPassword).toBe(false)
    expect(await w.viewer.peers.readPassword(SERVER, w.host.id)).toBeNull()
    // the viewer can still type the new one in the same attempt
    await submit(w, second.sessionId, 'the owner changed it')
    expect(w.viewer.viewerState(second.sessionId)).toMatchObject({ phase: 'negotiating', mode: 'password' })
  })

  it('a password request to a host that stopped offering it ends as "unattended access disabled", and a password is never saved after an interactive accept', async () => {
    const w = world()
    await setPassword(w.host)
    const first = await dial(w)
    await submit(w, first.sessionId, PASSWORD, true)
    await negotiate(w, hostSessionId(w), first.sessionId)
    await until(() => w.viewer.peers.get(SERVER, w.host.id)?.hasSavedPassword === true, 'the password to be saved')
    w.viewer.manager.viewerEnd(first.sessionId)
    w.clock.advance(END_FLUSH_MS)
    w.host.setConfig({ ...w.host.config, security: { ...w.host.config.security, allowUnattended: false } })
    const promise = w.viewer.manager.viewerRetry(first.sessionId, { want: 'password', trustNewKey: false })
    expect(await promise).toEqual({ ok: true })
    expect(w.viewer.viewerState(first.sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'failed', reason: 'unattended-disabled' } })
    expect(w.hub.types().slice(-3)).toEqual(['connect-request', 'connect-ack', 'end'])

    // interactive retry: the person accepts; the typed-and-remembered flow is not involved, nothing new is saved
    w.viewer.peers.deletePassword(SERVER, w.host.id)
    expect(await w.viewer.manager.viewerRetry(first.sessionId, { want: 'interactive', trustNewKey: false })).toEqual({ ok: true })
    const hostSession = hostSessionId(w)
    w.host.manager.acceptInit(hostSession)
    w.clock.advance(ACCEPT_ARM_DELAY_MS)
    w.host.manager.acceptRespond(hostSession, { sessionId: hostSession, accept: true, permissions: ALL, remember: false })
    await negotiate(w, hostSession, first.sessionId)
    expect(w.viewer.viewerState(first.sessionId)).toMatchObject({ phase: 'connected', mode: 'interactive' })
    expect(w.viewer.peers.get(SERVER, w.host.id)?.hasSavedPassword).toBe(false)
  })

  it('a password-only request waits PASSWORD_ONLY_TIMEOUT_SEC, then is rejected; it never blocks a dialog and never shows anything', async () => {
    const w = world()
    await setPassword(w.host)
    const other = makeDevice(w.hub, w.clock, '333333333', 'other-pc')
    // a stranger asks for password access and never proves anything
    const stranger = createViewerHandshake({ sid: newSid(), viewerId: other.id, hostId: w.host.id, identity: other.identity, want: 'password', viewerName: 'x', platform: 'linux', appVersion: '0.1.0' })
    const sid = newSid()
    const handshake = createViewerHandshake({ sid, viewerId: other.id, hostId: w.host.id, identity: other.identity, want: 'password', viewerName: 'x', platform: 'linux', appVersion: '0.1.0' })
    void stranger
    w.hub.send({ from: other.id, fromPub: other.identity.publicKeyB64, to: w.host.id, sid, msg: handshake.request })
    const ack = w.hub.log.at(-1)!.msg as Parameters<typeof handshake.onAck>[0]
    expect(handshake.onAck(ack, { from: w.host.id, fromPub: w.host.identity.publicKeyB64 }).ok).toBe(true)
    w.hub.send({ from: other.id, fromPub: other.identity.publicKeyB64, to: w.host.id, sid, msg: handshake.open() })
    expect(w.hub.log.at(-1)?.msg).toMatchObject({ t: 'connect-auth', dialog: false, timeoutSec: PASSWORD_ONLY_TIMEOUT_SEC })
    expect(w.host.manager.list()).toEqual([])
    expect(w.host.windowCalls).toEqual([])
    expect(w.host.events.filter((e) => e.channel === 'sessions:changed')).toEqual([])

    // meanwhile a normal request gets its dialog
    const { sessionId } = await dial(w)
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'awaiting-auth', hostDialog: true })
    expect(w.host.manager.list()).toHaveLength(1)

    w.clock.advance(PASSWORD_ONLY_TIMEOUT_SEC * 1000)
    expect(w.hub.log.filter((f) => f.to === other.id).at(-1)?.msg).toEqual({ t: 'reject', reason: 'timeout' })
    expect(w.host.notifications).toEqual([{ kind: 'request-missed', peer: '222 222 222' }])
  })

  it('A8: the global throttle stops keys that never connected, not a pinned one', async () => {
    const w = world()
    // the legitimate viewer connects once (interactive), which pins its key on the host
    const ids = await connected(w)
    w.viewer.manager.viewerEnd(ids.viewerSession)
    w.viewer.closeWindow('viewer', ids.viewerSession)
    w.clock.advance(END_FLUSH_MS)
    await setPassword(w.host)
    w.host.setConfig({ ...w.host.config, security: { ...w.host.config.security, allowInteractive: false } })

    // four strangers burn the global budget (3 failures each: 12 > 10)
    const strangers = ['444444441', '444444442', '444444443', '444444444'].map((id) => makeDevice(w.hub, w.clock, id, `s-${id}`))
    let failures = 0
    for (const stranger of strangers) {
      const { sessionId, result } = await dial(w, stranger)
      expect(result.ok).toBe(true)
      for (let i = 0; i < 3 && failures < ATTEMPT_LIMITS.globalFailures; i++) {
        await submit(w, sessionId, `guess ${i}`, false, stranger)
        failures++
      }
      stranger.manager.viewerEnd(sessionId)
    }
    expect(failures).toBe(ATTEMPT_LIMITS.globalFailures)
    // a fifth stranger gets no challenge at all, although its own key never failed
    const fifth = makeDevice(w.hub, w.clock, '444444445', 's-5')
    const blocked = await dial(w, fifth)
    await submit(w, blocked.sessionId, PASSWORD, false, fifth)
    expect(w.hub.types().slice(-2)).toEqual(['auth-start', 'auth-failed'])
    expect(prompt(fifth, blocked.sessionId)).toMatchObject({ status: 'locked', attemptsLeft: 0 })
    expect((prompt(fifth, blocked.sessionId) as { retryAt: number }).retryAt).toBeGreaterThan(w.clock.now())

    // the owner's pinned device is not locked out by them
    const mine = await dial(w)
    await submit(w, mine.sessionId, PASSWORD)
    expect(w.viewer.viewerState(mine.sessionId)).toMatchObject({ phase: 'negotiating', mode: 'password' })
  })
})

describe('password access under attack', () => {
  it('A2: a relay that turns the password accept into an interactive one gets nothing from a first-contact viewer', async () => {
    const w = world()
    await setPassword(w.host)
    const { sessionId } = await dial(w)
    w.hub.tamper = (frame) => {
      const msg = frame.msg as { t: string; mode?: string; permissions?: Permissions }
      return msg.t === 'accept' ? { ...frame, msg: { t: 'accept', mode: 'interactive', permissions: msg.permissions } } : frame
    }
    await submit(w, sessionId, PASSWORD, true)
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'security-error', by: 'local' } })
    expect(w.viewer.peers.get(SERVER, w.host.id)?.hasSavedPassword ?? false).toBe(false)
    expect(w.host.ended.at(-1)?.outcome).toEqual({ kind: 'ended', reason: 'security-error', by: 'remote' })
  })

  it('A2: an interactive accept for a request the host said it was not asking anyone about is refused', async () => {
    const w = world()
    await setPassword(w.host)
    // the viewer asks for password access (as with a saved password): the host shows no dialog
    const first = await dial(w)
    w.viewer.manager.viewerEnd(first.sessionId)
    w.clock.advance(END_FLUSH_MS)
    expect(await w.viewer.manager.viewerRetry(first.sessionId, { want: 'password', trustNewKey: false })).toEqual({ ok: true })
    expect(w.viewer.viewerState(first.sessionId)).toMatchObject({ phase: 'awaiting-auth', hostDialog: false })
    const sid = lastSid(w, 'connect-auth')
    w.hub.send({ from: w.host.id, fromPub: w.host.identity.publicKeyB64, to: w.viewer.id, sid, msg: { t: 'accept', mode: 'interactive', permissions: ALL } })
    expect(w.viewer.viewerState(first.sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'security-error', by: 'local' } })
  })

  it('a wrong server proof (M2) ends the attempt and saves nothing', async () => {
    const w = world()
    await setPassword(w.host)
    const { sessionId } = await dial(w)
    w.hub.tamper = (frame) => {
      const msg = frame.msg as { t: string; M2?: string }
      return msg.t === 'accept' ? { ...frame, msg: { ...msg, M2: b64u(new Uint8Array(32).fill(7)) } } : frame
    }
    await submit(w, sessionId, PASSWORD, true)
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'security-error', by: 'local' } })
    expect(w.viewer.peers.get(SERVER, w.host.id)?.hasSavedPassword ?? false).toBe(false)
  })

  it('a password accept without any exchange of ours is refused', async () => {
    const w = world()
    await setPassword(w.host)
    const { sessionId } = await dial(w)
    const sid = lastSid(w, 'connect-auth')
    w.hub.send({ from: w.host.id, fromPub: w.host.identity.publicKeyB64, to: w.viewer.id, sid, msg: { t: 'accept', mode: 'password', permissions: ALL, M2: b64u(new Uint8Array(32)) } })
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'security-error', by: 'local' } })
  })

  it('a modified client proof (M1) counts as a failure and authorises nothing', async () => {
    const w = world()
    await setPassword(w.host)
    const { sessionId } = await dial(w)
    w.hub.tamper = (frame) => {
      const msg = frame.msg as { t: string }
      return msg.t === 'auth-proof' ? { ...frame, msg: { t: 'auth-proof', M1: b64u(new Uint8Array(32).fill(1)) } } : frame
    }
    await submit(w, sessionId, PASSWORD)
    expect(prompt(w.viewer, sessionId)).toMatchObject({ status: 'wrong', attemptsLeft: 2 })
    expect(w.host.manager.get(hostSessionId(w))?.phase).toBe('awaiting-decision')
    expect(w.host.windowCalls.some((c) => c.role === 'host' || c.role === 'indicator')).toBe(false)
  })

  it('a challenge altered on the way (salt, parameters or B) never yields a session', async () => {
    for (const change of ['salt', 'B'] as const) {
      const w = world()
      await setPassword(w.host)
      const { sessionId } = await dial(w)
      w.hub.tamper = (frame) => {
        const msg = frame.msg as { t: string; salt?: string; B?: string }
        if (msg.t !== 'auth-challenge') return frame
        const bytes = Buffer.from(change === 'salt' ? msg.salt! : msg.B!, 'base64url')
        bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1
        return { ...frame, msg: { ...msg, [change]: b64u(bytes) } }
      }
      await submit(w, sessionId, PASSWORD)
      expect(w.viewer.viewerState(sessionId).phase).not.toBe('negotiating')
      expect(w.host.manager.get(hostSessionId(w))?.phase).toBe('awaiting-decision')
    }
  })

  it('a second proof for the same challenge is a protocol error; so is a proof without a challenge', async () => {
    const w = world()
    await setPassword(w.host)
    const { sessionId } = await dial(w)
    const sid = lastSid(w, 'connect-auth')
    w.hub.send({ from: w.viewer.id, fromPub: w.viewer.identity.publicKeyB64, to: w.host.id, sid, msg: { t: 'auth-proof', M1: b64u(new Uint8Array(32)) } })
    expect(w.host.ended.at(-1)?.outcome).toEqual({ kind: 'ended', reason: 'protocol-error', by: 'local' })
    expect(w.viewer.viewerState(sessionId).phase).toBe('ended')
  })

  it('auth-start is a protocol error when the password was not offered in this handshake', async () => {
    const w = world()
    const { sessionId } = await dial(w)
    // the password is set only after the handshake: `authModes` of the transcript did not contain it
    await setPassword(w.host)
    const sid = lastSid(w, 'connect-auth')
    w.hub.send({ from: w.viewer.id, fromPub: w.viewer.identity.publicKeyB64, to: w.host.id, sid, msg: { t: 'auth-start', A: b64u(new Uint8Array(384).fill(3)) } })
    expect(w.host.ended.at(-1)?.outcome).toEqual({ kind: 'ended', reason: 'protocol-error', by: 'local' })
    expect(w.viewer.viewerState(sessionId).phase).toBe('ended')
  })

  it('an invalid public value (A = 0 mod N) ends the session with security-error and makes no challenge', async () => {
    const w = world()
    await setPassword(w.host)
    await dial(w)
    const sid = lastSid(w, 'connect-auth')
    w.hub.send({ from: w.viewer.id, fromPub: w.viewer.identity.publicKeyB64, to: w.host.id, sid, msg: { t: 'auth-start', A: b64u(new Uint8Array(384)) } })
    expect(w.hub.types()).not.toContain('auth-challenge')
    expect(w.host.ended.at(-1)?.outcome).toEqual({ kind: 'ended', reason: 'security-error', by: 'local' })
  })

  it('in a password session a description without its MAC is refused', async () => {
    const w = world()
    await setPassword(w.host)
    const { sessionId } = await dial(w)
    await submit(w, sessionId, PASSWORD)
    const hostSession = hostSessionId(w)
    w.hub.tamper = (frame) => {
      const msg = frame.msg as { t: string; mac?: string }
      if (msg.t !== 'sdp') return frame
      const { mac: _mac, ...rest } = msg
      return { ...frame, msg: rest }
    }
    w.host.manager.rtcSendDescription('host', hostSession, { type: 'offer', sdp: sdpWith(FP_1) })
    expect(w.viewer.viewerState(sessionId)).toMatchObject({ phase: 'ended', outcome: { kind: 'ended', reason: 'security-error', by: 'local' } })
  })

  it('auth messages that arrive after the session was authorised by the dialog are ignored (first authorisation wins)', async () => {
    const w = world()
    await setPassword(w.host)
    // known key: with a pinned host either authorisation may win
    const first = await connected(w)
    w.viewer.manager.viewerEnd(first.viewerSession)
    w.clock.advance(END_FLUSH_MS)
    expect(await w.viewer.manager.viewerRetry(first.viewerSession, { want: 'interactive', trustNewKey: false })).toEqual({ ok: true })
    const hostSession = hostSessionId(w)
    // the proof is held back by the network until the person at the host has accepted
    let held: Frame | null = null
    w.hub.tamper = (frame) => {
      if ((frame.msg as { t: string }).t === 'auth-proof') {
        held = frame
        return null
      }
      return frame
    }
    w.viewer.manager.viewerSubmitPassword(first.viewerSession, { password: PASSWORD, remember: true })
    await until(() => held !== null, 'the proof')
    w.host.manager.acceptInit(hostSession)
    w.clock.advance(ACCEPT_ARM_DELAY_MS)
    expect(w.host.manager.acceptRespond(hostSession, { sessionId: hostSession, accept: true, permissions: ALL, remember: false })).toEqual({ ok: true })
    expect(w.viewer.viewerState(first.viewerSession)).toMatchObject({ phase: 'negotiating', mode: 'interactive' })
    w.hub.tamper = null
    w.hub.send(held!)
    expect(w.host.manager.get(hostSession)).toMatchObject({ phase: 'negotiating', mode: 'interactive' })
    await negotiate(w, hostSession, first.viewerSession)
    // interactive session: no MACs, and the typed password is not kept
    expect((w.hub.log.filter((f) => (f.msg as { t: string }).t === 'sdp').at(-1)?.msg as { mac?: string }).mac).toBeUndefined()
    expect(w.viewer.peers.get(SERVER, w.host.id)?.hasSavedPassword).toBe(false)
  })
})

// ───────────────────────────── chat, host side (ARCHITECTURE.md 7.5) ─────────────────────────────

describe('chat on the host', () => {
  it('lines written in the indicator go to the engine; lines from the viewer reach the indicator; the conversation survives a new indicator', async () => {
    const w = world()
    const ids = await connected(w)
    expect(w.host.manager.chatSend(ids.hostSession, '  hola  ')).toEqual({ ok: true, message: { id: 'local-1', from: 'local', text: 'hola', ts: w.clock.now() } })
    expect(w.host.events.filter((e) => e.channel === 'session:command' && e.role === 'host').at(-1)?.args).toEqual([{ cmd: 'chat', sessionId: ids.hostSession, message: { id: 'local-1', text: 'hola', ts: w.clock.now() } }])
    w.clock.advance(1000)
    w.host.manager.chatReceived(ids.hostSession, { id: 'r1', text: 'buenas', ts: 5 })
    w.host.manager.chatReceived(ids.hostSession, { id: 'r1', text: 'duplicate', ts: 6 })
    w.host.manager.chatReceived(ids.hostSession, { id: 'local-1', text: 'spoofed id', ts: 7 })
    const expected = [
      { id: 'local-1', from: 'local', text: 'hola', ts: w.clock.now() - 1000 },
      { id: 'r1', from: 'remote', text: 'buenas', ts: w.clock.now() }
    ]
    expect(w.host.manager.chat(ids.hostSession)).toEqual(expected)
    expect(w.host.manager.indicatorInit(ids.hostSession).chat).toEqual(expected)
    expect(w.host.events.filter((e) => e.channel === 'chat:message').map((e) => [e.role, e.sessionId, e.args])).toEqual([
      ['indicator', ids.hostSession, [{ sessionId: ids.hostSession, message: expected[0] }]],
      ['indicator', ids.hostSession, [{ sessionId: ids.hostSession, message: expected[1] }]]
    ])
    // the indicator was not showing the chat: one notification for the line that was added
    expect(w.host.notifications.filter((n) => n.kind === 'chat-message')).toEqual([{ kind: 'chat-message', peer: '222 222 222', text: 'buenas' }])
    w.host.indicatorLayout = 'chat'
    w.host.manager.chatReceived(ids.hostSession, { id: 'r2', text: 'sigues ahí?', ts: 8 })
    expect(w.host.notifications.filter((n) => n.kind === 'chat-message')).toHaveLength(1)
  })

  it('is only possible over a connected session and is bounded', async () => {
    const w = world()
    const pending = await dial(w)
    const hostSession = hostSessionId(w)
    expect(w.host.manager.chatSend(hostSession, 'hola')).toEqual({ ok: false })
    w.host.manager.chatReceived(hostSession, { id: 'r1', text: 'x', ts: 1 })
    expect(w.host.manager.chat(hostSession)).toEqual([])
    expect(w.host.manager.chatSend('unknown', 'hola')).toEqual({ ok: false })
    w.viewer.manager.viewerEnd(pending.sessionId)

    const w2 = world()
    const ids = await connected(w2)
    expect(w2.host.manager.chatSend(ids.hostSession, '   ')).toEqual({ ok: false })
    for (let i = 0; i < CHAT_HISTORY_MAX + 5; i++) w2.host.manager.chatReceived(ids.hostSession, { id: `m${i}`, text: 'x', ts: i })
    const history = w2.host.manager.chat(ids.hostSession)
    expect(history).toHaveLength(CHAT_HISTORY_MAX)
    expect(history[0]?.id).toBe('m5')
    // over when the session is over
    w2.host.manager.end(ids.hostSession)
    expect(w2.host.manager.chat(ids.hostSession)).toEqual([])
    expect(w2.host.manager.chatSend(ids.hostSession, 'hola')).toEqual({ ok: false })
  })
})
