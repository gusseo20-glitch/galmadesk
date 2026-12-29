/**
 * SignalingClient: the app's connection to the signaling server (PROTOCOL.md 1, client rules in 1.8).
 *
 * The server is untrusted: this file only moves frames. Everything it emits as `relay` is
 * unverified; the session manager checks every peer message itself.
 */
import WebSocket from 'ws'
import { encodeFields, b64u, fromB64u } from '@core/encoding'
import {
  ICE_REFRESH_MARGIN_SEC,
  NONCE_BYTES,
  PRESENCE_MAX_SUBSCRIPTIONS,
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
import { createEmitter } from '@shared/emitter'
import type { ServerError, ServerStatus, ServerTestResult } from '@shared/ipc'
import {
  ServerToClientSchema,
  normalizeServerUrl,
  parseJson,
  serverNameFromUrl,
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
import type { ConfigStore, IdentityService, LocalServerService, Logger, PeerStore, SignalingClient } from '../types'

const ICE_REFRESH_WAIT_MS = 5_000
/** Minimum time between two `presence-sub` messages (CONTRACT-CHANGELOG A3). */
export const PRESENCE_SUB_DEBOUNCE_MS = 2_000

export interface SignalingClientDeps {
  config: Pick<ConfigStore, 'server' | 'on'>
  identity: Pick<IdentityService, 'error' | 'publicKey' | 'publicKeyB64' | 'sign'>
  peers: Pick<PeerStore, 'getOwnId' | 'setOwnId' | 'list' | 'on'>
  env: { appVersion: string; platform: Platform }
  log: Logger
  /**
   * The embedded LAN server. When the URL in use is the embedded server's, the client dials it only
   * while it is running on that port (ARCHITECTURE.md 6.2) and stays `unconfigured` otherwise.
   */
  localServer?: Pick<LocalServerService, 'status' | 'on'>
  /** 0..1; injected by tests to make the back-off deterministic. */
  random?: () => number
}

type SignalingEvents = {
  status: [status: ServerStatus]
  registered: [info: { id: DeviceId; serverName: string }]
  relay: [message: RelayFromServer]
  relayError: [error: { sid: Sid; code: RelayErrorCode }]
  presence: [id: DeviceId, online: boolean | null]
}

/** Bytes a device signs to register (PROTOCOL.md 1.3). */
export function registrationBytes(serverName: string, serverNonce: Uint8Array, publicKey: Uint8Array): Buffer {
  return encodeFields('GalmaDesk/v1/register', [serverName, serverNonce, publicKey])
}

/** Reconnect delay: min(MAX, BASE * 2^attempt) * random(0.5 .. 1). */
export function reconnectDelayMs(attempt: number, random: number): number {
  const base = Math.min(SIGNALING_RECONNECT_MAX_MS, SIGNALING_RECONNECT_BASE_MS * 2 ** Math.min(attempt, 16))
  return Math.round(base * (0.5 + 0.5 * random))
}

export function createSignalingClient(deps: SignalingClientDeps): SignalingClient {
  const { log } = deps
  const random = deps.random ?? Math.random
  const emitter = createEmitter<SignalingEvents>()

  let started = false
  let socket: WebSocket | null = null
  /** Bumped whenever the current socket is abandoned, so late events of an old socket are ignored. */
  let generation = 0
  let target = deps.config.server()
  let status: ServerStatus = { state: 'unconfigured', url: '', source: 'none', name: null, error: null, retryAt: null }
  let deviceId: DeviceId | null = null
  let attempt = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let registerTimer: ReturnType<typeof setTimeout> | null = null
  let pingTimer: ReturnType<typeof setInterval> | null = null
  let pongTimer: ReturnType<typeof setTimeout> | null = null
  let ice: { servers: IceServer[]; ttlSec: number; at: number } = { servers: [], ttlSec: 0, at: 0 }
  let iceWaiters: ((servers: IceServer[]) => void)[] = []
  const presence = new Map<DeviceId, boolean>()
  let subscribed: DeviceId[] = []
  let lastPresenceSubAt = 0
  let presenceTimer: ReturnType<typeof setTimeout> | null = null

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
    if (presenceTimer !== null) clearTimeout(presenceTimer)
    retryTimer = registerTimer = pongTimer = presenceTimer = null
    pingTimer = null
  }

  const dropPresence = (): void => {
    const ids = [...presence.keys()]
    presence.clear()
    for (const id of ids) emitter.emit('presence', id, null)
  }

  /** Abandons the current socket without touching the status. */
  const abandon = (code?: number): void => {
    generation++
    clearTimers()
    const old = socket
    socket = null
    if (old) {
      old.removeAllListeners()
      old.on('error', () => {})
      try {
        if (old.readyState === WebSocket.OPEN && code !== undefined) old.close(code)
        else old.terminate()
      } catch {
        /* already gone */
      }
    }
    for (const waiter of iceWaiters.splice(0)) waiter([])
    iceWaiters = []
    dropPresence()
  }

  const send = (message: ClientToServer): boolean => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false
    socket.send(JSON.stringify(message))
    return true
  }

  const presenceIds = (serverName: string): DeviceId[] => {
    const last = (peer: { lastOutgoingAt: number | null; lastIncomingAt: number | null }): number => Math.max(peer.lastOutgoingAt ?? 0, peer.lastIncomingAt ?? 0)
    return deps.peers
      .list(serverName)
      .sort((a, b) => Number(b.favorite) - Number(a.favorite) || last(b) - last(a))
      .slice(0, PRESENCE_MAX_SUBSCRIPTIONS)
      .map((peer) => peer.id)
  }

  /**
   * Changelog A3: a `presence-sub` goes out only while registered, only when the id set really
   * changed, and never less than PRESENCE_SUB_DEBOUNCE_MS after the previous one.
   */
  const subscribePresence = (): void => {
    if (status.state !== 'online' || status.name === null) return
    const wait = lastPresenceSubAt + PRESENCE_SUB_DEBOUNCE_MS - Date.now()
    if (wait > 0) {
      presenceTimer ??= setTimeout(() => {
        presenceTimer = null
        subscribePresence()
      }, wait)
      return
    }
    const ids = presenceIds(status.name)
    if (ids.length === subscribed.length && ids.every((id, index) => id === subscribed[index])) return
    subscribed = ids
    for (const id of [...presence.keys()]) if (!ids.includes(id)) presence.delete(id)
    lastPresenceSubAt = Date.now()
    send({ t: 'presence-sub', ids })
  }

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

  const onMessage = (message: ServerToClient, serverName: string): void => {
    switch (message.t) {
      case 'hello': {
        if (status.state === 'online') return
        if (message.v !== PROTOCOL_VERSION) {
          failed('version', false)
          return
        }
        const nonce = fromB64u(message.serverNonce, NONCE_BYTES)
        const sig = deps.identity.sign(registrationBytes(serverName, nonce, deps.identity.publicKey))
        send({
          t: 'register',
          v: PROTOCOL_VERSION,
          pub: deps.identity.publicKeyB64,
          serverName,
          sig: b64u(sig),
          appVersion: deps.env.appVersion,
          platform: deps.env.platform
        })
        return
      }
      case 'registered': {
        if (registerTimer !== null) clearTimeout(registerTimer)
        registerTimer = null
        attempt = 0
        deviceId = message.id
        deps.peers.setOwnId(serverName, message.id)
        ice = { servers: message.iceServers, ttlSec: message.iceTtlSec, at: Date.now() }
        setStatus({ state: 'online', error: null, retryAt: null })
        emitter.emit('registered', { id: message.id, serverName })
        subscribed = []
        subscribePresence()
        pingTimer = setInterval(() => {
          if (!send({ t: 'ping' })) return
          if (pongTimer === null) pongTimer = setTimeout(() => failed('timeout', true), SIGNALING_PONG_TIMEOUT_MS)
        }, SIGNALING_PING_INTERVAL_MS)
        return
      }
      case 'replaced': {
        abandon()
        setStatus({ state: 'replaced', error: null, retryAt: Date.now() + SIGNALING_REPLACED_BACKOFF_MS })
        retryTimer = setTimeout(() => {
          retryTimer = null
          connect()
        }, SIGNALING_REPLACED_BACKOFF_MS)
        return
      }
      case 'pong':
        return
      case 'presence':
        if (!subscribed.includes(message.id)) return
        presence.set(message.id, message.online)
        emitter.emit('presence', message.id, message.online)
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
        log.warn('signaling: server reported an error', { code: message.code })
        if (message.code === 'bad-server-name') failed('bad-server-name', false)
        else if (message.code === 'version') failed('version', false)
        else if (message.code === 'bad-signature') failed('rejected', false)
        else if (message.code === 'rate-limited' && status.state !== 'online') failed('rate-limited', true, Math.max(message.retryAfterMs ?? 0, SIGNALING_RECONNECT_BASE_MS))
        return
    }
  }

  /** False while the URL in use is the embedded server's and that server does not listen (yet). */
  const localServerReady = (url: string): boolean => {
    if (target.source !== 'local-server' || !deps.localServer) return true
    const local = deps.localServer.status
    return local.state === 'running' && new URL(url).port === String(local.port)
  }

  function connect(): void {
    abandon()
    if (!started) return
    target = deps.config.server()
    const url = target.url
    const serverName = url === '' ? null : serverNameFromUrl(url)
    deviceId = serverName ? deps.peers.getOwnId(serverName) : null
    if (url === '' || serverName === null || !localServerReady(url)) {
      setStatus({ state: 'unconfigured', url: '', source: target.source, name: null, error: null, retryAt: null })
      return
    }
    if (deps.identity.error !== null) {
      // Without a readable identity key the device cannot register (and never invents a new key).
      setStatus({ state: 'offline', url, source: target.source, name: serverName, error: null, retryAt: null })
      return
    }
    setStatus({ state: 'connecting', url, source: target.source, name: serverName, retryAt: null })

    const mine = generation
    let ws: WebSocket
    try {
      ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: SIGNALING_MAX_FRAME_BYTES, handshakeTimeout: SIGNALING_REGISTER_TIMEOUT_MS })
    } catch {
      failed('unreachable', true)
      return
    }
    socket = ws
    let gotHello = false
    registerTimer = setTimeout(() => {
      if (mine === generation) failed(gotHello ? 'timeout' : 'not-galmadesk', true)
    }, SIGNALING_REGISTER_TIMEOUT_MS)

    ws.on('message', (data, isBinary) => {
      if (mine !== generation) return
      if (pongTimer !== null) clearTimeout(pongTimer)
      pongTimer = null
      const parsed = isBinary ? null : ServerToClientSchema.safeParse(parseJson(data.toString()))
      if (!parsed || !parsed.success) {
        if (!gotHello) failed('not-galmadesk', true)
        else log.warn('signaling: invalid frame from the server dropped')
        return
      }
      if (!gotHello) {
        if (parsed.data.t !== 'hello') {
          failed('not-galmadesk', true)
          return
        }
        gotHello = true
      }
      onMessage(parsed.data, serverName)
    })
    ws.on('unexpected-response', () => {
      if (mine === generation) failed('not-galmadesk', true)
    })
    ws.on('error', (error) => {
      if (mine !== generation) return
      log.debug('signaling: socket error', { error: error.message })
      failed(/timed out|timeout/i.test(error.message) ? 'timeout' : 'unreachable', true)
    })
    ws.on('close', (code) => {
      if (mine !== generation) return
      if (code === WS_CLOSE.REPLACED) {
        onMessage({ t: 'replaced' }, serverName)
        return
      }
      failed('unreachable', true)
    })
  }

  deps.config.on('changed', () => {
    if (!started) return
    const next = deps.config.server()
    if (next.url !== target.url || next.source !== target.source) {
      attempt = 0
      connect()
    }
  })
  deps.localServer?.on('changed', () => {
    if (!started || deps.config.server().source !== 'local-server') return
    // The embedded server came up (dial it now) or went away (stop retrying a dead port).
    const ready = deps.localServer?.status.state === 'running'
    if (ready ? status.state !== 'online' : status.state !== 'unconfigured') {
      attempt = 0
      connect()
    }
  })
  deps.peers.on('changed', () => subscribePresence())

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
      return Promise.resolve()
    },
    relay(to: DeviceId, sid: Sid, msg: PeerMessage): boolean {
      if (status.state !== 'online') return false
      const frame = JSON.stringify({ t: 'relay', to, sid, msg } satisfies ClientToServer)
      if (Buffer.byteLength(frame) > SIGNALING_MAX_FRAME_BYTES - SIGNALING_RELAY_HEADROOM_BYTES) return false
      if (!socket || socket.readyState !== WebSocket.OPEN) return false
      socket.send(frame)
      return true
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
    },
    presenceOf: (id) => (status.state === 'online' ? (presence.get(id) ?? (subscribed.includes(id) ? false : null)) : null),
    reconnectNow() {
      if (!started) return
      attempt = 0
      connect()
    },
    probe: (url) => probeServer(url)
  }
}

/** `server:test`: connect, wait for a valid `hello` with `v` = 1, close; never registers. */
export function probeServer(input: string, timeoutMs: number = SIGNALING_PROBE_TIMEOUT_MS): Promise<ServerTestResult> {
  const url = normalizeServerUrl(input)
  if (url === null) return Promise.resolve({ ok: false, error: 'invalid-url' })
  return new Promise<ServerTestResult>((resolve) => {
    const startedAt = performance.now()
    let done = false
    let ws: WebSocket
    const finish = (result: ServerTestResult): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        ws.removeAllListeners()
        ws.on('error', () => {})
        ws.terminate()
      } catch {
        /* never opened */
      }
      resolve(result)
    }
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs)
    try {
      ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: SIGNALING_MAX_FRAME_BYTES, handshakeTimeout: timeoutMs })
    } catch {
      finish({ ok: false, error: 'unreachable' })
      return
    }
    ws.on('message', (data, isBinary) => {
      const parsed = isBinary ? null : ServerToClientSchema.safeParse(parseJson(data.toString()))
      if (!parsed || !parsed.success || parsed.data.t !== 'hello') finish({ ok: false, error: 'not-galmadesk' })
      else if (parsed.data.v !== PROTOCOL_VERSION) finish({ ok: false, error: 'version' })
      else finish({ ok: true, url, serverVersion: parsed.data.serverVersion, latencyMs: Math.round(performance.now() - startedAt) })
    })
    ws.on('unexpected-response', () => finish({ ok: false, error: 'not-galmadesk' }))
    ws.on('error', () => finish({ ok: false, error: 'unreachable' }))
    ws.on('close', () => finish({ ok: false, error: 'not-galmadesk' }))
  })
}
