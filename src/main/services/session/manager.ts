/**
 * SessionManager (M3): the state machines of outgoing (viewer) and incoming (host) sessions,
 * PROTOCOL.md 2 and ARCHITECTURE.md 6.3 / 6.4 (with the amendments A1, A2, A5 (gate), A6, A8 and A9 of
 * docs/CONTRACT-CHANGELOG.md, now part of those documents).
 *
 * Everything outside comes in through `SessionManagerContext` (services of the other modules, read
 * lazily) and `Clock` (time and timers), so the whole behaviour runs in unit tests: two managers
 * joined by an in-memory relay perform the complete handshake.
 *
 * Both ways of authorising a session live here: the accept dialog, and the unattended password
 * (SRP-6a bound to the transcript, PROTOCOL.md 2.4) with its attempt limiter. The host-side chat
 * conversation is kept here too, because the indicator window can be recreated.
 */
import { fingerprint as keyFingerprint } from '@core/identity'
import { b64u, fromB64u } from '@core/encoding'
import {
  AttemptLimiter,
  SUITE_NAME,
  clientProof,
  clientStart,
  clientVerify,
  serverChallenge,
  serverVerify,
  type ClientState1,
  type ClientState2,
  type ServerState
} from '@core/password-auth'
import { clampPermissions, unattendedOffered } from '@shared/config'
import {
  ACCEPT_ARM_DELAY_MS,
  ACCEPT_CANCELLED_LINGER_MS,
  ATTEMPT_LIMITS,
  CHAT_HISTORY_MAX,
  DEVICE_NAME_MAX,
  CONNECT_PREFLIGHT_MS,
  DECLINE_COOLDOWN_MS,
  END_FLUSH_MS,
  HANDSHAKE_STEP_TIMEOUT_MS,
  HOST_REQUESTS_PER_KEY_PER_MINUTE,
  HOST_REQUESTS_PER_MINUTE,
  ICE_CONNECT_TIMEOUT_MS,
  ICE_MAX_CANDIDATES,
  MAX_HOST_SESSIONS,
  MAX_PENDING_HOST_HANDSHAKES,
  MAX_VIEWER_SESSIONS,
  PASSWORD_ONLY_TIMEOUT_SEC,
  PROTOCOL_VERSION,
  PUBLIC_KEY_BYTES,
  RECONNECT_TIMEOUT_MS,
  SID_REPLAY_MAX,
  SID_REPLAY_WINDOW_MS,
  VIEWER_DECISION_GRACE_MS
} from '@shared/constants'
import { createEmitter } from '@shared/emitter'
import type {
  AcceptInit,
  AcceptRespondResult,
  AcceptState,
  ChatMessage,
  ChatSendResult,
  ConnectError,
  ConnectStartResult,
  HostInit,
  HostPhase,
  IncomingRequest,
  IndicatorInit,
  IpcEventMap,
  PasswordPrompt,
  PeerIdentity,
  PeerTrust,
  RtcBeginResult,
  SessionOutcome,
  SessionSummary,
  ViewerInit,
  ViewerRetryResult,
  ViewerState
} from '@shared/ipc'
import type { AcceptDecision, ConnectStartArgs, IncomingChat, LocalCandidate, LocalDescription, RtcStatus, RtcVerifyArgs, SubmitPasswordArgs, ViewerRetryArgs } from '@shared/ipc-schemas'
import {
  HOST_PEER_MESSAGES,
  PeerMessageSchema,
  VIEWER_PEER_MESSAGES,
  formatDeviceId,
  parseAuthModes,
  parseDeviceId,
  formatAuthModes,
  type AuthMode,
  type AuthModes,
  type ConnectRequest,
  type DeviceId,
  type EndReason,
  type PeerMessage,
  type PeerMessageOf,
  type Permissions,
  type RejectReason,
  type RelayErrorCode,
  type RelayFromServer,
  type Sid
} from '@shared/protocol'
import type { MainContext, SessionManager } from '../types'
import {
  createHostHandshake,
  createSdpChannel,
  createViewerHandshake,
  newSid,
  type HostHandshake,
  type SdpChannel,
  type Transcript,
  type ViewerHandshake
} from './handshake'

export type SessionManagerContext = Pick<
  MainContext,
  'env' | 'log' | 'config' | 'identity' | 'peers' | 'windows' | 'notifier' | 'signaling' | 'capability' | 'displays' | 'input'
>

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

export interface SessionManagerOptions {
  clock?: Clock
  /** Tests: fixed local session ids / wire sids. */
  newSid?: () => Sid
  /** Tests: ids of chat lines written on this device. */
  newChatId?: () => string
}

/** What `src/main/ipc/session.ts` needs beyond the `SessionManager` contract. */
export interface SessionManagerHandle extends SessionManager {
  viewerInit(sessionId: string): ViewerInit
  viewerEnd(sessionId: string): void
  viewerRetry(sessionId: string, args: ViewerRetryArgs): Promise<ViewerRetryResult>
  viewerPermissions(sessionId: string, permissions: Permissions): void
  /** `viewer:submitPassword`: starts the SRP exchange; the outcome arrives as `viewer:state`. */
  viewerSubmitPassword(sessionId: string, args: SubmitPasswordArgs): void
  acceptInit(sessionId: string): AcceptInit
  acceptRespond(sessionId: string, decision: AcceptDecision): AcceptRespondResult
  indicatorInit(sessionId: string): IndicatorInit
  hostInit(sessionId: string): HostInit
  /** `chat:send`: the host user wrote in the indicator. */
  chatSend(sessionId: string, text: string): ChatSendResult
  /** `host:chat`: a line from the viewer arrived over the control channel. */
  chatReceived(sessionId: string, message: IncomingChat): void
  rtcBegin(role: 'viewer' | 'host', sessionId: string): Promise<RtcBeginResult>
  rtcSendDescription(role: 'viewer' | 'host', sessionId: string, description: LocalDescription): { ok: boolean }
  rtcVerify(role: 'viewer' | 'host', sessionId: string, args: RtcVerifyArgs): { ok: boolean }
  rtcCandidate(role: 'viewer' | 'host', sessionId: string, candidate: LocalCandidate): void
  rtcStatus(role: 'viewer' | 'host', sessionId: string, status: RtcStatus): void
}

/** `reject` reasons that `connect:start` reports directly, without opening a viewer window. */
const PREFLIGHT_REJECTS: ReadonlySet<RejectReason> = new Set<RejectReason>(['blocked', 'not-allowed', 'incoming-disabled', 'busy', 'version', 'declined-recently'])

/** How many password challenges one incoming session may ask for (the viewer's dialog allows a few tries). */
const MAX_AUTH_STARTS_PER_SESSION = 12
const NO_PERMISSIONS: Permissions = { control: false, clipboard: false, files: false }

type Timers = Map<string, unknown>

interface RtcGate {
  /** The window that owns the connection called `rtc:begin` for the current attempt. */
  begun: boolean
  queue: (() => void)[]
  candidatesIn: number
  candidatesOut: number
}

interface ViewerSession {
  role: 'viewer'
  sessionId: string
  hostId: DeviceId
  /** Server name the attempt runs on (pins are scoped to it). */
  server: string
  viewOnly: boolean
  attempt: number
  want: AuthMode
  sid: Sid
  /** null only before the first attempt started. */
  handshake: ViewerHandshake | null
  /** What the handshake waits for next; null once `connect-auth` was verified. */
  awaiting: 'connect-ack' | 'connect-auth' | null
  hostPub: Uint8Array | null
  hostPubB64: string | null
  /** What the host offered in its `connect-ack` (part of the transcript). */
  authModes: AuthModes | null
  transcript: Transcript | null
  hostDialog: boolean
  /** What `awaiting-auth` shows, kept so that the state can be rebuilt after an `auth-failed`. */
  awaitInfo: { offers: { interactive: boolean; password: boolean }; expiresAt: number } | null
  /** A2: an `auth-start` was sent in this attempt. */
  authStartSent: boolean
  /** The password exchange in flight (PROTOCOL.md 2.4); `proof` once `auth-proof` was sent. */
  srp: { start: ClientState1; proof: ClientState2 | null; password: string; remember: boolean; usedSaved: boolean } | null
  /** SRP session key of a password session (SDP MACs). */
  sessionKey: Buffer | null
  /** Saved when the session connects; only ever set by a verified password accept (A2). */
  passwordToSave: string | null
  /** The saved password was already tried in this attempt. */
  savedTried: boolean
  sdp: SdpChannel | null
  state: ViewerState
  mode: AuthMode | null
  timers: Timers
  rtc: RtcGate
  /** `connect:start` waiting for the first answer. */
  preflight: ((result: ConnectStartResult) => void) | null
  windowOpen: boolean
  /** Key presented in an attempt that ended with `identity-changed` (for `trustNewKey`). */
  presentedKey: Uint8Array | null
}

interface HostSession {
  role: 'host'
  /** = the wire sid */
  sessionId: Sid
  server: string
  viewerId: DeviceId
  viewerPubB64: string
  request: ConnectRequest
  handshake: HostHandshake
  phase: HostPhase | 'ended'
  /** The accept dialog of this session is on screen. */
  dialog: boolean
  /** The session got an accept dialog at some point (it is then shown to the local user as a request). */
  hadDialog: boolean
  /** Server side of the password exchange in flight; one proof per challenge. */
  srp: ServerState | null
  /** `auth-start` messages answered in this session. */
  authStarts: number
  sessionKey: Buffer | null
  transcript: Transcript | null
  trust: PeerTrust
  sdp: SdpChannel | null
  mode: AuthMode | null
  permissions: Permissions
  receivedAt: number
  expiresAt: number
  armedAt: number
  connectedAt: number | null
  acceptStatus: AcceptState['status']
  timers: Timers
  rtc: RtcGate
  /** A6: the indicator was already reopened once. */
  indicatorReopened: boolean
  /** Host-side conversation (ARCHITECTURE.md 7.5). */
  chat: ChatMessage[]
}

type AnySession = ViewerSession | HostSession

const newGate = (): RtcGate => ({ begun: false, queue: [], candidatesIn: 0, candidatesOut: 0 })

function safeFingerprint(pub: Uint8Array | string): string {
  try {
    return keyFingerprint(typeof pub === 'string' ? fromB64u(pub, PUBLIC_KEY_BYTES) : pub)
  } catch {
    return ''
  }
}

/**
 * The device name as it may travel in the handshake: without control or format characters
 * (`DeviceNameSchema` refuses them; CONTRACT-CHANGELOG M4-3) and within the length limit.
 */
export function wireDeviceName(name: string): string {
  let out = ''
  // By code point, so the limit (counted in UTF-16 units) never splits a surrogate pair.
  for (const char of name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '')) {
    if (out.length + char.length > DEVICE_NAME_MAX) break
    out += char
  }
  return out.trim()
}

export function createSessionManager(ctx: SessionManagerContext, options: SessionManagerOptions = {}): SessionManagerHandle {
  const clock = options.clock ?? systemClock
  const makeSid = options.newSid ?? newSid
  const log = ctx.log.child('sessions')
  const emitter = createEmitter<{
    changed: [sessions: SessionSummary[]]
    connected: [session: SessionSummary]
    permissions: [session: SessionSummary]
    ended: [session: SessionSummary, outcome: SessionOutcome]
    incomingPaused: [paused: boolean]
  }>()

  const viewers = new Map<string, ViewerSession>()
  const viewerBySid = new Map<Sid, ViewerSession>()
  const hosts = new Map<Sid, HostSession>()
  let incomingPaused = false
  let started = false

  // Unattended access (host role): failures per viewer key, PROTOCOL.md 2.4.
  const limiter = new AttemptLimiter({ ...ATTEMPT_LIMITS, now: () => clock.now() })
  /** Consecutive wrong proofs per viewer key, to report `attemptsLeft` (the limiter keeps its own count private). */
  const passwordFailures = new Map<string, number>()

  // Admission bookkeeping of the host role.
  const seenSids = new Map<Sid, number>()
  const requestsByKey = new Map<string, number[]>()
  let requestsTotal: number[] = []
  const declinedAt = new Map<string, number>()

  // ───────────────────────────── helpers ─────────────────────────────

  const setTimer = (session: AnySession, name: string, ms: number, fn: () => void): void => {
    clearTimer(session, name)
    session.timers.set(
      name,
      clock.setTimeout(() => {
        session.timers.delete(name)
        fn()
      }, ms)
    )
  }
  const clearTimer = (session: AnySession, name: string): void => {
    const handle = session.timers.get(name)
    if (handle !== undefined) clock.clearTimeout(handle)
    session.timers.delete(name)
  }
  const clearTimers = (session: AnySession): void => {
    for (const handle of session.timers.values()) clock.clearTimeout(handle)
    session.timers.clear()
  }

  const relay = (to: DeviceId, sid: Sid, message: PeerMessage): boolean => {
    const sent = ctx.signaling.relay(to, sid, message)
    if (!sent) log.warn('relay not sent', { t: message.t })
    return sent
  }

  const aliasOf = (server: string, id: DeviceId): string | null => ctx.peers.get(server, id)?.alias ?? null
  const labelOf = (peer: PeerIdentity): string => peer.alias ?? formatDeviceId(peer.id)

  const hostPeer = (session: HostSession): PeerIdentity => ({
    id: session.viewerId,
    alias: aliasOf(session.server, session.viewerId),
    name: session.request.viewerName,
    platform: session.request.platform,
    appVersion: session.request.appVersion,
    fingerprint: safeFingerprint(session.viewerPubB64)
  })

  const hostSummary = (session: HostSession): Extract<SessionSummary, { role: 'host' }> => ({
    sessionId: session.sessionId,
    role: 'host',
    phase: session.phase === 'ended' ? 'connected' : session.phase,
    peer: hostPeer(session),
    trust: session.trust,
    mode: session.mode,
    permissions: { ...session.permissions },
    connectedAt: session.connectedAt
  })

  const viewerSummary = (session: ViewerSession): Extract<SessionSummary, { role: 'viewer' }> => {
    const state = session.state
    return {
      sessionId: session.sessionId,
      role: 'viewer',
      phase: state.phase === 'ended' ? 'requesting' : state.phase,
      peer: state.peer,
      trust: state.trust,
      mode: session.mode,
      permissions: 'granted' in state ? { ...state.granted } : { ...NO_PERMISSIONS },
      connectedAt: 'connectedAt' in state ? state.connectedAt : null,
      viewOnly: session.viewOnly
    }
  }

  /**
   * Live sessions. Host handshakes that nobody was asked about and no password authorised (A1
   * "pending": not proven yet, or waiting for a password proof) are not listed: anyone can start one.
   */
  const list = (): SessionSummary[] => {
    const out: SessionSummary[] = []
    for (const session of hosts.values()) if (hostListed(session)) out.push(hostSummary(session))
    for (const session of viewers.values()) if (session.state.phase !== 'ended') out.push(viewerSummary(session))
    return out
  }

  const announce = (): void => {
    const sessions = list()
    emitter.emit('changed', sessions)
    ctx.windows.broadcast('sessions:changed', sessions)
  }

  const setViewerState = (session: ViewerSession, state: ViewerState): void => {
    session.state = state
    ctx.windows.send({ role: 'viewer', sessionId: session.sessionId }, 'viewer:state', state)
  }

  /** Delivers an `rtc:*` event now, or holds it until the owning window called `rtc:begin`. */
  const toRtcWindow = <K extends 'rtc:description' | 'rtc:candidate'>(session: AnySession, channel: K, ...args: IpcEventMap[K]): void => {
    const deliver = (): void => void ctx.windows.send({ role: session.role, sessionId: session.sessionId }, channel, ...args)
    if (session.rtc.begun) deliver()
    else session.rtc.queue.push(deliver)
  }

  const hostIsAuthorised = (session: HostSession): boolean => session.phase === 'negotiating' || session.phase === 'connected' || session.phase === 'reconnecting'
  /** A1: no person and no password authorised it and it has no dialog on screen. */
  const hostIsPending = (session: HostSession): boolean => (session.phase === 'incoming' || session.phase === 'awaiting-decision') && !session.dialog
  function hostListed(session: HostSession): boolean {
    return session.phase !== 'ended' && (hostIsAuthorised(session) || session.hadDialog)
  }

  // ───────────────────────────── teardown (ARCHITECTURE.md 6.4) ─────────────────────────────

  interface FinishOptions {
    /** `end{reason}` to send through signaling (not when the peer ended the session or a `reject` was sent). */
    sendEnd?: EndReason
    /** What the accept dialog shows while it closes. */
    accept?: AcceptState['status']
  }

  const endReasonOf = (outcome: SessionOutcome): EndReason => (outcome.kind === 'ended' ? outcome.reason : outcome.kind === 'rejected' ? 'cancelled' : 'internal-error')

  const finishHost = (session: HostSession, outcome: SessionOutcome, options: FinishOptions = {}): void => {
    if (session.phase === 'ended') return
    const wasListed = hostListed(session)
    const wasAuthorised = hostIsAuthorised(session)
    const summary = hostSummary(session)
    // 1. ended, timers stopped, queued descriptions dropped
    session.phase = 'ended'
    clearTimers(session)
    session.rtc.queue = []
    session.srp = null
    session.sessionKey = null
    hosts.delete(session.sessionId)
    // 2. listeners clean up in the same tick (input released before anything asynchronous)
    if (wasListed) emitter.emit('ended', summary, outcome)
    // 3. the owning window says `bye` and closes its connection; the peer learns through signaling
    const sessionId = session.sessionId
    if (wasAuthorised) ctx.windows.send({ role: 'host', sessionId }, 'session:command', { cmd: 'end', sessionId, reason: endReasonOf(outcome) })
    if (options.sendEnd !== undefined) relay(session.viewerId, session.sessionId, { t: 'end', reason: options.sendEnd })
    if (session.dialog) {
      session.dialog = false
      session.acceptStatus = options.accept ?? 'cancelled'
      ctx.windows.send({ role: 'accept', sessionId }, 'accept:state', { sessionId, status: session.acceptStatus })
      ctx.windows.close('accept', sessionId, session.acceptStatus === 'cancelled' ? ACCEPT_CANCELLED_LINGER_MS : END_FLUSH_MS)
    }
    // 4. after the flush time the engine and the indicator go away
    if (wasAuthorised) {
      ctx.windows.close('host', sessionId, END_FLUSH_MS)
      ctx.windows.close('indicator', sessionId, END_FLUSH_MS)
      if (outcome.kind === 'ended' && outcome.by === 'remote') ctx.notifier.show({ kind: 'session-ended', peer: labelOf(summary.peer), durationMs: summary.connectedAt === null ? 0 : Math.max(0, clock.now() - summary.connectedAt) })
    }
    log.info('host session ended', { kind: outcome.kind, reason: 'reason' in outcome ? outcome.reason : null })
    // 5.
    if (wasListed) announce()
  }

  const canRetryNow = (): boolean => ctx.signaling.status.state === 'online'

  const finishViewer = (session: ViewerSession, outcome: SessionOutcome, options: FinishOptions = {}): void => {
    if (session.state.phase === 'ended') return
    const summary = viewerSummary(session)
    const previous = session.state
    const hadConnection = previous.phase === 'negotiating' || previous.phase === 'connected' || previous.phase === 'reconnecting'
    clearTimers(session)
    session.rtc.queue = []
    session.srp = null
    session.sessionKey = null
    session.passwordToSave = null
    viewerBySid.delete(session.sid)
    session.state = {
      sessionId: session.sessionId,
      attempt: session.attempt,
      peer: previous.peer,
      trust: previous.trust,
      viewOnly: session.viewOnly,
      phase: 'ended',
      outcome,
      connectedAt: 'connectedAt' in previous ? previous.connectedAt : null,
      endedAt: clock.now(),
      canRetry: canRetryNow()
    }
    emitter.emit('ended', summary, outcome)
    const sessionId = session.sessionId
    if (hadConnection) ctx.windows.send({ role: 'viewer', sessionId }, 'session:command', { cmd: 'end', sessionId, reason: endReasonOf(outcome) })
    if (options.sendEnd !== undefined) relay(session.hostId, session.sid, { t: 'end', reason: options.sendEnd })
    log.info('viewer session ended', { kind: outcome.kind, reason: 'reason' in outcome ? outcome.reason : null })

    const preflight = session.preflight
    if (preflight) {
      // Nothing was shown yet: the attempt ends inside `connect:start`.
      session.preflight = null
      viewers.delete(session.sessionId)
      preflight({ ok: false, error: preflightError(outcome) })
    } else {
      ctx.windows.send({ role: 'viewer', sessionId }, 'viewer:state', session.state)
    }
    announce()
  }

  function preflightError(outcome: SessionOutcome): ConnectError {
    if (outcome.kind === 'rejected') return PREFLIGHT_REJECTS.has(outcome.reason) ? (outcome.reason as ConnectError) : 'internal'
    if (outcome.kind === 'failed') {
      if (outcome.reason === 'peer-offline') return 'peer-offline'
      if (outcome.reason === 'server-lost') return 'server-offline'
    }
    return 'internal'
  }

  const endLocal = (session: AnySession, reason: EndReason): void => {
    const outcome: SessionOutcome = { kind: 'ended', reason, by: 'local' }
    if (session.role === 'host') finishHost(session, outcome, { sendEnd: reason })
    else finishViewer(session, outcome, { sendEnd: reason })
  }

  // ───────────────────────────── host: admission (PROTOCOL.md 2.3, A1, A9) ─────────────────────────────

  const rememberSid = (sid: Sid, now: number): void => {
    seenSids.delete(sid)
    seenSids.set(sid, now)
    while (seenSids.size > SID_REPLAY_MAX) {
      const oldest = seenSids.keys().next()
      if (oldest.done) break
      seenSids.delete(oldest.value)
    }
  }
  const sidWasSeen = (sid: Sid, now: number): boolean => {
    if (hosts.has(sid) || viewerBySid.has(sid)) return true
    const at = seenSids.get(sid)
    return at !== undefined && now - at < SID_REPLAY_WINDOW_MS
  }

  const recent = (times: number[], now: number): number[] => times.filter((at) => now - at < 60_000)

  /** Check 2. True when the request is over a limit (and must be dropped silently). */
  const overRateLimit = (viewerPub: string, pinned: boolean, now: number): boolean => {
    const mine = recent(requestsByKey.get(viewerPub) ?? [], now)
    requestsTotal = recent(requestsTotal, now)
    if (mine.length >= HOST_REQUESTS_PER_KEY_PER_MINUTE) {
      requestsByKey.set(viewerPub, mine)
      return true
    }
    // A1: requests from pinned keys neither count towards nor are dropped by the global limit.
    if (!pinned && requestsTotal.length >= HOST_REQUESTS_PER_MINUTE) return true
    mine.push(now)
    requestsByKey.set(viewerPub, mine)
    if (!pinned) requestsTotal.push(now)
    if (requestsByKey.size > 512) for (const [key, times] of requestsByKey) if (recent(times, now).length === 0) requestsByKey.delete(key)
    return false
  }

  /** What this device offers right now: the dialog when it is allowed, the password when it is allowed AND set. */
  const offeredModes = (): { interactive: boolean; password: boolean } => {
    const config = ctx.config.get()
    return { interactive: config.security.allowInteractive, password: unattendedOffered(config) }
  }

  const canHost = (): boolean => {
    const capability = ctx.capability.get()
    return capability.hosting === 'ok' && capability.screenCapture !== 'denied'
  }

  const rejectRequest = (to: DeviceId, sid: Sid, reason: RejectReason): void => {
    relay(to, sid, { t: 'reject', reason })
  }

  /** Drops a pending handshake, telling its viewer `busy` (A1) or nothing at all (replaced by a newer request). */
  const dropPending = (session: HostSession, tell: boolean): void => {
    if (tell) rejectRequest(session.viewerId, session.sessionId, 'busy')
    finishHost(session, { kind: 'rejected', reason: 'busy' }, { accept: 'cancelled' })
  }

  const onConnectRequest = (message: RelayFromServer, request: ConnectRequest): void => {
    const now = clock.now()
    const ownId = ctx.signaling.deviceId
    const server = ctx.signaling.serverName
    if (ownId === null || server === null || ctx.identity.error) return
    // The server's claim and the message must agree, and the request must be for this device.
    if (message.from !== request.viewerId || message.fromPub !== request.viewerPub || request.hostId !== ownId) return
    // A9: a sid is never accepted twice.
    if (sidWasSeen(message.sid, now)) return

    const { sid } = message
    const viewerId = request.viewerId
    // 1
    if (request.v !== PROTOCOL_VERSION) return rejectRequest(viewerId, sid, 'version')
    let viewerPub: Buffer
    try {
      viewerPub = fromB64u(request.viewerPub, PUBLIC_KEY_BYTES)
    } catch {
      return
    }
    const trust = ctx.peers.checkPin(server, viewerId, viewerPub)
    const pinned = trust === 'known'
    // 2
    if (overRateLimit(request.viewerPub, pinned, now)) return
    // Remembered only once the request passed the rate limit: junk cannot push real sids out of the list.
    rememberSid(message.sid, now)
    const security = ctx.config.get().security
    // 3, 4
    if (security.blocklist.includes(viewerId)) return rejectRequest(viewerId, sid, 'blocked')
    if (security.allowlist.length > 0 && !security.allowlist.includes(viewerId)) return rejectRequest(viewerId, sid, 'not-allowed')
    // 5
    const offers = offeredModes()
    const authModes = formatAuthModes(offers)
    if (incomingPaused || !canHost() || authModes === null) return rejectRequest(viewerId, sid, 'incoming-disabled')
    // 6 (A1)
    const live = [...hosts.values()]
    if (live.filter(hostIsAuthorised).length >= MAX_HOST_SESSIONS) return rejectRequest(viewerId, sid, 'busy')
    const needsDialog = request.want !== 'password' || !offers.password
    if (needsDialog && live.some((other) => other.dialog && other.viewerPubB64 !== request.viewerPub)) return rejectRequest(viewerId, sid, 'busy')
    // 7
    const declined = declinedAt.get(request.viewerPub)
    if (needsDialog && offers.interactive && declined !== undefined && now - declined < DECLINE_COOLDOWN_MS) return rejectRequest(viewerId, sid, 'declined-recently')
    // A1.3: one handshake per key; the newer request silently replaces the older one.
    for (const other of live) if (other.viewerPubB64 === request.viewerPub && !hostIsAuthorised(other)) dropPending(other, false)
    // A1.4
    const pending = [...hosts.values()].filter(hostIsPending)
    if (pending.length >= MAX_PENDING_HOST_HANDSHAKES) {
      const victim = pinned ? pending.find((other) => other.trust !== 'known') : undefined
      if (!victim) return rejectRequest(viewerId, sid, 'busy')
      dropPending(victim, true)
    }

    const handshake = createHostHandshake({
      sid,
      request,
      identity: ctx.identity,
      authModes,
      hostName: wireDeviceName(ctx.config.get().general.deviceName),
      platform: ctx.env.platform,
      appVersion: ctx.env.appVersion
    })
    const session: HostSession = {
      role: 'host',
      sessionId: sid,
      server,
      viewerId,
      viewerPubB64: request.viewerPub,
      request,
      handshake,
      phase: 'incoming',
      dialog: false,
      hadDialog: false,
      srp: null,
      authStarts: 0,
      sessionKey: null,
      transcript: null,
      trust,
      sdp: null,
      mode: null,
      permissions: { ...NO_PERMISSIONS },
      receivedAt: now,
      expiresAt: 0,
      armedAt: Number.POSITIVE_INFINITY,
      connectedAt: null,
      acceptStatus: 'pending',
      timers: new Map(),
      rtc: newGate(),
      indicatorReopened: false,
      chat: []
    }
    hosts.set(sid, session)
    // Timers are always armed before the message that can be answered leaves.
    setTimer(session, 'step', HANDSHAKE_STEP_TIMEOUT_MS, () => endLocal(session, 'timeout'))
    relay(viewerId, sid, handshake.ack)
  }

  /** Permissions to pre-select in the accept dialog (IncomingRequest.permissions). */
  const preselected = (session: HostSession): Permissions => {
    if (session.trust === 'key-changed') return { ...NO_PERMISSIONS }
    const remembered = session.trust === 'known' ? ctx.peers.get(session.server, session.viewerId)?.rememberedPermissions : null
    return clampPermissions(remembered ?? ctx.config.get().security.defaultPermissions, { control: ctx.capability.controlAvailable() })
  }

  const onConnectOpen = (session: HostSession, open: PeerMessageOf<'connect-open'>): void => {
    if (session.phase !== 'incoming') return endLocal(session, 'protocol-error')
    const result = session.handshake.onOpen(open)
    if (!result.ok) {
      log.warn('handshake refused', { reason: result.reason })
      return endLocal(session, 'security-error')
    }
    const offers = parseAuthModes(session.handshake.ack.authModes)
    if (session.request.want === 'password' && !offers.password) {
      rejectRequest(session.viewerId, session.sessionId, 'incoming-disabled')
      return finishHost(session, { kind: 'rejected', reason: 'incoming-disabled' })
    }
    const dialog = offers.interactive && session.request.want === 'interactive'
    // The slot may have been taken while this handshake was in flight (A1).
    const others = [...hosts.values()].filter((other) => other !== session)
    if (others.some(hostIsAuthorised) || (dialog && others.some((other) => other.dialog)) || incomingPaused) {
      rejectRequest(session.viewerId, session.sessionId, 'busy')
      return finishHost(session, { kind: 'rejected', reason: 'busy' })
    }
    if (!dialog && !offers.password) {
      // Nothing can authorise this request (the dialog is off, or the viewer did not ask for it).
      rejectRequest(session.viewerId, session.sessionId, 'incoming-disabled')
      return finishHost(session, { kind: 'rejected', reason: 'incoming-disabled' })
    }
    const now = clock.now()
    const timeoutSec = dialog ? ctx.config.get().security.requestTimeoutSec : PASSWORD_ONLY_TIMEOUT_SEC
    session.transcript = result.transcript
    session.phase = 'awaiting-decision'
    session.expiresAt = now + timeoutSec * 1000
    // Re-evaluated now that the key is proven (the pin may have changed since the request arrived).
    session.trust = ctx.peers.checkPin(session.server, session.viewerId, session.handshake.viewerPub)
    clearTimer(session, 'step')
    if (!dialog) {
      // Password only: nobody is asked and nothing is shown; the session stays pending (A1) until
      // the proof arrives or the time is over.
      setTimer(session, 'decision', timeoutSec * 1000, () => {
        rejectRequest(session.viewerId, session.sessionId, 'timeout')
        finishHost(session, { kind: 'rejected', reason: 'timeout' })
      })
      relay(session.viewerId, session.sessionId, { t: 'connect-auth', sigH: result.sigH, timeoutSec, dialog })
      return
    }
    session.permissions = preselected(session)
    setTimer(session, 'decision', timeoutSec * 1000, () => {
      rejectRequest(session.viewerId, session.sessionId, 'timeout')
      ctx.notifier.show({ kind: 'request-missed', peer: labelOf(hostPeer(session)) })
      finishHost(session, { kind: 'rejected', reason: 'timeout' }, { accept: 'expired' })
    })
    session.dialog = true
    session.hadDialog = true
    session.acceptStatus = 'pending'
    // A9: the arm delay counts from the moment the dialog is (re)shown.
    session.armedAt = now + ACCEPT_ARM_DELAY_MS
    ctx.windows.openAccept(session.sessionId)
    announce()
    relay(session.viewerId, session.sessionId, { t: 'connect-auth', sigH: result.sigH, timeoutSec, dialog })
  }

  const incomingRequest = (session: HostSession): IncomingRequest => ({
    sessionId: session.sessionId,
    viewer: hostPeer(session),
    trust: session.trust,
    sas: session.transcript?.sas ?? '',
    permissions: { ...session.permissions },
    controlAvailable: ctx.capability.controlAvailable(),
    canRemember: session.trust !== 'key-changed',
    receivedAt: session.receivedAt,
    lastConnectedAt: session.trust === 'known' ? (ctx.peers.get(session.server, session.viewerId)?.lastIncomingAt ?? null) : null,
    expiresAt: session.expiresAt,
    armedAt: session.armedAt
  })

  /** `password` carries what only a verified proof produces: the server proof `M2` and the SRP session key. */
  const authorise = (session: HostSession, permissions: Permissions, password?: { M2: string; sessionKey: Buffer }): void => {
    const transcript = session.transcript
    if (!transcript) return
    const mode: AuthMode = password ? 'password' : 'interactive'
    session.mode = mode
    session.permissions = clampPermissions(permissions, { control: ctx.capability.controlAvailable() })
    session.phase = 'negotiating'
    session.srp = null
    session.sessionKey = password?.sessionKey ?? null
    clearTimer(session, 'decision')
    // In a password session every description also carries a MAC under the SRP key (PROTOCOL.md 2.5).
    session.sdp = createSdpChannel({ role: 'host', transcript, identity: ctx.identity, peerPublicKey: session.handshake.viewerPub, sessionKey: password?.sessionKey })
    setTimer(session, 'ice', ICE_CONNECT_TIMEOUT_MS, () => endLocal(session, 'ice-failed'))
    relay(session.viewerId, session.sessionId, { t: 'accept', mode, permissions: { ...session.permissions }, ...(password ? { M2: password.M2 } : {}) })
    // A1: the slot is taken now; every other handshake learns it.
    for (const other of [...hosts.values()]) if (other !== session && !hostIsAuthorised(other)) dropPending(other, true)
    ctx.windows.openHost(session.sessionId)
    ctx.windows.openIndicator(session.sessionId)
    announce()
  }

  const decline = (session: HostSession): void => {
    declinedAt.set(session.viewerPubB64, clock.now())
    if (declinedAt.size > 512) for (const [key, at] of declinedAt) if (clock.now() - at >= DECLINE_COOLDOWN_MS) declinedAt.delete(key)
    rejectRequest(session.viewerId, session.sessionId, 'declined')
    finishHost(session, { kind: 'rejected', reason: 'declined' }, { accept: 'answered' })
  }

  // ───────────────────────────── host: password access (PROTOCOL.md 2.4) ─────────────────────────────

  const sendAuthFailed = (session: HostSession, attemptsLeft: number, retryAfterMs: number): void => {
    relay(session.viewerId, session.sessionId, { t: 'auth-failed', attemptsLeft, retryAfterSec: Math.min(86_400, Math.ceil(Math.max(0, retryAfterMs) / 1000)) })
  }

  /**
   * May this key try a password now? The per-key back-off always applies. The global throttle does
   * not apply to a key that is pinned for this viewer id (A8): otherwise anyone could lock the owner
   * out by burning the global budget.
   */
  const passwordAttemptAllowed = (session: HostSession): { allowed: boolean; retryAfterMs: number } => {
    const decision = limiter.check(session.viewerPubB64)
    if (decision.allowed) return { allowed: true, retryAfterMs: 0 }
    if (decision.reason === 'global-throttle' && ctx.peers.checkPin(session.server, session.viewerId, session.handshake.viewerPub) === 'known') return { allowed: true, retryAfterMs: 0 }
    return { allowed: false, retryAfterMs: decision.retryAfterMs }
  }

  const onAuthStart = (session: HostSession, start: PeerMessageOf<'auth-start'>): void => {
    // Whichever authorisation completes first wins; later ones are ignored.
    if (hostIsAuthorised(session)) return
    const transcript = session.transcript
    // `auth-start` is only valid once the transcript is proven and when the password was offered in it.
    if (session.phase !== 'awaiting-decision' || !transcript || !parseAuthModes(session.handshake.ack.authModes).password) return endLocal(session, 'protocol-error')
    // A new `auth-start` discards an unfinished exchange.
    session.srp = null
    const credentials = ctx.config.get().security.unattended
    if (!unattendedOffered(ctx.config.get()) || credentials === null) {
      // Switched off (or the password removed) since the request was admitted.
      if (session.dialog) return sendAuthFailed(session, 0, 86_400_000)
      rejectRequest(session.viewerId, session.sessionId, 'incoming-disabled')
      return finishHost(session, { kind: 'rejected', reason: 'incoming-disabled' })
    }
    const allowed = passwordAttemptAllowed(session)
    if (!allowed.allowed) return sendAuthFailed(session, 0, allowed.retryAfterMs)
    // Each challenge costs three large exponentiations on this thread: a session gets a few, not a stream.
    session.authStarts += 1
    if (session.authStarts > MAX_AUTH_STARTS_PER_SESSION) return endLocal(session, 'protocol-error')
    try {
      const challenge = serverChallenge({ v: 1, suite: SUITE_NAME, kdf: credentials.kdf, salt: credentials.salt, verifier: credentials.verifier }, { suite: SUITE_NAME, A: start.A }, transcript.hash)
      session.srp = challenge.state
      relay(session.viewerId, session.sessionId, { t: 'auth-challenge', salt: challenge.message.salt, kdf: { ...credentials.kdf }, B: challenge.message.B })
    } catch {
      // An `A` outside the group is never an accident.
      log.warn('password exchange refused: invalid public value')
      endLocal(session, 'security-error')
    }
  }

  const onAuthProof = (session: HostSession, proof: PeerMessageOf<'auth-proof'>): void => {
    if (hostIsAuthorised(session)) return
    const state = session.srp
    if (session.phase !== 'awaiting-decision' || !state) return endLocal(session, 'protocol-error')
    session.srp = null
    // Checked again here: several pending handshakes may each hold a challenge issued before the
    // throttle filled up.
    const stillAllowed = passwordAttemptAllowed(session)
    if (!stillAllowed.allowed) return sendAuthFailed(session, 0, stillAllowed.retryAfterMs)
    const key = session.viewerPubB64
    const verified = serverVerify(state, { M1: proof.M1 })
    if (!verified.ok) {
      // A failure is counted only here: for a wrong proof.
      limiter.recordFailure(key)
      const failures = (passwordFailures.get(key) ?? 0) + 1
      passwordFailures.set(key, failures)
      if (passwordFailures.size > 10_000) passwordFailures.clear()
      const next = passwordAttemptAllowed(session)
      log.warn('unattended access: wrong password', { failures })
      return sendAuthFailed(session, next.allowed ? Math.max(0, ATTEMPT_LIMITS.freeFailures - failures) : 0, next.retryAfterMs)
    }
    limiter.recordSuccess(key)
    passwordFailures.delete(key)
    // The slot may have been taken while the exchange was in flight (A1).
    if ([...hosts.values()].some((other) => other !== session && hostIsAuthorised(other)) || incomingPaused || !canHost()) {
      rejectRequest(session.viewerId, session.sessionId, 'busy')
      return finishHost(session, { kind: 'rejected', reason: 'busy' }, { accept: 'cancelled' })
    }
    if (session.dialog) {
      // The password won the race against the person at the dialog.
      session.dialog = false
      session.acceptStatus = 'authorized'
      ctx.windows.send({ role: 'accept', sessionId: session.sessionId }, 'accept:state', { sessionId: session.sessionId, status: 'authorized' })
      ctx.windows.close('accept', session.sessionId, END_FLUSH_MS)
    }
    log.info('unattended access: password accepted')
    authorise(session, ctx.config.get().security.unattendedPermissions, { M2: verified.message.M2, sessionKey: verified.sessionKey })
  }

  // ───────────────────────────── viewer ─────────────────────────────

  const viewerPeer = (session: ViewerSession, extra: Partial<PeerIdentity> = {}): PeerIdentity => ({
    id: session.hostId,
    alias: aliasOf(session.server, session.hostId),
    name: null,
    platform: null,
    appVersion: null,
    fingerprint: null,
    ...extra
  })

  const startAttempt = (session: ViewerSession): boolean => {
    const ownId = ctx.signaling.deviceId
    if (ownId === null) return false
    const sid = makeSid()
    session.sid = sid
    const handshake = createViewerHandshake({
      sid,
      viewerId: ownId,
      hostId: session.hostId,
      identity: ctx.identity,
      want: session.want,
      viewerName: wireDeviceName(ctx.config.get().general.deviceName),
      platform: ctx.env.platform,
      appVersion: ctx.env.appVersion
    })
    session.handshake = handshake
    session.awaiting = 'connect-ack'
    session.hostPub = null
    session.hostPubB64 = null
    session.authModes = null
    session.transcript = null
    session.hostDialog = false
    session.awaitInfo = null
    session.authStartSent = false
    session.srp = null
    session.sessionKey = null
    session.passwordToSave = null
    session.savedTried = false
    session.sdp = null
    session.mode = null
    session.rtc = newGate()
    session.presentedKey = null
    viewerBySid.set(sid, session)
    session.state = { sessionId: session.sessionId, attempt: session.attempt, peer: viewerPeer(session), trust: null, viewOnly: session.viewOnly, phase: 'requesting' }
    setTimer(session, 'step', HANDSHAKE_STEP_TIMEOUT_MS, () => finishViewer(session, { kind: 'failed', reason: 'no-response' }, { sendEnd: 'timeout' }))
    if (!relay(session.hostId, sid, handshake.request)) {
      clearTimer(session, 'step')
      viewerBySid.delete(sid)
      return false
    }
    return true
  }

  /** The first answer arrived (or the preflight time is over): the attempt gets its window. */
  const leavePreflight = (session: ViewerSession): void => {
    const preflight = session.preflight
    if (!preflight) return
    session.preflight = null
    clearTimer(session, 'preflight')
    session.windowOpen = true
    ctx.windows.openViewer(session.sessionId, labelOf(session.state.peer))
    preflight({ ok: true, sessionId: session.sessionId })
  }

  const onConnectAck = (session: ViewerSession, message: RelayFromServer, ack: PeerMessageOf<'connect-ack'>): void => {
    if (session.awaiting !== 'connect-ack' || !session.handshake) return finishViewer(session, { kind: 'ended', reason: 'protocol-error', by: 'local' }, { sendEnd: 'protocol-error' })
    const result = session.handshake.onAck(ack, { from: message.from, fromPub: message.fromPub })
    if (!result.ok) return finishViewer(session, { kind: 'ended', reason: 'security-error', by: 'local' }, { sendEnd: 'security-error' })
    session.hostPub = result.hostPub
    session.hostPubB64 = ack.hostPub
    session.authModes = result.authModes
    session.transcript = result.transcript
    const trust = ctx.peers.checkPin(session.server, session.hostId, result.hostPub)
    const peer = viewerPeer(session, { name: ack.hostName, platform: ack.platform, appVersion: ack.appVersion, fingerprint: safeFingerprint(result.hostPub) })
    session.state = { ...session.state, peer, trust } as ViewerState
    if (trust === 'key-changed') {
      // Nothing more is sent to a host whose key differs from the pinned one (PROTOCOL.md 2.2 step 2).
      const pin = ctx.peers.get(session.server, session.hostId)?.pin
      session.presentedKey = result.hostPub
      leavePreflight(session)
      return finishViewer(
        session,
        { kind: 'identity-changed', pinnedFingerprint: pin ? safeFingerprint(pin.pub) : '', presentedFingerprint: safeFingerprint(result.hostPub), pinnedSince: pin?.since ?? 0 },
        { sendEnd: 'cancelled' }
      )
    }
    if (session.want === 'password' && !parseAuthModes(result.authModes).password) {
      leavePreflight(session)
      return finishViewer(session, { kind: 'failed', reason: 'unattended-disabled' }, { sendEnd: 'cancelled' })
    }
    session.awaiting = 'connect-auth'
    setTimer(session, 'step', HANDSHAKE_STEP_TIMEOUT_MS, () => finishViewer(session, { kind: 'failed', reason: 'no-response' }, { sendEnd: 'timeout' }))
    leavePreflight(session)
    relay(session.hostId, session.sid, session.handshake.open())
    setViewerState(session, session.state)
    announce()
  }

  const onConnectAuth = (session: ViewerSession, auth: PeerMessageOf<'connect-auth'>): void => {
    if (session.awaiting !== 'connect-auth' || !session.transcript || !session.handshake) return finishViewer(session, { kind: 'ended', reason: 'protocol-error', by: 'local' }, { sendEnd: 'protocol-error' })
    if (!session.handshake.onAuth(auth)) return finishViewer(session, { kind: 'ended', reason: 'security-error', by: 'local' }, { sendEnd: 'security-error' })
    session.awaiting = null
    session.hostDialog = auth.dialog
    clearTimer(session, 'step')
    const now = clock.now()
    const waitMs = auth.timeoutSec * 1000
    setTimer(session, 'decision', waitMs + VIEWER_DECISION_GRACE_MS, () => finishViewer(session, { kind: 'ended', reason: 'timeout', by: 'local' }, { sendEnd: 'timeout' }))
    session.awaitInfo = { offers: parseAuthModes(session.authModes ?? 'interactive'), expiresAt: now + waitMs }
    setAwaitingAuth(session, { status: 'idle', attemptsLeft: null, retryAt: null, usedSaved: false })
    announce()
    // A password saved for this host (bound to its pinned key) is tried once, without asking.
    const sid = session.sid
    if (session.awaitInfo.offers.password && session.state.trust === 'known' && ctx.peers.get(session.server, session.hostId)?.hasSavedPassword) {
      session.savedTried = true
      void ctx.peers.readPassword(session.server, session.hostId).then(
        (password) => {
          if (password !== null && session.sid === sid && session.state.phase === 'awaiting-auth') startPasswordExchange(session, password, false, true)
        },
        () => {}
      )
    }
  }

  /** `awaiting-auth` with the given password prompt (first time, and again after every `auth-failed`). */
  function setAwaitingAuth(session: ViewerSession, password: PasswordPrompt): void {
    const previous = session.state
    if (!session.transcript || !session.awaitInfo) return
    setViewerState(session, {
      sessionId: session.sessionId,
      attempt: session.attempt,
      peer: previous.peer,
      trust: previous.trust,
      viewOnly: session.viewOnly,
      phase: 'awaiting-auth',
      sas: session.transcript.sas,
      offers: session.awaitInfo.offers,
      hostDialog: session.hostDialog,
      expiresAt: session.awaitInfo.expiresAt,
      password
    })
  }

  const viewerProtocolError = (session: ViewerSession): void => finishViewer(session, { kind: 'ended', reason: 'protocol-error', by: 'local' }, { sendEnd: 'protocol-error' })
  const viewerSecurityError = (session: ViewerSession): void => finishViewer(session, { kind: 'ended', reason: 'security-error', by: 'local' }, { sendEnd: 'security-error' })

  /** V→H `auth-start`: phase `authorizing` until `accept` or `auth-failed` (PROTOCOL.md 2.4, 2.9). */
  function startPasswordExchange(session: ViewerSession, password: string, remember: boolean, usedSaved: boolean): void {
    const state = session.state
    if (state.phase !== 'awaiting-auth' || !state.offers.password || !session.transcript) return
    // While the host imposes a delay nothing is sent: it would only be refused.
    if (state.password.retryAt !== null && state.password.retryAt > clock.now()) return
    const start = clientStart()
    session.srp = { start: start.state, proof: null, password, remember, usedSaved }
    session.authStartSent = true
    setTimer(session, 'step', HANDSHAKE_STEP_TIMEOUT_MS, () => finishViewer(session, { kind: 'ended', reason: 'timeout', by: 'local' }, { sendEnd: 'timeout' }))
    setViewerState(session, { sessionId: session.sessionId, attempt: session.attempt, peer: state.peer, trust: state.trust, viewOnly: session.viewOnly, phase: 'authorizing', sas: session.transcript.sas })
    announce()
    relay(session.hostId, session.sid, { t: 'auth-start', A: start.message.A })
  }

  const onAuthChallenge = (session: ViewerSession, challenge: PeerMessageOf<'auth-challenge'>): void => {
    const srp = session.srp
    if (session.state.phase !== 'authorizing' || !srp || srp.proof !== null || !session.transcript) return viewerProtocolError(session)
    const sid = session.sid
    // One scrypt (the schema bounds its cost) and two exponentiations; off the event loop.
    clientProof(srp.start, srp.password, { suite: SUITE_NAME, kdf: challenge.kdf, salt: challenge.salt, B: challenge.B }, session.transcript.hash).then(
      (result) => {
        if (session.sid !== sid || session.srp !== srp || session.state.phase !== 'authorizing') return
        srp.proof = result.state
        setTimer(session, 'step', HANDSHAKE_STEP_TIMEOUT_MS, () => finishViewer(session, { kind: 'ended', reason: 'timeout', by: 'local' }, { sendEnd: 'timeout' }))
        relay(session.hostId, session.sid, { t: 'auth-proof', M1: result.message.M1 })
      },
      () => {
        // Values outside the group or the accepted parameters: not a host to give a proof to.
        if (session.sid === sid && session.srp === srp && session.state.phase === 'authorizing') viewerSecurityError(session)
      }
    )
  }

  const onAuthFailed = (session: ViewerSession, failed: PeerMessageOf<'auth-failed'>): void => {
    const srp = session.srp
    if (session.state.phase !== 'authorizing' || !srp) return viewerProtocolError(session)
    session.srp = null
    clearTimer(session, 'step')
    // A saved password that failed is not kept (and not tried again).
    if (srp.usedSaved) ctx.peers.deletePassword(session.server, session.hostId)
    const locked = failed.retryAfterSec > 0
    setAwaitingAuth(session, {
      status: locked ? 'locked' : 'wrong',
      attemptsLeft: failed.attemptsLeft,
      retryAt: locked ? clock.now() + failed.retryAfterSec * 1000 : null,
      usedSaved: srp.usedSaved
    })
    announce()
  }

  const onAccept = (session: ViewerSession, accept: PeerMessageOf<'accept'>): void => {
    const state = session.state
    if ((state.phase !== 'awaiting-auth' && state.phase !== 'authorizing') || !session.transcript || !session.hostPub) {
      return finishViewer(session, { kind: 'ended', reason: 'protocol-error', by: 'local' }, { sendEnd: 'protocol-error' })
    }
    // A2: the mode must match what this viewer did.
    let sessionKey: Buffer | null = null
    if (accept.mode === 'interactive') {
      // Only when the host said it was asking its user; and, with a key that is not pinned yet, only
      // when no password was offered to it in this attempt (a relay must not turn a password login
      // into an unauthenticated session). With a pinned key either authorisation may win the race.
      if (!session.hostDialog || (state.trust !== 'known' && session.authStartSent)) return viewerSecurityError(session)
    } else {
      // Password: the host must prove it holds the verifier (M2 over the same transcript).
      const proof = session.srp?.proof
      const verified = proof && accept.M2 !== undefined ? clientVerify(proof, { M2: accept.M2 }) : { ok: false as const }
      if (!verified.ok) return viewerSecurityError(session)
      sessionKey = verified.sessionKey
      // Remembered only from here: after a verified password accept, saved when the session connects.
      session.passwordToSave = session.srp && session.srp.remember && !session.srp.usedSaved ? session.srp.password : null
    }
    session.srp = null
    session.sessionKey = sessionKey
    clearTimer(session, 'decision')
    clearTimer(session, 'step')
    session.mode = accept.mode
    session.sdp = createSdpChannel({ role: 'viewer', transcript: session.transcript, identity: ctx.identity, peerPublicKey: session.hostPub, sessionKey: sessionKey ?? undefined })
    setTimer(session, 'ice', ICE_CONNECT_TIMEOUT_MS, () => endLocal(session, 'ice-failed'))
    setViewerState(session, {
      sessionId: session.sessionId,
      attempt: session.attempt,
      peer: state.peer,
      trust: state.trust,
      viewOnly: session.viewOnly,
      phase: 'negotiating',
      sas: session.transcript.sas,
      mode: accept.mode,
      granted: { ...accept.permissions }
    })
    announce()
  }

  // ───────────────────────────── incoming relay ─────────────────────────────

  const onSdp = (session: AnySession, sdp: PeerMessageOf<'sdp'>): void => {
    const live = session.role === 'host' ? hostIsAuthorised(session) : session.state.phase === 'negotiating' || session.state.phase === 'connected' || session.state.phase === 'reconnecting'
    if (!live || !session.sdp) return endLocal(session, 'protocol-error')
    const opened = session.sdp.open(sdp)
    if (!opened.ok) {
      log.warn('session description refused', { reason: opened.reason })
      return endLocal(session, 'security-error')
    }
    session.rtc.candidatesIn = 0
    toRtcWindow(session, 'rtc:description', { sessionId: session.sessionId, type: opened.type, sdp: opened.sdp })
  }

  const onIce = (session: AnySession, ice: PeerMessageOf<'ice'>): void => {
    if (!session.sdp) return
    if (++session.rtc.candidatesIn > ICE_MAX_CANDIDATES) return
    toRtcWindow(session, 'rtc:candidate', { sessionId: session.sessionId, candidate: ice.candidate })
  }

  const onRelay = (message: RelayFromServer): void => {
    const parsed = PeerMessageSchema.safeParse(message.msg)
    const host = hosts.get(message.sid)
    const viewer = viewerBySid.get(message.sid)
    if (!parsed.success) {
      // Malformed traffic on a session that exists is a protocol error; anything else is noise.
      if (host && message.from === host.viewerId && message.fromPub === host.viewerPubB64) endLocal(host, 'protocol-error')
      else if (viewer && message.from === viewer.hostId && (viewer.hostPubB64 === null || viewer.hostPubB64 === message.fromPub)) endLocal(viewer, 'protocol-error')
      return
    }
    const msg = parsed.data
    if (msg.t === 'connect-request') return onConnectRequest(message, msg)

    if (host) {
      if (message.from !== host.viewerId || message.fromPub !== host.viewerPubB64) return
      if (!VIEWER_PEER_MESSAGES.includes(msg.t)) return endLocal(host, 'protocol-error')
      switch (msg.t) {
        case 'connect-open':
          return onConnectOpen(host, msg)
        case 'sdp':
          return onSdp(host, msg)
        case 'ice':
          return onIce(host, msg)
        case 'auth-start':
          return onAuthStart(host, msg)
        case 'auth-proof':
          return onAuthProof(host, msg)
        case 'end': {
          if (host.dialog) ctx.notifier.show({ kind: 'request-missed', peer: labelOf(hostPeer(host)) })
          return finishHost(host, { kind: 'ended', reason: msg.reason, by: 'remote' }, { accept: 'cancelled' })
        }
        default:
          return endLocal(host, 'protocol-error')
      }
    }

    if (viewer) {
      if (message.from !== viewer.hostId) return
      if (viewer.hostPubB64 !== null && message.fromPub !== viewer.hostPubB64) return
      if (!HOST_PEER_MESSAGES.includes(msg.t)) return endLocal(viewer, 'protocol-error')
      switch (msg.t) {
        case 'connect-ack':
          return onConnectAck(viewer, message, msg)
        case 'connect-auth':
          return onConnectAuth(viewer, msg)
        case 'accept':
          return onAccept(viewer, msg)
        case 'auth-challenge':
          return onAuthChallenge(viewer, msg)
        case 'auth-failed':
          return onAuthFailed(viewer, msg)
        case 'reject':
          // A reject is only meaningful before the session was authorised.
          if (viewer.state.phase === 'negotiating' || viewer.state.phase === 'connected' || viewer.state.phase === 'reconnecting') return endLocal(viewer, 'protocol-error')
          if (!PREFLIGHT_REJECTS.has(msg.reason)) leavePreflight(viewer)
          return finishViewer(viewer, { kind: 'rejected', reason: msg.reason })
        case 'sdp':
          return onSdp(viewer, msg)
        case 'ice':
          return onIce(viewer, msg)
        case 'end':
          leavePreflight(viewer)
          return finishViewer(viewer, { kind: 'ended', reason: msg.reason, by: 'remote' })
        default:
          return endLocal(viewer, 'protocol-error')
      }
    }
  }

  const onRelayError = (error: { sid: Sid; code: RelayErrorCode }): void => {
    const viewer = viewerBySid.get(error.sid)
    if (viewer) {
      const phase = viewer.state.phase
      if (phase === 'connected' || phase === 'reconnecting') return // the session no longer depends on signaling
      if (error.code === 'offline') return finishViewer(viewer, { kind: 'failed', reason: 'peer-offline' })
      if (viewer.preflight) {
        const preflight = viewer.preflight
        viewer.preflight = null
        clearTimers(viewer)
        viewerBySid.delete(viewer.sid)
        viewers.delete(viewer.sessionId)
        return preflight({ ok: false, error: error.code === 'rate-limited' ? 'rate-limited' : 'internal' })
      }
      return finishViewer(viewer, { kind: 'failed', reason: 'server-error' })
    }
    const host = hosts.get(error.sid)
    if (host && host.phase !== 'connected' && host.phase !== 'reconnecting') finishHost(host, { kind: 'failed', reason: error.code === 'offline' ? 'peer-offline' : 'server-error' }, { accept: 'cancelled' })
  }

  /** Signaling lost: sessions that are not connected yet end locally (PROTOCOL.md 2.6). */
  const onSignalingDown = (): void => {
    for (const session of [...hosts.values()]) {
      if (session.phase !== 'connected' && session.phase !== 'reconnecting') finishHost(session, { kind: 'failed', reason: 'server-lost' }, { accept: 'cancelled' })
    }
    for (const session of [...viewers.values()]) {
      const phase = session.state.phase
      if (phase !== 'connected' && phase !== 'reconnecting' && phase !== 'ended') finishViewer(session, { kind: 'failed', reason: 'server-lost' })
    }
  }

  // ───────────────────────────── connect ─────────────────────────────

  const connectChecks = (hostId: DeviceId | null): ConnectError | null => {
    if (hostId === null) return 'id-invalid'
    if (ctx.signaling.serverName === null) return 'no-server'
    if (hostId === ctx.signaling.deviceId) return 'id-self'
    if (ctx.signaling.status.state !== 'online' || ctx.signaling.deviceId === null || ctx.identity.error) return 'server-offline'
    return null
  }

  const connect = (args: ConnectStartArgs): Promise<ConnectStartResult> => {
    const hostId = parseDeviceId(args.id)
    const error = connectChecks(hostId)
    if (error !== null || hostId === null) return Promise.resolve({ ok: false, error: error ?? 'id-invalid' })
    const server = ctx.signaling.serverName as string
    for (const other of viewers.values()) {
      if (other.hostId === hostId && other.state.phase !== 'ended' && other.windowOpen) {
        ctx.windows.openViewer(other.sessionId, labelOf(other.state.peer))
        return Promise.resolve({ ok: true, sessionId: other.sessionId })
      }
    }
    if ([...viewers.values()].filter((other) => other.state.phase !== 'ended').length >= MAX_VIEWER_SESSIONS) return Promise.resolve({ ok: false, error: 'too-many-sessions' })

    const sessionId = makeSid()
    return new Promise<ConnectStartResult>((resolve) => {
      const session: ViewerSession = {
        role: 'viewer',
        sessionId,
        hostId,
        server,
        viewOnly: args.viewOnly,
        attempt: 1,
        // A password saved for this device on this server: ask for unattended access (ARCHITECTURE.md 6.3).
        want: ctx.peers.get(server, hostId)?.hasSavedPassword ? 'password' : 'interactive',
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
        passwordToSave: null,
        savedTried: false,
        sdp: null,
        state: { sessionId, attempt: 1, peer: { id: hostId, alias: null, name: null, platform: null, appVersion: null, fingerprint: null }, trust: null, viewOnly: args.viewOnly, phase: 'requesting' },
        mode: null,
        timers: new Map(),
        rtc: newGate(),
        preflight: resolve,
        windowOpen: false,
        presentedKey: null
      }
      viewers.set(sessionId, session)
      if (!startAttempt(session)) {
        viewers.delete(sessionId)
        return resolve({ ok: false, error: 'server-offline' })
      }
      setTimer(session, 'preflight', CONNECT_PREFLIGHT_MS, () => leavePreflight(session))
      announce()
    })
  }

  const liveSession = (role: 'viewer' | 'host', sessionId: string): AnySession | null => {
    if (role === 'host') {
      const session = hosts.get(sessionId)
      return session && hostIsAuthorised(session) ? session : null
    }
    const session = viewers.get(sessionId)
    if (!session) return null
    const phase = session.state.phase
    return phase === 'negotiating' || phase === 'connected' || phase === 'reconnecting' ? session : null
  }

  const end = (sessionId: string, reason?: EndReason): void => {
    const host = hosts.get(sessionId)
    if (host) {
      if (host.dialog && reason === undefined) return decline(host)
      return endLocal(host, reason ?? (hostIsAuthorised(host) ? 'hangup' : 'cancelled'))
    }
    const viewer = viewers.get(sessionId)
    if (!viewer || viewer.state.phase === 'ended') return
    const phase = viewer.state.phase
    endLocal(viewer, reason ?? (phase === 'connected' || phase === 'reconnecting' ? 'hangup' : 'cancelled'))
  }

  const makeChatId = options.newChatId ?? ((): string => b64u(fromB64u(makeSid()).subarray(0, 12)))

  /** Adds a line to the host-side conversation and tells the indicator. */
  const appendChat = (session: HostSession, message: ChatMessage): void => {
    session.chat.push(message)
    if (session.chat.length > CHAT_HISTORY_MAX) session.chat.splice(0, session.chat.length - CHAT_HISTORY_MAX)
    ctx.windows.send({ role: 'indicator', sessionId: session.sessionId }, 'chat:message', { sessionId: session.sessionId, message: { ...message } })
  }

  /** `rtc:verify` passed for the first time. */
  const markConnected = (session: AnySession): void => {
    const now = clock.now()
    clearTimer(session, 'ice')
    if (session.role === 'host') {
      session.phase = 'connected'
      session.connectedAt = now
      // First contact, or the user accepted a changed key: the presented key becomes the pin.
      if (session.trust !== 'known') ctx.peers.setPin(session.server, session.viewerId, session.handshake.viewerPub)
      ctx.peers.touch(session.server, session.viewerId, 'incoming', { name: session.request.viewerName, platform: session.request.platform })
      const summary = hostSummary(session)
      emitter.emit('connected', summary)
      // Nobody was at this device when a password session started: say so in a way that stays visible.
      ctx.notifier.show({ kind: session.mode === 'password' ? 'unattended-login' : 'session-started', peer: labelOf(summary.peer) })
    } else {
      const state = session.state
      if (state.phase !== 'negotiating' || !session.hostPub) return
      if (state.trust !== 'known') ctx.peers.setPin(session.server, session.hostId, session.hostPub)
      if (state.peer.name !== null && state.peer.platform !== null) ctx.peers.touch(session.server, session.hostId, 'outgoing', { name: state.peer.name, platform: state.peer.platform })
      const toSave = session.passwordToSave
      session.passwordToSave = null
      // A2: only a session that the password authorised (M2 verified) can leave a password behind.
      if (toSave !== null && session.mode === 'password') {
        ctx.peers.savePassword(session.server, session.hostId, toSave).catch((error: unknown) => log.warn('the password could not be saved', { error: error instanceof Error ? error.message : String(error) }))
      }
      setViewerState(session, { ...state, phase: 'connected', connectedAt: now })
      emitter.emit('connected', viewerSummary(session))
    }
    announce()
  }

  const manager: SessionManagerHandle = {
    on: emitter.on,
    once: emitter.once,
    off: emitter.off,

    start() {
      if (started) return
      started = true
      ctx.signaling.on('relay', onRelay)
      ctx.signaling.on('relayError', onRelayError)
      ctx.signaling.on('status', (status) => {
        if (status.state !== 'online') onSignalingDown()
      })
      ctx.config.on('changed', (next, prev) => {
        // A new (or removed) password starts with a clean record: old failures and exemptions do not carry over.
        if (next.security.unattended?.changedAt !== prev.security.unattended?.changedAt || next.security.unattended?.verifier !== prev.security.unattended?.verifier) {
          limiter.reset()
          passwordFailures.clear()
        }
      })
      ctx.windows.on('closed', (info) => {
        if (info.sessionId === null) return
        if (info.role === 'viewer') {
          const session = viewers.get(info.sessionId)
          if (!session) return
          session.windowOpen = false
          if (session.state.phase !== 'ended') end(session.sessionId)
          clearTimers(session)
          viewers.delete(session.sessionId)
          return
        }
        const session = hosts.get(info.sessionId)
        if (!session) return
        if (info.role === 'accept' && session.dialog) {
          // The dialog went away without an answer (closed by the window system, renderer crash): that is a "no".
          session.dialog = false
          decline(session)
        } else if (info.role === 'host' && hostIsAuthorised(session)) {
          endLocal(session, 'internal-error')
        } else if (info.role === 'indicator' && hostIsAuthorised(session)) {
          // A6: a session is never live without its indicator.
          if (session.indicatorReopened) return endLocal(session, 'internal-error')
          session.indicatorReopened = true
          try {
            ctx.windows.openIndicator(session.sessionId)
          } catch {
            endLocal(session, 'internal-error')
          }
        }
      })
    },

    list,
    get(sessionId) {
      const host = hosts.get(sessionId)
      if (host) return host.phase === 'ended' ? null : hostSummary(host)
      const viewer = viewers.get(sessionId)
      return viewer && viewer.state.phase !== 'ended' ? viewerSummary(viewer) : null
    },
    get incomingPaused() {
      return incomingPaused
    },
    setIncomingPaused(paused) {
      if (incomingPaused === paused) return
      incomingPaused = paused
      emitter.emit('incomingPaused', paused)
    },
    connect,
    end,
    endAll(reason) {
      for (const session of [...hosts.values()]) endLocal(session, reason)
      for (const session of [...viewers.values()]) if (session.state.phase !== 'ended') endLocal(session, reason)
      return new Promise<void>((resolve) => void clock.setTimeout(resolve, END_FLUSH_MS))
    },
    setPermissions(sessionId, permissions) {
      const session = hosts.get(sessionId)
      if (!session || !hostIsAuthorised(session)) return false
      session.permissions = clampPermissions(permissions, { control: ctx.capability.controlAvailable() })
      const summary = hostSummary(session)
      emitter.emit('permissions', summary)
      ctx.windows.send({ role: 'host', sessionId }, 'session:command', { cmd: 'permissions', sessionId, permissions: { ...session.permissions } })
      announce()
      return true
    },
    mayCapture(sessionId) {
      const session = hosts.get(sessionId)
      return !!session && hostIsAuthorised(session)
    },
    chat(sessionId): ChatMessage[] {
      return (hosts.get(sessionId)?.chat ?? []).map((message) => ({ ...message }))
    },

    // ── viewer window ──
    viewerInit(sessionId) {
      const session = viewers.get(sessionId)
      if (!session) throw new Error('unknown viewer session')
      return {
        state: session.state,
        prefs: ctx.config.getPublic().viewer,
        downloadsDir: ctx.env.downloadsDir,
        self: { name: ctx.config.get().general.deviceName, platform: ctx.env.platform }
      }
    },
    viewerEnd(sessionId) {
      const session = viewers.get(sessionId)
      if (!session) return
      if (session.state.phase === 'ended') ctx.windows.close('viewer', sessionId)
      else end(sessionId)
    },
    viewerRetry(sessionId, args) {
      const session = viewers.get(sessionId)
      if (!session || session.state.phase !== 'ended') return Promise.resolve({ ok: false, error: 'internal' })
      const error = connectChecks(session.hostId)
      if (error !== null) return Promise.resolve({ ok: false, error })
      if ([...viewers.values()].filter((other) => other.state.phase !== 'ended').length >= MAX_VIEWER_SESSIONS) return Promise.resolve({ ok: false, error: 'too-many-sessions' })
      if (args.trustNewKey) {
        // Only the key that was presented in the attempt that just ended, and only after that outcome.
        if (session.state.outcome.kind !== 'identity-changed' || !session.presentedKey) return Promise.resolve({ ok: false, error: 'internal' })
        ctx.peers.setPin(session.server, session.hostId, session.presentedKey)
      }
      session.attempt += 1
      session.want = args.want
      if (!startAttempt(session)) {
        session.attempt -= 1
        return Promise.resolve({ ok: false, error: 'server-offline' })
      }
      setViewerState(session, session.state)
      announce()
      return Promise.resolve({ ok: true })
    },
    viewerSubmitPassword(sessionId, args) {
      const session = viewers.get(sessionId)
      if (session) startPasswordExchange(session, args.password, args.remember, false)
    },
    viewerPermissions(sessionId, permissions) {
      const session = viewers.get(sessionId)
      // A5: only a connected session can learn permissions (they come over the verified channel).
      if (!session || session.state.phase !== 'connected') return
      setViewerState(session, { ...session.state, granted: { ...permissions } })
      emitter.emit('permissions', viewerSummary(session))
      announce()
    },

    // ── accept dialog ──
    acceptInit(sessionId) {
      const session = hosts.get(sessionId)
      if (!session || !session.transcript) throw new Error('unknown incoming request')
      // A9: the arm delay restarts whenever the dialog is (re)shown.
      if (session.dialog) session.armedAt = clock.now() + ACCEPT_ARM_DELAY_MS
      return { request: incomingRequest(session), state: { sessionId, status: session.acceptStatus } }
    },
    acceptRespond(sessionId, decision) {
      const session = hosts.get(sessionId)
      if (decision.sessionId !== sessionId || !session || session.phase !== 'awaiting-decision' || !session.dialog) return { ok: false, error: 'gone' }
      if (!decision.accept) {
        decline(session)
        return { ok: true }
      }
      if (clock.now() < session.armedAt) return { ok: false, error: 'too-early' }
      const permissions = clampPermissions(decision.permissions, { control: ctx.capability.controlAvailable() })
      if (decision.remember && session.trust === 'known') ctx.peers.setRememberedPermissions(session.server, session.viewerId, permissions)
      session.dialog = false
      session.acceptStatus = 'answered'
      ctx.windows.send({ role: 'accept', sessionId }, 'accept:state', { sessionId, status: 'answered' })
      ctx.windows.close('accept', sessionId, END_FLUSH_MS)
      authorise(session, permissions)
      return { ok: true }
    },

    // ── indicator, host engine ──
    indicatorInit(sessionId) {
      const session = hosts.get(sessionId)
      if (!session || !hostIsAuthorised(session)) throw new Error('unknown host session')
      return { session: hostSummary(session), chat: session.chat.map((message) => ({ ...message })), layout: ctx.windows.indicatorLayout(sessionId), controlAvailable: ctx.capability.controlAvailable() }
    },
    hostInit(sessionId) {
      const session = hosts.get(sessionId)
      if (!session || !hostIsAuthorised(session) || session.mode === null) throw new Error('unknown host session')
      return {
        sessionId,
        peer: hostPeer(session),
        mode: session.mode,
        permissions: { ...session.permissions },
        platform: ctx.env.platform,
        displays: ctx.displays.list(),
        currentDisplay: ctx.displays.current(sessionId),
        capabilities: ctx.input.capabilities()
      }
    },

    // ── chat, host side (ARCHITECTURE.md 7.5) ──
    chatSend(sessionId, text) {
      const session = hosts.get(sessionId)
      const trimmed = text.trim()
      // Only over an established session: the line travels on the verified control channel.
      if (!session || (session.phase !== 'connected' && session.phase !== 'reconnecting') || trimmed === '') return { ok: false }
      const message: ChatMessage = { id: makeChatId(), from: 'local', text: trimmed, ts: clock.now() }
      if (!ctx.windows.send({ role: 'host', sessionId }, 'session:command', { cmd: 'chat', sessionId, message: { id: message.id, text: message.text, ts: message.ts } })) return { ok: false }
      appendChat(session, message)
      return { ok: true, message }
    },
    chatReceived(sessionId, incoming) {
      const session = hosts.get(sessionId)
      if (!session || (session.phase !== 'connected' && session.phase !== 'reconnecting')) return
      // Ids are chosen by the peer: a repeated one is ignored, whoever wrote the first line with it.
      if (session.chat.some((message) => message.id === incoming.id)) return
      // The time shown is this device's (the peer's clock is not trusted for ordering).
      const message: ChatMessage = { id: incoming.id, from: 'remote', text: incoming.text, ts: clock.now() }
      appendChat(session, message)
      if (ctx.windows.indicatorLayout(sessionId) !== 'chat') ctx.notifier.show({ kind: 'chat-message', peer: labelOf(hostPeer(session)), text: incoming.text })
    },

    // ── WebRTC plumbing ──
    async rtcBegin(role, sessionId) {
      const session = liveSession(role, sessionId)
      if (!session) return { ok: false }
      const gate = session.rtc
      let servers: Awaited<ReturnType<typeof ctx.signaling.iceServers>> = []
      try {
        servers = await ctx.signaling.iceServers()
      } catch {
        servers = []
      }
      if (liveSession(role, sessionId) !== session || session.rtc !== gate) return { ok: false }
      const network = ctx.config.get().network
      // Queued descriptions and candidates follow the reply.
      clock.setTimeout(() => {
        if (session.rtc !== gate) return
        gate.begun = true
        for (const deliver of gate.queue.splice(0)) deliver()
      }, 0)
      return { ok: true, config: { iceServers: [...servers, ...network.iceServers], relayOnly: network.relayOnly } }
    },
    rtcSendDescription(role, sessionId, description) {
      const session = liveSession(role, sessionId)
      if (!session || !session.sdp) return { ok: false }
      const sealed = session.sdp.seal(description.type, description.sdp)
      if (!sealed.ok) {
        log.warn('local description refused', { reason: sealed.reason })
        endLocal(session, 'internal-error')
        return { ok: false }
      }
      session.rtc.candidatesOut = 0
      const to = session.role === 'host' ? session.viewerId : session.hostId
      const sid = session.role === 'host' ? session.sessionId : session.sid
      return { ok: relay(to, sid, sealed.message) }
    },
    rtcVerify(role, sessionId, args) {
      const session = liveSession(role, sessionId)
      if (!session || !session.sdp) return { ok: false }
      if (!session.sdp.matchesPinned(args.fingerprint)) {
        log.warn('certificate in use does not match the signed description')
        endLocal(session, 'security-error')
        return { ok: false }
      }
      const phase = session.role === 'host' ? session.phase : session.state.phase
      if (phase === 'negotiating') markConnected(session)
      return { ok: true }
    },
    rtcCandidate(role, sessionId, candidate) {
      const session = liveSession(role, sessionId)
      if (!session || !session.sdp) return
      if (++session.rtc.candidatesOut > ICE_MAX_CANDIDATES) return
      const to = session.role === 'host' ? session.viewerId : session.hostId
      const sid = session.role === 'host' ? session.sessionId : session.sid
      relay(to, sid, { t: 'ice', candidate: candidate.candidate })
    },
    rtcStatus(role, sessionId, status) {
      const session = liveSession(role, sessionId)
      if (!session) return
      switch (status.state) {
        case 'reconnecting': {
          const deadline = clock.now() + RECONNECT_TIMEOUT_MS
          if (session.role === 'host') {
            if (session.phase !== 'connected') return
            session.phase = 'reconnecting'
          } else {
            if (session.state.phase !== 'connected') return
            setViewerState(session, { ...session.state, phase: 'reconnecting', deadline })
          }
          setTimer(session, 'reconnect', RECONNECT_TIMEOUT_MS, () => endLocal(session, 'connection-lost'))
          return announce()
        }
        case 'recovered': {
          if (session.role === 'host') {
            if (session.phase !== 'reconnecting') return
            session.phase = 'connected'
          } else {
            const state = session.state
            if (state.phase !== 'reconnecting') return
            const { deadline: _deadline, ...rest } = state
            setViewerState(session, { ...rest, phase: 'connected' })
          }
          clearTimer(session, 'reconnect')
          return announce()
        }
        case 'peer-bye': {
          const outcome: SessionOutcome = { kind: 'ended', reason: status.reason, by: 'remote' }
          return session.role === 'host' ? finishHost(session, outcome) : finishViewer(session, outcome)
        }
        case 'failed':
          log.warn('connection failed in the renderer', { role, reason: status.reason, detail: status.detail })
          return endLocal(session, status.reason)
      }
    }
  }
  return manager
}

