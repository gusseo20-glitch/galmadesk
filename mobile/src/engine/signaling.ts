/**
 * The phone's connection to the signaling server (docs/PROTOCOL.md 1): the twin of
 * `src/main/services/signaling/client.ts`, without presence subscriptions. The socket itself comes
 * from `socket.ts` (native in the Android app: the server does not talk to browsers).
 *
 * The server is untrusted: this file only moves frames. Everything it emits as `relay` is
 * unverified; the viewer core checks every peer message itself.
 */
import {
  ICE_REFRESH_MARGIN_SEC,
  NONCE_BYTES,
  PROTOCOL_VERSION,
  SIGNALING_MAX_FRAME_BYTES,
  SIGNALING_PING_INTERVAL_MS,
  SIGNALING_PONG_TIMEOUT_MS,
  SIGNALING_PROBE_TIMEOUT_MS,
  SIGNALING_RECONNECT_BASE_MS,
  SIGNALING_RECONNECT_MAX_MS,
  SIGNALING_REGISTER_TIMEOUT_MS,
  SIGNALING_RELAY_HEADROOM_BYTES,
  SIGNALING_REPLACED_BACKOFF_MS,
  WS_CLOSE
} from '@shared/constants'
import { createEmitter, type Emitter } from '@shared/emitter'
import type { ServerError, ServerStatus, ServerTestResult } from '@shared/ipc'
import {
  ServerToClientSchema,
  normalizeServerUrl,
  parseJson,
  serverNameFromUrl,
  utf8ByteLength,
  type ClientToServer,
  type DeviceId,
  type IceServer,
  type PeerMessage,
  type Platform,
  type RelayErrorCode,
  type RelayFromServer,
  type ServerToClient,
  type Sid
} from '@shared/protocol'
import { b64u, encodeFields, fromB64u, type Bytes } from '../core/bytes'
import { defaultSocketFactory, type SocketFactory, type SocketLike } from './socket'

const ICE_REFRESH_WAIT_MS = 5_000

export type SignalingEvents = {
  status: [status: ServerStatus]
  registered: [info: { id: DeviceId; serverName: string }]
  relay: [message: RelayFromServer]
  relayError: [error: { sid: Sid; code: RelayErrorCode }]
}

/** What the viewer core needs from a signaling connection (faked in unit tests). */
export interface SignalingPort extends Emitter<SignalingEvents> {
  readonly status: ServerStatus
  readonly deviceId: DeviceId | null
  readonly serverName: string | null
  start(): void
  stop(): void
  /** The URL changed (or should be dialled again right now). */
  reconnectNow(): void
  relay(to: DeviceId, sid: Sid, message: PeerMessage): boolean
  iceServers(): Promise<IceServer[]>
}

export interface SignalingDeps {
  /** Canonical URL to dial; '' when none is configured. */
  url(): string
  /** Null while the device has no usable identity key: it then stays offline. */
  identity(): { publicKey: Uint8Array; sign(message: Uint8Array): Promise<Bytes> } | null
  /** The id a server gave this device before, for display until it registers again. */
  knownId(serverName: string): DeviceId | null
  env: { appVersion: string; platform: Platform }
  /** 0..1; injected by tests. */
  random?: () => number
  /** How sockets are opened; default: the Android shell's native socket, else the browser's. */
  socket?: SocketFactory
}

/** Bytes a device signs to register (PROTOCOL.md 1.3). */
export function registrationBytes(serverName: string, serverNonce: Uint8Array, publicKey: Uint8Array): Bytes {
  return encodeFields('GalmaDesk/v1/register', [serverName, serverNonce, publicKey])
}

/** Reconnect delay: min(MAX, BASE * 2^attempt) * random(0.5 .. 1). */
export function reconnectDelayMs(attempt: number, random: number): number {
  const base = Math.min(SIGNALING_RECONNECT_MAX_MS, SIGNALING_RECONNECT_BASE_MS * 2 ** Math.min(attempt, 16))
  return Math.round(base * (0.5 + 0.5 * random))
}

/** A text frame within the size limit, parsed and checked; null for anything else. */
function readFrame(data: unknown): ServerToClient | null {
  if (typeof data !== 'string' || data.length > SIGNALING_MAX_FRAME_BYTES) return null
  const parsed = ServerToClientSchema.safeParse(parseJson(data))
  return parsed.success ? parsed.data : null
}

export function createSignalingClient(deps: SignalingDeps): SignalingPort {
  const random = deps.random ?? Math.random
  const openSocket = deps.socket ?? defaultSocketFactory
  const emitter = createEmitter<SignalingEvents>()

  let started = false
  let socket: SocketLike | null = null
  /** Bumped whenever the current socket is abandoned, so late events of an old socket are ignored. */
  let generation = 0
  let status: ServerStatus = { state: 'unconfigured', url: '', source: 'none', name: null, error: null, retryAt: null }
  let deviceId: DeviceId | null = null
  let attempt = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let registerTimer: ReturnType<typeof setTimeout> | null = null
  let pingTimer: ReturnType<typeof setInterval> | null = null
  let pongTimer: ReturnType<typeof setTimeout> | null = null
  let ice: { servers: IceServer[]; ttlSec: number; at: number } = { servers: [], ttlSec: 0, at: 0 }
  let iceWaiters: ((servers: IceServer[]) => void)[] = []

  const setStatus = (patch: Partial<ServerStatus>): void => {
    const next = { ...status, ...patch }
    const same = (Object.keys(next) as (keyof ServerStatus)[]).every((key) => next[key] === status[key])
    status = next
    if (!same) emitter.emit('status', status)
  }

  const clearTimers = (): void => {
    if (retryTimer !== null) clearTimeout(retryTimer)
    if (registerTimer !== null) clearTimeout(registerTimer)
    if (pingTimer !== null) clearInterval(pingTimer)
    if (pongTimer !== null) clearTimeout(pongTimer)
    retryTimer = registerTimer = pongTimer = null
    pingTimer = null
  }

  /** Abandons the current socket without touching the status. */
  const abandon = (code?: number): void => {
    generation++
    clearTimers()
    const old = socket
    socket = null
    old?.close(code)
    for (const waiter of iceWaiters.splice(0)) waiter([])
    iceWaiters = []
  }

  const send = (message: ClientToServer): boolean => socket?.send(JSON.stringify(message)) ?? false

  /** The connection failed or dropped: retry with back-off unless `retry` is false. */
  const failed = (error: ServerError, retry: boolean, delayMs?: number): void => {
    abandon()
    if (!started) return
    if (!retry) {
      setStatus({ state: 'offline', error, retryAt: null })
      return
    }
    const delay = delayMs ?? reconnectDelayMs(attempt, random())
    attempt++
    setStatus({ state: 'connecting', error, retryAt: Date.now() + delay })
    retryTimer = setTimeout(() => {
      retryTimer = null
      connect()
    }, delay)
  }

  const replaced = (): void => {
    abandon()
    setStatus({ state: 'replaced', error: null, retryAt: Date.now() + SIGNALING_REPLACED_BACKOFF_MS })
    retryTimer = setTimeout(() => {
      retryTimer = null
      connect()
    }, SIGNALING_REPLACED_BACKOFF_MS)
  }

  const register = async (serverName: string, serverNonce: string, mine: number): Promise<void> => {
    const identity = deps.identity()
    if (!identity) return failed('rejected', false)
    const signature = await identity.sign(registrationBytes(serverName, fromB64u(serverNonce, NONCE_BYTES), identity.publicKey))
    if (mine !== generation) return
    send({ t: 'register', v: PROTOCOL_VERSION, pub: b64u(identity.publicKey), serverName, sig: b64u(signature), appVersion: deps.env.appVersion, platform: deps.env.platform })
  }

  const onMessage = (message: ServerToClient, serverName: string, mine: number): void => {
    switch (message.t) {
      case 'hello':
        if (status.state === 'online') return
        if (message.v !== PROTOCOL_VERSION) return failed('version', false)
        register(serverName, message.serverNonce, mine).catch(() => {
          if (mine === generation) failed('rejected', false)
        })
        return
      case 'registered':
        if (registerTimer !== null) clearTimeout(registerTimer)
        registerTimer = null
        attempt = 0
        deviceId = message.id
        ice = { servers: message.iceServers, ttlSec: message.iceTtlSec, at: Date.now() }
        setStatus({ state: 'online', error: null, retryAt: null })
        emitter.emit('registered', { id: message.id, serverName })
        pingTimer = setInterval(() => {
          if (!send({ t: 'ping' })) return
          pongTimer ??= setTimeout(() => failed('timeout', true), SIGNALING_PONG_TIMEOUT_MS)
        }, SIGNALING_PING_INTERVAL_MS)
        return
      case 'replaced':
        return replaced()
      case 'pong':
      case 'presence':
        return
      case 'ice':
        ice = { servers: message.iceServers, ttlSec: message.iceTtlSec, at: Date.now() }
        for (const waiter of iceWaiters.splice(0)) waiter(ice.servers)
        return
      case 'relay':
        if (status.state === 'online') emitter.emit('relay', message)
        return
      case 'relay-error':
        if (status.state === 'online') emitter.emit('relayError', { sid: message.sid, code: message.code })
        return
      case 'error':
        if (message.code === 'bad-server-name') failed('bad-server-name', false)
        else if (message.code === 'version') failed('version', false)
        else if (message.code === 'bad-signature') failed('rejected', false)
        else if (message.code === 'rate-limited' && status.state !== 'online') failed('rate-limited', true, Math.max(message.retryAfterMs ?? 0, SIGNALING_RECONNECT_BASE_MS))
        return
    }
  }

  function connect(): void {
    abandon()
    if (!started) return
    const url = deps.url()
    const serverName = url === '' ? null : serverNameFromUrl(url)
    deviceId = serverName ? deps.knownId(serverName) : null
    if (url === '' || serverName === null) {
      setStatus({ state: 'unconfigured', url: '', source: 'none', name: null, error: null, retryAt: null })
      return
    }
    if (deps.identity() === null) {
      // Without an identity key the device cannot register (and never pretends to have one).
      setStatus({ state: 'offline', url, source: 'config', name: serverName, error: null, retryAt: null })
      return
    }
    setStatus({ state: 'connecting', url, source: 'config', name: serverName, retryAt: null })

    const mine = generation
    let ws: SocketLike
    try {
      ws = openSocket(url)
    } catch {
      failed('unreachable', true)
      return
    }
    socket = ws
    let gotHello = false
    registerTimer = setTimeout(() => {
      if (mine === generation) failed(gotHello ? 'timeout' : 'not-galmadesk', true)
    }, SIGNALING_REGISTER_TIMEOUT_MS)

    ws.onmessage = (data) => {
      if (mine !== generation) return
      if (pongTimer !== null) clearTimeout(pongTimer)
      pongTimer = null
      const message = readFrame(data)
      if (!message) {
        if (!gotHello) failed('not-galmadesk', true)
        return
      }
      if (!gotHello) {
        if (message.t !== 'hello') return failed('not-galmadesk', true)
        gotHello = true
      }
      onMessage(message, serverName, mine)
    }
    ws.onclose = (code) => {
      if (mine !== generation) return
      if (code === WS_CLOSE.REPLACED) replaced()
      else failed('unreachable', true)
    }
  }

  return {
    on: emitter.on,
    once: emitter.once,
    off: emitter.off,
    get status() {
      return status
    },
    get deviceId() {
      return deviceId
    },
    get serverName() {
      return status.name
    },
    start() {
      if (started) return
      started = true
      attempt = 0
      connect()
    },
    stop() {
      started = false
      abandon(1000)
      setStatus({ state: status.url === '' ? 'unconfigured' : 'offline', error: null, retryAt: null })
    },
    reconnectNow() {
      if (!started) return
      attempt = 0
      connect()
    },
    relay(to, sid, msg) {
      if (status.state !== 'online') return false
      const frame = JSON.stringify({ t: 'relay', to, sid, msg } satisfies ClientToServer)
      if (utf8ByteLength(frame) > SIGNALING_MAX_FRAME_BYTES - SIGNALING_RELAY_HEADROOM_BYTES) return false
      return socket?.send(frame) ?? false
    },
    iceServers() {
      if (status.state !== 'online') return Promise.resolve([])
      const remainingSec = ice.ttlSec - (Date.now() - ice.at) / 1000
      if (ice.ttlSec === 0 || remainingSec >= ICE_REFRESH_MARGIN_SEC) return Promise.resolve(ice.servers)
      return new Promise<IceServer[]>((resolve) => {
        let done = false
        const finish = (servers: IceServer[]): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(servers)
        }
        const timer = setTimeout(() => {
          iceWaiters = iceWaiters.filter((waiter) => waiter !== finish)
          finish([])
        }, ICE_REFRESH_WAIT_MS)
        iceWaiters.push(finish)
        if (!send({ t: 'ice-refresh' })) finish([])
      })
    }
  }
}

/** Connect, wait for a valid `hello` with `v` = 1, close; never registers. */
export function probeServer(input: string, timeoutMs: number = SIGNALING_PROBE_TIMEOUT_MS, openSocket: SocketFactory = defaultSocketFactory): Promise<ServerTestResult> {
  const url = normalizeServerUrl(input)
  if (url === null) return Promise.resolve({ ok: false, error: 'invalid-url' })
  return new Promise<ServerTestResult>((resolve) => {
    const startedAt = performance.now()
    let done = false
    let ws: SocketLike | null = null
    const finish = (result: ServerTestResult): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      ws?.close()
      resolve(result)
    }
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs)
    try {
      ws = openSocket(url)
    } catch {
      finish({ ok: false, error: 'unreachable' })
      return
    }
    let opened = false
    ws.onopen = () => {
      opened = true
    }
    ws.onmessage = (data) => {
      const message = readFrame(data)
      if (!message || message.t !== 'hello') finish({ ok: false, error: 'not-galmadesk' })
      else if (message.v !== PROTOCOL_VERSION) finish({ ok: false, error: 'version' })
      else finish({ ok: true, url, serverVersion: message.serverVersion, latencyMs: Math.round(performance.now() - startedAt) })
    }
    ws.onclose = () => finish({ ok: false, error: opened ? 'not-galmadesk' : 'unreachable' })
  })
}
