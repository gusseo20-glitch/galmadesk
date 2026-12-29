/**
 * The "viewer core": everything Electron's main process does for a viewer window, re-implemented
 * for a browser page (the Android app is a WebView around this code).
 *
 *   - the device identity (non-extractable Ed25519 key) and the registration on a signaling server
 *   - the complete viewer side of the peer handshake (docs/PROTOCOL.md 2): commit-reveal, transcript
 *     hash, both signatures, the six-digit security code, key pins with trust on first use and the
 *     "key changed" block, the rule that binds `accept.mode` to what this viewer did, password
 *     access (SRP), signed session descriptions with the pinned certificate and the MAC of password
 *     sessions, and the check of the certificate really in use (`rtc:verify`)
 *   - the same `GalmaBridge` surface the desktop viewer window talks to (`viewer:*`, `rtc:*`,
 *     `app:getInfo`…), so `src/renderer/rtc/viewer-connection.ts` runs on it unchanged.
 *
 * It mirrors the viewer half of `src/main/services/session/manager.ts` step by step. Differences:
 * one session at a time; no saved passwords (a phone is lost more easily than a desktop); files and
 * clipboard are refused locally; the phone never hosts, so every host message type is ignored.
 *
 * Hashing and signing are asynchronous here (WebCrypto). Every event (relay message, timer, call
 * from the UI) therefore runs through ONE queue: handlers never interleave.
 */
import {
  CONNECT_PREFLIGHT_MS,
  DEVICE_NAME_MAX,
  HANDSHAKE_STEP_TIMEOUT_MS,
  ICE_CONNECT_TIMEOUT_MS,
  ICE_MAX_CANDIDATES,
  PASSWORD_MAX,
  PUBLIC_KEY_BYTES,
  RECONNECT_TIMEOUT_MS,
  VIEWER_DECISION_GRACE_MS
} from '@shared/constants'
import { createEmitter } from '@shared/emitter'
import type { Lang } from '@shared/i18n'
import type {
  AppInfo,
  ConnectError,
  ConnectStartResult,
  GalmaBridge,
  IpcEventChannel,
  IpcEventMap,
  PasswordPrompt,
  PeerIdentity,
  PeerTrust,
  RtcBeginResult,
  ServerStatus,
  ServerTestResult,
  SessionOutcome,
  ViewerInit,
  ViewerPrefs,
  ViewerRetryResult,
  ViewerState
} from '@shared/ipc'
import {
  HOST_PEER_MESSAGES,
  PeerMessageSchema,
  normalizeServerUrl,
  parseAuthModes,
  parseDeviceId,
  type AuthMode,
  type AuthModes,
  type DeviceId,
  type EndReason,
  type IceCandidate,
  type PeerMessage,
  type PeerMessageOf,
  type Permissions,
  type Platform,
  type RejectReason,
  type RelayErrorCode,
  type RelayFromServer,
  type Sid
} from '@shared/protocol'
import { b64u, ctEqual, fromB64u, type Bytes } from '../core/bytes'
import { ed25519Supported, fingerprint as keyFingerprint, generateIdentity, sign, type WebIdentity } from '../core/ed25519'
import { createSdpChannel, createViewerHandshake, newSid, type SdpChannel, type Transcript, type ViewerHandshake } from '../core/handshake'
import { SUITE_NAME, clientProof, clientStart, clientVerify, type ClientState1, type ClientState2 } from '../core/password-auth'
import { createSignalingClient, probeServer, type SignalingPort } from './signaling'
import type { PeerRecord, Settings, Storage, TouchMode } from './storage'

/**
 * The wire protocol knows three platforms; a phone has to name one of them. Android runs on the
 * Linux kernel, so that is the least wrong value. The device name says that it is a phone.
 */
export const MOBILE_PLATFORM: Platform = 'linux'

const VIEWER_PREFS: ViewerPrefs = { quality: 'auto', codec: 'auto', fps: 30, fit: 'window', keyboardMode: 'text', startFullscreen: false }

/** `reject` reasons reported directly by `connect()`, before any session screen is shown. */
const PREFLIGHT_REJECTS: ReadonlySet<RejectReason> = new Set<RejectReason>(['blocked', 'not-allowed', 'incoming-disabled', 'busy', 'version', 'declined-recently'])

export interface Clock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

export interface MobileCoreOptions {
  storage: Storage
  appVersion: string
  language: Lang
  theme: 'light' | 'dark'
  /** Name shown to the host user (self-reported, e.g. "Android · Pixel 8"). */
  deviceName: string
  /** Tests: an in-memory signaling connection. Default: the real WebSocket client. */
  signaling?: (deps: Parameters<typeof createSignalingClient>[0]) => SignalingPort
  clock?: Clock
  /** Tests: observe what is logged. */
  log?: (message: string, detail?: unknown) => void
}

export interface RecentPeer {
  id: DeviceId
  name: string | null
  platform: Platform | null
  lastConnectedAt: number | null
  /** Fingerprint of the pinned key; null when no key is pinned. */
  pinFingerprint: string | null
}

export interface HomeState {
  /** Identity and settings are loaded. */
  ready: boolean
  /**
   *  unsupported  this WebView has no Ed25519 in WebCrypto (Android System WebView older than 137)
   *  storage      the identity could not be read or stored
   */
  identityError: 'unsupported' | 'storage' | null
  /** Fingerprint of this device's key. */
  fingerprint: string
  server: ServerStatus
  /** This device's id on the current server; null until it registered there once. */
  id: DeviceId | null
  serverUrl: string
  touchMode: TouchMode
  recents: RecentPeer[]
  /** A session screen is (or should be) on screen. */
  sessionId: string | null
}

export interface MobileCore {
  /** The desktop viewer window's bridge, implemented in the page. */
  readonly bridge: GalmaBridge
  readonly home: {
    get(): HomeState
    subscribe(listener: (state: HomeState) => void): () => void
    /** '' removes the server. */
    setServerUrl(input: string): Promise<{ ok: true; url: string } | { ok: false; error: 'invalid-url' }>
    testServer(input: string): Promise<ServerTestResult>
    reconnect(): void
    setTouchMode(mode: TouchMode): void
    connect(args: { id: string; viewOnly: boolean }): Promise<ConnectStartResult>
    /** Forgets a device: history and pinned key. */
    removePeer(id: DeviceId): void
  }
  /** Resolves when identity and settings are loaded and the signaling client was started. */
  readonly ready: Promise<void>
  /** Stops the signaling client and ends a live session (page unload, tests). */
  dispose(): void
}

interface RtcGate {
  begun: boolean
  queue: (() => void)[]
  candidatesIn: number
  candidatesOut: number
}
const newGate = (): RtcGate => ({ begun: false, queue: [], candidatesIn: 0, candidatesOut: 0 })

interface ViewerSession {
  sessionId: string
  hostId: DeviceId
  /** Server name the attempt runs on (pins are scoped to it). */
  server: string
  viewOnly: boolean
  attempt: number
  want: AuthMode
  sid: Sid
  handshake: ViewerHandshake | null
  /** What the handshake waits for next; null once `connect-auth` was verified. */
  awaiting: 'connect-ack' | 'connect-auth' | null
  hostPub: Bytes | null
  hostPubB64: string | null
  authModes: AuthModes | null
  transcript: Transcript | null
  hostDialog: boolean
  awaitInfo: { offers: { interactive: boolean; password: boolean }; expiresAt: number } | null
  /** An `auth-start` was sent in this attempt (see `onAccept`). */
  authStartSent: boolean
  srp: { start: ClientState1; proof: ClientState2 | null; password: string } | null
  /** SRP session key of a password session (SDP MACs). */
  sessionKey: Bytes | null
  sdp: SdpChannel | null
  state: ViewerState
  mode: AuthMode | null
  timers: Map<string, unknown>
  rtc: RtcGate
  /** `connect()` waiting for the first answer. */
  preflight: ((result: ConnectStartResult) => void) | null
  /** Key presented in an attempt that ended with `identity-changed` (for `trustNewKey`). */
  presentedKey: Bytes | null
}

/** The device name as it may travel in the handshake: no control or format characters, bounded. */
export function wireDeviceName(name: string): string {
  let out = ''
  for (const char of name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '')) {
    if (out.length + char.length > DEVICE_NAME_MAX) break
    out += char
  }
  return out.trim()
}

export function createMobileCore(options: MobileCoreOptions): MobileCore {
  const { storage } = options
  const clock = options.clock ?? systemClock
  const log = options.log ?? ((message: string, detail?: unknown): void => console.warn(`[galmadesk] ${message}`, detail ?? ''))

  // ───────────────────────────── state ─────────────────────────────

  let identity: WebIdentity | null = null
  let identityError: HomeState['identityError'] = null
  let ownFingerprint = ''
  let settings: Settings = { serverUrl: '', touchMode: 'direct', ownIds: {} }
  let peers: PeerRecord[] = []
  const pinFingerprints = new Map<string, string>()
  let loaded = false
  let session: ViewerSession | null = null
  /** The session screen is on: `connect()` answered `ok` and the UI has not closed it. */
  let sessionVisible = false
  let disposed = false

  const homeEmitter = createEmitter<{ change: [state: HomeState] }>()
  const events = createEmitter<{ [K in IpcEventChannel]: IpcEventMap[K] }>()

  // One queue for everything that touches the session (see the header).
  let tail: Promise<void> = Promise.resolve()
  const run = <T>(task: () => T | Promise<T>): Promise<T> => {
    const result = tail.then(task)
    tail = result.then(
      () => undefined,
      (error: unknown) => log('unexpected error', error)
    )
    return result
  }

  const signaling: SignalingPort = (options.signaling ?? createSignalingClient)({
    url: () => settings.serverUrl,
    identity: () => {
      const current = identity
      return current ? { publicKey: current.publicKey, sign: (message) => sign(current.privateKey, message) } : null
    },
    knownId: (serverName) => settings.ownIds[serverName] ?? null,
    env: { appVersion: options.appVersion, platform: MOBILE_PLATFORM }
  })

  // ───────────────────────────── persistence ─────────────────────────────

  const persist = (what: 'settings' | 'peers'): void => {
    const job = what === 'settings' ? storage.saveSettings(settings) : storage.savePeers(peers)
    job.catch((error: unknown) => log(`could not save ${what}`, error))
  }

  const peerKey = (server: string, id: DeviceId): string => `${server}|${id}`
  const findPeer = (server: string, id: DeviceId): PeerRecord | undefined => peers.find((peer) => peer.server === server && peer.id === id)
  const ensurePeer = (server: string, id: DeviceId): PeerRecord => {
    let record = findPeer(server, id)
    if (!record) {
      record = { server, id, name: null, platform: null, pin: null, lastConnectedAt: null }
      peers.push(record)
    }
    return record
  }

  /** Compares the presented key with the pin for (server name, device id). */
  const checkPin = (server: string, id: DeviceId, pub: Uint8Array): PeerTrust => {
    const pin = findPeer(server, id)?.pin
    if (!pin) return 'new'
    try {
      return ctEqual(fromB64u(pin.pub, PUBLIC_KEY_BYTES), pub) ? 'known' : 'key-changed'
    } catch {
      return 'key-changed'
    }
  }

  const setPin = async (server: string, id: DeviceId, pub: Uint8Array): Promise<void> => {
    const record = ensurePeer(server, id)
    const encoded = b64u(pub)
    if (record.pin?.pub === encoded) return
    record.pin = { pub: encoded, since: clock.now() }
    pinFingerprints.set(peerKey(server, id), await safeFingerprint(pub))
    persist('peers')
  }

  async function safeFingerprint(pub: Uint8Array | string): Promise<string> {
    try {
      return await keyFingerprint(typeof pub === 'string' ? fromB64u(pub, PUBLIC_KEY_BYTES) : pub)
    } catch {
      return ''
    }
  }

  // ───────────────────────────── home state ─────────────────────────────

  const homeState = (): HomeState => {
    const server = signaling.status
    const recents = server.name
      ? peers
          .filter((peer) => peer.server === server.name && peer.lastConnectedAt !== null)
          .sort((a, b) => (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0))
          .map((peer) => ({ id: peer.id, name: peer.name, platform: peer.platform, lastConnectedAt: peer.lastConnectedAt, pinFingerprint: pinFingerprints.get(peerKey(peer.server, peer.id)) ?? null }))
      : []
    return {
      ready: loaded,
      identityError,
      fingerprint: ownFingerprint,
      server,
      id: signaling.deviceId,
      serverUrl: settings.serverUrl,
      touchMode: settings.touchMode,
      recents,
      sessionId: sessionVisible && session ? session.sessionId : null
    }
  }
  const announce = (): void => homeEmitter.emit('change', homeState())

  // ───────────────────────────── session helpers ─────────────────────────────

  const setTimer = (target: ViewerSession, name: string, ms: number, fn: () => void): void => {
    clearTimer(target, name)
    target.timers.set(
      name,
      clock.setTimeout(() => {
        target.timers.delete(name)
        // through the queue, and only if the session is still the current one
        void run(() => {
          if (session === target) fn()
        })
      }, ms)
    )
  }
  const clearTimer = (target: ViewerSession, name: string): void => {
    const handle = target.timers.get(name)
    if (handle !== undefined) clock.clearTimeout(handle)
    target.timers.delete(name)
  }
  const clearTimers = (target: ViewerSession): void => {
    for (const handle of target.timers.values()) clock.clearTimeout(handle)
    target.timers.clear()
  }

  const relay = (to: DeviceId, sid: Sid, message: PeerMessage): boolean => {
    const sent = signaling.relay(to, sid, message)
    if (!sent) log('relay not sent', { t: message.t })
    return sent
  }

  const emit = <K extends IpcEventChannel>(channel: K, ...args: IpcEventMap[K]): void => events.emit(channel, ...args)

  const setViewerState = (target: ViewerSession, state: ViewerState): void => {
    target.state = state
    emit('viewer:state', state)
  }

  /** Delivers an `rtc:*` event now, or holds it until the connection object called `rtc:begin`. */
  const toConnection = <K extends 'rtc:description' | 'rtc:candidate'>(target: ViewerSession, channel: K, ...args: IpcEventMap[K]): void => {
    const deliver = (): void => emit(channel, ...args)
    if (target.rtc.begun) deliver()
    else target.rtc.queue.push(deliver)
  }

  const isLive = (target: ViewerSession): boolean => target.state.phase === 'negotiating' || target.state.phase === 'connected' || target.state.phase === 'reconnecting'

  const endReasonOf = (outcome: SessionOutcome): EndReason => (outcome.kind === 'ended' ? outcome.reason : outcome.kind === 'rejected' ? 'cancelled' : 'internal-error')

  function preflightError(outcome: SessionOutcome): ConnectError {
    if (outcome.kind === 'rejected') return PREFLIGHT_REJECTS.has(outcome.reason) ? (outcome.reason as ConnectError) : 'internal'
    if (outcome.kind === 'failed') {
      if (outcome.reason === 'peer-offline') return 'peer-offline'
      if (outcome.reason === 'server-lost') return 'server-offline'
    }
    return 'internal'
  }

  const finishViewer = (target: ViewerSession, outcome: SessionOutcome, sendEnd?: EndReason): void => {
    if (target.state.phase === 'ended') return
    const previous = target.state
    const hadConnection = isLive(target)
    clearTimers(target)
    target.rtc.queue = []
    target.srp = null
    target.sessionKey?.fill(0)
    target.sessionKey = null
    target.state = {
      sessionId: target.sessionId,
      attempt: target.attempt,
      peer: previous.peer,
      trust: previous.trust,
      viewOnly: target.viewOnly,
      phase: 'ended',
      outcome,
      connectedAt: 'connectedAt' in previous ? previous.connectedAt : null,
      endedAt: clock.now(),
      canRetry: signaling.status.state === 'online'
    }
    // The connection object says `bye` and closes; the peer also learns through signaling.
    if (hadConnection) emit('session:command', { cmd: 'end', sessionId: target.sessionId, reason: endReasonOf(outcome) })
    if (sendEnd !== undefined) relay(target.hostId, target.sid, { t: 'end', reason: sendEnd })

    const preflight = target.preflight
    if (preflight) {
      // Nothing was shown yet: the attempt ends inside `connect()`.
      target.preflight = null
      if (session === target) session = null
      preflight({ ok: false, error: preflightError(outcome) })
    } else {
      emit('viewer:state', target.state)
    }
    announce()
  }

  const endLocal = (target: ViewerSession, reason: EndReason): void => finishViewer(target, { kind: 'ended', reason, by: 'local' }, reason)
  const protocolError = (target: ViewerSession): void => endLocal(target, 'protocol-error')
  const securityError = (target: ViewerSession): void => endLocal(target, 'security-error')

  const viewerPeer = (target: ViewerSession, extra: Partial<PeerIdentity> = {}): PeerIdentity => ({ id: target.hostId, alias: null, name: null, platform: null, appVersion: null, fingerprint: null, ...extra })

  // ───────────────────────────── viewer handshake (PROTOCOL.md 2.2) ─────────────────────────────

  const startAttempt = async (target: ViewerSession): Promise<boolean> => {
    const ownId = signaling.deviceId
    const me = identity
    if (ownId === null || me === null || signaling.status.state !== 'online') return false
    const sid = newSid()
    target.sid = sid
    target.handshake = await createViewerHandshake({
      sid,
      viewerId: ownId,
      hostId: target.hostId,
      identity: me,
      want: target.want,
      viewerName: wireDeviceName(options.deviceName),
      platform: MOBILE_PLATFORM,
      appVersion: options.appVersion
    })
    target.awaiting = 'connect-ack'
    target.hostPub = null
    target.hostPubB64 = null
    target.authModes = null
    target.transcript = null
    target.hostDialog = false
    target.awaitInfo = null
    target.authStartSent = false
    target.srp = null
    target.sessionKey = null
    target.sdp = null
    target.mode = null
    target.rtc = newGate()
    target.presentedKey = null
    target.state = { sessionId: target.sessionId, attempt: target.attempt, peer: viewerPeer(target), trust: null, viewOnly: target.viewOnly, phase: 'requesting' }
    setTimer(target, 'step', HANDSHAKE_STEP_TIMEOUT_MS, () => finishViewer(target, { kind: 'failed', reason: 'no-response' }, 'timeout'))
    if (!relay(target.hostId, sid, target.handshake.request)) {
      clearTimer(target, 'step')
      return false
    }
    return true
  }

  /** The first answer arrived (or the preflight time is over): the attempt gets its screen. */
  const leavePreflight = (target: ViewerSession): void => {
    const preflight = target.preflight
    if (!preflight) return
    target.preflight = null
    clearTimer(target, 'preflight')
    sessionVisible = true
    preflight({ ok: true, sessionId: target.sessionId })
    announce()
  }

  const onConnectAck = async (target: ViewerSession, message: RelayFromServer, ack: PeerMessageOf<'connect-ack'>): Promise<void> => {
    if (target.awaiting !== 'connect-ack' || !target.handshake) return protocolError(target)
    const result = await target.handshake.onAck(ack, { from: message.from, fromPub: message.fromPub })
    if (!result.ok) return securityError(target)
    target.hostPub = result.hostPub
    target.hostPubB64 = ack.hostPub
    target.authModes = result.authModes
    target.transcript = result.transcript
    const trust = checkPin(target.server, target.hostId, result.hostPub)
    const presentedFingerprint = await safeFingerprint(result.hostPub)
    const peer = viewerPeer(target, { name: ack.hostName, platform: ack.platform, appVersion: ack.appVersion, fingerprint: presentedFingerprint })
    target.state = { ...target.state, peer, trust } as ViewerState
    if (trust === 'key-changed') {
      // Nothing more is sent to a host whose key differs from the pinned one (PROTOCOL.md 2.2 step 2).
      const pin = findPeer(target.server, target.hostId)?.pin
      target.presentedKey = result.hostPub
      leavePreflight(target)
      return finishViewer(target, { kind: 'identity-changed', pinnedFingerprint: pin ? await safeFingerprint(pin.pub) : '', presentedFingerprint, pinnedSince: pin?.since ?? 0 }, 'cancelled')
    }
    if (target.want === 'password' && !parseAuthModes(result.authModes).password) {
      leavePreflight(target)
      return finishViewer(target, { kind: 'failed', reason: 'unattended-disabled' }, 'cancelled')
    }
    const open = await target.handshake.open()
    target.awaiting = 'connect-auth'
    setTimer(target, 'step', HANDSHAKE_STEP_TIMEOUT_MS, () => finishViewer(target, { kind: 'failed', reason: 'no-response' }, 'timeout'))
    leavePreflight(target)
    relay(target.hostId, target.sid, open)
    setViewerState(target, target.state)
  }

  const onConnectAuth = async (target: ViewerSession, auth: PeerMessageOf<'connect-auth'>): Promise<void> => {
    if (target.awaiting !== 'connect-auth' || !target.transcript || !target.handshake) return protocolError(target)
    if (!(await target.handshake.onAuth(auth))) return securityError(target)
    target.awaiting = null
    target.hostDialog = auth.dialog
    clearTimer(target, 'step')
    const waitMs = auth.timeoutSec * 1000
    setTimer(target, 'decision', waitMs + VIEWER_DECISION_GRACE_MS, () => finishViewer(target, { kind: 'ended', reason: 'timeout', by: 'local' }, 'timeout'))
    target.awaitInfo = { offers: parseAuthModes(target.authModes ?? 'interactive'), expiresAt: clock.now() + waitMs }
    setAwaitingAuth(target, { status: 'idle', attemptsLeft: null, retryAt: null, usedSaved: false })
  }

  /** `awaiting-auth` with the given password prompt (first time, and again after every `auth-failed`). */
  function setAwaitingAuth(target: ViewerSession, password: PasswordPrompt): void {
    const previous = target.state
    if (!target.transcript || !target.awaitInfo) return
    setViewerState(target, {
      sessionId: target.sessionId,
      attempt: target.attempt,
      peer: previous.peer,
      trust: previous.trust,
      viewOnly: target.viewOnly,
      phase: 'awaiting-auth',
      sas: target.transcript.sas,
      offers: target.awaitInfo.offers,
      hostDialog: target.hostDialog,
      expiresAt: target.awaitInfo.expiresAt,
      password
    })
  }

  // ───────────────────────────── password access (PROTOCOL.md 2.4) ─────────────────────────────

  /** V→H `auth-start`: phase `authorizing` until `accept` or `auth-failed`. */
  function startPasswordExchange(target: ViewerSession, password: string): void {
    const state = target.state
    if (state.phase !== 'awaiting-auth' || !state.offers.password || !target.transcript) return
    if (typeof password !== 'string' || password.length === 0 || password.length > PASSWORD_MAX) return
    // While the host imposes a delay nothing is sent: it would only be refused.
    if (state.password.retryAt !== null && state.password.retryAt > clock.now()) return
    const start = clientStart()
    target.srp = { start: start.state, proof: null, password }
    target.authStartSent = true
    setTimer(target, 'step', HANDSHAKE_STEP_TIMEOUT_MS, () => finishViewer(target, { kind: 'ended', reason: 'timeout', by: 'local' }, 'timeout'))
    setViewerState(target, { sessionId: target.sessionId, attempt: target.attempt, peer: state.peer, trust: state.trust, viewOnly: target.viewOnly, phase: 'authorizing', sas: target.transcript.sas })
    relay(target.hostId, target.sid, { t: 'auth-start', A: start.message.A })
  }

  const onAuthChallenge = (target: ViewerSession, challenge: PeerMessageOf<'auth-challenge'>): void => {
    const srp = target.srp
    if (target.state.phase !== 'authorizing' || !srp || srp.proof !== null || !target.transcript) return protocolError(target)
    const sid = target.sid
    const current = (): boolean => session === target && target.sid === sid && target.srp === srp && target.state.phase === 'authorizing'
    // The step timer keeps running while the proof is computed (one scrypt: seconds on a phone), so it is
    // re-armed generously here; the computation itself stays outside the queue so that Cancel still works.
    setTimer(target, 'step', HANDSHAKE_STEP_TIMEOUT_MS * 2, () => finishViewer(target, { kind: 'ended', reason: 'timeout', by: 'local' }, 'timeout'))
    clientProof(srp.start, srp.password, { suite: SUITE_NAME, kdf: challenge.kdf, salt: challenge.salt, B: challenge.B }, target.transcript.hash).then(
      (result) =>
        run(() => {
          if (!current()) return
          srp.proof = result.state
          srp.password = ''
          setTimer(target, 'step', HANDSHAKE_STEP_TIMEOUT_MS, () => finishViewer(target, { kind: 'ended', reason: 'timeout', by: 'local' }, 'timeout'))
          relay(target.hostId, target.sid, { t: 'auth-proof', M1: result.message.M1 })
        }),
      () =>
        run(() => {
          // Values outside the group or the accepted parameters: not a host to give a proof to.
          if (current()) securityError(target)
        })
    )
  }

  const onAuthFailed = (target: ViewerSession, failed: PeerMessageOf<'auth-failed'>): void => {
    if (target.state.phase !== 'authorizing' || !target.srp) return protocolError(target)
    target.srp = null
    clearTimer(target, 'step')
    const locked = failed.retryAfterSec > 0
    setAwaitingAuth(target, { status: locked ? 'locked' : 'wrong', attemptsLeft: failed.attemptsLeft, retryAt: locked ? clock.now() + failed.retryAfterSec * 1000 : null, usedSaved: false })
  }

  const onAccept = (target: ViewerSession, accept: PeerMessageOf<'accept'>): void => {
    const state = target.state
    if ((state.phase !== 'awaiting-auth' && state.phase !== 'authorizing') || !target.transcript || !target.hostPub || !identity) return protocolError(target)
    // The mode must match what this viewer did (CONTRACT-CHANGELOG A2, PROTOCOL.md 2.3).
    let sessionKey: Bytes | null = null
    if (accept.mode === 'interactive') {
      // Only when the host said it was asking its user; and, with a key that is not pinned yet, only
      // when no password was offered to it in this attempt (a relay must not turn a password login
      // into an unauthenticated session). With a pinned key either authorisation may win the race.
      if (!target.hostDialog || (state.trust !== 'known' && target.authStartSent)) return securityError(target)
    } else {
      // Password: the host must prove it holds the verifier (M2 over the same transcript).
      const proof = target.srp?.proof
      const verified = proof && accept.M2 !== undefined ? clientVerify(proof, { M2: accept.M2 }) : { ok: false as const }
      if (!verified.ok) return securityError(target)
      sessionKey = verified.sessionKey
    }
    target.srp = null
    target.sessionKey = sessionKey
    clearTimer(target, 'decision')
    clearTimer(target, 'step')
    target.mode = accept.mode
    target.sdp = createSdpChannel({ role: 'viewer', transcript: target.transcript, identity, peerPublicKey: target.hostPub, sessionKey: sessionKey ?? undefined })
    setTimer(target, 'ice', ICE_CONNECT_TIMEOUT_MS, () => endLocal(target, 'ice-failed'))
    setViewerState(target, {
      sessionId: target.sessionId,
      attempt: target.attempt,
      peer: state.peer,
      trust: state.trust,
      viewOnly: target.viewOnly,
      phase: 'negotiating',
      sas: target.transcript.sas,
      mode: accept.mode,
      granted: { ...accept.permissions }
    })
    announce()
  }

  // ───────────────────────────── incoming relay ─────────────────────────────

  const onSdp = async (target: ViewerSession, sdp: PeerMessageOf<'sdp'>): Promise<void> => {
    if (!isLive(target) || !target.sdp) return protocolError(target)
    const opened = await target.sdp.open(sdp)
    if (!opened.ok) {
      log('session description refused', opened.reason)
      return securityError(target)
    }
    target.rtc.candidatesIn = 0
    toConnection(target, 'rtc:description', { sessionId: target.sessionId, type: opened.type, sdp: opened.sdp })
  }

  const onIce = (target: ViewerSession, candidate: IceCandidate | null): void => {
    if (!target.sdp) return
    if (++target.rtc.candidatesIn > ICE_MAX_CANDIDATES) return
    toConnection(target, 'rtc:candidate', { sessionId: target.sessionId, candidate })
  }

  const onRelay = async (message: RelayFromServer): Promise<void> => {
    const target = session
    if (!target || target.state.phase === 'ended' || message.sid !== target.sid) return
    // Only the device that was dialled, and (once known) only with the key of its `connect-ack`.
    if (message.from !== target.hostId) return
    if (target.hostPubB64 !== null && message.fromPub !== target.hostPubB64) return
    const parsed = PeerMessageSchema.safeParse(message.msg)
    // Malformed traffic on the session is a protocol error.
    if (!parsed.success) return protocolError(target)
    const msg = parsed.data
    if (!HOST_PEER_MESSAGES.includes(msg.t)) return protocolError(target)
    switch (msg.t) {
      case 'connect-ack':
        return onConnectAck(target, message, msg)
      case 'connect-auth':
        return onConnectAuth(target, msg)
      case 'accept':
        return onAccept(target, msg)
      case 'auth-challenge':
        return onAuthChallenge(target, msg)
      case 'auth-failed':
        return onAuthFailed(target, msg)
      case 'reject':
        // A reject is only meaningful before the session was authorised.
        if (isLive(target)) return protocolError(target)
        if (!PREFLIGHT_REJECTS.has(msg.reason)) leavePreflight(target)
        return finishViewer(target, { kind: 'rejected', reason: msg.reason })
      case 'sdp':
        return onSdp(target, msg)
      case 'ice':
        return onIce(target, msg.candidate)
      case 'end':
        leavePreflight(target)
        return finishViewer(target, { kind: 'ended', reason: msg.reason, by: 'remote' })
      default:
        return protocolError(target)
    }
  }

  const onRelayError = (error: { sid: Sid; code: RelayErrorCode }): void => {
    const target = session
    if (!target || target.state.phase === 'ended' || error.sid !== target.sid) return
    const phase = target.state.phase
    if (phase === 'connected' || phase === 'reconnecting') return // the session no longer depends on signaling
    if (error.code === 'offline') return finishViewer(target, { kind: 'failed', reason: 'peer-offline' })
    if (target.preflight) {
      const preflight = target.preflight
      target.preflight = null
      clearTimers(target)
      session = null
      return preflight({ ok: false, error: error.code === 'rate-limited' ? 'rate-limited' : 'internal' })
    }
    finishViewer(target, { kind: 'failed', reason: 'server-error' })
  }

  /** Signaling lost: a session that is not connected yet ends locally (PROTOCOL.md 2.6). */
  const onSignalingDown = (): void => {
    const target = session
    if (!target) return
    const phase = target.state.phase
    if (phase !== 'connected' && phase !== 'reconnecting' && phase !== 'ended') finishViewer(target, { kind: 'failed', reason: 'server-lost' })
  }

  // ───────────────────────────── connect ─────────────────────────────

  const connectChecks = (hostId: DeviceId | null): ConnectError | null => {
    if (hostId === null) return 'id-invalid'
    if (signaling.serverName === null) return 'no-server'
    if (hostId === signaling.deviceId) return 'id-self'
    if (signaling.status.state !== 'online' || signaling.deviceId === null || identity === null) return 'server-offline'
    return null
  }

  const connect = (args: { id: string; viewOnly: boolean }): Promise<ConnectStartResult> => {
    const hostId = parseDeviceId(args.id)
    const error = connectChecks(hostId)
    if (error !== null || hostId === null) return Promise.resolve({ ok: false, error: error ?? 'id-invalid' })
    if (session && session.state.phase !== 'ended') {
      // One session at a time on a phone.
      if (session.hostId === hostId && sessionVisible) return Promise.resolve({ ok: true, sessionId: session.sessionId })
      return Promise.resolve({ ok: false, error: 'too-many-sessions' })
    }
    const server = signaling.serverName as string
    const sessionId = newSid()
    return new Promise<ConnectStartResult>((resolve) => {
      const created: ViewerSession = {
        sessionId,
        hostId,
        server,
        viewOnly: args.viewOnly,
        attempt: 1,
        want: 'interactive',
        sid: '',
        handshake: null,
        awaiting: null,
        hostPub: null,
        hostPubB64: null,
        authModes: null,
        transcript: null,
        hostDialog: false,
        awaitInfo: null,
        authStartSent: false,
        srp: null,
        sessionKey: null,
        sdp: null,
        state: { sessionId, attempt: 1, peer: { id: hostId, alias: null, name: null, platform: null, appVersion: null, fingerprint: null }, trust: null, viewOnly: args.viewOnly, phase: 'requesting' },
        mode: null,
        timers: new Map(),
        rtc: newGate(),
        preflight: resolve,
        presentedKey: null
      }
      if (session) clearTimers(session)
      session = created
      sessionVisible = false
      startAttempt(created).then(
        (started) => {
          if (session !== created || created.state.phase === 'ended') return
          if (!started) {
            session = null
            created.preflight = null
            return resolve({ ok: false, error: 'server-offline' })
          }
          if (created.preflight) setTimer(created, 'preflight', CONNECT_PREFLIGHT_MS, () => leavePreflight(created))
        },
        (failure: unknown) => {
          log('the request could not be started', failure)
          if (session === created) session = null
          created.preflight = null
          resolve({ ok: false, error: 'internal' })
        }
      )
    })
  }

  /** `rtc:verify` passed for the first time. */
  const markConnected = async (target: ViewerSession): Promise<void> => {
    clearTimer(target, 'ice')
    const state = target.state
    if (state.phase !== 'negotiating' || !target.hostPub) return
    // First contact, or the user accepted a changed key: the presented key becomes the pin.
    if (state.trust !== 'known') await setPin(target.server, target.hostId, target.hostPub)
    const record = ensurePeer(target.server, target.hostId)
    record.lastConnectedAt = clock.now()
    if (state.peer.name !== null) record.name = state.peer.name
    if (state.peer.platform !== null) record.platform = state.peer.platform
    persist('peers')
    setViewerState(target, { ...state, phase: 'connected', connectedAt: clock.now() })
    announce()
  }

  // ───────────────────────────── the bridge ─────────────────────────────

  const viewerInit = (): ViewerInit => {
    if (!session) throw new Error('no viewer session')
    return { state: session.state, prefs: { ...VIEWER_PREFS }, downloadsDir: '', self: { name: options.deviceName, platform: MOBILE_PLATFORM } }
  }

  const appInfo = (): AppInfo => ({
    name: 'GalmaDesk',
    version: options.appVersion,
    platform: MOBILE_PLATFORM,
    role: 'viewer',
    isPackaged: true,
    e2e: false,
    appearance: { language: options.language, theme: options.theme },
    arch: '',
    versions: { electron: '', chrome: '', node: '' }
  })

  const viewerEnd = (): void => {
    const target = session
    if (!target) return
    if (target.state.phase === 'ended') {
      // What closing the window is on the desktop: the session screen goes away.
      clearTimers(target)
      session = null
      sessionVisible = false
      return announce()
    }
    const phase = target.state.phase
    endLocal(target, phase === 'connected' || phase === 'reconnecting' ? 'hangup' : 'cancelled')
  }

  const viewerRetry = async (args: { want: AuthMode; trustNewKey: boolean }): Promise<ViewerRetryResult> => {
    const target = session
    if (!target || target.state.phase !== 'ended') return { ok: false, error: 'internal' }
    const error = connectChecks(target.hostId)
    if (error !== null) return { ok: false, error }
    if (args.trustNewKey) {
      // Only the key that was presented in the attempt that just ended, and only after that outcome.
      if (target.state.outcome.kind !== 'identity-changed' || !target.presentedKey) return { ok: false, error: 'internal' }
      await setPin(target.server, target.hostId, target.presentedKey)
    }
    target.attempt += 1
    target.want = args.want === 'password' ? 'password' : 'interactive'
    target.server = signaling.serverName ?? target.server
    if (!(await startAttempt(target))) {
      target.attempt -= 1
      return { ok: false, error: 'server-offline' }
    }
    setViewerState(target, target.state)
    announce()
    return { ok: true }
  }

  const rtcBegin = async (): Promise<RtcBeginResult> => {
    const target = session
    if (!target || !isLive(target)) return { ok: false }
    const gate = target.rtc
    let servers: Awaited<ReturnType<SignalingPort['iceServers']>> = []
    try {
      servers = await signaling.iceServers()
    } catch {
      servers = []
    }
    if (session !== target || !isLive(target) || target.rtc !== gate) return { ok: false }
    // Queued descriptions and candidates follow the reply.
    clock.setTimeout(() => {
      if (target.rtc !== gate) return
      gate.begun = true
      for (const deliver of gate.queue.splice(0)) deliver()
    }, 0)
    return { ok: true, config: { iceServers: [...servers], relayOnly: false } }
  }

  const rtcSendDescription = async (description: { type: 'offer' | 'answer'; sdp: string }): Promise<{ ok: boolean }> => {
    const target = session
    if (!target || !isLive(target) || !target.sdp) return { ok: false }
    const sealed = await target.sdp.seal(description.type, description.sdp)
    if (!sealed.ok) {
      log('local description refused', sealed.reason)
      endLocal(target, 'internal-error')
      return { ok: false }
    }
    target.rtc.candidatesOut = 0
    return { ok: relay(target.hostId, target.sid, sealed.message) }
  }

  const rtcVerify = async (args: { fingerprint: string }): Promise<{ ok: boolean }> => {
    const target = session
    if (!target || !isLive(target) || !target.sdp) return { ok: false }
    if (typeof args?.fingerprint !== 'string' || !target.sdp.matchesPinned(args.fingerprint)) {
      log('certificate in use does not match the signed description')
      securityError(target)
      return { ok: false }
    }
    if (target.state.phase === 'negotiating') await markConnected(target)
    return { ok: true }
  }

  const rtcStatus = (status: IpcSendArgs<'rtc:status'>): void => {
    const target = session
    if (!target || !isLive(target)) return
    switch (status.state) {
      case 'reconnecting':
        if (target.state.phase !== 'connected') return
        setViewerState(target, { ...target.state, phase: 'reconnecting', deadline: clock.now() + RECONNECT_TIMEOUT_MS })
        setTimer(target, 'reconnect', RECONNECT_TIMEOUT_MS, () => endLocal(target, 'connection-lost'))
        return
      case 'recovered': {
        const state = target.state
        if (state.phase !== 'reconnecting') return
        const { deadline: _deadline, ...rest } = state
        setViewerState(target, { ...rest, phase: 'connected' })
        clearTimer(target, 'reconnect')
        return
      }
      case 'peer-bye':
        return finishViewer(target, { kind: 'ended', reason: status.reason, by: 'remote' })
      case 'failed':
        log('connection failed', { reason: status.reason, detail: status.detail })
        return endLocal(target, status.reason)
    }
  }

  type IpcSendArgs<K extends keyof import('@shared/ipc').IpcSendMap> = import('@shared/ipc').IpcSendMap[K][0]

  const unavailable = (channel: string): Promise<never> => Promise.reject(new Error(`${channel} is not available on this device`))

  const bridge: GalmaBridge = {
    invoke(channel: string, ...args: unknown[]): Promise<never> {
      const arg = args[0] as never
      const answer = <T>(value: T | Promise<T>): Promise<never> => Promise.resolve(value) as Promise<never>
      switch (channel) {
        case 'app:getInfo':
          return answer(appInfo())
        case 'viewer:getInit':
          return answer(run(viewerInit))
        case 'viewer:submitPassword':
          return answer(
            run(() => {
              const submitted = arg as { password?: unknown } | undefined
              if (session && typeof submitted?.password === 'string') startPasswordExchange(session, submitted.password)
            })
          )
        case 'viewer:end':
          return answer(run(viewerEnd))
        case 'viewer:retry':
          return answer(run(() => viewerRetry(arg)))
        case 'rtc:begin':
          return answer(run(rtcBegin))
        case 'rtc:sendDescription':
          return answer(run(() => rtcSendDescription(arg)))
        case 'rtc:verify':
          return answer(run(() => rtcVerify(arg)))
        // Files are not available on the phone: every request is refused where the desktop would open a file.
        case 'files:pick':
          return answer([])
        case 'files:showInFolder':
          return answer(undefined)
        case 'files:openRead':
          return answer({ ok: false, error: 'not-permitted' })
        case 'files:openWrite':
          return answer({ ok: false, reason: 'not-permitted' })
        case 'files:read':
        case 'files:closeRead':
        case 'files:write':
        case 'files:closeWrite':
          return answer({ ok: false, error: 'io-error' })
        default:
          return unavailable(channel)
      }
    },
    send(channel: string, ...args: unknown[]): void {
      const arg = args[0] as never
      switch (channel) {
        case 'rtc:candidate':
          void run(() => {
            const target = session
            if (!target || !isLive(target) || !target.sdp) return
            if (++target.rtc.candidatesOut > ICE_MAX_CANDIDATES) return
            relay(target.hostId, target.sid, { t: 'ice', candidate: (arg as { candidate: IceCandidate | null }).candidate })
          })
          return
        case 'rtc:status':
          void run(() => rtcStatus(arg))
          return
        case 'viewer:permissions':
          void run(() => {
            const target = session
            // Only a connected session can learn permissions (they come over the verified channel).
            if (!target || target.state.phase !== 'connected') return
            const permissions = (arg as { permissions: Permissions }).permissions
            setViewerState(target, { ...target.state, granted: { control: permissions.control === true, clipboard: permissions.clipboard === true, files: permissions.files === true } })
          })
          return
        // The phone's clipboard is not written, and there are no file handles to drop.
        case 'session:clipboard':
        case 'files:abort':
          return
        default:
          log(`ignored message on ${channel}`)
      }
    },
    on(channel, listener) {
      return events.on(channel, listener as never)
    },
    getPathForFile: () => ''
  } as GalmaBridge

  // ───────────────────────────── start ─────────────────────────────

  signaling.on('relay', (message) => void run(() => onRelay(message)))
  signaling.on('relayError', (error) => void run(() => onRelayError(error)))
  signaling.on('registered', ({ id, serverName }) => {
    if (settings.ownIds[serverName] !== id) {
      settings = { ...settings, ownIds: { ...settings.ownIds, [serverName]: id } }
      persist('settings')
    }
  })
  signaling.on('status', (status) => {
    if (status.state !== 'online') void run(onSignalingDown)
    announce()
  })

  const load = async (): Promise<void> => {
    try {
      settings = await storage.loadSettings()
      peers = await storage.loadPeers()
    } catch (error) {
      log('stored settings could not be read', error)
    }
    for (const peer of peers) if (peer.pin) pinFingerprints.set(peerKey(peer.server, peer.id), await safeFingerprint(peer.pin.pub))
    if (!(await ed25519Supported())) {
      identityError = 'unsupported'
    } else {
      try {
        let stored = await storage.loadIdentity()
        if (!stored) {
          const generated = await generateIdentity()
          stored = { publicKey: generated.publicKey, privateKey: generated.privateKey }
          await storage.saveIdentity(stored)
        }
        if (stored.privateKey.extractable) throw new Error('the stored identity key is extractable')
        identity = { publicKey: new Uint8Array(stored.publicKey), privateKey: stored.privateKey }
        ownFingerprint = await keyFingerprint(identity.publicKey)
      } catch (error) {
        log('the identity key could not be loaded or stored', error)
        identity = null
        identityError = 'storage'
      }
    }
    loaded = true
    if (!disposed) signaling.start()
    announce()
  }
  const ready = load()

  return {
    bridge,
    ready,
    home: {
      get: homeState,
      subscribe: (listener) => homeEmitter.on('change', listener),
      async setServerUrl(input) {
        const trimmed = input.trim()
        const url = trimmed === '' ? '' : normalizeServerUrl(trimmed)
        if (url === null) return { ok: false, error: 'invalid-url' }
        if (url !== settings.serverUrl) {
          settings = { ...settings, serverUrl: url }
          persist('settings')
        }
        signaling.reconnectNow()
        announce()
        return { ok: true, url }
      },
      testServer: (input) => probeServer(input),
      reconnect: () => signaling.reconnectNow(),
      setTouchMode(mode) {
        if (settings.touchMode === mode) return
        settings = { ...settings, touchMode: mode }
        persist('settings')
        announce()
      },
      // The checks run in the queue; the wait for the first answer must not hold it.
      connect: (args) => run(() => ({ pending: connect(args) })).then((box) => box.pending),
      removePeer(id) {
        const server = signaling.serverName
        if (!server) return
        peers = peers.filter((peer) => !(peer.server === server && peer.id === id))
        pinFingerprints.delete(peerKey(server, id))
        persist('peers')
        announce()
      }
    },
    dispose() {
      disposed = true
      if (session && session.state.phase !== 'ended') endLocal(session, 'quit')
      if (session) clearTimers(session)
      signaling.stop()
    }
  }
}
