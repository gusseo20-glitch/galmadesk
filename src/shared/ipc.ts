/**
 * The IPC contract between the main process and the five renderer roles.
 *
 *   IpcInvokeMap  renderer -> main, request / response   (window.galma.invoke)
 *   IpcSendMap    renderer -> main, one way               (window.galma.send)
 *   IpcEventMap   main -> renderer                        (window.galma.on)
 *   IPC_ROLES / IPC_EVENT_ROLES   which window role may use each channel
 *
 * Rules
 *  - A channel takes no argument or exactly ONE argument; its runtime schema lives in
 *    `ipc-schemas.ts` (argument types are inferred there and imported here, so they cannot drift).
 *  - `src/main/ipc/typed.ts` is the only place that touches `ipcMain` / `webContents.send`; it checks
 *    the sender frame, the window role and the schema before a handler runs.
 *  - Expected failures are RESULT VALUES (`{ ok: false, … }`), never rejected promises. A rejected
 *    invoke means a bug or a refused call (wrong role, invalid arguments).
 *  - Every timestamp is milliseconds since the Unix epoch on the local clock (`Date.now()`).
 *  - Exactly one `<role>:getInit` per role. Main queues events for a window until that call has been
 *    answered; renderers subscribe with `on()` FIRST and then call `getInit` (see ARCHITECTURE.md 5.3).
 *  - Each channel is registered by exactly one main module (table in ARCHITECTURE.md 5.2).
 *
 * This file has no runtime dependency (types only + plain objects): it is bundled into the preload.
 */
import type { ConfigPatch, PublicConfig, ServerUrlSource } from './config'
import type {
  AcceptDecision,
  ChatSendArgs,
  ClipboardText,
  ConnectStartArgs,
  CopyTextArgs,
  FileCloseWriteArgs,
  FileGrantArgs,
  FileListArgs,
  FileOpenReadArgs,
  FileOpenWriteArgs,
  FileReadArgs,
  FileRefArgs,
  FileWriteArgs,
  HostActionArgs,
  IncomingChat,
  IndicatorLayout,
  LocalCandidate,
  LocalDescription,
  OpenTarget,
  OsPermission,
  PeerRefArgs,
  PeerUpdateArgs,
  RtcStatus,
  RtcVerifyArgs,
  SelectDisplayArgs,
  ServerTestArgs,
  SessionRefArgs,
  SetPermissionsArgs,
  SetUnattendedPasswordArgs,
  SubmitPasswordArgs,
  ViewerRetryArgs
} from './ipc-schemas'
import type {
  AuthMode,
  DeviceId,
  DisplayInfo,
  EndReason,
  FileErrorCode,
  FileRejectReason,
  FsEntry,
  FsErrorCode,
  IceCandidate,
  IceServer,
  InputMessage,
  Permissions,
  Platform,
  RejectReason,
  SessionRole
} from './protocol'

export type { AcceptDecision, IndicatorLayout, LocalDescription, OpenTarget, OsPermission, RtcStatus } from './ipc-schemas'

// ───────────────────────────── windows and app ─────────────────────────────

/** One renderer entry point per role (see ARCHITECTURE.md 4). */
export type WindowRole = 'main' | 'accept' | 'indicator' | 'viewer' | 'host'
export const WINDOW_ROLES: readonly WindowRole[] = ['main', 'accept', 'indicator', 'viewer', 'host']

export type Language = 'es' | 'en'

/** Resolved look of the app: never 'system'. */
export interface Appearance {
  language: Language
  theme: 'light' | 'dark'
}

export interface AppInfo {
  /** 'GalmaDesk' */
  name: string
  version: string
  platform: Platform
  /** Role of the calling window. */
  role: WindowRole
  isPackaged: boolean
  /** GALMADESK_E2E=1 */
  e2e: boolean
  appearance: Appearance
  /** `process.arch` of the app ('x64', 'arm64'…), for Settings > About. */
  arch: string
  /** For Settings > About. */
  versions: { electron: string; chrome: string; node: string }
}

// ───────────────────────────── this device ─────────────────────────────

/**
 *  unconfigured  no signaling URL (first run): Home shows the two choices
 *  connecting    dialling or registering (also while waiting to retry: see `retryAt`)
 *  online        registered; `DeviceStatus.id` is valid
 *  offline       not connected and not retrying by itself (`error` says why)
 *  replaced      another instance registered with this identity; no automatic retry for 60 s
 */
export type ServerState = 'unconfigured' | 'connecting' | 'online' | 'offline' | 'replaced'

export type ServerError =
  /** DNS / TCP / TLS / WebSocket upgrade failed, or the socket dropped. */
  | 'unreachable'
  | 'timeout'
  /** Something answered, but not a GalmaDesk signaling server. */
  | 'not-galmadesk'
  /** The server speaks another protocol version. */
  | 'version'
  /** The server does not answer to the host name in the URL (`error{bad-server-name}`). */
  | 'bad-server-name'
  | 'rate-limited'
  /** Registration refused for another reason. */
  | 'rejected'

export interface ServerStatus {
  state: ServerState
  /** Canonical URL in use, '' when unconfigured. */
  url: string
  source: ServerUrlSource
  /** `host[:port]` this device signs when it registers; null when unconfigured. */
  name: string | null
  /** Last failure; null while online or when nothing failed yet. */
  error: ServerError | null
  /** When the next automatic connection attempt happens; null when none is scheduled. */
  retryAt: number | null
}

/**
 *  hosting          'wayland-unsupported': this Linux session runs on Wayland, the device can only view
 *  screenCapture    macOS Screen Recording permission ('granted' on the other systems)
 *  inputControl     'denied' = macOS Accessibility permission missing; 'unavailable' = no injector
 *                   backend could be loaded. In both cases sessions are view-only.
 */
export interface HostCapability {
  hosting: 'ok' | 'wayland-unsupported'
  screenCapture: 'granted' | 'denied' | 'not-determined'
  inputControl: 'granted' | 'denied' | 'unavailable'
}

export interface DeviceStatus {
  /** This device's id on the current server; null until the first successful registration there. */
  id: DeviceId | null
  deviceName: string
  /** Fingerprint of this device's public key, 5 groups of 4 characters. */
  fingerprint: string
  /** Set when identity.json exists but cannot be read or decrypted: the app cannot go online. */
  identityError: 'unreadable' | null
  server: ServerStatus
  /** Incoming requests are refused with `incoming-disabled` while true (tray "Pausar"); not persisted. */
  incomingPaused: boolean
  /** Password access is on AND a password is set. */
  unattendedActive: boolean
  capability: HostCapability
  /**
   * CONTRACT-CHANGELOG A7, set at start and kept until the app restarts (or, for the first one, until
   * a password is set again): the security settings on disk were not sealed by this app, so
   * unattended access was switched off and its password removed ('unattended-reset'); or the known
   * devices were not sealed, so every pinned key, remembered permission and saved password was
   * dropped ('pins-reset'). Absent or null: nothing to report.
   */
  securityNotice?: 'unattended-reset' | 'pins-reset' | null
}

export interface LocalServerStatus {
  state: 'stopped' | 'starting' | 'running' | 'error'
  port: number
  /** URLs other devices of the LAN can type, e.g. `ws://192.168.1.20:42562/ws`. Empty unless running. */
  urls: string[]
  error: 'port-in-use' | 'failed' | null
}

// ───────────────────────────── peers ─────────────────────────────

/**
 * One record of peers.json for the server in use. The same list feeds Recents (entries with
 * `lastConnectedAt`, newest first), Favourites (`favorite`), the alias shown next to ids in the
 * allow / block lists, and Settings > Security > known devices (entries with `pin`).
 */
export interface PeerEntry {
  id: DeviceId
  /** Local name given by the user. */
  alias: string | null
  /** Last name the device reported about itself. Untrusted: show it in quotes, never as the title. */
  name: string | null
  platform: Platform | null
  favorite: boolean
  /** Last outgoing connection that reached the device; null when this device never connected to it. */
  lastConnectedAt: number | null
  /** null = unknown (not online on the server, or presence not received yet). */
  online: boolean | null
  /** A password for unattended access is saved for this device (badge in Recents). */
  savedPassword: boolean
  /** Pinned identity key (TOFU), in either direction. */
  pin: { fingerprint: string; since: number } | null
}

/** Who is on the other side of a session. */
export interface PeerIdentity {
  /** Viewer side before the handshake is proven: the id that was dialled. Afterwards: the signed id. */
  id: DeviceId
  alias: string | null
  /** Self-reported and untrusted. */
  name: string | null
  platform: Platform | null
  appVersion: string | null
  /** Fingerprint of the key presented in this session; null until it is known. */
  fingerprint: string | null
}

/** Result of comparing the presented key with the pin for (server name, device id). */
export type PeerTrust = 'known' | 'new' | 'key-changed'

// ───────────────────────────── sessions ─────────────────────────────

export type ViewerPhase = 'requesting' | 'awaiting-auth' | 'authorizing' | 'negotiating' | 'connected' | 'reconnecting' | 'ended'
export type HostPhase = 'incoming' | 'awaiting-decision' | 'negotiating' | 'connected' | 'reconnecting' | 'ended'

interface SessionSummaryBase {
  /** Local id of the session (not the wire `sid`). Viewer sessions keep it for the life of their window. */
  sessionId: string
  peer: PeerIdentity
  trust: PeerTrust | null
  /** How the session was authorised; null before that. */
  mode: AuthMode | null
  /** Host role: what is granted (authoritative). Viewer role: what the host last announced. */
  permissions: Permissions
  connectedAt: number | null
}

/** Sessions that are not ended. `sessions:changed` always carries the complete list. */
export type SessionSummary =
  | (SessionSummaryBase & { role: 'viewer'; phase: Exclude<ViewerPhase, 'ended'>; viewOnly: boolean })
  | (SessionSummaryBase & { role: 'host'; phase: Exclude<HostPhase, 'ended'> })

export interface ChatMessage {
  id: string
  from: 'local' | 'remote'
  text: string
  ts: number
}

export interface ChatEvent {
  sessionId: string
  message: ChatMessage
}

/** How a session (or an attempt) finished, from this device's point of view. */
export type SessionOutcome =
  /** The host answered `reject`. */
  | { kind: 'rejected'; reason: RejectReason }
  /** `end` / `bye`, or the same thing decided locally. */
  | { kind: 'ended'; reason: EndReason; by: 'local' | 'remote' }
  /** The request never produced an answer from the host, or a local check stopped it. */
  | { kind: 'failed'; reason: LocalFailure }
  /** The host presented a key different from the pinned one (viewer side; nothing was sent after noticing). */
  | { kind: 'identity-changed'; pinnedFingerprint: string; presentedFingerprint: string; pinnedSince: number }

export type LocalFailure =
  /** `relay-error{offline}`: the device is not connected to this server (or the id does not exist). */
  | 'peer-offline'
  /** Any other `relay-error`. */
  | 'server-error'
  /** The signaling connection dropped during the handshake. */
  | 'server-lost'
  /** No `connect-ack` / `connect-auth` within HANDSHAKE_STEP_TIMEOUT_MS. */
  | 'no-response'
  /** `want` was `password` and the host does not offer password access. */
  | 'unattended-disabled'

// ───────────────────────────── main window ─────────────────────────────

export type SettingsSection = 'general' | 'security' | 'network' | 'display' | 'about'
export type MainRoute = { view: 'home' } | { view: 'settings'; section: SettingsSection }

export interface MainInit {
  config: PublicConfig
  device: DeviceStatus
  localServer: LocalServerStatus
  peers: PeerEntry[]
  sessions: SessionSummary[]
  /** True during the first run of a fresh profile (config.json did not exist at start): show the welcome. */
  firstRun: boolean
  route: MainRoute
}

export type ConfigUpdateResult = { ok: true; config: PublicConfig } | { ok: false; issues: string[] }

export type SetUnattendedPasswordResult = { ok: true; config: PublicConfig } | { ok: false; error: 'too-short' }

export type ServerTestError = 'invalid-url' | 'unreachable' | 'timeout' | 'not-galmadesk' | 'version'
export type ServerTestResult =
  | { ok: true; url: string; serverVersion: string; latencyMs: number }
  | { ok: false; error: ServerTestError }

/** Why `connect:start` / `viewer:retry` did not start an attempt, or why it ended within the preflight. */
export type ConnectError =
  /** Not nine digits. */
  | 'id-invalid'
  /** The id of this device. */
  | 'id-self'
  /** No signaling server configured. */
  | 'no-server'
  /** Not online on the signaling server. */
  | 'server-offline'
  | 'peer-offline'
  | 'rate-limited'
  /** MAX_VIEWER_SESSIONS reached. */
  | 'too-many-sessions'
  /** The host refused at once: these are `RejectReason`s that need no viewer window. */
  | 'blocked'
  | 'not-allowed'
  | 'incoming-disabled'
  | 'busy'
  | 'version'
  | 'declined-recently'
  | 'internal'

export type ConnectStartResult = { ok: true; sessionId: string } | { ok: false; error: ConnectError }

// ───────────────────────────── accept window ─────────────────────────────

export interface IncomingRequest {
  sessionId: string
  /** `id` is the SIGNED viewer id, never the server's `from`. */
  viewer: PeerIdentity
  trust: PeerTrust
  /** Security code, "123 456". The viewer's waiting screen shows the same one. */
  sas: string
  /**
   * What to pre-select: the permissions remembered for this device, else `security.defaultPermissions`;
   * everything off when `trust` is 'key-changed'; `control` off when `controlAvailable` is false.
   */
  permissions: Permissions
  /** False when this device cannot inject input (see HostCapability): the control switch is disabled. */
  controlAvailable: boolean
  /** "Recordar estos permisos" is offered (never for 'key-changed'). */
  canRemember: boolean
  receivedAt: number
  /** Last time this viewer connected to this device (peer store), when `trust` is 'known'; else null. */
  lastConnectedAt: number | null
  /** Main answers `reject{timeout}` at this time. */
  expiresAt: number
  /** `accept:respond` with `accept: true` is refused before this time (ACCEPT_ARM_DELAY_MS). */
  armedAt: number
}

export interface AcceptInit {
  request: IncomingRequest
  state: AcceptState
}

/**
 *  pending     waiting for the local user
 *  cancelled   the viewer gave up; main closes the window after ACCEPT_CANCELLED_LINGER_MS
 *  expired     nobody answered in time
 *  authorized  the viewer entered the unattended password meanwhile
 *  answered    `accept:respond` was honoured
 * Main closes the window in every state except `pending`.
 */
export type AcceptState = { sessionId: string; status: 'pending' | 'cancelled' | 'expired' | 'authorized' | 'answered' }

export type AcceptRespondResult = { ok: true } | { ok: false; error: 'too-early' | 'gone' }

// ───────────────────────────── indicator window ─────────────────────────────

export interface IndicatorInit {
  /** The host session this indicator belongs to. */
  session: Extract<SessionSummary, { role: 'host' }>
  /** Conversation so far (the window can be recreated). */
  chat: ChatMessage[]
  layout: IndicatorLayout
  /** Same meaning as in `IncomingRequest`. */
  controlAvailable: boolean
}

export type ChatSendResult = { ok: true; message: ChatMessage } | { ok: false }

// ───────────────────────────── viewer window ─────────────────────────────

export type ViewerPrefs = PublicConfig['viewer']

/**
 *  idle      nothing sent yet (or the last attempt can be repeated)
 *  checking  `auth-start` … `auth-proof` are in flight (phase `authorizing`)
 *  wrong     the host answered `auth-failed`; `attemptsLeft` more tries before a delay
 *  locked    the host imposes a delay until `retryAt`
 */
export interface PasswordPrompt {
  status: 'idle' | 'checking' | 'wrong' | 'locked'
  attemptsLeft: number | null
  retryAt: number | null
  /** The password saved for this device was (or is being) used for this attempt. */
  usedSaved: boolean
}

interface ViewerStateBase {
  sessionId: string
  /** 1 for the attempt started by `connect:start`, +1 for every `viewer:retry`. */
  attempt: number
  peer: PeerIdentity
  /** null until `connect-ack` told us the host key. */
  trust: PeerTrust | null
  /** Local promise of this viewer not to send input ("Conectar solo para ver"). */
  viewOnly: boolean
}

/** The viewer state machine as the window sees it. Main is the only writer. */
export type ViewerState =
  /** `connect-request` sent; waiting for `connect-ack`, then for `connect-auth`. */
  | (ViewerStateBase & { phase: 'requesting' })
  /**
   * Both transcript signatures verified. `hostDialog`: the host user is being asked right now
   * (show the waiting card with `sas`; "Usar la contraseña" when `offers.password`).
   * Without a dialog only the password prompt makes sense.
   */
  | (ViewerStateBase & {
      phase: 'awaiting-auth'
      sas: string
      offers: { interactive: boolean; password: boolean }
      hostDialog: boolean
      /** When the host stops waiting (its dialog timeout, or PASSWORD_ONLY_TIMEOUT_SEC without a dialog). */
      expiresAt: number
      password: PasswordPrompt
    })
  /** Password proof in flight. Falls back to `awaiting-auth` on `auth-failed`. */
  | (ViewerStateBase & { phase: 'authorizing'; sas: string })
  /** `accept` received: create the ViewerConnection now. Lasts until `rtc:verify` succeeded. */
  | (ViewerStateBase & { phase: 'negotiating'; sas: string; mode: AuthMode; granted: Permissions })
  | (ViewerStateBase & { phase: 'connected'; sas: string; mode: AuthMode; granted: Permissions; connectedAt: number })
  /** Connectivity lost; main ends the session with `connection-lost` at `deadline` unless it recovers. */
  | (ViewerStateBase & { phase: 'reconnecting'; sas: string; mode: AuthMode; granted: Permissions; connectedAt: number; deadline: number })
  | (ViewerStateBase & {
      phase: 'ended'
      outcome: SessionOutcome
      /** null when the session never connected. */
      connectedAt: number | null
      endedAt: number
      /** `viewer:retry` can work right now (online on the server, session slot free). */
      canRetry: boolean
    })

export interface ViewerInit {
  state: ViewerState
  prefs: ViewerPrefs
  /** Folder that receives downloads, for display ("Guardado en …"). */
  downloadsDir: string
  /** This device, for the chat header and the `hello` message. */
  self: { name: string; platform: Platform }
}

export type ViewerRetryResult = { ok: true } | { ok: false; error: ConnectError }

// ───────────────────────────── host engine window ─────────────────────────────

export interface HostInit {
  sessionId: string
  peer: PeerIdentity
  mode: AuthMode
  permissions: Permissions
  platform: Platform
  displays: DisplayInfo[]
  /** `id` of the display to capture first. */
  currentDisplay: string
  /** CAPABILITY tokens for the `hello` message (what the input service can do on this machine). */
  capabilities: string[]
}

export type SelectDisplayResult = { ok: true; displays: DisplayInfo[]; current: string } | { ok: false }

// ───────────────────────────── WebRTC plumbing ─────────────────────────────

export interface RtcConfig {
  /** Servers handed out by the signaling server (fresh credentials) followed by `network.iceServers`. */
  iceServers: IceServer[]
  /** `iceTransportPolicy: 'relay'`. */
  relayOnly: boolean
}

export type RtcBeginResult = { ok: true; config: RtcConfig } | { ok: false }

/** A description that main has verified (signature, MAC, fingerprint pin). Apply `sdp` verbatim. */
export interface RemoteDescription {
  sessionId: string
  type: 'offer' | 'answer'
  sdp: string
}

export interface RemoteCandidate {
  sessionId: string
  /** null = end of candidates. */
  candidate: IceCandidate | null
}

/** Orders from main to the window that owns a session's RTCPeerConnection. */
export type SessionCommand =
  /** Send `bye{reason}` if the control channel is open, then close the connection. Main does the rest. */
  | { cmd: 'end'; sessionId: string; reason: EndReason }
  /** The local clipboard changed and may be shared: send it to the peer. */
  | { cmd: 'clipboard'; sessionId: string; text: string }
  /** Host only. Permissions changed: announce them, cancel transfers when `files` was revoked. */
  | { cmd: 'permissions'; sessionId: string; permissions: Permissions }
  /** Host only. The display set or the selection changed: recapture if needed, announce `displays`. */
  | { cmd: 'displays'; sessionId: string; list: DisplayInfo[]; current: string }
  /** Host only. The local user wrote in the indicator: send it over the control channel. */
  | { cmd: 'chat'; sessionId: string; message: { id: string; text: string; ts: number } }

// ───────────────────────────── files ─────────────────────────────

export interface PickedFile {
  path: string
  name: string
  size: number
}

export type FileOpenReadResult = { ok: true; name: string; size: number } | { ok: false; error: FsErrorCode }
/** `data` is shorter than requested only at the end of the file. */
export type FileReadResult = { ok: true; data: Uint8Array } | { ok: false; error: FileErrorCode }
/** `ok` only when every byte was read; `sha256` (base64url) goes into `file-done`. */
export type FileCloseReadResult = { ok: true; sha256: string } | { ok: false; error: FileErrorCode }
export type FileOpenWriteResult = { ok: true } | { ok: false; reason: FileRejectReason }
/** `received` = bytes persisted so far (the value for the `ack` frame). */
export type FileWriteResult = { ok: true; received: number } | { ok: false; error: FileErrorCode }
/** `name` = final file name inside the downloads folder (may differ from the offered one). */
export type FileCloseWriteResult = { ok: true; name: string } | { ok: false; error: FileErrorCode }

export type FsListResult =
  | { ok: true; path: string; parent: string | null; entries: FsEntry[]; truncated: boolean }
  | { ok: false; error: FsErrorCode }

// ───────────────────────────── the maps ─────────────────────────────

export interface IpcInvokeMap {
  // every role
  'app:getInfo': { args: []; result: AppInfo }

  // main window: home and settings
  'main:getInit': { args: []; result: MainInit }
  /** Validates, persists and applies. Side effects (reconnect, local server, theme…) are reported by events. */
  'config:update': { args: [patch: ConfigPatch]; result: ConfigUpdateResult }
  /** Minimum UNATTENDED_PASSWORD_MIN characters; `null` removes the password. Only the SRP verifier is stored. */
  'security:setUnattendedPassword': { args: [args: SetUnattendedPasswordArgs]; result: SetUnattendedPasswordResult }
  'device:setIncomingPaused': { args: [args: { paused: boolean }]; result: void }
  /** Opens a socket to `url`, waits for `hello`, closes. Does not register and changes nothing. */
  'server:test': { args: [args: ServerTestArgs]; result: ServerTestResult }
  /** Retry now (button next to "Sin conexión"). Also ends the 60 s pause after `replaced`. */
  'server:reconnect': { args: []; result: void }
  /** Creates the record when it does not exist (alias for an id of the allow / block lists). */
  'peers:update': { args: [args: PeerUpdateArgs]; result: void }
  /** Removes alias, favourite, history and saved password. A pinned key stays until `peers:forgetKey`. */
  'peers:remove': { args: [args: PeerRefArgs]; result: void }
  /** Drops the pinned key together with what was bound to it (saved password, remembered permissions). */
  'peers:forgetKey': { args: [args: PeerRefArgs]; result: void }
  /**
   * Starts an outgoing session. Resolves after the preflight: at the first answer of the host or of
   * the server, or after CONNECT_PREFLIGHT_MS. `ok` = a viewer window now shows the attempt.
   */
  'connect:start': { args: [args: ConnectStartArgs]; result: ConnectStartResult }
  'system:copyText': { args: [args: CopyTextArgs]; result: void }
  /** The clipboard is read in main; only a well-formed device id ever reaches the renderer. */
  'system:readDeviceIdFromClipboard': { args: []; result: { id: DeviceId | null } }
  'system:open': { args: [args: { target: OpenTarget }]; result: { ok: boolean } }
  /** macOS: opens the matching pane of System Settings. No-op elsewhere. */
  'system:openOsPermission': { args: [args: { permission: OsPermission }]; result: void }

  // main window and indicator
  /** Ends a session of either role (`hangup`, or `cancelled` before it connected). */
  'sessions:end': { args: [args: SessionRefArgs]; result: void }

  // indicator
  'indicator:getInit': { args: []; result: IndicatorInit }
  /** Main resizes the window (WINDOW_SIZES) and makes it focusable only for 'chat'. */
  'indicator:setLayout': { args: [args: { layout: IndicatorLayout }]; result: void }
  /** Host sessions only. `control` is forced off when input cannot be injected. */
  'sessions:setPermissions': { args: [args: SetPermissionsArgs]; result: { ok: boolean } }
  'chat:send': { args: [args: ChatSendArgs]; result: ChatSendResult }

  // accept dialog
  'accept:getInit': { args: []; result: AcceptInit }
  'accept:respond': { args: [decision: AcceptDecision]; result: AcceptRespondResult }

  // viewer window
  'viewer:getInit': { args: []; result: ViewerInit }
  /** Valid in `awaiting-auth` when the host offers password access. The outcome arrives as `viewer:state`. */
  'viewer:submitPassword': { args: [args: SubmitPasswordArgs]; result: void }
  /** Cancel or hang up. In phase `ended` it closes the window. Closing the window does the same. */
  'viewer:end': { args: []; result: void }
  /** Phase `ended` only: a new attempt in the same window (close the old ViewerConnection first). */
  'viewer:retry': { args: [args: ViewerRetryArgs]; result: ViewerRetryResult }
  /** Native "open files" dialog. Empty when cancelled. */
  'files:pick': { args: []; result: PickedFile[] }
  /** A transfer received in this session and completed. */
  'files:showInFolder': { args: [args: FileRefArgs]; result: void }

  // host engine
  'host:getInit': { args: []; result: HostInit }
  /** The viewer asked for another display. On `ok` capture again (the display-media handler follows the selection). */
  'host:selectDisplay': { args: [args: SelectDisplayArgs]; result: SelectDisplayResult }
  /** Serves `fs-list`. Needs the `files` permission. At most FS_LIST_MAX_ENTRIES entries. */
  'files:list': { args: [args: FileListArgs]; result: FsListResult }

  // viewer window and host engine: WebRTC plumbing
  /**
   * "My connection object for this attempt exists and listens." Returns the ICE configuration and
   * releases the `rtc:description` / `rtc:candidate` events main queued for this window. May be
   * called again before an ICE restart to get fresh TURN credentials.
   */
  'rtc:begin': { args: []; result: RtcBeginResult }
  /** Main numbers, signs (and MACs) the description and relays it. `ok: false` = the session is over. */
  'rtc:sendDescription': { args: [description: LocalDescription]; result: { ok: boolean } }
  /**
   * After DTLS connected: main compares the certificate really in use with the fingerprint pinned from
   * the signed SDP. `ok` moves the session to `connected`; otherwise main ends it with `security-error`.
   * Nothing may be shown or injected before `ok`.
   */
  'rtc:verify': { args: [args: RtcVerifyArgs]; result: { ok: boolean } }

  // viewer window and host engine: file I/O for transfers (ids are the wire transfer ids)
  /** Sender. Host role: needs the `files` permission; the path comes from the viewer's `fs-get`. */
  'files:openRead': { args: [args: FileOpenReadArgs]; result: FileOpenReadResult }
  'files:read': { args: [args: FileReadArgs]; result: FileReadResult }
  'files:closeRead': { args: [args: FileRefArgs]; result: FileCloseReadResult }
  /** Receiver, before answering a `file-offer`. Creates `<Downloads>/GalmaDesk/<name>.part`. */
  'files:openWrite': { args: [args: FileOpenWriteArgs]; result: FileOpenWriteResult }
  /** Await it before sending the next block: this is the receiver's back-pressure. */
  'files:write': { args: [args: FileWriteArgs]; result: FileWriteResult }
  /** Verifies size and SHA-256, then renames the `.part` file (never overwrites). */
  'files:closeWrite': { args: [args: FileCloseWriteArgs]; result: FileCloseWriteResult }
}

export interface IpcSendMap {
  // viewer window and host engine
  /** A local ICE candidate (null = end of candidates) to relay to the peer. */
  'rtc:candidate': [candidate: LocalCandidate]
  'rtc:status': [status: RtcStatus]
  /** Clipboard text received from the peer and reassembled. Main applies it if the permission allows. */
  'session:clipboard': [clipboard: ClipboardText]
  /** Drop a read or write handle (cancel, error, channel closed). Deletes the `.part` file of a write. */
  'files:abort': [args: FileRefArgs]

  // viewer window
  /** The host announced its permissions (`hello` and every `permissions` message). */
  'viewer:permissions': [args: { permissions: Permissions }]
  /**
   * PRELOAD ONLY (see PRELOAD_ONLY_CHANNELS): the local path of a file the user dropped on the window,
   * reported by `getPathForFile()` from the isolated world. Main adds it to the set of paths this
   * session may read (`files:openRead`). The page itself can never send it.
   */
  'files:grant': [args: FileGrantArgs]

  // host engine
  /** Input messages in the order received. Main validates, checks permission and guards, then injects. */
  'host:input': [messages: InputMessage[]]
  'host:action': [args: HostActionArgs]
  /** A chat message from the viewer. */
  'host:chat': [message: IncomingChat]
}

export interface IpcEventMap {
  // every role
  'app:appearance': [appearance: Appearance]

  // main window
  'main:navigate': [route: MainRoute]
  'config:changed': [config: PublicConfig]
  'device:status': [status: DeviceStatus]
  'localServer:status': [status: LocalServerStatus]
  /** The complete list, also when only presence changed (coalesced by main, at most one per 100 ms). */
  'peers:changed': [peers: PeerEntry[]]

  // main window and indicator
  'sessions:changed': [sessions: SessionSummary[]]

  // indicator
  'chat:message': [event: ChatEvent]

  // accept dialog
  'accept:state': [state: AcceptState]

  // viewer window
  'viewer:state': [state: ViewerState]

  // viewer window and host engine
  'rtc:description': [description: RemoteDescription]
  'rtc:candidate': [candidate: RemoteCandidate]
  'session:command': [command: SessionCommand]
}

export type IpcInvokeChannel = keyof IpcInvokeMap
export type IpcSendChannel = keyof IpcSendMap
export type IpcEventChannel = keyof IpcEventMap

// ───────────────────────────── roles ─────────────────────────────

const ALL: readonly WindowRole[] = WINDOW_ROLES
const MAIN: readonly WindowRole[] = ['main']
const ACCEPT: readonly WindowRole[] = ['accept']
const INDICATOR: readonly WindowRole[] = ['indicator']
const VIEWER: readonly WindowRole[] = ['viewer']
const HOST: readonly WindowRole[] = ['host']
const RTC: readonly WindowRole[] = ['viewer', 'host']

/** Window roles allowed to CALL each renderer -> main channel. Anything else is refused by main. */
export const IPC_ROLES: { readonly [K in IpcInvokeChannel | IpcSendChannel]: readonly WindowRole[] } = {
  'app:getInfo': ALL,

  'main:getInit': MAIN,
  'config:update': MAIN,
  'security:setUnattendedPassword': MAIN,
  'device:setIncomingPaused': MAIN,
  'server:test': MAIN,
  'server:reconnect': MAIN,
  'peers:update': MAIN,
  'peers:remove': MAIN,
  'peers:forgetKey': MAIN,
  'connect:start': MAIN,
  'system:copyText': MAIN,
  'system:readDeviceIdFromClipboard': MAIN,
  'system:open': MAIN,
  'system:openOsPermission': MAIN,

  'sessions:end': ['main', 'indicator'],

  'indicator:getInit': INDICATOR,
  'indicator:setLayout': INDICATOR,
  'sessions:setPermissions': INDICATOR,
  'chat:send': INDICATOR,

  'accept:getInit': ACCEPT,
  'accept:respond': ACCEPT,

  'viewer:getInit': VIEWER,
  'viewer:submitPassword': VIEWER,
  'viewer:end': VIEWER,
  'viewer:retry': VIEWER,
  'files:pick': VIEWER,
  'files:showInFolder': VIEWER,

  'host:getInit': HOST,
  'host:selectDisplay': HOST,
  'files:list': HOST,

  'rtc:begin': RTC,
  'rtc:sendDescription': RTC,
  'rtc:verify': RTC,
  'files:openRead': RTC,
  'files:read': RTC,
  'files:closeRead': RTC,
  'files:openWrite': RTC,
  'files:write': RTC,
  'files:closeWrite': RTC,

  'rtc:candidate': RTC,
  'rtc:status': RTC,
  'session:clipboard': RTC,
  'files:abort': RTC,
  'viewer:permissions': VIEWER,
  'files:grant': VIEWER,
  'host:input': HOST,
  'host:action': HOST,
  'host:chat': HOST
}

/** Window roles that may RECEIVE each main -> renderer event. `sendTo()` refuses anything else. */
export const IPC_EVENT_ROLES: { readonly [K in IpcEventChannel]: readonly WindowRole[] } = {
  'app:appearance': ALL,
  'main:navigate': MAIN,
  'config:changed': MAIN,
  'device:status': MAIN,
  'localServer:status': MAIN,
  'peers:changed': MAIN,
  'sessions:changed': ['main', 'indicator'],
  'chat:message': INDICATOR,
  'accept:state': ACCEPT,
  'viewer:state': VIEWER,
  'rtc:description': RTC,
  'rtc:candidate': RTC,
  'session:command': RTC
}

/**
 * Kind of every renderer -> main channel. Typed against the maps, so a channel cannot be added
 * without deciding it here; the preload builds its allow-lists from this object.
 */
export const IPC_CHANNEL_KIND: { readonly [K in IpcInvokeChannel]: 'invoke' } & { readonly [K in IpcSendChannel]: 'send' } = {
  'app:getInfo': 'invoke',
  'main:getInit': 'invoke',
  'config:update': 'invoke',
  'security:setUnattendedPassword': 'invoke',
  'device:setIncomingPaused': 'invoke',
  'server:test': 'invoke',
  'server:reconnect': 'invoke',
  'peers:update': 'invoke',
  'peers:remove': 'invoke',
  'peers:forgetKey': 'invoke',
  'connect:start': 'invoke',
  'system:copyText': 'invoke',
  'system:readDeviceIdFromClipboard': 'invoke',
  'system:open': 'invoke',
  'system:openOsPermission': 'invoke',
  'sessions:end': 'invoke',
  'indicator:getInit': 'invoke',
  'indicator:setLayout': 'invoke',
  'sessions:setPermissions': 'invoke',
  'chat:send': 'invoke',
  'accept:getInit': 'invoke',
  'accept:respond': 'invoke',
  'viewer:getInit': 'invoke',
  'viewer:submitPassword': 'invoke',
  'viewer:end': 'invoke',
  'viewer:retry': 'invoke',
  'files:pick': 'invoke',
  'files:showInFolder': 'invoke',
  'host:getInit': 'invoke',
  'host:selectDisplay': 'invoke',
  'files:list': 'invoke',
  'rtc:begin': 'invoke',
  'rtc:sendDescription': 'invoke',
  'rtc:verify': 'invoke',
  'files:openRead': 'invoke',
  'files:read': 'invoke',
  'files:closeRead': 'invoke',
  'files:openWrite': 'invoke',
  'files:write': 'invoke',
  'files:closeWrite': 'invoke',
  'rtc:candidate': 'send',
  'rtc:status': 'send',
  'session:clipboard': 'send',
  'files:abort': 'send',
  'viewer:permissions': 'send',
  'files:grant': 'send',
  'host:input': 'send',
  'host:action': 'send',
  'host:chat': 'send'
}

function channelsOfKind<K extends string>(kind: 'invoke' | 'send'): K[] {
  return (Object.keys(IPC_CHANNEL_KIND) as (IpcInvokeChannel | IpcSendChannel)[]).filter((channel) => IPC_CHANNEL_KIND[channel] === kind) as unknown as K[]
}

export const IPC_INVOKE_CHANNELS: readonly IpcInvokeChannel[] = channelsOfKind<IpcInvokeChannel>('invoke')
export const IPC_SEND_CHANNELS: readonly IpcSendChannel[] = channelsOfKind<IpcSendChannel>('send')
export const IPC_EVENT_CHANNELS: readonly IpcEventChannel[] = Object.keys(IPC_EVENT_ROLES) as IpcEventChannel[]

/** `<role>:getInit` channels: answering one marks the window ready and releases its queued events. */
export function isInitChannel(channel: string): boolean {
  return channel.endsWith(':getInit')
}

export const INIT_CHANNEL: { readonly [R in WindowRole]: IpcInvokeChannel } = {
  main: 'main:getInit',
  accept: 'accept:getInit',
  indicator: 'indicator:getInit',
  viewer: 'viewer:getInit',
  host: 'host:getInit'
}

// ───────────────────────────── the bridge ─────────────────────────────

/** Minimal shape of a DOM `File` (shared code is also compiled without DOM typings). */
export interface FileLike {
  readonly name: string
  readonly size: number
}

/**
 * Send channels only the preload itself may use: `galma.send()` refuses them, so page script (even
 * compromised) cannot produce these messages. Main still checks role and arguments.
 */
export const PRELOAD_ONLY_CHANNELS: readonly IpcSendChannel[] = ['files:grant']
export type PreloadOnlyChannel = 'files:grant'

/** `window.galma`, exposed by the preload to every renderer. */
export interface GalmaBridge {
  invoke<K extends IpcInvokeChannel>(channel: K, ...args: IpcInvokeMap[K]['args']): Promise<IpcInvokeMap[K]['result']>
  send<K extends Exclude<IpcSendChannel, PreloadOnlyChannel>>(channel: K, ...args: IpcSendMap[K]): void
  /** Subscribes to a main -> renderer event; returns the function that unsubscribes. */
  on<K extends IpcEventChannel>(channel: K, listener: (...args: IpcEventMap[K]) => void): () => void
  /**
   * Absolute path of a `File` from a drop or an `<input type="file">`; '' when it has none.
   * In a viewer window the preload also reports the path to main (`files:grant`), which is what makes
   * `files:openRead` accept it.
   */
  getPathForFile(file: FileLike): string
}

/** Re-exported so that UI code needs a single import for session-related types. */
export type { SessionRole }
